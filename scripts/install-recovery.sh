#!/usr/bin/env bash
# One-command recovery installer (reboot hardening, Dec 7, 2026).
#
# Another worker VM stayed offline after a VM replacement because its
# daemon died, its systemd unit was wiped (VM replacements wipe /etc),
# and nothing reinstalled it. This script makes that impossible on any
# agent: it installs the systemd unit, refreshes the persistent secure
# copy the liveness check restores from, and installs the watchdog
# checks as systemd timers (Dec 30, 2026): daemon-liveness every
# 2 min, pool-selfheal-local every 2 min, health-monitor every
# 15 min. Timers, not /etc/cron.d: the cron daemon is inactive on
# this VM image, and agent-cron runs at these cadences blew the
# 200/day scheduled-run budget (720+720+288/day) so runs were
# skipped. Local timers cost zero agent runs. A VM replacement
# wipes /etc (timers included): re-run this installer, or the
# 15-min health-monitor agent cron notices missing timers and
# re-runs it — that cron is the bounded agent path that also
# spawns pool workers from the scaleup signal.
#
#   sudo ./scripts/install-recovery.sh [--dry-run] [--root DIR]
#
# Paths are derived from this script's own location (REPO_ROOT is the
# parent of scripts/), never hardcoded /home/hatch paths, so it works
# on another VM. The runtime root is the sibling vidnets-runtime dir
# of the repo, overridable with INSTALL_RECOVERY_RUNTIME /
# VIDZEO_RUNTIME_ROOT.
#
# Safety:
#   - idempotent and safe to re-run: files are only rewritten when
#     their content differs, so a re-run is a no-op (no duplicated
#     cron lines, no mtime churn);
#   - never restarts the daemon, never touches job state (work/,
#     active-job.json, sheets);
#   - systemctl steps are best-effort (tolerate no systemd);
#   - --dry-run writes to a temp dir instead of /etc and skips
#     systemctl entirely; --root DIR / INSTALL_RECOVERY_ROOT point
#     the /etc tree at DIR for tests.
#
# After installing, each piece is verified and reported PASS/FAIL/SKIP;
# any FAIL exits non-zero in real mode.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="${INSTALL_RECOVERY_REPO_ROOT:-$(cd "$SCRIPT_DIR/.." && pwd -P)}"

DRY_RUN=0
ROOT="${INSTALL_RECOVERY_ROOT:-}"
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --root) ROOT="$2"; shift 2 ;;
    --root=*) ROOT="${1#--root=}"; shift ;;
    -h|--help)
      printf '%s\n' "usage: install-recovery.sh [--dry-run] [--root DIR]" >&2
      exit 0 ;;
    *) printf '%s\n' "install-recovery.sh: unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [ "$DRY_RUN" = 1 ] && [ -z "$ROOT" ]; then
  ROOT="$(mktemp -d "${TMPDIR:-/tmp}/install-recovery-dryrun-XXXXXX")"
  printf 'dry-run: writing to %s\n' "$ROOT"
fi

# Runtime root: explicit override, else the vidnets-runtime sibling of
# the repo; in dry-run with no override, keep it under the fake root so
# a dry run touches nothing real.
if [ -n "${INSTALL_RECOVERY_RUNTIME:-}" ]; then
  RUNTIME="$INSTALL_RECOVERY_RUNTIME"
elif [ -n "${VIDZEO_RUNTIME_ROOT:-}" ]; then
  RUNTIME="$VIDZEO_RUNTIME_ROOT"
elif [ "$DRY_RUN" = 1 ]; then
  RUNTIME="$ROOT/runtime"
else
  RUNTIME="$(dirname "$REPO_ROOT")/vidnets-runtime"
fi

ETC="${ROOT}/etc"
UNIT_SRC="$REPO_ROOT/systemd/muse-daemon.service"
UNIT_DST="$ETC/systemd/system/muse-daemon.service"
SECURE_UNIT="$RUNTIME/secure/muse-daemon.service"
LIVENESS="$REPO_ROOT/scripts/daemon-liveness.sh"
POOL_LOCAL="$REPO_ROOT/scripts/pool-selfheal-local.sh"
MONITOR="$REPO_ROOT/scripts/vidnets-health-monitor.sh"
TIMER_DIR="$ETC/systemd/system"

FAILURES=0
report() { # report <PASS|FAIL|SKIP> <piece> [detail]
  printf '%s %s%s\n' "$1" "$2" "${3:+ — $3}"
  [ "$1" = FAIL ] && FAILURES=$((FAILURES + 1))
}

# --- preflight: the repo copy is the source of truth -------------------------
if [ ! -f "$UNIT_SRC" ]; then
  report FAIL unit "repo unit copy missing: $UNIT_SRC"
  exit 1
fi
if ! grep -q '^User=root$' "$UNIT_SRC"; then
  report FAIL unit "repo unit copy does not run as User=root ($UNIT_SRC)"
  exit 1
fi
if ! grep -q 'ExecStart=.*start-daemon\.sh' "$UNIT_SRC"; then
  report FAIL unit "repo unit copy ExecStart is not start-daemon.sh ($UNIT_SRC)"
  exit 1
fi
for script in "$LIVENESS" "$POOL_LOCAL" "$MONITOR"; do
  if [ ! -f "$script" ]; then
    report FAIL cron "check script missing: $script"
    exit 1
  fi
done

mkdir -p "$ETC/systemd/system" "$(dirname "$SECURE_UNIT")"

# --- unit: /etc copy + persistent secure copy (only when different) ----------
if [ -f "$UNIT_DST" ] && cmp -s "$UNIT_SRC" "$UNIT_DST"; then
  printf 'unit: already in sync (%s)\n' "$UNIT_DST"
