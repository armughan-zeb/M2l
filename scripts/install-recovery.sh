#!/usr/bin/env bash
# One-command recovery installer (reboot hardening, Dec 7, 2026).
#
# Another worker VM stayed offline after a VM replacement because its
# daemon died, its systemd unit was wiped (VM replacements wipe /etc),
# and nothing reinstalled it. This script makes that impossible on any
# agent: it installs the systemd unit, refreshes the persistent secure
# copy the liveness check restores from, and installs the liveness
# (every 2 min) + health-monitor (every 5 min) checks as root cron
# entries in /etc/cron.d/muse-daemon — never in a user's crontab.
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
CRON_FILE="$ETC/cron.d/muse-daemon"
LIVENESS="$REPO_ROOT/scripts/daemon-liveness.sh"
MONITOR="$REPO_ROOT/scripts/vidnets-health-monitor.sh"
CRON_LOG=/var/log/muse-daemon-cron.log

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
for script in "$LIVENESS" "$MONITOR"; do
  if [ ! -f "$script" ]; then
    report FAIL cron "check script missing: $script"
    exit 1
  fi
done

mkdir -p "$ETC/systemd/system" "$ETC/cron.d" "$(dirname "$SECURE_UNIT")"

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

# --- cron: /etc/cron.d/muse-daemon (only when content differs) ---------------
CRON_TMP="$(mktemp "${TMPDIR:-/tmp}/muse-daemon-cron-XXXXXX")"
{
  printf '%s\n' '# Muse daemon recovery — installed by scripts/install-recovery.sh.'
  printf '%s\n' '# Re-run the installer to change it; do not edit by hand.'
  printf '%s\n' '# Liveness (every 2 min): restart the daemon if it died.'
  printf '%s\n' '# Health monitor (every 5 min): report + self-heal after a wipe.'
  printf 'SHELL=/bin/bash\n'
  printf 'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\n'
  printf 'VIDZEO_RUNTIME_ROOT=%s\n' "$RUNTIME"
  printf '*/2 * * * * root %s >> %s 2>&1\n' "$LIVENESS" "$CRON_LOG"
  printf '*/5 * * * * root %s >> %s 2>&1\n' "$MONITOR" "$CRON_LOG"
} > "$CRON_TMP"
if [ -f "$CRON_FILE" ] && cmp -s "$CRON_TMP" "$CRON_FILE"; then
  printf 'cron: already in sync (%s)\n' "$CRON_FILE"
  rm -f "$CRON_TMP"
else
  mv "$CRON_TMP" "$CRON_FILE" && chmod 600 "$CRON_FILE"
  printf 'cron: installed %s\n' "$CRON_FILE"
fi

# --- systemd: reload + enable (best-effort; skipped in dry-run) -------------
if [ "$DRY_RUN" = 1 ]; then
  printf 'systemd: skipped (dry-run)\n'
elif command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload 2>/dev/null || printf 'systemd: WARNING daemon-reload failed\n' >&2
  systemctl enable muse-daemon >/dev/null 2>&1 || printf 'systemd: WARNING enable failed\n' >&2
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
if [ -f "$CRON_FILE" ] && grep -q -F "*/2 * * * * root $LIVENESS" "$CRON_FILE"; then
  report PASS cron-liveness "*/2 $LIVENESS in $CRON_FILE"
else
  report FAIL cron-liveness "*/2 $LIVENESS missing from $CRON_FILE"
fi
if [ -f "$CRON_FILE" ] && grep -q -F "*/5 * * * * root $MONITOR" "$CRON_FILE"; then
  report PASS cron-monitor "*/5 $MONITOR in $CRON_FILE"
else
  report FAIL cron-monitor "*/5 $MONITOR missing from $CRON_FILE"
fi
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
