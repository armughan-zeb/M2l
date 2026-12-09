'use strict';

/**
 * Drive cleanup for published videos (Dec 9, 2026 — Armughan order).
 *
 * The Drive is full (36 MB free, nine finished masters parked). The
 * videos that are ALREADY uploaded and published to YouTube no longer
 * need their Drive copy: YouTube has the published video and the VM
 * keeps the local master. Deleting those Drive files frees the space
 * the parked masters need — and the next Drive pass uploads them.
 *
 * The rule, exactly:
 *   1. The sheet row is PUBLISHED (a YouTube URL is on the row, or
 *      its category/status is PUBLISHED) — classifySheetRow already
 *      decides this, so the cleanup trusts it and never re-implements
 *      the check.
 *   2. The video file is actually in the channel's Drive Videos
 *      folder (mp4ByTaskId from the channel scan).
 *   3. The local master still exists on the VM (video.mp4 in a work
 *      dir whose drive-job.json/job.json carries the same task id).
 *      A published video is NEVER deleted from Drive when the local
 *      master is missing — the Drive copy would be the only copy
 *      left besides YouTube, and a takedown would lose it.
 *   4. Cleanup runs only when Drive free space is below the
 *      threshold (default 1 GiB). It deletes oldest-published first
 *      until free space reaches the target (default 2 GiB) or the
 *      per-pass file cap (default 10) or the candidates run out.
 *   5. Deleting a Drive file only moves it to trash — trash still
 *      counts against quota. The pass empties the trash once after
 *      deleting, which is what actually frees the space. That is the
 *      only trash operation in the repo: no other file is touched,
 *      and the local master is never deleted.
 *
 * The pass is wired into the daemon's Drive pass
 * (muse-agent.js tryDriveCloudQueuePass, via
 * driveQueue.runPublishedCleanupPass): every 5-minute Drive pass
 * first frees space from published videos when the Drive is low,
 * then produces/uploads — so a finished master saved locally while
 * the Drive was full goes up the moment space is available, with
 * no human step. The production side already does that half:
 * a quota failure parks the delivery for 30 minutes and the daemon
 * moves on to the next job instead of failing it.
 *
 * This module is fs/path only plus the repo log — no require of
 * driveQueue/driveClient, so driveQueue can require it without a
 * cycle. The Drive client is injected (drive.deleteFile,
 * drive.emptyTrash, drive.getDriveQuota).
 */

const fs = require('fs');
const path = require('path');
const log = require('./log');

const GIB = 1024 * 1024 * 1024;
const DEFAULT_FREE_THRESHOLD_BYTES = 1 * GIB;
const DEFAULT_TARGET_FREE_BYTES = 2 * GIB;
const DEFAULT_MAX_FILES = 10;