else
  cp "$UNIT_SRC" "$UNIT_DST" && chmod 644 "$UNIT_DST"
  printf 'unit: installed %s -> %s\n' "$UNIT_SRC" "$UNIT_DST"
fi
if [ -f "$SECURE_UNIT" ] && cmp -s "$UNIT_SRC" "$SECURE_UNIT"; then
  printf 'secure copy: already in sync (%s)\n' "$SECURE_UNIT"
else
  cp "$UNIT_SRC" "$SECURE_UNIT" && chmod 644 "$SECURE_UNIT"
  printf 'secure copy: refreshed %s\n' "$SECURE_UNIT"
fi

# --- timers: liveness 2m + pool-selfheal 2m + health 15m (only when different) ---
write_unit_if_diff() { # write_unit_if_diff <path> <content>
  local tmp
  tmp="$(mktemp "${TMPDIR:-/tmp}/muse-unit-XXXXXX")"
  printf '%s' "$2" > "$tmp"
  if [ -f "$1" ] && cmp -s "$tmp" "$1"; then
    printf 'timer unit: already in sync (%s)\n' "$1"; rm -f "$tmp"
  else
    mv "$tmp" "$1" && chmod 644 "$1"
    printf 'timer unit: installed %s\n' "$1"
  fi
}
timer_pair() { # timer_pair <name> <description> <script> <interval>
  write_unit_if_diff "$TIMER_DIR/$1.service" "[Unit]
Description=$2
After=network.target

[Service]
Type=oneshot
User=root
Environment=HOME=$(dirname "$(dirname "$REPO_ROOT")")
Environment=VIDZEO_RUNTIME_ROOT=$RUNTIME
ExecStart=/bin/bash $3
"
  write_unit_if_diff "$TIMER_DIR/$1.timer" "[Unit]
Description=$2 (timer)

[Timer]
OnBootSec=1min
OnActiveSec=30s
OnUnitActiveSec=$4
AccuracySec=10s
Unit=$1.service

[Install]
WantedBy=timers.target
"
}
timer_pair muse-daemon-liveness "Muse daemon liveness (auto-restart after VM reboot)" "$LIVENESS" 2min
timer_pair muse-pool-selfheal "Muse pool self-heal (local: loop restart + scaleup signal)" "$POOL_LOCAL" 2min
timer_pair muse-health-monitor "Vidnets health monitor (local report)" "$MONITOR" 15min
# Retire the old cron.d file so a later-started cron daemon cannot
# double-run the checks alongside the timers.
if [ -f "$ETC/cron.d/muse-daemon" ]; then
  rm -f "$ETC/cron.d/muse-daemon"
  printf 'cron: removed retired %s (timers replace it)\n' "$ETC/cron.d/muse-daemon"
fi

# --- systemd: reload + enable (best-effort; skipped in dry-run) -------------
if [ "$DRY_RUN" = 1 ]; then
  printf 'systemd: skipped (dry-run)\n'
elif command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload 2>/dev/null || printf 'systemd: WARNING daemon-reload failed\n' >&2
  systemctl enable muse-daemon >/dev/null 2>&1 || printf 'systemd: WARNING enable failed\n' >&2
  systemctl enable --now muse-daemon-liveness.timer muse-pool-selfheal.timer muse-health-monitor.timer >/dev/null 2>&1 \
    || printf 'systemd: WARNING timer enable failed\n' >&2
else
  printf 'systemd: skipped (no systemctl)\n'
fi

# --- verify each piece --------------------------------------------------------
if [ -f "$UNIT_DST" ] && cmp -s "$UNIT_SRC" "$UNIT_DST"; then
  report PASS unit "$UNIT_DST matches the repo copy"
else
  report FAIL unit "$UNIT_DST missing or differs from the repo copy"
fi
if [ -f "$SECURE_UNIT" ] && cmp -s "$UNIT_SRC" "$SECURE_UNIT"; then
  report PASS secure-unit "$SECURE_UNIT matches the repo copy"
else
  report FAIL secure-unit "$SECURE_UNIT missing or differs from the repo copy"
fi
for pair in "muse-daemon-liveness 2min $LIVENESS" "muse-pool-selfheal 2min $POOL_LOCAL" "muse-health-monitor 15min $MONITOR"; do
  set -- $pair
  if grep -q "^OnUnitActiveSec=$2$" "$TIMER_DIR/$1.timer" 2>/dev/null && grep -q -F "ExecStart=/bin/bash $3" "$TIMER_DIR/$1.service" 2>/dev/null; then
    report PASS "timer-$1" "$1 every $2 -> $3"
  else
    report FAIL "timer-$1" "$1 timer/service missing or wrong in $TIMER_DIR"
  fi
done
if [ "$DRY_RUN" = 1 ] || ! command -v systemctl >/dev/null 2>&1; then
  report SKIP unit-enabled "no systemctl in this run"
  report SKIP daemon-active "no systemctl in this run"
else
  if systemctl is-enabled --quiet muse-daemon 2>/dev/null; then
    report PASS unit-enabled "muse-daemon is enabled"
  else
    report FAIL unit-enabled "muse-daemon is not enabled"
  fi
  if systemctl is-active --quiet muse-daemon 2>/dev/null; then
    report PASS daemon-active "muse-daemon is active"
  else
    report SKIP daemon-active "muse-daemon is not active (start it with: systemctl start muse-daemon)"
  fi
fi

if [ "$FAILURES" -gt 0 ]; then
  printf 'install-recovery: %s FAIL(s)\n' "$FAILURES" >&2
  exit 1
fi
printf 'install-recovery: all checks passed\n'
exit 0
