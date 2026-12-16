#!/usr/bin/env bash
# Daemon liveness check (Dec 5, 2026 — AUTO-RESTART HARDENED).
#
# Runs every 2 min from cron. Its ONLY job: make sure the daemon is
# running. A VM replacement wipes /etc, so the systemd unit is gone and
# the daemon never auto-starts on the fresh VM; this restores the unit
# from the persistent copy in the workspace and starts the daemon —
# but ONLY when the daemon is actually dead.
#
# Invariants (the health monitor's 5-min check shares them, but it only
# starts the daemon right after restoring a wiped unit, and a failed
# start is never retried — that is the gap this closes):
#   - never stops or restarts a running daemon (alive = unit active OR
#     a `node muse-agent.js start` process exists);
#   - never starts when the deliberate-stop marker exists
#     ($RUNTIME/secure/daemon-stopped-by-user);
#   - never starts while a render child is running (the daemon
#     reattaches by job ID when it starts after the render finishes);
#   - idempotent: a second run while a first is in flight exits quietly.
#
# Env overrides (for tests): DAEMON_LIVENESS_UNIT_PATH,
# DAEMON_LIVENESS_SECURE_UNIT, DAEMON_LIVENESS_STATE_DIR,
# VIDZEO_RUNTIME_ROOT.
set -uo pipefail

REPO="${VIDZEO_REPO:-$(cd "$(dirname "$0")/.." && pwd -P)}"
RUNTIME="${VIDZEO_RUNTIME_ROOT:-$(dirname "$REPO")/vidnets-runtime}"
STATE_DIR="${DAEMON_LIVENESS_STATE_DIR:-$HOME/hooks/state/daemon-liveness}"
SECURE_UNIT="${DAEMON_LIVENESS_SECURE_UNIT:-$RUNTIME/secure/muse-daemon.service}"
UNIT_PATH="${DAEMON_LIVENESS_UNIT_PATH:-/etc/systemd/system/muse-daemon.service}"
STOP_MARKER="$RUNTIME/secure/daemon-stopped-by-user"
LOG="$STATE_DIR/liveness.log"

mkdir -p "$STATE_DIR" 2>/dev/null || true
if command -v flock >/dev/null 2>&1; then
  exec 9>"$STATE_DIR/liveness.lock"
  flock -n 9 || exit 0
fi

log() {
  printf '[%s] %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*" >> "$LOG" 2>/dev/null || true
  if [ -f "$LOG" ]; then
    tail -n 200 "$LOG" > "$LOG.tmp" 2>/dev/null && mv "$LOG.tmp" "$LOG" 2>/dev/null || true
  fi
}

daemon_alive() {
  if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet muse-daemon 2>/dev/null; then
    return 0
  fi
  # pgrep never matches itself; the pattern needs the literal space.
  [ -n "$(pgrep -f 'muse-agent\.js[[:space:]]+start' 2>/dev/null || true)" ] && return 0
  return 1
}

render_running() {
  local procs
  procs="$(pgrep -af -f 'ffmpeg|remotion' 2>/dev/null || true)"
  [ -n "$procs" ] || return 1
  printf '%s\n' "$procs" | grep -q -F -e "$RUNTIME" -e "$REPO"
}

# Already alive: nothing to do.
if daemon_alive; then
  exit 0
fi

# Dead: restore the wiped unit first (VM replacement wipes /etc).
# The unit is restored even when the daemon was stopped deliberately,
# so a manual start works; the marker only blocks the auto-START below.
if [ ! -f "$UNIT_PATH" ] && [ -f "$SECURE_UNIT" ]; then
  if cp "$SECURE_UNIT" "$UNIT_PATH" 2>/dev/null; then
    systemctl daemon-reload 2>/dev/null
    systemctl enable muse-daemon >/dev/null 2>&1
    log "unit missing (VM replacement?) — restored from secure copy"
  else
    log "unit missing and restore FAILED (cannot write $UNIT_PATH)"
    exit 0
  fi
fi

# Deliberate stop wins: never auto-start.
if [ -f "$STOP_MARKER" ]; then
  log "daemon dead but stopped deliberately — not starting"
  exit 0
fi

# Exit 78 is a configuration hold. Restart manually after pairing the
# intended worker. Cron must not turn a revoked login into a crash loop.
if [ "$(systemctl show muse-daemon --property=ExecMainStatus --value 2>/dev/null)" = 78 ]; then
  log "wrong or revoked worker identity — waiting for explicit pairing"
  exit 0
fi

# A live render child outlives a dead daemon; the daemon reattaches by
# job ID, so wait for the render to finish instead of risking a second
# render of the same job. The next 2-min tick retries.
if render_running; then
  log "daemon dead but a render child is running — deferring start to the next tick"
  exit 0
fi

if systemctl start muse-daemon 2>/dev/null && systemctl is-active --quiet muse-daemon 2>/dev/null; then
  log "daemon was dead — started it"
else
  log "daemon dead and systemctl start FAILED (will retry next tick)"
fi
exit 0
