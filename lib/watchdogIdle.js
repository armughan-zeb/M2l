'use strict';

/**
 * Watchdog idle decision (Dec 7, 2026 — VE016).
 *
 * The old watchdog decided "idle" from two flags only: the in-memory
 * `current` job and the active-job marker. On Dec 7 a Drive upload was
 * 95% done when the watchdog restarted the daemon anyway: the poll loop
 * had been blocked inside the job for 30 minutes (so pollAge looked like
 * a stall), and the two flags disagreed with reality during the delivery
 * phase. The restart killed the upload at 95%; the marker was gone after
 * it, so the daemon claimed a new job instead of resuming the delivery.
 *
 * Idle is now a multi-signal decision. ANY of these means "busy":
 *   - an in-memory current job,
 *   - an active-job marker on disk,
 *   - a Drive fallback pass running,
 *   - claims paused (the inference-readiness gate is the blocker — a
 *     restart cannot create inference workers, so restarting only churns),
 *   - ANY job directory whose progress checkpoint was written recently
 *     (ground truth: a job that reported progress minutes ago is alive,
 *     whatever the flags say).
 *
 * The activity scan reads only progress.json / progress-checkpoint.json
 * mtimes, so it is cheap enough to run on every watchdog tick. The
 * window defaults to 10 minutes: longer than any quiet gap inside a
 * job (media fetches report per shot, renders per section, uploads per
 * chunk), shorter than a genuinely wedged poll loop.
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_RECENT_ACTIVITY_MS = 10 * 60 * 1000;
const PROGRESS_FILES = ['progress.json', 'progress-checkpoint.json'];

function hasRecentJobActivity(workRoot, nowMs = Date.now(), windowMs = DEFAULT_RECENT_ACTIVITY_MS) {
  if (!workRoot) return false;
  let entries;
  try {
    entries = fs.readdirSync(workRoot, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(workRoot, entry.name);
    for (const name of PROGRESS_FILES) {
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(path.join(dir, name)).mtimeMs;
      } catch {
        continue;
      }
      if (Number.isFinite(mtimeMs) && nowMs - mtimeMs <= windowMs) return true;
    }
  }
  return false;
}

const DEFAULT_LOOP_BUSY_CAP_MS = 10 * 60 * 1000;

function isWatchdogIdle({
  current = null,
  activeJob = null,
  drivePassRunning = false,
  claimsPaused = false,
  workRoot = '',
  nowMs = Date.now(),
  recentActivityMs = DEFAULT_RECENT_ACTIVITY_MS,
  loopBusySinceMs = 0,
  loopBusyCapMs = DEFAULT_LOOP_BUSY_CAP_MS,
} = {}) {
  if (current) return false;
  if (activeJob) return false;
  if (drivePassRunning) return false;
  if (claimsPaused) return false;
  // Busy-scan vs wedge (Dec 28, 2026): the poll loop legitimately
  // awaits DeliveryRecovery/autocontinue/scan passes before stamping
  // a poll attempt, and a wake cannot interrupt those awaits — the
  // old decision read that as a wedge and restarted every ~7 min,
  // re-burning Sheets quota on startup. A loop that reports busy
  // activity is busy, up to a cap: past the cap it is a true wedge
  // and the restart path applies again.
  if (loopBusySinceMs > 0 && nowMs - loopBusySinceMs < loopBusyCapMs) return false;
  if (workRoot && hasRecentJobActivity(workRoot, nowMs, recentActivityMs)) return false;
  return true;
}

/**
 * Watchdog action decision (Dec 14, 2026 — idle restart loop).
 *
 * The old watchdog restarted the daemon whenever an idle poll loop had
 * not attempted a poll for 120s and the CMS health probe answered.
 * But a healthy idle loop legitimately goes that long between poll
 * attempts: CMS-failure retry sleeps (wakeable via pollRetryWake),
 * Drive/autocontinue scans before nextJob, and an empty queue with a
 * flapping CMS (health endpoint answering while job poll 502s). The
 * result was a restart every ~4-5 minutes, 254 cumulative — churn
 * that also resets media fetching and pool state.
 *
 * Rule: WAKE FIRST, restart only on proof of wedge. When the poll
 * loop looks stale and CMS is reachable, abort its retry sleep and
 * give it a grace window to attempt a poll. Restart only if a wake
 * was already attempted, the grace window passed, and the poll
 * attempt timestamp still has not advanced. An empty queue plus a
 * flapping CMS is never, by itself, a restart reason.
 */
const WAKE_GRACE_MS = 90_000;
const WAKE_AFTER_MS = 30_000;

function decideWatchdogAction({
  isIdle = false,
  cmsWasOffline = false,
  probeOk = false,
  pollAgeMs = 0,
  stallMs = 120_000,
  nowMs = Date.now(),
  lastPollAttemptAt = 0,
  lastWakeAt = 0,
  wakePollAttemptAt = 0,
} = {}) {
  if (!probeOk) return 'none';
  if (cmsWasOffline) return 'online';
  if (!isIdle) return 'none';
  if (pollAgeMs <= WAKE_AFTER_MS) return 'none';
  const wakeOutstanding = lastWakeAt > 0 && lastPollAttemptAt <= wakePollAttemptAt;
  if (!wakeOutstanding) return 'wake';
  if (pollAgeMs > stallMs && nowMs - lastWakeAt > WAKE_GRACE_MS) return 'restart';
  return 'none';
}

module.exports = { hasRecentJobActivity, isWatchdogIdle, decideWatchdogAction, DEFAULT_RECENT_ACTIVITY_MS, DEFAULT_LOOP_BUSY_CAP_MS, WAKE_GRACE_MS, WAKE_AFTER_MS };