function cleanupConfigFromEnv(env = process.env) {
  const num = (key, fallback) => {
    const v = Number(env[key]);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
  };
  const maxFiles = num('MUSE_DRIVE_CLEANUP_MAX_FILES', DEFAULT_MAX_FILES);
  return {
    freeThresholdBytes: num('MUSE_DRIVE_CLEANUP_FREE_THRESHOLD_BYTES', DEFAULT_FREE_THRESHOLD_BYTES),
    targetFreeBytes: num('MUSE_DRIVE_CLEANUP_TARGET_FREE_BYTES', DEFAULT_TARGET_FREE_BYTES),
    maxFiles: Math.max(1, Math.min(50, maxFiles)),
    dryRun: String(env.MUSE_DRIVE_CLEANUP_DRY_RUN || '').trim() === '1'
  };
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// Local masters on this VM, keyed by upper-cased task id. A work dir
// counts when it has a finished master (video.mp4, size > 0) and an
// identity file (drive-job.json first, job.json as fallback) carrying
// the task id. Dirs without a master or without an identity are
// invisible to the cleanup — they can never authorise a deletion.
function findLocalMasters(workRoot) {
  const masters = new Map();
  let entries;
  try {
    entries = fs.readdirSync(workRoot, { withFileTypes: true });
  } catch {
    return masters;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(workRoot, entry.name);
    let masterBytes = 0;
    try {
      const stat = fs.statSync(path.join(dir, 'video.mp4'));
      if (!stat.isFile() || !(stat.size > 0)) continue;
      masterBytes = stat.size;
    } catch {
      continue;
    }
    const identity = readJsonFile(path.join(dir, 'drive-job.json'))
      || readJsonFile(path.join(dir, 'job.json'));
    const taskId = String(identity?.taskId || '').trim().toUpperCase();
    if (!taskId) continue;
    if (!masters.has(taskId)) {
      masters.set(taskId, { jobId: entry.name, dir, masterBytes });
    }
  }
  return masters;
}

// Pure planning: which published Drive files may be deleted. The
// caller supplies the already-classified rows and the Videos-folder
// index from inspectChannelDriveState, so no Drive or sheet read
// happens here. Returns candidates oldest-published first.
function planPublishedCleanup({ classifiedRows = [], mp4ByTaskId = new Map(), localMasters = new Map() } = {}) {
  const candidates = [];
  for (const entry of classifiedRows) {
    const row = entry?.row || {};
    if (entry?.classification?.category !== 'PUBLISHED') continue;
    const taskId = String(row.taskId || '').trim().toUpperCase();
    if (!taskId) continue;
    const driveFile = mp4ByTaskId.get(taskId);
    if (!driveFile || driveFile.trashed) continue;
    const local = localMasters.get(taskId);
    // Hard gate: no local master, no deletion. The Drive copy stays.
    if (!local) continue;
    candidates.push({
      taskId,
      title: String(row.title || '').trim(),
      youtubeUrl: String(row.youtubeUrl || '').trim(),
      driveFileId: String(driveFile.id || ''),
      driveFileName: String(driveFile.name || ''),
      sizeBytes: Number(driveFile.size) || 0,
      modifiedTime: String(driveFile.modifiedTime || ''),
      localJobId: local.jobId,
      localMasterBytes: local.masterBytes
    });
  }
  candidates.sort((a, b) => String(a.modifiedTime).localeCompare(String(b.modifiedTime))
    || String(a.taskId).localeCompare(String(b.taskId)));
  return candidates;
}

// Delete candidates until the Drive has the target free space (or
// the cap / the candidates run out), then empty the trash once —
// the delete alone does not free quota. Never throws for one bad
// file: it logs and moves on. Returns the report the daemon logs.
async function executePublishedCleanup({
  drive,
  candidates = [],
  freeBytes = 0,
  targetFreeBytes = DEFAULT_TARGET_FREE_BYTES,
  maxFiles = DEFAULT_MAX_FILES,
  dryRun = false,
  logger = log
} = {}) {
  const report = {
    ran: true,
    dryRun: Boolean(dryRun),
    deleted: [],
    skipped: [],
    bytesFreed: 0,
    freeBytesBefore: Number(freeBytes) || 0,
    freeBytesAfter: Number(freeBytes) || 0,
    trashEmptied: false
  };
  if (!drive || typeof drive.deleteFile !== 'function') {
    report.ran = false;
    report.reason = 'drive-client-no-delete';
    return report;
  }
  let freed = 0;
  let attempted = 0;
  for (const cand of candidates) {
    if (report.freeBytesBefore + freed >= targetFreeBytes) break;
    if (attempted >= Math.max(1, maxFiles)) break;
    attempted += 1;
    if (dryRun) {
      report.deleted.push({ ...cand, dryRun: true });
      freed += cand.sizeBytes;
      continue;
    }
    try {
      await drive.deleteFile(cand.driveFileId);
      report.deleted.push(cand);
      freed += cand.sizeBytes;
      logger.info(`[DriveCleanup] Deleted published Drive video "${cand.driveFileName}" (${cand.taskId}, ${cand.sizeBytes} bytes, YouTube: ${cand.youtubeUrl || 'published'}) — local master kept in ${cand.localJobId}`);
    } catch (err) {
      report.skipped.push({ ...cand, error: String(err?.message || err) });
      logger.warn(`[DriveCleanup] Could not delete published Drive video "${cand.driveFileName}" (${cand.taskId}): ${err?.message || err} — leaving it in Drive`);
    }
  }
  report.bytesFreed = freed;
  if (report.deleted.length > 0 && !dryRun) {
    if (typeof drive.emptyTrash === 'function') {
      try {
        await drive.emptyTrash();
        report.trashEmptied = true;
        logger.info(`[DriveCleanup] Emptied Drive trash after deleting ${report.deleted.length} published video(s) — ${freed} bytes freed`);
      } catch (err) {
        logger.warn(`[DriveCleanup] Deleted ${report.deleted.length} published video(s) but emptying the trash failed (${err?.message || err}) — the files sit in trash and the space is NOT freed yet; the next pass retries the trash empty`);
      }
    } else {
      logger.warn('[DriveCleanup] Drive client has no emptyTrash — deleted files sit in trash and the space is NOT freed yet');
    }
  }
  try {
    const quota = await drive.getDriveQuota();
    if (quota && Number.isFinite(Number(quota.freeBytes))) {
      report.freeBytesAfter = Number(quota.freeBytes);
    } else {
      report.freeBytesAfter = report.freeBytesBefore + freed;
    }
  } catch {
    report.freeBytesAfter = report.freeBytesBefore + freed;
  }
  return report;
}

module.exports = {
  GIB,
  DEFAULT_FREE_THRESHOLD_BYTES,
  DEFAULT_TARGET_FREE_BYTES,
  DEFAULT_MAX_FILES,
  cleanupConfigFromEnv,
  findLocalMasters,
  planPublishedCleanup,
  executePublishedCleanup
};
