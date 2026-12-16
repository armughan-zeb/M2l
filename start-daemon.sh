#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
REPO_ROOT="$(pwd -P)"

export MUSE_AUTO_LOOP=1
export VIDZEO_RUNTIME_ROOT="${VIDZEO_RUNTIME_ROOT:-$(dirname "$REPO_ROOT")/vidnets-runtime}"
export MUSE_DAEMON_IDENTITY_FILE="${MUSE_DAEMON_IDENTITY_FILE:-$VIDZEO_RUNTIME_ROOT/secure/muse-daemon-identity.json}"

export MUSE_AUTO_DRIVE_QUEUE="${MUSE_AUTO_DRIVE_QUEUE:-1}"
export MUSE_INFERENCE_COMPULSORY=1
# Startup self-verify (reboot hardening): a VM replacement wipes /etc,
# so the systemd unit can be gone or stale when the daemon starts.
# Reinstall it from the repo copy when needed; never fail the start if
# that is impossible — ensure_systemd_unit only warns and returns 0.
if [ -f "$REPO_ROOT/scripts/ensure-unit.sh" ]; then
  # shellcheck source=scripts/ensure-unit.sh
  . "$REPO_ROOT/scripts/ensure-unit.sh"
  ensure_systemd_unit || true
fi
export MUSE_RENDER_MAX_RETRIES="${MUSE_RENDER_MAX_RETRIES:-5}"
export MUSE_RENDER_MIN_FREE_MB="${MUSE_RENDER_MIN_FREE_MB:-256}"
# npx lives in /opt/hatch-image/bin, which is NOT on systemd's default
# PATH: without this the documentary render's `npx remotion render`
# spawn fails with ENOENT on every daemon run (Nov 28, 2026 — the
# t_rebuild_20261128 resume looped on it, the real error masked by the
# CMS-fail report). Prepend it when present.
if [ -d /opt/hatch-image/bin ]; then
  case ":$PATH:" in *:/opt/hatch-image/bin:*) ;; *) export PATH="/opt/hatch-image/bin:$PATH" ;; esac
fi
export MUSE_INFERENCE_COMMAND="${MUSE_INFERENCE_COMMAND:-node $(printf '%q' "$REPO_ROOT/scripts/muse-inference-spool.cjs")}"
export MUSE_REPO_ROOT="${MUSE_REPO_ROOT:-$REPO_ROOT}"
case "${MUSE_RENDER_COMMAND:-}" in *render-vidnets-linux*|*render-linux*) unset MUSE_RENDER_COMMAND ;; esac
case "${MUSE_SCRIPT_COMMAND:-}" in *scriptit*) unset MUSE_SCRIPT_COMMAND ;; esac
export VIDZEO_TEMP_DIR="${VIDZEO_TEMP_DIR:-${VIDZEO_RUNTIME_ROOT:-$HOME/workspace/vidnets-runtime}/temp}"
export TMPDIR="${TMPDIR:-$VIDZEO_TEMP_DIR}"
mkdir -p "$TMPDIR" "$TMPDIR/agent-bridge"

exec node muse-agent.js start "$@"
