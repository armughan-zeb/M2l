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

function isWatchdogIdle({
  current = null,
  activeJob = null,
  drivePassRunning = false,
  claimsPaused = false,
  workRoot = '',
  nowMs = Date.now(),
  recentActivityMs = DEFAULT_RECENT_ACTIVITY_MS,
} = {}) {
  if (current) return false;
  if (activeJob) return false;
  if (drivePassRunning) return false;
  if (claimsPaused) return false;
  if (workRoot && hasRecentJobActivity(workRoot, nowMs, recentActivityMs)) return false;
  return true;
}

module.exports = { hasRecentJobActivity, isWatchdogIdle, DEFAULT_RECENT_ACTIVITY_MS };
