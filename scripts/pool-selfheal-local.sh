#!/usr/bin/env bash
# Pool self-heal, LOCAL edition (Dec 30, 2026 — watchdog budget fix).
#
# The 2-minute agent cron burned 720 scheduled runs/day against a
# 200/day budget, so runs were skipped and healing silently stopped.
# This script does everything a shell CAN do, every 2 min from a
# systemd timer, at zero agent-run cost:
#   - runs the read-only planner (pool_selfheal.py --check);
#   - parked / render-active / executor-lock-held -> log, exit
#     (a deliberate stop is never healed over, spawns never fight a
#     render or another executor);
#   - supervisor loop dead -> restart it fully detached (double-fork
#     launcher when present, else setsid; a timer-started loop is not
#     a cron-run descendant, so it survives);
#   - workers owed -> writes supervisor-scaleup-needed.json via
#     --write-scaleup-signal. A shell CANNOT spawn subagents; the
#     signal is the bounded wake path — the 15-min health-monitor
#     agent cron (and the parent, on any wake) reads it and spawns.
#     Restaff latency is therefore <=15 min worst case, never silent:
#     the signal file + this log name exactly which workers are owed.
#   - mark_done / mark_cancelled are left to the agent executor: they
#     assert a spawn's effect is visible, which only the spawner knows.
#
# Env overrides (tests): POOL_SELFHEAL_LOCAL_STATE_DIR,
# POOL_SELFHEAL_PLANNER, VIDZEO_RUNTIME_ROOT, POOL_SELFHEAL_DRY_RUN=1.
set -uo pipefail

REPO="${VIDZEO_REPO:-$(cd "$(dirname "$0")/.." && pwd -P)}"
RUNTIME="${VIDZEO_RUNTIME_ROOT:-$(dirname "$REPO")/vidnets-runtime}"
STATE_DIR="${POOL_SELFHEAL_LOCAL_STATE_DIR:-$HOME/hooks/state/pool-selfheal-local}"
PLANNER="${POOL_SELFHEAL_PLANNER:-$REPO/scripts/resident-inference-worker/pool_selfheal.py}"
LOG="$STATE_DIR/selfheal-local.log"
AGENT_ID="pool-selfheal-local"

mkdir -p "$STATE_DIR" 2>/dev/null || true
if command -v flock >/dev/null 2>&1; then
  exec 9>"$STATE_DIR/selfheal-local.lock"
  flock -n 9 || exit 0
fi

log() {
  printf '[%s] %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*" >> "$LOG" 2>/dev/null || true
  if [ -f "$LOG" ]; then
    tail -n 200 "$LOG" > "$LOG.tmp" 2>/dev/null && mv "$LOG.tmp" "$LOG" 2>/dev/null || true
  fi
  printf '%s\n' "$*"
}

plan="$(python3 "$PLANNER" --check 2>/dev/null || true)"
if [ -z "$plan" ]; then
  log "planner produced no plan — cannot heal this tick"
  exit 0
fi

# One python pass extracts the decision fields as shell-safe lines.
decision="$(printf '%s' "$plan" | python3 -c '
import json, sys
p = json.load(sys.stdin)
print("parked=%s" % bool(p.get("parked")))
print("render=%s" % bool(p.get("render_active")))
print("lock=%s" % bool(p.get("lock_held")))
print("loop_restart=%s" % bool((p.get("loop") or {}).get("restart_needed")))
print("live=%d" % len(p.get("live") or []))
print("target=%s" % p.get("target"))
print("spawns=%s" % ",".join(s.get("workerId", "?") for s in (p.get("spawns") or [])))
' 2>/dev/null || true)"
if [ -z "$decision" ]; then
  log "planner output unparseable — cannot heal this tick"
  exit 0
fi
parked=False render=False lock=False loop_restart=False live=0 target='?' spawns=''
while IFS='=' read -r key value; do
  case "$key" in
    parked) parked="$value" ;;
    render) render="$value" ;;
    lock) lock="$value" ;;
    loop_restart) loop_restart="$value" ;;
    live) live="$value" ;;
    target) target="$value" ;;
    spawns) spawns="$value" ;;
  esac
done <<EOF
$decision
EOF

if [ "$parked" = True ]; then
  log "parked (deliberate stop) — not healing"
  exit 0
fi
if [ "$lock" = True ]; then
  # Never write the scaleup signal under another executor's lock:
  # plan() returns no spawns then and the write would CLEAR a live
  # signal instead of writing it (Dec 10 lesson).
  log "executor lock held by another agent — deferring to it"
  exit 0
fi

if [ "$loop_restart" = True ]; then
  if [ "${POOL_SELFHEAL_DRY_RUN:-0}" = 1 ]; then
    log "dry-run: supervisor loop dead — would restart detached"
  elif [ -f "$RUNTIME/launch-supervisor-detached.py" ]; then
    python3 "$RUNTIME/launch-supervisor-detached.py" "$AGENT_ID" >/dev/null 2>&1 || true
    log "supervisor loop was dead — restarted via double-fork launcher"
  else
    (cd "$RUNTIME" && POOL_SUPERVISOR_AGENT_ID="$AGENT_ID" setsid nohup \
      python3 "$REPO/scripts/resident-inference-worker/pool_supervisor.py" \
      >> "$RUNTIME/logs/supervisor-loop.log" 2>&1 < /dev/null &) || true
    log "supervisor loop was dead — restarted via setsid"
  fi
fi

if [ "$render" = True ]; then
  log "render active — spawning nothing (live=$live target=$target)"
  exit 0
fi

if [ -n "$spawns" ]; then
  if [ "${POOL_SELFHEAL_DRY_RUN:-0}" = 1 ]; then
    log "dry-run: workers owed ($spawns) — would write scaleup signal for the agent executor"
  else
    python3 "$PLANNER" --write-scaleup-signal --agent-id "$AGENT_ID" >/dev/null 2>&1 || true
    log "workers owed ($spawns, live=$live target=$target) — scaleup signal written; agent executor (15-min health cron / parent wake) spawns"
  fi
else
  log "pool healthy: live=$live target=$target, loop alive, no spawns owed"
fi
exit 0
