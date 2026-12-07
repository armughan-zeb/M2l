#!/usr/bin/env bash
# Startup self-verify for the systemd unit (reboot hardening, Dec 7, 2026).
#
# A VM replacement wipes /etc, so the muse-daemon unit is gone and the
# daemon never auto-starts on the fresh VM. start-daemon.sh sources this
# file and calls ensure_systemd_unit on every start: if the installed
# unit is missing or stale vs the repo-vendored copy
# (systemd/muse-daemon.service), reinstall it + daemon-reload.
#
# It NEVER fails the start: not root, no systemd, read-only /etc, a
# missing repo copy — all degrade to a warning on stderr and return 0.
# The fast path (installed unit already in sync) is a single cmp, well
# under 1s; the liveness cron is the backstop if this cannot write.
#
# Sourceable helper; env overrides (tests): ENSURE_UNIT_PATH,
# ENSURE_UNIT_REPO, ENSURE_UNIT_SYSTEMCTL (command name; empty disables
# the reload).

ensure_systemd_unit() {
  local repo_unit installed_unit systemctl_cmd
  repo_unit="${ENSURE_UNIT_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)/systemd/muse-daemon.service}"
  installed_unit="${ENSURE_UNIT_PATH:-/etc/systemd/system/muse-daemon.service}"

  if [ ! -f "$repo_unit" ]; then
    printf '%s\n' "ensure-unit: WARNING repo unit copy missing ($repo_unit); cannot verify installed unit" >&2
    return 0
  fi
  # Fast path: already in sync — one cmp, no copy, no reload.
  if [ -f "$installed_unit" ] && cmp -s "$repo_unit" "$installed_unit"; then
    return 0
  fi
  if ! mkdir -p "$(dirname "$installed_unit")" 2>/dev/null; then
    printf '%s\n' "ensure-unit: WARNING cannot create $(dirname "$installed_unit") (not root?); continuing without systemd unit" >&2
    return 0
  fi
  if cp "$repo_unit" "$installed_unit" 2>/dev/null; then
    printf '%s\n' "ensure-unit: installed unit was missing/stale — reinstalled from repo copy ($installed_unit)" >&2
    systemctl_cmd="${ENSURE_UNIT_SYSTEMCTL:-systemctl}"
    if [ -n "$systemctl_cmd" ] && command -v "$systemctl_cmd" >/dev/null 2>&1; then
      "$systemctl_cmd" daemon-reload 2>/dev/null || true
    fi
  else
    printf '%s\n' "ensure-unit: WARNING could not install $installed_unit (not root? read-only /etc?); continuing without systemd unit" >&2
  fi
  return 0
}
