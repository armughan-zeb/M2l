'use strict';

/**
 * Executable Google Drive folder & Spreadsheet queue runner (`M2l`).
 *
 * Works both standalone (even when the laptop / CMS is offline) and with CMS
 * Drive credentials. Strictly enforces per-channel folder isolation and zero
 * duplicate renders by inspecting both `Titles & Production Queue` AND `Videos/`.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('./config');
const log = require('./log');
const autocontinue = require('./autocontinue');
const { pruneDeliveredJob } = require('./pruneDelivered');
const driveClient = require('./driveClient');
const driveClaimLock = require('./driveClaimLock');
const driveCleanup = require('./driveCleanup');
const driveReceipt = require('./driveReceipt');
const { driveFileName } = require('./driveNaming');
const { isTransientCmsError } = require('./cmsRetry');
const { isInferenceClassError } = require('./failureClass');
const { runMemoryJanitor } = require('./memoryJanitor');
const scriptAdapter = require('../adapters/script');
const videoAdapter = require('../adapters/video');
const documentaryAdapter = require('../adapters/documentary');
const ffmpeg = require('./ffmpeg');
const { validateMasterManifest } = require('./masterManifestGuard');
const { resolveVideoStyle, ENGINES, normalizeStyleValue, resolveExplainerStyleId } = require('./videoStyle');
const { cleanupAllStagesForJob } = require('./stageCleanup');

// ---------------------------------------------------------------------------
// Durable Drive progress outbox (Dec 3, 2026 — CMS reconnect fix).
//
// Drive-queue jobs (drv_*) have NO CMS job record: POST /jobs/drv_*/progress
// and /jobs/drv_*/sync both return 404 "Muse job not found" (proven live
// Dec 3, 2026 — the CMS only ever sees these jobs through the heartbeat).
// Before this fix executeDriveJob reported progress ONLY to the sheet row
// and the latest-only local checkpoint, so a VM reboot or a CMS outage
// silently dropped every stage in between, and the daemon's reconnect
// machinery (flushProgressOutbox / syncSavedProgress) had nothing to
// replay for these jobs.
//
// Every progress report is now ALSO appended here, beside the job, in
// the same file and event shape lib/jobRunner.js uses
// (progress-outbox.json: { jobId, updatedAt, events[] }). The file IS
// the queue — there is no in-memory copy for a restart to lose — and
// the daemon's heartbeat drains it in order as log lines (the one CMS
// channel that accepts drv_ jobs) and acknowledges what landed, so a
// restart or outage replays the trail instead of dropping it. Capped
// like the CMS-job outbox; dropping the oldest beyond the cap is
// logged, never silent.
// ---------------------------------------------------------------------------
const DRIVE_PROGRESS_OUTBOX_MAX_EVENTS = 500;

function driveOutboxFile(workDir) {
  return path.join(workDir, 'progress-outbox.json');
}

function readDriveProgressOutbox(workDir) {
  try {
    const saved = JSON.parse(fs.readFileSync(driveOutboxFile(workDir), 'utf8'));
    if (!saved || !Array.isArray(saved.events)) return [];
    return saved.events.filter(event => event && typeof event.stage === 'string');
  } catch {
    return [];
  }
}

function appendDriveProgressEvent(workDir, jobId, event) {
  try {
    const events = readDriveProgressOutbox(workDir);
    const entry = {
      eventId: event.eventId || crypto.randomUUID(),
      stage: event.stage,
      progress: event.progress,
      detail: String(event.detail || '').slice(0, 600),
      advancing: event.advancing !== false,
      reportedAt: event.reportedAt || new Date().toISOString(),
      attempt: Number(event.attempt) || 1
    };
    events.push(entry);
    if (events.length > DRIVE_PROGRESS_OUTBOX_MAX_EVENTS) {
      const dropped = events.length - DRIVE_PROGRESS_OUTBOX_MAX_EVENTS;
      events.splice(0, dropped);
      log.warn(`Drive progress outbox for ${jobId} capped at ${DRIVE_PROGRESS_OUTBOX_MAX_EVENTS} events; dropped the ${dropped} oldest (latest state is still in progress-checkpoint.json)`);
    }
    fs.writeFileSync(driveOutboxFile(workDir), JSON.stringify({ jobId, updatedAt: new Date().toISOString(), events }) + '\n', 'utf8');
    return entry;
  } catch (error) {
    log.warn(`Could not queue Drive progress for ${jobId} (non-fatal): ${error.message}`);
    return null;
  }
}

function parseDriveProgressText(text) {
  const m = String(text || '').match(/^(\d{1,3})%\s*(?:·|-|—)?\s*(.*)$/);
  return {
    pct: m ? Math.max(0, Math.min(100, Number(m[1]) || 0)) : 0,
    detail: (m ? m[2] : String(text || '')).trim().slice(0, 240)
  };
}

/** Per-channel scan failure reason: timeout vs 403 vs other — never a silent drop. */
function scanFailureReason(error) {
  if (!error) return 'unknown';
  if (error.code === 'DRIVE_FETCH_TIMEOUT' || /timed out|timeout/i.test(String(error.message || ''))) return 'timeout';
  if (error.status === 403 || /\(403\)|permission|forbidden/i.test(String(error.message || ''))) return '403';
  if (error.status) return `http_${error.status}`;
  return 'other';
}

/** Retry a sheet/drive read with backoff; a network blip must not abort a queue pass. */
async function withQueueRetry(fn, { maxAttempts = 3 } = {}) {
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (error.driveRetriesExhausted || attempt === maxAttempts - 1 || !driveClient.isTransientDriveError(error)) throw error;
      await new Promise(r => setTimeout(r, driveClient.driveRetryDelayMs(attempt)));
    }
  }
  throw lastError;
}

// ---------------------------------------------------------------------------
// Durable Drive-claim marker + own-lease resume (Nov 30, 2026 — TC010).
//
// TC010 was claimed at 03:35:50 UTC and the daemon restarted 21s later:
// the claim lived only in the old daemon's memory (no active-job.json,
// empty work dir), so the new daemon never resumed it and moved to
// TC018 instead. The sheet row alone is NOT enough — classifySheetRow
// cannot tell our own live lease from another worker's, so the new
// daemon skipped TC010 as SKIP_RUNNING until its 45-min lease expired.
//
// The claim is therefore persisted twice, BEFORE any script/media work:
//   1. the sheet row (claimNextSheetRow — already durable), and
//   2. the shared work/active-job.json marker, so the daemon startup
//      and poll-loop resume guard (config.readActiveJob) sees it.
// A fresh daemon resumes its own lease from either copy: the marker
// (resumeDriveClaim in lib/jobRunner.js) or a scan of the sheet rows
// below (ownLeaseEntry). Both verify ownership before touching the job.
// ---------------------------------------------------------------------------

function driveClaimDigest(job) {
  return crypto.createHash('sha256').update(JSON.stringify(job)).digest('hex');
}

function extractClaimNonce(row) {
  const m = String(row?.progress || '').match(/#([0-9a-f]{6})\b/);
  return m ? m[1] : '';
}

function writeDriveClaimMarker(job, { spreadsheetId, channelFolderId, videosFolderId, row, workerName, nonce, attempts }) {
  config.writeActiveJob({
    jobId: job.jobId,
    payload: job,
    attempt: Number(attempts) || 1,
    digest: driveClaimDigest(job),
    startedAt: new Date().toISOString(),
    executorPid: process.pid,
    driveClaim: {
      spreadsheetId: spreadsheetId || '',
      channelFolderId: channelFolderId || '',
      videosFolderId: videosFolderId || '',
      rowNumber: row?.rowNumber || 0,
      taskId: row?.taskId || '',
      claimTime: row?.claimTime || '',
      leaseExpiry: row?.leaseExpiry || '',
      nonce: nonce || '',
      worker: String(workerName || '').trim()
    }
  });
}

function clearDriveClaimMarker(jobId) {
  const active = config.readActiveJob();
  if (active && active.jobId === jobId) config.clearActiveJob();
}

// ---------------------------------------------------------------------------
// Resume across re-claim (Dec 7, 2026).
//
// When a Drive job's sheet claim is released (reboot, daemon restart,
// lease expiry) and the SAME title is re-claimed, the sheet row usually
// comes back under a NEW row number — the CMS re-queues the title — so
// buildOfflineDriveJob mints a NEW job id (drv_<task>_<new row>) and a
// NEW work dir, and media / shots plan / voiceover / finished render
// chunks are redone from scratch (VE026_15 -> _26 -> _29; VE029_32).
// The previous attempt's work dir is still on disk with verified
// checkpoints, so the fresh claim adopts them into the new work dir
// BEFORE executeDriveJob runs. The existing checkpoint-resume machinery
// then honors them: script.txt is reused by the script adapter, the
// documentary adapter reuses voiceover / shots-plan / media-checkpoint /
// composition / render-chunks when the input digest matches, and the
// render prunes finished chunks against the current sections.
//
// Identity is verified before anything is copied — a checkpoint must
// only ever resume the SAME title+task:
//   tier 1 — drive-job.json (written by executeDriveJob since this
//     build): taskId AND title must match, channel too when known.
//   tier 2 — legacy dir with a documentary-input.json marker: the
//     digest recomputed from this job's title + the candidate's saved
//     narration must equal the marker's digest (proves same title,
//     narration, voice, aspect and length).
//   tier 3 — legacy script-only dir (died before the render started,
//     so no marker exists): the dir name already encodes the taskId
//     row key, so only the script + progress files are adopted —
//     never media, which cannot be verified without a digest.
// A candidate that fails verification is skipped, never partially
// adopted. The copy never overwrites a file already in the new dir
// (in-place state wins) and never follows symlinks (the project dir
// holds a node_modules symlink the new render recreates itself).
// Deliberately NOT copied: drive-job.json (the new attempt stamps its
// own), video.mp4 (the render reproduces it from the adopted chunks),
// drive-upload-session.json (bound to the old attempt's upload),
// lease-lost.json (a tombstone, not progress), progress-outbox.json
// (the old jobId's queued events) and job.json. Adoption runs only
// AFTER the strict claim succeeds, so a rival-held lease never reaches
// it — and the source dir is never modified, so a failed new attempt
// leaves the old checkpoints for the next re-claim.
// ---------------------------------------------------------------------------

const PRIOR_ATTEMPT_COPY_EXCLUDE = new Set([
  'drive-job.json',
  'video.mp4',
  'drive-upload-session.json',
  'lease-lost.json',
  'progress-outbox.json',
  'job.json',
]);

// Files a script-only (tier 3) adoption may carry: the narration and
// the progress report, nothing the render could mistake for media.
const SCRIPT_ONLY_ADOPT = new Set(['script.txt', 'script-meta.json', 'progress.json', 'progress-checkpoint.json']);

// The slug buildOfflineDriveJob derives from the task id (or the title
// when the task id is empty) — the identity the work-dir name encodes.
function driveJobSlug(job) {
  return String(job?.taskId || job?.title || 'task').toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 24);
}

function sameDriveTitle(a, b) {
  const x = String(a || '').trim().toLowerCase();
  const y = String(b || '').trim().toLowerCase();
  return Boolean(x) && x === y;
}

function readTextFile(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function readPriorAttemptIdentity(candidateDir) {
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(candidateDir, 'drive-job.json'), 'utf8'));
    if (saved && typeof saved === 'object') {
      return {
        taskId: String(saved.taskId || ''),
        title: String(saved.title || ''),
        channelFolderId: String(saved.channelFolderId || '')
      };
    }
  } catch { /* no identity file — legacy dir */ }
  return null;
}

// Verified media shots in a candidate dir, by the same rule the
// documentary adapter reuses them: the checkpoint entry's asset file
// exists on disk and is at least 1 KB.
function countVerifiedMediaShots(candidateDir) {
  try {
    const ckpt = JSON.parse(fs.readFileSync(path.join(candidateDir, 'documentary-project', 'media-checkpoint.json'), 'utf8'));
    const shots = (ckpt && typeof ckpt.shots === 'object' && ckpt.shots) || {};
    let n = 0;
    for (const entry of Object.values(shots)) {
      const assetPath = entry && typeof entry.assetPath === 'string' ? entry.assetPath : '';
      if (!assetPath) continue;
      try {
        const full = path.join(candidateDir, 'documentary-project', 'public', assetPath);
        if (fs.statSync(full).isFile() && fs.statSync(full).size >= 1024) n += 1;
      } catch { /* a missing asset is not verified */ }
    }
    return n;
  } catch { return 0; }
}

// Verify a prior attempt's dir belongs to this job. Returns { tier }
// or null (never adopt).
function verifyPriorAttempt(job, candidateDir) {
  const identity = readPriorAttemptIdentity(candidateDir);
  if (identity) {
    if (!identity.taskId && !identity.title) return null;
    if (identity.taskId && job.taskId && identity.taskId !== String(job.taskId)) return null;
    if (identity.title && !sameDriveTitle(identity.title, job.title)) return null;
    const channelId = String(job?.drive?.channelFolderId || '');
    if (identity.channelFolderId && channelId && identity.channelFolderId !== channelId) return null;
    return { tier: 'identity' };
  }
  const narration = readTextFile(path.join(candidateDir, 'script.txt')).trim();
  if (!narration) return null;
  const markerText = readTextFile(path.join(candidateDir, 'documentary-project', 'documentary-input.json'));
  if (markerText) {
    let marker = null;
    try { marker = JSON.parse(markerText); } catch { /* a malformed marker proves nothing */ }
    if (marker && typeof marker.digest === 'string') {
      if (marker.digest === documentaryAdapter.documentaryInputDigest(job, narration)) return { tier: 'digest' };
      return null;
    }
  }
  return { tier: 'script-only' };
}

// Copy a tree without overwriting anything already in the target and
// without following symlinks. Top-level names in `topAllow` (when set)
// are the only ones carried; PRIOR_ATTEMPT_COPY_EXCLUDE always applies.
function copyPriorAttemptFiles(sourceDir, targetDir, { topAllow = null } = {}) {
  let files = 0;
  let entries;
  try {
    entries = fs.readdirSync(sourceDir, { withFileTypes: true });
  } catch { return 0; }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const name = entry.name;
    if (PRIOR_ATTEMPT_COPY_EXCLUDE.has(name)) continue;
    if (topAllow && !topAllow.has(name)) continue;
    const src = path.join(sourceDir, name);
    const dst = path.join(targetDir, name);
    if (entry.isDirectory()) {
      try { fs.mkdirSync(dst, { recursive: true }); } catch { continue; }
      files += copyPriorAttemptFiles(src, dst, {});
    } else if (entry.isFile()) {
      if (fs.existsSync(dst)) continue; // in-place state wins, never clobber
      try {
        fs.copyFileSync(src, dst);
        files += 1;
      } catch { /* one unreadable file must not block the rest */ }
    }
  }
  return files;
}

function findPriorAttemptDirs(job, workDir) {
  const prefix = `drv_${driveJobSlug(job)}_`;
  let names = [];
  try {
    names = fs.readdirSync(config.WORK_ROOT, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => e.name);
  } catch { return []; }
  return names
    .filter(name => name.startsWith(prefix) && /^drv_[a-z0-9_]+_\d+$/.test(name))
    .map(name => path.join(config.WORK_ROOT, name))
    .filter(dir => path.resolve(dir) !== path.resolve(workDir));
}

// Adopt the best verified prior attempt's checkpoints into a fresh
// work dir. Returns { priorJobId, tier, mediaShots, copiedFiles } or
// null when there is nothing (verifiable) to adopt. Best-effort: any
// failure returns null and the job starts fresh — adoption must never
// block a claim.
function adoptPriorAttemptCheckpoints(job, workDir) {
  try {
    const targetDir = path.resolve(workDir);
    // The new dir already holding this job's own checkpoints (the same
    // row re-claimed under the same job id) needs no adoption — the
    // in-place resume owns it.
    if (fs.existsSync(path.join(targetDir, 'script.txt'))
      || fs.existsSync(path.join(targetDir, 'documentary-project', 'media-checkpoint.json'))) {
      return null;
    }
    const activeJobId = config.readActiveJob()?.jobId || '';
    const candidates = [];
    for (const dir of findPriorAttemptDirs(job, targetDir)) {
      // Never adopt from the dir a live marker points at — its files
      // are being written by a running attempt right now.
      if (activeJobId && path.basename(dir) === activeJobId) continue;
      const verified = verifyPriorAttempt(job, dir);
      if (!verified) continue;
      let ckptMtime = 0;
      try { ckptMtime = fs.statSync(path.join(dir, 'documentary-project', 'media-checkpoint.json')).mtimeMs; } catch { /* no checkpoint */ }
      let dirMtime = 0;
      try { dirMtime = fs.statSync(dir).mtimeMs; } catch { /* gone */ }
      candidates.push({
        dir,
        priorJobId: path.basename(dir),
        tier: verified.tier,
        mediaShots: countVerifiedMediaShots(dir),
        ckptMtime,
        dirMtime
      });
    }
    if (!candidates.length) return null;
    // Most verified media first; newest checkpoint breaks ties, so a
    // later attempt that already adopted (and extended) an earlier one
    // wins over the earlier one.
    candidates.sort((a, b) => (b.mediaShots - a.mediaShots) || (b.ckptMtime - a.ckptMtime) || (b.dirMtime - a.dirMtime));
    const best = candidates[0];
    const hasScript = fs.existsSync(path.join(best.dir, 'script.txt'));
    if (!hasScript && best.mediaShots === 0) return null;
    const topAllow = best.tier === 'script-only' ? SCRIPT_ONLY_ADOPT : null;
    const copiedFiles = copyPriorAttemptFiles(best.dir, targetDir, { topAllow });
    if (copiedFiles === 0) return null;
    // Autocontinue (Dec 8, 2026): the source attempt is superseded by
    // this new one. Mark it so the stuck/orphan scans stop re-finding
    // a title that already has a newer attempt — the new dir carries
    // the adopted checkpoints, so the title stays visible exactly
    // once, through the new dir. If the new attempt is itself
    // lease-lost, its own dir is the stuck one.
    try {
      fs.writeFileSync(path.join(best.dir, 'superseded-by.json'), JSON.stringify({
        by: job.jobId, at: new Date().toISOString(), taskId: job.taskId, title: job.title
      }, null, 2) + '\n', 'utf8');
    } catch { /* best-effort marker */ }
    return {
      priorJobId: best.priorJobId,
      tier: best.tier,
      mediaShots: best.mediaShots,
      copiedFiles
    };
  } catch (error) {
    log.warn(`[DriveQueue] Prior-attempt adoption for ${job?.jobId || '?'} failed (${error.message}); starting fresh`);
    return null;
  }
}

// An IN_PROGRESS row this worker claimed with a lease that is still
// valid is our own unfinished job from a previous (dead) process —
// never another worker's, because distinct agent names per worker are
// the primary claim protection and the lease is only 45 minutes.
function ownLeaseEntry(classifiedRows, workerName, nowMs = Date.now()) {
  const owner = String(workerName || '').trim();
  if (!owner) return null;
  return classifiedRows.find(e => {
    const row = e.row;
    if (e.classification.category !== 'IN_PROGRESS' || /^CLAIMING-/i.test(row.status)) return false;
    if (String(row.worker || '').trim() !== owner) return false;
    const leaseMs = Date.parse(row.leaseExpiry || '');
    return Number.isFinite(leaseMs) && leaseMs > nowMs;
  }) || null;
}

async function inspectChannelDriveState(drive, { rootFolderId = '', channelName = '', channelFolderId = '', videosFolderId = '', titlesSheetId = '', videoMode = 'long', repairSheet = true } = {}) {
  const mode = String(videoMode || '').trim().toLowerCase() === 'shorts' ? 'shorts' : 'long';
  const expectedSheetName = mode === 'shorts' ? driveClient.SHORTS_TITLES_SHEET_NAME : driveClient.TITLES_SHEET_NAME;
  const target = await driveClient.resolveChannelTarget(drive, {
    rootFolderId,
    channelName,
    channelFolderId,
    videosFolderId,
    titlesSheetId,
    videoMode: mode,
    createMissingFolder: false
  });
  if (!target.sheetFile?.id) {
    throw new Error(`Channel "${target.channelFolder.name}" is missing its "${expectedSheetName}" spreadsheet.`);
  }
  const videoRequest = drive.listFiles({
    q: `'${String(target.videosFolder.id).replace(/'/g, "\\'")}' in parents and trashed = false`,
    fields: 'nextPageToken,files(id,name,mimeType,parents,size,sha256Checksum,modifiedTime,webViewLink,appProperties)'
  });
  let legacyListingOk = true;
  const legacyRequest = target.legacyVideosFolder?.id
    ? drive.listFiles({
        q: `'${String(target.legacyVideosFolder.id).replace(/'/g, "\\'")}' in parents and trashed = false`,
        fields: 'nextPageToken,files(id,name,mimeType,parents,size,sha256Checksum,modifiedTime,webViewLink,appProperties)'
      }).catch(err => {
        legacyListingOk = false;
        log.warn(`[DriveScan] Legacy Videos folder listing failed (${err?.message || err}) — refusing to treat any COMPLETED row as missing`);
        return [];
      })
    : Promise.resolve([]);
  const [videoFiles, legacyFiles, sheetRead] = await Promise.all([
    videoRequest, legacyRequest, drive.readSpreadsheetValues({ spreadsheetId: target.sheetFile.id })
  ]);
  // Legacy 'Videos' masters count as completed (read-only fallback);
  // a copy in the mode folder wins over the legacy one.
  const mp4ByTaskId = driveClient.indexVideosMp4([...legacyFiles, ...videoFiles]);
  const parsed = driveClient.parseSheetRows(sheetRead.values);

  let repaired = 0;
  const counts = { total: 0, PENDING: 0, UNCOMPLETED: 0, IN_PROGRESS: 0, COMPLETED: 0, PUBLISHED: 0, ARCHIVED: 0 };
  const classifiedRows = parsed.rows.map(row => {
    const before = { ...row };
    const cls = driveClient.classifySheetRow(row, mp4ByTaskId);
    counts.total += 1;
    counts[cls.category] = (counts[cls.category] || 0) + 1;
    if (cls.needsRepair) {
      repaired += 1;
      row.category = cls.category;
      row.museAction = cls.museAction;
      if (cls.category === 'COMPLETED' && cls.videoFile) {
        row.status = 'COMPLETED';
        row.videoLink = cls.videoFile.webViewLink || `https://drive.google.com/file/d/${cls.videoFile.id}/view`;
        row.leaseExpiry = '';
        row.error = '';
        row.progress = row.progress || 'Saved in Drive';
      } else if (cls.category === 'UNCOMPLETED' && legacyListingOk) {
        row.status = 'UNCOMPLETED';
        row.leaseExpiry = '';
        if (cls.expiredLease) {
          row.error = row.error || 'Previous worker lease expired';
        }
      }
    } else {
      row.category = cls.category;
      row.museAction = cls.museAction;
    }
    return { row, classification: cls, before };
  });

  if (repairSheet && repaired > 0) {
    // Repair only the rows that changed (row-range update when the
    // drive client supports it) — a whole-sheet rewrite here could
    // clobber a concurrent worker's claim on another row.
    for (const entry of classifiedRows) {
      if (!entry.classification.needsRepair || (repairSheet === 'receipts' && !entry.classification.videoFile)) continue;
      const { taskId, title, rowNumber, status, category, museAction, videoLink, leaseExpiry, error, progress } = entry.row;
      await driveClient.updateSheetRowState(drive, {
        spreadsheetId: target.sheetFile.id, taskId, title, rowNumber, expectedRow: entry.before,
        patch: { status, category, museAction, videoLink, leaseExpiry, error, progress }
      });
    }
  }

  return {
    target,
    mp4ByTaskId,
    rows: parsed.rows,
    classifiedRows,
    counts,
    repairedCount: repaired
  };
}

async function listRootChannels(drive, rootFolderId) {
  if (!rootFolderId) throw new Error('Google Drive root folder ID is required');
  const folders = await drive.findByQuery({
    parentId: rootFolderId,
    mimeType: driveClient.FOLDER_MIME
  });
  return folders.filter(f => !f.trashed && Array.isArray(f.parents) && f.parents.includes(rootFolderId));
}

function resolveChannelDefaults({ target, channelName = '', channelDefaults = [] } = {}) {
  const list = Array.isArray(channelDefaults) && channelDefaults.length
    ? channelDefaults
    : (driveClient.loadSavedDriveConfig()?.channelDefaults || []);
  if (!Array.isArray(list) || !list.length) return null;
  const folderId = String(target?.channelFolder?.id || '').trim();
  const sheetId = String(target?.sheetFile?.id || '').trim();
  const nameLower = String(channelName || target?.channelFolder?.name || '').trim().toLowerCase();
  return list.find(entry => entry && (
    (folderId && entry.driveFolderId === folderId) ||
    (sheetId && (entry.titlesSheetId === sheetId || entry.shortsTitlesSheetId === sheetId)) ||
    (nameLower && String(entry.channelName || '').trim().toLowerCase() === nameLower)
  )) || null;
}

function buildOfflineDriveJob({ target, row, channelName, engine = '', explainerStyleId = '', videoMode = '', durationMinutes = 0, voice = '', rootFolderId = '', channelDefaults = [] }) {
  const matched = resolveChannelDefaults({ target, channelName, channelDefaults });
  const rawEngine = String(engine || row.productionEngine || matched?.productionEngine || 'vidzeo').trim().toLowerCase();
  const canonicalEngine = normalizeStyleValue(rawEngine);
  if (!canonicalEngine) {
    throw new Error(`Unsupported production engine "${rawEngine}" for Drive job ${row.taskId || row.title || '(unknown)'}; refusing silent fallback to documentary.`);
  }
  const adaptive = canonicalEngine === ENGINES.ADAPTIVE;
  const explainer = canonicalEngine === ENGINES.EXPLAINER;
  const normalizedEngine = canonicalEngine === ENGINES.DOCUMENTARY ? 'vidzeo' : canonicalEngine;
  const styleCandidate = [
    /^explainer[:\/]/i.test(String(engine || '').trim()) ? engine : '',
    /^explainer[:\/]/i.test(String(row.productionEngine || '').trim()) ? row.productionEngine : '',
    /^explainer[:\/]/i.test(String(matched?.productionEngine || '').trim()) ? matched.productionEngine : '',
  ].find(Boolean) || '';
  const explicitExplainerStyleId = explainer
    ? resolveExplainerStyleId({
        explainerStyleId: explainerStyleId || row.explainerStyleId || matched?.explainerStyleId || '',
        explainerOptions: row.explainerOptions || matched?.explainerOptions || undefined,
      }, styleCandidate)
    : null;
  const resolvedVideoStyle = explainer
    ? (explicitExplainerStyleId ? `explainer:${explicitExplainerStyleId}` : ENGINES.EXPLAINER)
    : adaptive
      ? ENGINES.ADAPTIVE
      : canonicalEngine === ENGINES.SAAS_PRESENTER
        ? 'saas-presenter'
        : canonicalEngine === ENGINES.STICKMAN
          ? '2d_stickman'
          : 'documentary';
  const resolvedVideoMode = String(videoMode || target?.videoMode || '').trim().toLowerCase() === 'shorts' ? 'shorts' : 'long';
  const isShort = resolvedVideoMode === 'shorts';
  const dims = isShort
    ? { orientation: 'shorts', aspect: '9:16', width: 1080, height: 1920 }
    : { orientation: 'long', aspect: '16:9', width: 1920, height: 1080 };
  const effectiveDuration = isShort
    ? Math.max(adaptive ? 0.5 : 1, Math.min(3, Number(durationMinutes) || Number(row.durationMinutes) || Number(matched?.shortsAvgVideoLength) || 1))
    : Math.max(1, Number(durationMinutes) || Number(row.durationMinutes) || Number(matched?.avgVideoLength) || 8);
  const effectiveVoice = adaptive ? (voice || row.voice || matched?.voice || require('./videoStyle').ADAPTIVE_VOICE) : normalizedEngine === 'saas-presenter'
    ? [voice, row.voice, matched?.voice].map(v => String(v || '').trim()).find(v => v && v !== 'presenter-clips') || 'en-US-ChristopherNeural'
    : String(voice || row.voice || matched?.voice || '').trim();
  const explainerOptions = explainer ? {
    engine: ENGINES.EXPLAINER,
    ...(explicitExplainerStyleId ? { styleId: explicitExplainerStyleId } : {}),
    durationSeconds: Math.round(effectiveDuration * 60),
    mode: resolvedVideoMode,
    orientation: dims.orientation,
    aspect: dims.aspect,
    width: dims.width,
    height: dims.height,
    fps: 24,
  } : null;
  const taskId = String(row.taskId || '').trim();
  const safeId = `drv_${(taskId || row.title || 'task').toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 24)}_${row.rowNumber || 0}`;
  // Drive filename carries the TITLE: "<Title> - <TaskID>.mp4" (Nov 30,
  // 2026 — QUEUE + RESILIENCE). The sheet title is the source of truth;
  // a missing title falls back to the legacy "<TaskID>_video.mp4" form.
  const namedFile = driveFileName(row.title, taskId);
  const targetFileName = namedFile === 'video.mp4' ? `${safeId}_video.mp4` : namedFile;
  return {
    jobId: safeId,
    runId: safeId,
    taskId,
    title: row.title,
    description: row.description || '',
    saveToDrive: true,
    uploadLater: true,
    deliveryDestination: 'google_drive',
    productionEngine: normalizedEngine,
    videoStyle: resolvedVideoStyle,
    ...(explainer && explicitExplainerStyleId ? { explainerStyleId: explicitExplainerStyleId } : {}),
    ...(explainerOptions ? { explainerOptions } : {}),
    videoMode: resolvedVideoMode,
    mode: resolvedVideoMode,
    orientation: dims.orientation,
    format: resolvedVideoMode,
    aspect: dims.aspect,
    aspectRatio: dims.aspect,
    width: dims.width,
    height: dims.height,
    isShort,
    targetDurationMinutes: effectiveDuration,
    voice: effectiveVoice,
    ...(adaptive ? {adaptiveOptions:{...dims, engine:normalizedEngine, mode:resolvedVideoMode, voice:effectiveVoice, ttsEngine:'muse', fps:24}} : {}),
    ...(normalizedEngine === 'saas-presenter' ? {
      saasOptions: {
        presenter: true,
        voice: effectiveVoice,
        presenterMode: 'animated',
        mode: resolvedVideoMode,
        orientation: dims.orientation,
        aspect: dims.aspect,
        width: dims.width,
        height: dims.height
      }
    } : {}),
    drive: {
      saveToDrive: true,
      destination: 'google_drive',
      videoMode: resolvedVideoMode,
      isShort,
      rootFolderId,
      channelId: matched?.channelId || '',
      channelName: channelName || target.channelFolder.name,
      channelFolderId: target.channelFolder.id,
      channelFolderUrl: target.channelFolder.webViewLink || `https://drive.google.com/drive/folders/${target.channelFolder.id}`,
      videosFolderId: target.videosFolder.id,
      videosFolderName: target.videosFolderName || (isShort ? driveClient.SHORTS_VIDEOS_FOLDER_NAME : driveClient.VIDEOS_FOLDER_NAME),
      videosFolderUrl: target.videosFolder.webViewLink || `https://drive.google.com/drive/folders/${target.videosFolder.id}`,
      titlesSheetId: target.sheetFile.id,
      titlesSheetName: target.sheetName || (isShort ? driveClient.SHORTS_TITLES_SHEET_NAME : driveClient.TITLES_SHEET_NAME),
      titlesSheetUrl: target.sheetFile.webViewLink || `https://docs.google.com/spreadsheets/d/${target.sheetFile.id}/edit`,
      targetFileName,
      taskId,
      strictFolderIsolation: true
    },
    channel: {
      id: matched?.channelId || '',
      name: channelName || target.channelFolder.name,
      productionEngine: normalizedEngine,
      ...(explainerOptions ? { explainerOptions } : {}),
      avgVideoLength: effectiveDuration,
      videoOptions: {
        voice: effectiveVoice,
        style: resolvedVideoStyle,
        ...(explainer && explicitExplainerStyleId ? { explainerStyleId: explicitExplainerStyleId } : {}),
        videoMode: resolvedVideoMode,
        mode: resolvedVideoMode,
        orientation: dims.orientation,
        aspect: dims.aspect,
        width: dims.width,
        height: dims.height
      },
      scriptSettings: { duration: `${effectiveDuration}min`, targetMinutes: effectiveDuration }
    },
    requirements: {
      thumbnail: { status: isShort ? 'skipped_for_shorts' : 'deferred_to_upload' }
    }
  };
}

// The shared sheet contains hints only. With a catalog, resolve every
// pointer against the cached CMS catalog — never use an arbitrary
// sheet or folder from a cell. Without a catalog (Dec 19, 2026 —
// CMS-offline ladder), the pointers themselves are used, but only
// after shape validation here and Drive parentage validation in
// validateDiscoveredScans below, and the claim path still re-inspects
// the channel (folder under root, sheet parent, MP4s, lease) before
// any work starts.
const SHARED_QUEUE_HEADERS = ['Task ID','Channel ID','Channel','Mode','Channel Sheet ID','Title','Production Engine','Queue Item','Folder ID'];

function sharedDiscovery(values, catalog, excludeTaskIds, workerName) {
  if (!Array.isArray(values) || SHARED_QUEUE_HEADERS.some((name,i)=>values[0]?.[i]!==name)) throw new Error('Unexpected shared queue columns');
  const known = new Map(catalog.map(c=>[c.channelId,c]));
  const bySheet = new Map();
  for (const row of values.slice(1)) {
    const id = String(row[0] || '').trim().toUpperCase();
    if (!id || excludeTaskIds.includes(id)) continue;
    const c = known.get(row[1]);
    const mode = row[3];
    const sheetId = mode==='long' ? c?.titlesSheetId : mode==='shorts' ? c?.shortsTitlesSheetId : '';
    if (!c || !sheetId || row[4]!==sheetId || row[8]!==c.driveFolderId) continue;
    if (!bySheet.has(sheetId)) bySheet.set(sheetId,{sheetId,scanMode:mode,
      folder:{id:c.driveFolderId,name:c.channelName},jobs:new Set()});
    bySheet.get(sheetId).jobs.add(id);
  }
  const list=[...bySheet.values()];
  // Spread simultaneous polls over different sheets and rows.
  const rotate = rows => {
    if (rows.length>1) {
      const start = require('node:crypto').createHash('sha256').update(workerName).digest().readUInt32BE(0)%rows.length;
      rows.push(...rows.splice(0,start));
    }
  };
  rotate(list);
  for (const entry of list) {
    const ids=[...entry.jobs];
    rotate(ids);
    entry.jobs=new Set(ids);
  }
  return list;
}

/**
 * Catalog-absent shared-queue discovery: build one scan per distinct
 * sheet from the shared rows' own pointers. A row contributes only
 * when mode is long/shorts, both pointers extract to well-formed
 * Drive ids, and a channel name is present. Scans are NOT restricted
 * to the shared rows' task ids — the whole sheet is read, so a stale
 * shared index cannot hide QUEUED work in a channel it points at.
 * Parentage is verified against Drive before scanning.
 */
function sharedDiscoveryWithoutCatalog(values, excludeTaskIds = []) {
  if (!Array.isArray(values) || SHARED_QUEUE_HEADERS.some((name,i)=>values[0]?.[i]!==name)) throw new Error('Unexpected shared queue columns');
  const bySheet = new Map();
  for (const row of values.slice(1)) {
    const taskId = String(row[0] || '').trim().toUpperCase();
    if (!taskId || excludeTaskIds.includes(taskId)) continue;
    const channelName = String(row[2] || '').trim().slice(0, 120);
    const scanMode = String(row[3] || '').trim().toLowerCase();
    const sheetId = driveClient.extractDriveId(String(row[4] || '').trim());
    const folderId = driveClient.extractDriveId(String(row[8] || '').trim());
    if (!channelName || !['long', 'shorts'].includes(scanMode) || !sheetId || !folderId) continue;
    const existing = bySheet.get(sheetId);
    if (existing) {
      // One sheet, one channel: a conflicting pointer for the same
      // sheet is dropped, never merged into an ambiguous scan.
      if (existing.folder.id !== folderId || existing.scanMode !== scanMode) continue;
      existing.sharedTaskIds.add(taskId);
      existing.jobs.add(taskId);
      continue;
    }
    bySheet.set(sheetId, {
      sheetId, scanMode,
      folder: { id: folderId, name: channelName },
      sharedTaskIds: new Set([taskId]),
      jobs: new Set([taskId])
    });
  }
  return [...bySheet.values()];
}

/**
 * Verify scans built from untrusted pointers (shared sheet cells,
 * connector search results) against Drive itself: the sheet must be
 * a live spreadsheet whose parent is the claimed channel folder, its
 * name must match the mode's queue-sheet name, and the folder must
 * be a live folder under the configured root (when a root is known)
 * and inside the live-folder allow-list. The folder's real Drive
 * name replaces any claimed name. Invalid scans are logged and
 * dropped; valid ones proceed to the normal scan/claim safety path.
 */
async function validateDiscoveredScans(drive, scans, { rootFolderId = '', allowed = () => true, source = 'discovery' } = {}) {
  const valid = [];
  for (const scan of scans || []) {
    const expectedName = scan.scanMode === 'shorts' ? driveClient.SHORTS_TITLES_SHEET_NAME : driveClient.TITLES_SHEET_NAME;
    try {
      if (!scan.sheetId || !scan.folder?.id) throw new Error('missing sheet/folder pointer');
      if (!allowed(scan.folder.id)) throw new Error('channel folder is outside the live-folder allow-list');
      if (typeof drive.getFile !== 'function') throw new Error('drive client cannot verify file parentage');
      const sheet = await drive.getFile(scan.sheetId);
      if (!sheet || sheet.trashed || sheet.mimeType !== driveClient.SPREADSHEET_MIME) throw new Error('queue sheet is missing, trashed, or not a spreadsheet');
      if (sheet.name && sheet.name !== expectedName) throw new Error(`sheet name "${sheet.name}" is not "${expectedName}"`);
      if (!Array.isArray(sheet.parents) || !sheet.parents.includes(scan.folder.id)) throw new Error('queue sheet parent is not the claimed channel folder');
      const folder = await drive.getFile(scan.folder.id);
      if (!folder || folder.trashed || folder.mimeType !== driveClient.FOLDER_MIME) throw new Error('channel folder is missing, trashed, or not a folder');
      if (rootFolderId && Array.isArray(folder.parents) && folder.parents.length && !folder.parents.includes(rootFolderId)) {
        throw new Error('channel folder is outside the configured Drive root');
      }
      valid.push({ ...scan, folder: { id: folder.id, name: folder.name || scan.folder.name || folder.id } });
    } catch (error) {
      log.warn(`[DriveDiscovery] ${source}: dropping unverified scan for "${scan.folder?.name || scan.folder?.id || '?'}" (${error.message})`);
    }
  }
  return valid;
}

/** Normalize connector search results (file records or scan objects) into scans. */
function connectorDiscoveryScans(found = []) {
  const bySheet = new Map();
  for (const item of found || []) {
    if (!item || typeof item !== 'object') continue;
    let scan = null;
    if (item.sheetId && item.folder?.id) {
      scan = {
        sheetId: driveClient.extractDriveId(String(item.sheetId)),
        scanMode: String(item.scanMode || 'long').trim().toLowerCase() === 'shorts' ? 'shorts' : 'long',
        folder: { id: driveClient.extractDriveId(String(item.folder.id)), name: String(item.folder.name || '').trim() }
      };
    } else if (item.id && Array.isArray(item.parents) && item.parents.length) {
      const scanMode = item.name === driveClient.SHORTS_TITLES_SHEET_NAME ? 'shorts'
        : item.name === driveClient.TITLES_SHEET_NAME ? 'long' : '';
      if (!scanMode) continue;
      scan = {
        sheetId: driveClient.extractDriveId(String(item.id)),
        scanMode,
        folder: { id: driveClient.extractDriveId(String(item.parents[0])), name: String(item.channelName || '').trim() }
      };
    }
    if (!scan?.sheetId || !scan.folder.id || bySheet.has(scan.sheetId)) continue;
    bySheet.set(scan.sheetId, scan);
  }
  return [...bySheet.values()];
}

/**
 * Default last-rung connector discovery. Injectable in tests via the
 * connectorDiscovery option; in the test runner (or with
 * VIDZEO_DRIVE_CONNECTOR_DISCOVERY=off) it stays off so unit tests
 * never shell the real CLI. Graceful when the connector is absent:
 * the typed error propagates to the ladder, which logs and ends the
 * scan with whatever earlier rungs produced.
 */
async function defaultConnectorDiscovery() {
  if (String(process.env.VIDZEO_DRIVE_CONNECTOR_DISCOVERY || '').trim().toLowerCase() === 'off') return [];
  if (process.env.NODE_TEST_CONTEXT) return [];
  const connector = require('./sheetsConnector').defaultGoogleConnector();
  return connector.listQueueSpreadsheets({
    sheetNames: [driveClient.TITLES_SHEET_NAME, driveClient.SHORTS_TITLES_SHEET_NAME]
  });
}

async function selectNextRootChannelCandidate(drive, rootFolderId, { sharedQueueSheetId = '', strictSharedQueue = false, retryUncompleted = false, queuedOnly = true, workerName = null, onChannelScanned = null, preferTaskIds = [], preferTitles = [], excludeTaskIds = [], onlyPreferred = false, signal, channelFolderIds, channelDefaults = [], scanOffset = 0, repairSheet = true, connectorDiscovery = null, catalogUpdatedAt = '', lastKnownGoodAt = '', scanRetryDelayMs = 2000, scanBudgetMs = 5 * 60 * 1000 } = {}) {
  // Bounded scan pass (Dec 19, 2026): extended per-fetch timeouts +
  // one retry per failed channel must not starve claiming. Channels
  // not started within the budget are reported failed (reason
  // scan_budget), never silently dropped; in-flight reads finish.
  const scanDeadlineMs = Date.now() + Math.max(1000, Number(scanBudgetMs) || 5 * 60 * 1000);
  const owner = String(workerName || config.loadConfig()?.agentName || os.hostname() || 'muse-worker').trim();
  const preferIds = new Set((preferTaskIds || []).map(t => String(t || '').trim().toUpperCase()).filter(Boolean));
  const preferNames = new Set((preferTitles || []).map(t => String(t || '').trim().toLowerCase()).filter(Boolean));
  const isPreferredEntry = (entry) => Boolean(entry && (
    preferIds.has(String(entry.row?.taskId || '').trim().toUpperCase())
    || preferNames.has(String(entry.row?.title || '').trim().toLowerCase())
  ));
  // The CMS already delivered the sheet IDs. Discovery can read them
  // without first listing every folder and every video in the account.
  // This pass never mutates Drive. The selected channel must still pass
  // full parent, folder, MP4 and current lease checks before execution.
  //
  // Discovery ladder (Dec 19, 2026 — CMS-offline execution): catalog
  // scans (shared-queue indexed when available) -> shared queue
  // without a catalog -> root folder listing -> Drive connector
  // search. A rung runs only when every earlier rung yielded zero
  // successful scans, so a healthy empty queue never triggers the
  // expensive rungs, and one rung's failure never zeroes the scan
  // while another rung can still see the sheets. An EMPTY
  // channelFolderIds array means unrestricted — a partial CMS
  // refresh used to persist [] and the old allowed() then rejected
  // every folder, catalog and root listing alike.
  const allowed = id => !Array.isArray(channelFolderIds) || channelFolderIds.length === 0 || channelFolderIds.includes(id);
  const rawCatalog = Array.isArray(channelDefaults) ? channelDefaults : [];
  const catalog = rawCatalog.filter(c =>
    c?.driveFolderId && allowed(c.driveFolderId) && (c.titlesSheetId || c.shortsTitlesSheetId));
  if (rawCatalog.length && !catalog.length) {
    log.warn(`[DriveDiscovery] Catalog has ${rawCatalog.length} channel(s) but none pass the live-folder allow-list — falling through the discovery ladder`);
  }
  const candidates = [];
  // Sheets already read successfully this pass: catalog verification
  // after a shared-index scan skips them instead of double-reporting
  // the channel in the scan summary.
  const scannedSheetIds = new Set();

  async function runScans(batch, { indexed = false } = {}) {
    const scans = [...batch];
    // If three slow tabs consume the entire budget, rotate the first
    // batch on the next scan. Later channels and Shorts still get a turn.
    if (scans.length && scanOffset > 0) scans.push(...scans.splice(0, scanOffset % scans.length));
    let succeeded = 0;
    // Quota park (Dec 28, 2026): first Sheets quota 429 stops the
    // whole batch — remaining channels are reported quota_parked
    // without a network read, instead of each burning quota and
    // retrying inside the exhausted minute window.
    let quotaParked = false;
    async function scan() {
      while (scans.length && !signal?.aborted && !(indexed && candidates.length)) {
        const { folder, scanMode, sheetId, jobs } = scans.shift();
        if (quotaParked) {
          if (typeof onChannelScanned === 'function') {
            onChannelScanned({ channelName: folder.name, counts: null, picked: null, ownLease: false, error: 'quota_parked: Sheets read quota backoff — not scanned this pass, retries after the park window', failureReason: 'quota_parked' });
          }
          continue;
        }
        if (Date.now() > scanDeadlineMs) {
          log.warn(`[DriveScan] ${folder.name} (${scanMode}) not scanned: scan_budget exceeded — reported failed, next pass retries`);
          if (typeof onChannelScanned === 'function') {
            onChannelScanned({ channelName: folder.name, counts: null, picked: null, ownLease: false, error: 'scan_budget: pass budget exceeded before channel scan started', failureReason: 'scan_budget' });
          }
          continue;
        }
        let state;
        // One retry with backoff per failed channel in the same pass
        // (Dec 19, 2026): a transient timeout must not drop the
        // channel. Failure reason (timeout/403/other) always logged.
        for (let scanAttempt = 0; ; scanAttempt += 1) {
          try {
            if (sheetId) {
              const read = await drive.readSpreadsheetValues({ spreadsheetId: sheetId, sharedScan: true });
              const { rows } = driveClient.parseSheetRows(read.values);
              // Classify the FULL sheet so orderedSheetCandidates() can enforce
              // duplicate-title and duplicate-taskId fencing against PUBLISHED /
              // COMPLETED / ARCHIVED / IN_PROGRESS sibling rows; `jobs` filters picks below.
              state = { classifiedRows: rows.map(row => {
                // A catalog read has no MP4 listing. Never infer a missing
                // video from it or demote a completed receipt.
                const cls = driveClient.classifySheetRow(row);
                const classification = cls.missingVideo || row.videoLink
                  ? { category: 'COMPLETED', pickable: false, needsRepair: false } : cls;
                return { row, classification };
              }) };
            } else {
              state = await inspectChannelDriveState(drive, {
                rootFolderId, channelFolderId: folder.id, videoMode: scanMode, repairSheet
              });
            }
            break;
          } catch (error) {
            // Shorts folder/sheet is optional per channel; only report errors on the primary Long scan.
            if (scanMode === 'shorts' && /found 0|missing its|has no "Shorts" folder/.test(error.message)) { state = null; break; }
            const reason = scanFailureReason(error);
            if (driveClient.sheetsQuota.isSheetsQuotaError(error)) quotaParked = true;
            // Retry the failures a second attempt can actually fix:
            // timeouts, dropped sockets ('terminated'/'fetch failed'
            // — the live Nostalgic Brit failure), 408/5xx. A Sheets
            // quota 429 is never retried in-pass (Dec 28): the park
            // window owns the retry. Other errors report at once.
            const transient = !quotaParked && (reason === 'timeout' || [408].includes(error.status)
              || (error.status >= 500 && error.status < 600)
              || /terminated|fetch failed|socket|ECONNRESET|ETIMEDOUT|network/i.test(String(error.message || '')));
            if (scanAttempt === 0 && transient && Date.now() <= scanDeadlineMs && !signal?.aborted) {
              log.warn(`[DriveScan] ${folder.name} (${scanMode}) scan failed (${reason}: ${error.message}) — retrying once after backoff`);
              await new Promise(r => setTimeout(r, Math.max(0, Number(scanRetryDelayMs) || 0)));
              continue;
            }
            // Drive-fallback-loud fix (Dec 7, 2026): a channel that fails to
            // scan is reported, never silently skipped — the caller logs the
            // per-channel report so a 3-hour silent fallback is impossible.
            log.warn(`[DriveScan] ${folder.name} (${scanMode}) scan failed (${reason}: ${error.message})${scanAttempt ? ' after 1 retry' : ''} — channel dropped this pass only`);
            if (typeof onChannelScanned === 'function') {
              onChannelScanned({ channelName: folder.name, counts: null, picked: null, ownLease: false, error: String((error && error.message) || error), failureReason: reason });
            }
            state = null;
            break;
          }
        }
        if (!state) continue;
        succeeded += 1;
        if (sheetId) scannedSheetIds.add(sheetId);
        // TC010 resume: a channel whose only unfinished row is OUR OWN live
        // lease is still a candidate — the highest-priority one — or the
        // daemon would never even look at the channel to resume it.
        const rawOwnLease = ownLeaseEntry(state.classifiedRows.filter(e => !excludeTaskIds.includes(String(e.row.taskId || '').toUpperCase())), owner);
        let ownLease = rawOwnLease && (!onlyPreferred || isPreferredEntry(rawOwnLease)) ? rawOwnLease : null;
        if (strictSharedQueue && jobs && ownLease && !jobs.has(String(ownLease.row?.taskId || '').toUpperCase())) {
          log.info(`[DriveDiscovery] Skipping ownLease ${ownLease.row?.taskId} — no longer listed in Shared Queue Sheet`);
          ownLease = null;
        }
        const ordered = driveClient.orderedSheetCandidates(state.classifiedRows, { queuedOnly, retryUncompleted, preferTaskIds, preferTitles, excludeTaskIds });
        let filteredOrdered = onlyPreferred ? ordered.filter(isPreferredEntry) : ordered;
        if (jobs) {
          filteredOrdered = filteredOrdered.filter(e => jobs.has(String(e.row?.taskId || '').toUpperCase()));
        }
        // New-agent awareness (Dec 19, 2026 discipline order): a live
        // claim lock in the channel folder means another agent has
        // already picked that title — skip it even when the sheet
        // row still says QUEUED (crash between lock and sheet mark,
        // mixed fleet). Our own lock (we crashed after locking) does
        // not block us. Lock list unreadable = fail closed: pick
        // nothing from this channel this pass, log loudly.
        const lockCheckIds = [...new Set([
          ...filteredOrdered.map(e => e.row.taskId),
          ...(ownLease ? [ownLease.row.taskId] : [])
        ].filter(Boolean))];
        // Real Drive clients always expose listFiles; a client
        // without it cannot lock at all, and the claim path (which
        // requires the lock) remains the fail-closed gate.
        if (lockCheckIds.length && folder.id && typeof drive.listFiles === 'function') {
          try {
            const locked = await driveClaimLock.liveLockedTaskIds(drive, folder.id, lockCheckIds, { worker: owner });
            if (locked.size) {
              filteredOrdered = filteredOrdered.filter(e => {
                const hit = locked.get(String(e.row.taskId || '').toUpperCase());
                if (hit && !hit.own) {
                  log.info(`[ClaimLock] Scan: ${e.row.taskId} in ${folder.name} already claimed (${hit.holder}) — skipping, sheet status ${e.row.status || '?'}`);
                  return false;
                }
                return true;
              });
              if (ownLease) {
                const hit = locked.get(String(ownLease.row.taskId || '').toUpperCase());
                if (hit && !hit.own) {
                  log.warn(`[ClaimLock] Scan: own-lease ${ownLease.row.taskId} in ${folder.name} has a live rival lock (${hit.holder}) — failing closed, not resuming`);
                  ownLease = null;
                }
              }
            }
          } catch (error) {
            log.warn(`[ClaimLock] Scan: lock list unreadable for ${folder.name} (${error.message}) — failing closed, picking nothing from this channel this pass`);
            filteredOrdered = [];
            ownLease = null;
          }
        }
        const active = jobs && new Map(filteredOrdered.map(e=>[String(e.row.taskId).toUpperCase(),e]));
        const pick = ownLease || (jobs ? [...jobs].map(id=>active.get(id)).find(Boolean) : filteredOrdered[0]);
        if (typeof onChannelScanned === 'function') {
          onChannelScanned({
            channelName: scanMode === 'shorts' ? `${folder.name} [Shorts]` : folder.name,
            videoMode: scanMode,
            counts: summarizeChannelScan(state.classifiedRows),
            picked: pick ? { taskId: pick.row.taskId, title: pick.row.title, category: pick.classification.category } : null,
            ownLease: Boolean(ownLease),
            error: null
          });
        }
        if (!pick) {
          // Loud max-attempts (Dec 8, 2026 — autocontinue): a channel
          // whose ONLY rows are at MAX_CLAIM_ATTEMPTS would otherwise
          // vanish silently — the channel pick returns null and the
          // pass-0 log in runOfflineDriveQueue never runs for it. Name
          // the row here, once per pick, so a human knows to reset
          // attempts in the sheet. (When a pick exists this block does
          // not run, so the pass-0 log is the only one — never double.)
          for (const entry of state.classifiedRows) {
            const attempts = parseInt(entry.row.attempts, 10) || 0;
            if (entry.classification.category === 'UNCOMPLETED' && attempts >= driveClient.MAX_CLAIM_ATTEMPTS) {
              log.warn(`[DriveQueue] MAX-ATTEMPTS: ${entry.row.taskId} "${entry.row.title}" is at ${attempts}/${driveClient.MAX_CLAIM_ATTEMPTS} attempts — it will never be picked again until a human resets attempts in the sheet; skipping, not dropping silently`);
            }
          }
          continue;
        }
        if (ownLease) {
          candidates.push({ folder, scanMode, state, pick: ownLease, priority: 200, activeInChannel: 0, rand: 0 });
          continue;
        }
        // Autocontinue preference (Dec 8, 2026 — VE010): a channel whose
        // pick is a stuck title (local verified work, expired lease)
        // outranks every other channel, so the stuck title wins the
        // claim instead of a fresh job in another channel.
        const isPreferred = isPreferredEntry(pick);
        if (onlyPreferred && !isPreferred) continue;
        const priority = isPreferred ? 100 : (pick.classification.queuedPriority ? 3 : pick.classification.category === 'PENDING' ? 2 : 1);
        const activeInChannel = state.classifiedRows.filter(r => r.classification.category === 'IN_PROGRESS').length;
        candidates.push({ folder, scanMode, state, pick, priority, activeInChannel, rand: Math.random() });
      }
    }
    await Promise.all(Array.from({ length: Math.min(indexed ? 1 : 3, scans.length) }, scan));
    return succeeded;
  }

  let successfulScans = 0;

  // Rung 1 — CMS/saved catalog. With a shared queue sheet the indexed
  // subset is scanned first (existing fast path); zero indexed scans
  // or an index failure falls back to the full catalog in the SAME
  // pass instead of reporting an empty queue.
  if (catalog.length) {
    const savedStamps = (catalogUpdatedAt || lastKnownGoodAt) ? {} : driveClient.loadSavedDriveConfig();
    const freshness = driveClient.driveConfigFreshness({
      catalogUpdatedAt: catalogUpdatedAt || savedStamps.catalogUpdatedAt || '',
      lastKnownGoodAt: lastKnownGoodAt || savedStamps.lastKnownGoodAt || ''
    });
    const freshnessLine = `[DriveDiscovery] Catalog rung: ${catalog.length} channel(s), ${freshness.label}`;
    if (freshness.ageMs != null && freshness.ageMs > 24 * 3600000) {
      log.warn(`${freshnessLine} — stale catalog (CMS refresh overdue); scanning it anyway, claim checks still verify every channel`);
    } else {
      log.info(freshnessLine);
    }
    let indexedScans = null;
    if (sharedQueueSheetId && !onlyPreferred && !preferIds.size && !preferNames.size) {
      try {
        const { values } = await drive.readSpreadsheetValues({ spreadsheetId: sharedQueueSheetId, range: 'A1:I', sharedScan: true });
        indexedScans = sharedDiscovery(values, catalog, excludeTaskIds, owner);
        log.info(`[DriveDiscovery] Shared queue index: ${indexedScans.length} sheet(s) with outstanding work`);
      } catch (error) {
        signal?.throwIfAborted();
        if (strictSharedQueue) {
          log.warn(`[DriveDiscovery] Shared queue index unavailable (${error.message}); strictSharedQueue=true so skipping catalog/root scan this pass`);
          return null;
        }
        // Quota park (Dec 28): falling back to a full catalog scan
        // after a quota 429 multiplies the burn ~36x and keeps the
        // quota exhausted forever. Park this pass; next pass after
        // the window retries the index first.
        if (driveClient.sheetsQuota.isSheetsQuotaError(error)) {
          log.warn(`[DriveDiscovery] Shared queue index quota-parked (${error.message}) — skipping catalog scan this pass, retry after the park window`);
          return null;
        }
        log.warn(`[DriveDiscovery] Shared queue index unavailable (${error.message}) — scanning the full catalog`);
        indexedScans = null;
      }
    }
    // Existing shared-index semantics, preserved: a successfully read
    // index is authoritative for this pass (empty/stale/forged rows
    // never authorize work and never trigger a catalog rescan). When
    // strictSharedQueue=true, never fall back to full catalog scanning.
    let indexAuthoritative = false;
    if (indexedScans && indexedScans.length) {
      successfulScans += await runScans(indexedScans, { indexed: true });
      indexAuthoritative = successfulScans > 0;
      if (!indexAuthoritative && strictSharedQueue) {
        log.warn('[DriveDiscovery] Shared-indexed sheets failed to scan; strictSharedQueue=true so refusing full catalog fallback');
        return null;
      }
      if (!indexAuthoritative && driveClient.sheetsQuota.sheetsQuotaParkRemainingMs() > 0) {
        log.warn('[DriveDiscovery] Shared-indexed sheets quota-parked — skipping full catalog fallback this pass');
        return null;
      }
      if (!indexAuthoritative) {
        log.warn('[DriveDiscovery] Shared-indexed sheets all failed to scan — falling back to the full catalog');
      }
    } else if (indexedScans) {
      indexAuthoritative = true;
      successfulScans += 1; // authoritative empty index: rung satisfied, no root/connector rescan
      log.info('[DriveDiscovery] Shared queue index is empty — no outstanding work this pass');
    }
    if (!indexAuthoritative && !candidates.length && !strictSharedQueue) {
      const catalogScans = catalog.flatMap(c => ['long', 'shorts'].map(scanMode => ({
        folder: { id: c.driveFolderId, name: c.channelName },
        scanMode, sheetId: scanMode === 'long' ? c.titlesSheetId : c.shortsTitlesSheetId
      })).filter(s => s.sheetId && !scannedSheetIds.has(s.sheetId)));
      successfulScans += await runScans(catalogScans);
      if (!successfulScans) log.warn('[DriveDiscovery] Catalog rung yielded zero successful scans — trying the next discovery rung');
    }
  }

  // Rung 2 — shared queue sheet without a catalog: validated
  // pointers from the shared rows build the scans.
  if (!successfulScans && !catalog.length && sharedQueueSheetId) {
    try {
      const { values } = await drive.readSpreadsheetValues({ spreadsheetId: sharedQueueSheetId, range: 'A1:I', sharedScan: true });
      const built = sharedDiscoveryWithoutCatalog(values, excludeTaskIds);
      const verified = await validateDiscoveredScans(drive, built, { rootFolderId, allowed, source: 'shared queue (no catalog)' });
      log.info(`[DriveDiscovery] Shared queue rung (no catalog): ${built.length} sheet pointer(s), ${verified.length} verified against Drive`);
      if (verified.length) successfulScans += await runScans(verified);
      else if (strictSharedQueue) return null;
      if (!successfulScans && !strictSharedQueue) log.warn('[DriveDiscovery] Shared queue rung yielded zero successful scans — trying the next discovery rung');
    } catch (error) {
      signal?.throwIfAborted();
      if (strictSharedQueue) {
        log.warn(`[DriveDiscovery] Shared queue rung failed (${error.message}); strictSharedQueue=true so skipping root/connector scan`);
        return null;
      }
      log.warn(`[DriveDiscovery] Shared queue rung failed (${error.message}) — trying the next discovery rung`);
    }
  }

  // When strictSharedQueue=true, NEVER fall back to scanning channel folders
  // or Drive connector spreadsheets — only the Shared Queue Sheet authorizes work.
  if (strictSharedQueue && !candidates.length) return null;

  // Rung 3 — root folder listing.
  if (!successfulScans) {
    if (!rootFolderId) {
      log.warn('[DriveDiscovery] Root rung skipped: no Drive root folder id configured');
    } else {
      try {
        const folders = (await listRootChannels(drive, rootFolderId)).filter(f => allowed(f.id));
        log.info(`[DriveDiscovery] Root rung: ${folders.length} channel folder(s) under the Drive root`);
        if (folders.length) {
          successfulScans += await runScans(folders.flatMap(folder => ['long', 'shorts'].map(scanMode => ({ folder, scanMode }))));
        }
        if (!successfulScans) log.warn('[DriveDiscovery] Root rung yielded zero successful scans — trying the Drive connector rung');
      } catch (error) {
        signal?.throwIfAborted();
        log.warn(`[DriveDiscovery] Root rung failed (${error.message}) — trying the Drive connector rung`);
      }
    }
  }

  // Rung 4 — Drive connector search for the queue spreadsheets by
  // exact name; parent folder is the channel, verified against Drive
  // before scanning. Absent/denied connector degrades to a logged
  // empty rung, never a crash loop (failure cooldown in
  // lib/sheetsConnector.js).
  if (!successfulScans) {
    try {
      const discover = typeof connectorDiscovery === 'function' ? connectorDiscovery : defaultConnectorDiscovery;
      const found = await discover();
      const built = connectorDiscoveryScans(found);
      const verified = await validateDiscoveredScans(drive, built, { rootFolderId, allowed, source: 'Drive connector search' });
      log.info(`[DriveDiscovery] Connector rung: ${Array.isArray(found) ? found.length : 0} queue spreadsheet(s) found, ${verified.length} verified against Drive`);
      if (verified.length) successfulScans += await runScans(verified);
      if (!successfulScans) log.warn('[DriveDiscovery] Connector rung yielded zero successful scans — discovery exhausted (catalog/shared/root/connector)');
    } catch (error) {
      signal?.throwIfAborted();
      log.warn(`[DriveDiscovery] Connector rung unavailable (${error.connectorKind || 'connector_error'}: ${error.message}) — discovery exhausted (catalog/shared/root/connector)`);
    }
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    if (a.priority !== b.priority) return b.priority - a.priority;
    if (a.activeInChannel !== b.activeInChannel) return a.activeInChannel - b.activeInChannel;
    return a.rand - b.rand;
  });
  const best = candidates[0];
  return { channelName: best.folder.name, channelFolderId: best.folder.id, videoMode: best.scanMode, state: best.state, pickedEntry: best.pick, ownLease: best.priority === 200 };
}

/**
 * Per-channel queue census for the loud Drive fallback (Dec 7, 2026).
 * Counts rows by classification from already-classified rows: QUEUED
 * (PENDING + queuedPriority), planned (PENDING without it — unreleased
 * backlog, never picked by the fallback), UNCOMPLETED (split into
 * 0-attempt and at-max-attempts), IN_PROGRESS skipped (split into
 * blank-lease — fresh claimTime, still running — vs a stamped lease),
 * and COMPLETED/PUBLISHED/ARCHIVED skipped.
 */
function summarizeChannelScan(classifiedRows) {
  const counts = {
    total: 0, queued: 0, planned: 0,
    uncompleted: 0, uncompletedZeroAttempt: 0, uncompletedMaxAttempts: 0,
    inProgress: 0, inProgressBlankLease: 0, completedSkipped: 0
  };
  for (const entry of classifiedRows || []) {
    const cls = entry.classification || {};
    const attempts = parseInt(entry.row?.attempts, 10) || 0;
    counts.total += 1;
    if (cls.category === 'PENDING' && cls.queuedPriority) counts.queued += 1;
    else if (cls.category === 'PENDING') counts.planned += 1;
    else if (cls.category === 'UNCOMPLETED') {
      counts.uncompleted += 1;
      if (attempts === 0) counts.uncompletedZeroAttempt += 1;
      if (attempts >= driveClient.MAX_CLAIM_ATTEMPTS) counts.uncompletedMaxAttempts += 1;
    } else if (cls.category === 'IN_PROGRESS') {
      counts.inProgress += 1;
      if (!Number.isFinite(Date.parse(entry.row?.leaseExpiry || ''))) counts.inProgressBlankLease += 1;
    } else counts.completedSkipped += 1; // COMPLETED, PUBLISHED, ARCHIVED
  }
  return counts;
}

/**
 * One-line aggregate of per-channel scan reports: the exact line the
 * daemon logs for every Drive fallback attempt, so the outcome is never
 * silent. `picked` is the selectNextRootChannelCandidate return value
 * (or null); each report is { channelName, counts, picked, ownLease,
 * error } as delivered to onChannelScanned.
 */
function formatDriveScanSummary(channelReports, picked) {
  const total = {
    channels: 0, queued: 0, planned: 0,
    uncompleted: 0, uncompletedZeroAttempt: 0, uncompletedMaxAttempts: 0,
    inProgress: 0, inProgressBlankLease: 0, completedSkipped: 0,
    failedChannels: 0
  };
  const failedNames = [];
  for (const report of channelReports || []) {
    if (report.error) {
      total.failedChannels += 1;
      failedNames.push(report.channelName);
      continue;
    }
    total.channels += 1;
    const c = report.counts || {};
    total.queued += c.queued || 0;
    total.planned += c.planned || 0;
    total.uncompleted += c.uncompleted || 0;
    total.uncompletedZeroAttempt += c.uncompletedZeroAttempt || 0;
    total.uncompletedMaxAttempts += c.uncompletedMaxAttempts || 0;
    total.inProgress += c.inProgress || 0;
    total.inProgressBlankLease += c.inProgressBlankLease || 0;
    total.completedSkipped += c.completedSkipped || 0;
  }
  const parts = [
    `Drive fallback scan: ${total.channels} channel(s) scanned`,
    `${total.queued} QUEUED`,
    `${total.planned} planned (never picked)`,
    `${total.uncompleted} UNCOMPLETED (${total.uncompletedZeroAttempt} with 0 attempts, ${total.uncompletedMaxAttempts} at max attempts)`,
    `${total.inProgress} IN_PROGRESS skipped (${total.inProgressBlankLease} blank-lease)`,
    `${total.completedSkipped} COMPLETED/PUBLISHED/ARCHIVED skipped`
  ];
  if (total.failedChannels > 0) {
    parts.push(`${total.failedChannels} channel(s) failed to scan (${failedNames.join(', ')})`);
  }
  if (picked?.pickedEntry) {
    const entry = picked.pickedEntry;
    parts.push(`candidate picked: ${picked.channelName} — ${entry.row.taskId || '?'} "${entry.row.title || ''}" (${entry.classification.category})`);
  } else if (total.channels === 0 && total.failedChannels === 0) {
    parts.push('no candidate: discovery found no channels (catalog/shared/root/connector all empty or unavailable — see [DriveDiscovery] log lines)');
  } else if (total.failedChannels > 0 && total.channels === 0) {
    parts.push('no candidate: every channel failed to scan');
  } else if (total.queued === 0 && total.uncompleted === 0) {
    parts.push('no candidate: 0 QUEUED, 0 UNCOMPLETED — nothing outstanding in any channel');
  } else if (total.queued === 0) {
    const retryable = total.uncompleted - total.uncompletedMaxAttempts;
    parts.push(`no candidate: 0 QUEUED, ${total.uncompleted} UNCOMPLETED (${total.uncompletedMaxAttempts} at max attempts, ${retryable} retryable but unpicked), ${total.inProgress} IN_PROGRESS skipped`);
  } else {
    parts.push(`no candidate: ${total.queued} QUEUED, ${total.uncompleted} UNCOMPLETED with 0 attempts, ${total.inProgress} IN_PROGRESS skipped`);
  }
  return parts.join('; ');
}

// Published-video cleanup pass (Dec 9, 2026 — Armughan order): when
// the Drive is low on space, delete the Drive copies of videos that
// are already published to YouTube (YouTube has the video, the VM
// keeps the local master) so parked deliveries can go up. Runs
// BEFORE the production/upload step of the Drive pass, so the space
// it frees is usable in the same pass. It never writes a sheet
// (repairSheet: false — a cleanup must not touch claims), never
// deletes a local master, and never deletes a published video whose
// local master is missing. A quota read failure skips the pass
// (the upload init still enforces quota); a per-channel scan
// failure skips that channel only. Best-effort by design: the
// caller logs the report and carries on with the pass either way.
async function runPublishedCleanupPass(drive, rootFolderId, { workRoot = config.WORK_ROOT } = {}) {
  const cfg = driveCleanup.cleanupConfigFromEnv();
  let quota = null;
  try {
    quota = await drive.getDriveQuota();
  } catch (err) {
    log.warn(`[DriveCleanup] Quota read failed (${err?.message || err}) — skipping the cleanup pass; the upload init still enforces quota`);
    return { ran: false, reason: 'quota-unreadable', freeBytesBefore: 0, freeBytesAfter: 0, deleted: [], bytesFreed: 0, trashEmptied: false };
  }
  const freeBytes = Number(quota?.freeBytes);
  if (!Number.isFinite(freeBytes)) {
    return { ran: false, reason: 'quota-unreadable', freeBytesBefore: 0, freeBytesAfter: 0, deleted: [], bytesFreed: 0, trashEmptied: false };
  }
  if (freeBytes >= cfg.freeThresholdBytes) {
    return { ran: false, reason: 'space-ok', freeBytesBefore: freeBytes, freeBytesAfter: freeBytes, deleted: [], bytesFreed: 0, trashEmptied: false };
  }
  const localMasters = driveCleanup.findLocalMasters(workRoot);
  const folders = await listRootChannels(drive, rootFolderId);
  let candidates = [];
  for (const folder of folders) {
    let state;
    try {
      state = await inspectChannelDriveState(drive, {
        rootFolderId,
        channelFolderId: folder.id,
        repairSheet: false
      });
    } catch (err) {
      log.warn(`[DriveCleanup] Channel "${folder.name}" scan failed (${err?.message || err}) — skipping it this pass`);
      continue;
    }
    candidates = candidates.concat(driveCleanup.planPublishedCleanup({
      classifiedRows: state.classifiedRows,
      mp4ByTaskId: state.mp4ByTaskId,
      localMasters
    }));
  }
  candidates.sort((a, b) => String(a.modifiedTime).localeCompare(String(b.modifiedTime))
    || String(a.taskId).localeCompare(String(b.taskId)));
  if (!candidates.length) {
    log.warn(`[DriveCleanup] Drive is low (${freeBytes} bytes free) but no published video with a local master exists to delete — nothing freed; parked deliveries stay parked until space is freed`);
    return { ran: true, reason: 'no-candidates', freeBytesBefore: freeBytes, freeBytesAfter: freeBytes, deleted: [], bytesFreed: 0, trashEmptied: false };
  }
  const report = await driveCleanup.executePublishedCleanup({
    drive,
    candidates,
    freeBytes,
    targetFreeBytes: cfg.targetFreeBytes,
    maxFiles: cfg.maxFiles,
    dryRun: cfg.dryRun
  });
  log.info(`[DriveCleanup] Pass done: deleted ${report.deleted.length} published video(s), freed ${report.bytesFreed} bytes, free ${report.freeBytesBefore} -> ${report.freeBytesAfter} bytes${report.trashEmptied ? '' : ' (trash NOT emptied — space may not be freed yet)'}`);
  return report;
}

/**
 * Produce ONE claimed Drive video end to end: narration -> render ->
 * validate -> resumable Drive upload -> sheet COMPLETED. This is the
 * unit both a fresh claim and an own-lease resume run, so a restart
 * mid-job continues from the saved script (script.txt), the render
 * checkpoints and the upload session instead of starting over. Never
 * throws for a job failure: it settles the sheet row (QUEUED on a
 * transient error, UNCOMPLETED on a real failure) and returns
 * { completed } or { failed }; the caller records it.
 */
// Deliver-existing-master (Dec 9, 2026 — CZ022/CZ018 re-production
// loop): a Drive claim can re-pick a title whose finished master is
// already on disk (quota-parked delivery, expired 45-min lease, row
// still IN_PROGRESS). The claim path used to go straight to
// production and re-render the master from scratch, then park again
// on the same full Drive — CZ022 and CZ018 each re-rendered three
// times. A verified master is never re-rendered: the same ffprobe +
// provenance checks the fresh-render path applies decide here, and a
// master that fails them falls through to production as today. The
// check runs inside executeDriveJob (after adoption, before any
// script/render work) so it covers the claim path AND the own-lease
// resume path with one gate. It deliberately does NOT depend on
// video-meta.json: the Drive render path never writes it, so a real
// Drive-produced master would fail a meta-based check.
async function findExistingDriveMaster(job, workDir) {
  const videoPath = path.join(workDir, 'video.mp4');
  let stat;
  try {
    stat = fs.statSync(videoPath);
  } catch {
    return '';
  }
  if (!stat.isFile() || stat.size < 1024 * 1024) return '';
  try {
    const masterCheck = await ffmpeg.validateVideoMaster(videoPath, job.targetDurationMinutes);
    if (!masterCheck.ok) {
      log.warn(`[DriveQueue] Existing master ${videoPath} failed validation for ${job.jobId}: ${masterCheck.failures.join('; ')} — producing instead`);
      return '';
    }
    const resolvedStyle = resolveVideoStyle(job);
    const manifestCheck = validateMasterManifest(videoPath, { jobId: job.jobId, engine: resolvedStyle.engine });
    if (!manifestCheck.ok) {
      log.warn(`[DriveQueue] Existing master ${videoPath} failed provenance checks for ${job.jobId}: ${manifestCheck.reason} — producing instead`);
      return '';
    }
    return videoPath;
  } catch (error) {
    log.warn(`[DriveQueue] Could not validate existing master ${videoPath} for ${job.jobId}: ${error.message} — producing instead`);
    return '';
  }
}

async function executeDriveJob({ drive, target, row, job, workDir, workerName, attempts, signal, onProgress, executeOfflineRender = null, leaseMs = driveClient.DEFAULT_LEASE_MS, onlyExistingMaster = false }) {
  // Resume-across-reclaim identity (Dec 7, 2026): stamp this attempt's
  // identity beside its checkpoints so a later re-claim of the same
  // title can prove the checkpoints belong to it before adopting them.
  // Written first, before any stage can throw: a job that dies in the
  // first seconds still leaves a verifiable dir behind.
  try {
    fs.writeFileSync(path.join(workDir, 'drive-job.json'), JSON.stringify({
      jobId: job.jobId,
      taskId: String(row?.taskId || job.taskId || ''),
      title: String(row?.title || job.title || ''),
      channelName: String(target?.channelFolder?.name || ''),
      channelFolderId: String(target?.channelFolder?.id || ''),
      rowNumber: Number(row?.rowNumber) || 0,
      claimedAt: new Date().toISOString()
    }, null, 2) + '\n', 'utf8');
  } catch { /* identity is best-effort; the job proceeds without it */ }
  let lastSheetProgressAt = 0;
  let lastLocalProgressText = '';
  const writeLocalDriveProgressCheckpoint = (text) => {
    try {
      const { pct, detail } = parseDriveProgressText(text);
      const payload = JSON.stringify({
        stage: 'Drive',
        progress: pct,
        detail: String(text || detail).slice(0, 240),
        updatedAt: new Date().toISOString()
      }) + '\n';
      // CMS reconnect fix (Dec 3, 2026): write the latest state to
      // BOTH checkpoint names. Drive jobs used to write only
      // progress-checkpoint.json, but every shared reader — the
      // daemon heartbeat, the queue snapshot, jobRunner's
      // readProgressCheckpoint — reads progress.json, the file CMS
      // jobs write on every report(). So the heartbeat reported every
      // Drive job as 0% with no detail, and a resume announcement
      // could not say where the job was. progress-checkpoint.json
      // stays as the alias existing probes/tooling read.
      for (const name of ['progress-checkpoint.json', 'progress.json']) {
        const ckptFile = path.join(workDir, name);
        const tmp = `${ckptFile}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmp, payload, 'utf8');
        fs.renameSync(tmp, ckptFile);
      }
    } catch { /* best-effort checkpoint */ }
  };
  // Avoid a late progress write undoing COMPLETED. Coalesce nonessential
  // updates and drain outstanding writes and lease renewals before settling.
  let pendingProgress = Promise.resolve();
  let settling = false;
  const drainWrites = async () => {
    settling = true;
    // Dec 18 2026 lease fix: do NOT stop the renewal timer here.
    // drainWrites runs before the post-upload ownership recheck,
    // the COMPLETED sheet write, and the failure settle — the lease
    // must stay renewed through all of them or it can lapse while
    // the completion write is in flight and another worker claims
    // the row. The finally block stops the timer once settled.
    await Promise.all([pendingProgress, leaseTimer?.pending]);
  };
  const reportSheetProgress = async (progressText, force = false) => {
    if (settling) return;
    const cleanText = String(progressText || '').trim();
    if (cleanText && (force || cleanText !== lastLocalProgressText)) {
      lastLocalProgressText = cleanText;
      writeLocalDriveProgressCheckpoint(cleanText);
      // Durable CMS trail (Dec 3, 2026): the heartbeat drains this
      // outbox in order — the checkpoint above holds only the latest
      // state, so without this a restart drops every earlier stage.
      const { pct } = parseDriveProgressText(cleanText);
      appendDriveProgressEvent(workDir, job.jobId, {
        stage: 'Drive', progress: pct, detail: cleanText.slice(0, 600),
        advancing: true, reportedAt: new Date().toISOString(), attempt: attempts || 1
      });
      onProgress?.(job, cleanText);
    }
    const nowMs = Date.now();
    if (!force && nowMs - lastSheetProgressAt < 300_000) return; // safe-CSV coalesce: non-stage progress max every 5min
    lastSheetProgressAt = nowMs;
    // STRICT CLAIMS: once the lease is lost the row belongs to someone
    // else — never write to it again (a progress write would clobber
    // the new owner's claim). The local checkpoint above still records
    // where we stopped.
    if (leaseLostInfo) return;
    // Ownership guard: even before the timer notices a theft, a
    // progress write must refuse a row that changed hands.
    pendingProgress = pendingProgress.then(() => leaseLostInfo ? null : driveClient.updateSheetRowState(drive, {
      spreadsheetId: target.sheetFile.id,
      taskId: row.taskId,
      title: row.title,
      rowNumber: row.rowNumber,
      expectOwner: { worker: workerName, nonce: extractClaimNonce(row), claimTime: row.claimTime },
      patch: {
        status: 'PROCESSING',
        category: 'IN_PROGRESS',
        museAction: 'SKIP_RUNNING',
        worker: workerName,
        // Fencing token preserved: progress <=140 chars WITH the
        // claim nonce suffix — erasing it weakens ownership checks.
        progress: (() => {
          const nonce = extractClaimNonce(row);
          if (!nonce || cleanText.includes(`#${nonce}`)) return cleanText.slice(0, 140);
          const suffix = ` · #${nonce}`;
          return cleanText.slice(0, 140 - suffix.length) + suffix;
        })(),
        error: ''
      }
    })).catch(() => ({ ok: false }));
    const sheetRes = await pendingProgress;
    if (sheetRes && sheetRes.reason === 'not_owner' && !leaseLostInfo) {
      // The row changed hands and the timer has not ticked yet: stop
      // now rather than after the next renewal. The abort below makes
      // the running stage throw; the catch routes it to the lease-loss
      // branch, which parks the state and never settles the row.
      leaseLostInfo = { reason: 'stolen' };
      log.warn(`[DriveQueue] Sheet row for ${row.taskId} is no longer ours (progress write refused) — stopping the job now`);
      leaseAbort.abort(leaseLostError());
    }
  };

  // Fix 2(b): the lease renewal timer owns the lease for the whole run
  // (renewing every leaseMs/3 from the claim fingerprint). Progress
  // reports no longer extend the lease — the patch above used to
  // re-stamp leaseExpiry as a side effect, which silently papered over
  // the missing renewal and stopped working the moment progress went
  // quiet.
  //
  // STRICT CLAIMS (Dec 7, 2026): a lost lease STOPS the job. The
  // timer's onLeaseLost aborts a per-job controller; every stage
  // adapter runs on the combined signal (daemon signal + lease
  // signal), so a stolen lease kills the script / render / upload
  // work promptly instead of letting it run on (TC018 kept working
  // after its lease was stolen). The catch below never touches the
  // sheet row for a lease loss — the row belongs to someone else now
  // — and the job's state is parked in lease-lost.json.
  let leaseTimer = null;
  let leaseLostInfo = null;
  // True once a finished master exists and only delivery remains:
  // a transient delivery failure must not burn a claim attempt
  // (that is how finished masters hit max-attempts and stranded).
  let deliveryPhase = false;
  const leaseAbort = new AbortController();
  const leaseLostError = () => driveClient.leaseLostError(
    row.taskId,
    leaseLostInfo?.reason || 'stolen'
  );
  const jobSignal = signal
    ? AbortSignal.any([signal, leaseAbort.signal])
    : leaseAbort.signal;
  // Park a lease loss: write lease-lost.json, clear our claim marker,
  // and report the job as lease-lost (never retryable). Never touches
  // the sheet row — it belongs to someone else now.
  const parkLeaseLoss = (reason) => {
    const why = reason || 'stolen';
    try {
      fs.writeFileSync(
        path.join(workDir, 'lease-lost.json'),
        JSON.stringify({
          jobId: job.jobId,
          taskId: row.taskId,
          title: row.title,
          worker: workerName,
          reason: why,
          at: new Date().toISOString()
        }, null, 2) + '\n',
        'utf8'
      );
    } catch { /* parking is best-effort */ }
    log.warn(`[DriveQueue] Job ${job.jobId} stopped: sheet lease lost (${why}). State parked in lease-lost.json; the sheet row was left untouched`);
    clearDriveClaimMarker(job.jobId);
    return { failed: { channelName: target.channelFolder.name, taskId: row.taskId, title: row.title, error: driveClient.leaseLostError(row.taskId, why).message, leaseLost: true, transient: false } };
  };
  try {
    if (target.sheetFile?.id) {
      leaseTimer = driveClient.startLeaseRenewalTimer(drive, {
        spreadsheetId: target.sheetFile.id,
        taskId: row.taskId,
        title: row.title,
        worker: workerName,
        nonce: extractClaimNonce(row),
        claimTime: row.claimTime,
        leaseMs,
        initialLeaseExpiry: row.leaseExpiry,
        rowNumber: row.rowNumber,
        onLeaseLost: (info) => {
          leaseLostInfo = info || { reason: 'stolen' };
          log.warn(`[DriveQueue] Sheet lease lost for ${row.taskId} (${leaseLostInfo.reason}) — stopping the job now; no further media/render/upload work, the sheet row is left alone`);
          leaseAbort.abort(leaseLostError());
        }
      });
    }
  } catch (error) {
    log.warn(`[DriveQueue] Could not start the sheet lease renewal timer for ${row.taskId}: ${error.message}`);
  }

  try {
    // Low-memory sweep BEFORE the render starts: only stale junk
    // goes; the active job's files (workDir) are always protected.
    // Synchronous and never throws; a failure here never blocks the job.
    try { runMemoryJanitor({ activeJobIds: [job.jobId] }); } catch { /* never blocks the job */ }
    let videoPath = '';
    const existingMaster = await findExistingDriveMaster(job, workDir);
    if (existingMaster) {
      log.info(`[DriveQueue] Delivering existing verified master for ${row.taskId || job.jobId} — no re-render`);
      await reportSheetProgress('90% · Validating existing master', true);
      videoPath = existingMaster;
    } else if (onlyExistingMaster) {
      throw Object.assign(new Error(`No verified finished master on disk for ${row.taskId || job.jobId}; delivery-only pass paused before inference`), {
        code: 'DRIVE_ORPHAN_MASTER_MISSING'
      });
    } else if (typeof executeOfflineRender === 'function') {
      await reportSheetProgress(`25% · Rendering in Drive queue (${workerName})`, true);
      const rendered = await executeOfflineRender(job, workDir, { signal: jobSignal, reportProgress: reportSheetProgress });
      videoPath = rendered.videoPath;
    } else {
      await reportSheetProgress('15% · Writing narration', true);
      const script = await scriptAdapter.generateScript(job, workDir, { signal: jobSignal });
      const scriptCheck = scriptAdapter.validateScript(script.scriptText, job);
      if (!scriptCheck.ok) throw new Error(scriptCheck.error);
      let videoProgress = 20;
      await reportSheetProgress('20% · Preparing narration audio and scenes', true);
      const resolvedStyle = resolveVideoStyle(job);
      const rendered = await videoAdapter.render(job, script.scriptText, workDir, {
        signal: jobSignal,
        attempt: attempts,
        onProgress: (evOrPct, detailArg) => {
          const rawPct = typeof evOrPct === 'number' ? evOrPct : (evOrPct?.percent ?? evOrPct?.progress);
          const rawDetail = typeof detailArg === 'string' ? detailArg : (evOrPct?.detail || '');
          // Progress is local to each adapter stage. During a single
          // attempt keep the last real high-water mark on stage changes.
          if (Number.isFinite(Number(rawPct))) {
            videoProgress = Math.max(videoProgress, Math.min(89, Math.round(Number(rawPct))));
          }
          const cleanDetail = String(rawDetail || 'Rendering video').replace(/^\[[^\]]+\]\s*/i, '').trim() || 'Rendering video';
          void reportSheetProgress(`${videoProgress}% · ${cleanDetail}`, false);
        }
      });
      await reportSheetProgress('90% · Validating rendered master', true);
      const masterCheck = await ffmpeg.validateVideoMaster(rendered.videoPath, job.targetDurationMinutes);
      if (!masterCheck.ok) throw new Error('Rendered master failed checks: ' + masterCheck.failures.join('; '));
      const manifestCheck = validateMasterManifest(rendered.videoPath, { jobId: job.jobId, engine: resolvedStyle.engine });
      if (!manifestCheck.ok) throw new Error('Rendered master failed provenance checks: ' + manifestCheck.reason);
      videoPath = rendered.videoPath;
    }

    // STRICT CLAIMS: never start the upload on a lost lease — the
    // master would land in Drive for a title another worker now owns.
    if (leaseLostInfo) throw leaseLostError();
    // F2 gate: a successful renewal is required immediately before
    // upload — a partitioned worker must not upload on an expired
    // lease another worker may have re-claimed.
    if (leaseTimer?.renewNow) {
      let gate;
      try {
        gate = await leaseTimer.renewNow();
      } catch (error) {
        leaseLostInfo = leaseLostInfo || { reason: 'renewal_deadline' };
        log.warn(`[DriveQueue] Pre-upload lease renewal failed for ${row.taskId} (${error.message}) — upload blocked, master parked`);
        throw leaseLostError();
      }
      if (!gate?.ok) {
        leaseLostInfo = leaseLostInfo || { reason: gate?.reason || 'stolen' };
        throw leaseLostError();
      }
    }
    deliveryPhase = true;
    // Save path: resolve again with creation enabled so a missing
    // Longs/Shorts folder is created now (scans never create folders,
    // and a legacy Videos target from the claim never receives saves).
    target = await driveClient.resolveChannelTarget(drive, {
      channelFolderId: target.channelFolder.id,
      videosFolderId: target.videosFolder.id,
      titlesSheetId: target.sheetFile?.id || '',
      videoMode: job.videoMode || job.drive?.videoMode || 'long',
      createMissingFolder: true
    });
    await reportSheetProgress(`95% · Uploading ${job.drive.targetFileName} to Drive ${target.destinationLabel || job.drive.videosFolderName || ''}`.trim(), true);
    // sessionFile persists the resumable-upload session beside the
    // job, so a VM reboot or network drop mid-upload resumes from
    // the finished master at the server's byte offset — never a
    // re-render, never a re-upload from byte 0.
    // Receipt-before-upload guard (VE011 fix): if the exact master bytes
    // already landed in Drive Videos (e.g. disconnected at 95% before sheet
    // settlement), record the receipt and settle COMPLETED instead of
    // re-uploading from byte 0.
    let uploaded = null;
    try {
      const videoBytes = fs.statSync(videoPath).size;
      if (videoBytes > 0 && typeof drive?.findByQuery === 'function') {
        // Receipt lookup uses bounded retries: a 'terminated'
        // lookup must not fail a delivery whose bytes may already be
        // in Drive (and must not burn the claim attempt).
        uploaded = await driveClient.withDriveRetry(() => driveReceipt.verifyDriveDelivery(drive, {
          parentId: target.videosFolder.id,
          name: job.drive.targetFileName,
          expectedBytes: videoBytes
        }), { maxAttempts: 3, signal: jobSignal });
        if (!uploaded && target.legacyVideosFolder?.id) {
          // Legacy 'Videos' receipt adoption: already-delivered longs
          // are never re-uploaded just because routing moved to Longs.
          uploaded = await driveClient.withDriveRetry(() => driveReceipt.verifyDriveDelivery(drive, {
            parentId: target.legacyVideosFolder.id,
            name: job.drive.targetFileName,
            expectedBytes: videoBytes
          }), { maxAttempts: 3, signal: jobSignal }).catch(() => null);
        }
      }
    } catch (error) {
      // A failed lookup is not evidence that a prior upload is absent.
      if (driveClient.isTransientDriveError(error) || error.status) throw error;
      uploaded = null;
    }
    if (uploaded) {
      log.info(`[DriveQueue] Master already in Drive (${job.drive.targetFileName}) — recording receipt and marking COMPLETED without re-uploading`);
    } else {
      let lastUploadPct = -1;
      uploaded = await drive.uploadFileResumable({
        parentId: target.videosFolder.id,
        name: job.drive.targetFileName,
        filePath: videoPath,
        mimeType: 'video/mp4',
        appProperties: {
          vidzeoType: job.videoMode === 'shorts' ? 'channel_short_video' : 'channel_video',
          vidzeoTaskId: String(row.taskId || ''),
          vidzeoChannelFolderId: target.channelFolder.id,
          vidzeoVideoMode: job.videoMode || 'long'
        },
        sessionFile: path.join(workDir, 'drive-upload-session.json'),
        signal: jobSignal,
        onProgress: ev => {
          const pct = Number(ev?.percent) || 0;
          if (pct >= lastUploadPct + 15 || pct === 100) {
            lastUploadPct = pct;
            const mappedPct = Math.max(95, Math.min(99, 95 + Math.round(pct * 0.04)));
            void reportSheetProgress(`${mappedPct}% · Uploading ${job.drive.targetFileName} (${pct}%)`, false);
          }
        }
      });
    }

    await drainWrites();
    // STRICT CLAIMS: the lease may have been lost DURING the upload
    // (the upload itself takes no abort signal). Re-verify ownership
    // before marking COMPLETED — writing it on a stolen row would
    // clobber the new owner's claim and mark their title done with
    // our file. A failed re-verification stops here: the uploaded
    // file stays in Drive (the owner's repair rule adopts a valid
    // master for the task), but we never touch the row.
    if (target.sheetFile?.id) {
      let stillOurs = false;
      try {
        const recheck = leaseTimer?.renewNow ? await leaseTimer.renewNow() : await driveClient.renewSheetRowLease(drive, {
          spreadsheetId: target.sheetFile.id,
          taskId: row.taskId,
          title: row.title,
          worker: workerName,
          nonce: extractClaimNonce(row),
          claimTime: row.claimTime,
          leaseMs,
          rowNumber: row.rowNumber
        });
        stillOurs = Boolean(recheck?.ok);
      } catch {
        stillOurs = false;
      }
      if (!stillOurs) {
        leaseLostInfo = leaseLostInfo || { reason: 'stolen' };
        throw leaseLostError();
      }
    }

    // Ownership guard (belt-and-braces after the post-upload renew
    // check above): if the row changed hands in the meantime, this
    // write is refused — and a refused COMPLETED write is a lease
    // loss, not a completion.
    const completedRes = await driveClient.updateSheetRowState(drive, {
      spreadsheetId: target.sheetFile.id,
      taskId: row.taskId,
      title: row.title,
      rowNumber: row.rowNumber,
      expectOwner: { worker: workerName, nonce: extractClaimNonce(row), claimTime: row.claimTime },
      patch: {
        status: 'COMPLETED',
        category: 'COMPLETED',
        museAction: 'SKIP_READY_IN_DRIVE',
        worker: workerName,
        progress: '100% · Saved in Drive Videos',
        videoLink: uploaded.webViewLink,
        completedAt: new Date().toISOString(),
        leaseExpiry: '',
        error: ''
      }
    });
    if (completedRes && completedRes.reason === 'not_owner') {
      leaseLostInfo = leaseLostInfo || { reason: 'stolen' };
      throw leaseLostError();
    }

    if (!completedRes?.ok) throw new Error('Drive upload saved but Sheet completion was not acknowledged');
    // Settled: the job is done, so the durable claim marker goes.
    // Mark the delivery complete LOCALLY first (Dec 8, 2026 —
    // autocontinue): without this, a finished job's progress.json
    // still says stage 'Drive' at 95-99% and the orphan scan cannot
    // tell it from a delivery that never landed — the divert would
    // re-scan it every minute forever. Stage 'completed' is terminal
    // (queueSnapshot treats it as such) and is the one stage the
    // orphan scan never matches. The 100% report goes in the durable
    // outbox too, so a restart can never replay the stale 95%
    // "uploading" event for a job that already landed. Both writes
    // are local-only: the sheet row was already marked COMPLETED
    // above, and reportSheetProgress must NOT be used here — it
    // would flip the row back to PROCESSING.
    try {
      appendDriveProgressEvent(workDir, job.jobId, {
        stage: 'Drive', progress: 100,
        detail: `100% · Saved in Drive Videos (${job.drive.targetFileName})`
      });
      const donePayload = JSON.stringify({
        stage: 'completed',
        progress: 100,
        detail: `100% · Saved in Drive Videos (${job.drive.targetFileName})`,
        updatedAt: new Date().toISOString()
      }) + '\n';
      for (const name of ['progress-checkpoint.json', 'progress.json']) {
        fs.writeFileSync(path.join(workDir, name), donePayload, 'utf8');
      }
    } catch { /* best-effort marker */ }
    // Delivery receipt (Dec 12, 2026 — reconnect reconciliation):
    // offline completions wrote sheet COMPLETED but no receipt, so
    // flushCompletedReceipts had nothing to replay when the CMS
    // returned. Same shape the CMS path writes; a CMS that has no
    // record for this drv_ id answers 404 and the receipt is
    // dropped — the sheet row remains the truth either way.
    try {
      fs.writeFileSync(path.join(workDir, 'drive-delivered.json'), JSON.stringify({
        jobId: job.jobId,
        attempt: Number(attempts) || 1,
        payload: {
          driveDelivery: {
            ok: true,
            fileId: uploaded.id,
            fileName: uploaded.name || job.drive.targetFileName,
            videoUrl: uploaded.webViewLink,
            bytes: Number(uploaded.size) || 0,
            channelFolderId: target.channelFolder.id,
            videosFolderId: target.videosFolder.id,
            sheetId: target.sheetFile?.id || '',
            taskId: String(row.taskId || '')
          }
        },
        savedAt: new Date().toISOString()
      }, null, 2) + '\n', 'utf8');
    } catch { /* receipt is best-effort; sheet COMPLETED already landed */ }
    // Quota (Dec 14, 2026): delivery verified (receipt + sheet
    // COMPLETED above) — prune heavy intermediates now, keep
    // master/manifest/script/checkpoints. Best-effort.
    try {
      const pruned = pruneDeliveredJob(workDir);
      if (pruned.pruned) log.info(`[Prune] ${job.jobId} delivered: freed ${Math.round(pruned.bytesFreed / 1048576)}MB of intermediates`);
    } catch { /* never blocks delivery */ }
    clearDriveClaimMarker(job.jobId);
    return {
      completed: {
        channelName: target.channelFolder.name,
        taskId: row.taskId,
        title: row.title,
        fileId: uploaded.id,
        fileName: uploaded.name || job.drive.targetFileName,
        videoUrl: uploaded.webViewLink
      }
    };
  } catch (err) {
    await drainWrites();
    // Priority repo-update / worker restart: keep the row PROCESSING and the
    // claim marker + checkpoints intact so the restarted daemon resumes right
    // from where it left off without burning an attempt or failing the title.
    if (signal?.aborted && !leaseLostInfo && err?.code !== 'DRIVE_LEASE_LOST') {
      log.info(`[DriveQueue] ${row.taskId} interrupted by worker restart/update; saved work and claim retained for automatic resume`);
      return { interrupted: { taskId: row.taskId, title: row.title, reason: 'worker_restart' } };
    }
    // STRICT CLAIMS — lease lost: STOP, park, and touch NOTHING on
    // the sheet. The row belongs to another worker now; the usual
    // QUEUED/UNCOMPLETED settle below would overwrite their claim
    // with our worker name and re-queue a title they are producing.
    // Park the state in lease-lost.json (checkpoints stay on disk for
    // the operator) and report the job as lease-lost, never as a
    // retryable failure — retrying it would produce a duplicate.
    if (leaseLostInfo || err?.code === 'DRIVE_LEASE_LOST') {
      return parkLeaseLoss(leaseLostInfo?.reason || err?.leaseReason || 'stolen');
    }
    // Quota park (Dec 8, 2026 — autocontinue): a full Drive parks
    // the delivery for retry instead of spinning. The master stays
    // on disk (never re-rendered), the row settles UNCOMPLETED with
    // the exact free/needed bytes (attempts counted honestly — this
    // attempt really happened), and the park file keeps the orphan
    // scan and the next claim from re-picking this title until the
    // park expires. The daemon moves on to the next deliverable job.
    // NOTE: a quota error is NOT transient (driveClient carves it
    // out of isTransientDriveError), so the settle below is
    // UNCOMPLETED, never QUEUED.
    let quotaParked = null;
    if (driveClient.isDriveQuotaError(err)) {
      const quota = (err && err.quota) || {};
      quotaParked = {
        neededBytes: Number(quota.neededBytes) || 0,
        freeBytes: Number(quota.freeBytes) || 0,
        limitBytes: Number(quota.limitBytes) || 0,
        usageBytes: Number(quota.usageBytes) || 0
      };
      autocontinue.writeQuotaPark(workDir, {
        jobId: job.jobId,
        taskId: row.taskId,
        title: row.title,
        ...quotaParked
      });
      log.warn(`[DriveQueue] QUOTA PARKED ${row.taskId} "${row.title}": need ${quotaParked.neededBytes} bytes, ${quotaParked.freeBytes} bytes free (limit ${quotaParked.limitBytes}, used ${quotaParked.usageBytes}) — delivery parked 30 min; moving on to the next job, master kept on disk`);
    }
    // A TRANSIENT or low-memory/render interruption (network down, Drive
    // 5xx/429, CMS 5xx, OOM / SIGKILL / MEMORY_PRESSURE_WAIT) must never fail
    // the job: the video goes back to QUEUED so the next pass retries it —
    // saved voiceover, media and verified render-chunks stay on disk and resume
    // from the exact interrupted chunk instead of restarting.
    const msg = String(err?.message || err || '');
    const memoryOrRenderInterrupted = err?.code === 'MEMORY_PRESSURE_WAIT'
      || /\b(MEMORY_PRESSURE_WAIT|ENOMEM|SIGKILL|SIGSEGV|out of memory|Cannot allocate memory|Allocation failed|JS heap|exit code 137|killed)\b|BLOCKED:.*available memory/i.test(msg)
      || (err?.retryable === true && /\b(Remotion|Chromium|Chrome|Target closed|Protocol error)\b/i.test(msg));
    const quotaHold = err?.code === 'PRESENTER_QUOTA';
    // Inference/script/syntax failures never fail the job or burn an
    // attempt (Dec 28): back to QUEUED, checkpoint retained, retry.
    const inferenceInterrupted = isInferenceClassError(err);
    const transient = !quotaHold && (inferenceInterrupted || driveClient.isTransientDriveError(err) || isTransientCmsError(err) || memoryOrRenderInterrupted || err?.code === 'DRIVE_ORPHAN_MASTER_MISSING');
    // Ownership guard on the settle, too: if the row changed hands
    // between our last renewal and this failure, the settle is refused
    // — and a refused settle is a lease loss, not a normal failure.
    const settleRes = await driveClient.updateSheetRowState(drive, {
      spreadsheetId: target.sheetFile.id,
      taskId: row.taskId,
      title: row.title,
      rowNumber: row.rowNumber,
      expectOwner: { worker: workerName, nonce: extractClaimNonce(row), claimTime: row.claimTime },
      // Delivery-phase transient (finished master, upload/receipt
      // blip): always back to QUEUED and refund this claim's attempt
      // increment — delivery retries must never push a finished
      // master into max-attempts exile (Dec 18 2026).
      patch: transient && (deliveryPhase || inferenceInterrupted || (Number(attempts) || 1) < driveClient.MAX_CLAIM_ATTEMPTS)
        ? {
            status: 'QUEUED',
            category: 'PENDING',
            museAction: 'PICK_NEXT',
            worker: '',
            ...((deliveryPhase || inferenceInterrupted) ? { attempts: String(Math.max(0, (Number(attempts) || 1) - 1)) } : {}),
            progress: inferenceInterrupted
              ? 'Queued — inference/script interruption, persistent retry from checkpoint (attempt not counted)'
              : memoryOrRenderInterrupted
              ? 'Queued — low-memory/render interruption, resuming from checkpoint'
              : deliveryPhase
                ? 'Queued — finished master delivery will retry (attempt not counted)'
                : 'Queued — transient error, will retry',
            claimTime: '',
            leaseExpiry: '',
            error: String(err?.message || err).slice(0, 300)
          }
        : {
            status: 'UNCOMPLETED',
            category: 'UNCOMPLETED',
            museAction: quotaHold ? 'WAIT_PRESENTER_QUOTA' : 'RETRY_UNCOMPLETED',
            worker: workerName,
            progress: quotaHold ? 'Waiting for presenter video budget' :
              Number(attempts) >= driveClient.MAX_CLAIM_ATTEMPTS ? 'Failed — attempt limit reached' : 'Failed — queued for retry',
            leaseExpiry: '',
            error: String(err?.message || err).slice(0, 300)
          }
    }).catch(() => ({ ok: false }));
    if (settleRes && settleRes.reason === 'not_owner') {
      return parkLeaseLoss('stolen');
    }
    // Settled for now (QUEUED for retry / UNCOMPLETED): the marker goes
    // so the next claim writes a fresh one. A restart before the next
    // claim resumes from the sheet row instead.
    clearDriveClaimMarker(job.jobId);
    return { failed: { channelName: target.channelFolder.name, taskId: row.taskId, title: row.title, error: String(err?.message || err), transient, ...(quotaParked ? { quotaParked: true, quota: quotaParked } : {}) } };
  } finally {
    if (leaseTimer) (leaseTimer.stop ? leaseTimer.stop() : clearInterval(leaseTimer));
    try { await cleanupAllStagesForJob(job.jobId); } catch {}
  }
}

async function runOfflineDriveQueue({
  drive,
  rootFolderId = '',
  channelName = '',
  channelFolderId = '',
  videoMode = '',
  count = 1,
  engine = '',
  durationMinutes = 0,
  voice = '',
  channelDefaults = [],
  retryUncompleted = false,
  queuedOnly = true,
  dryPick = false,
  claimJitterMs = null,
  preferTaskIds = [],
  preferTitles = [],
  excludeTaskIds = [],
  onlyPreferred = false,
  onlyExistingMaster = false,
  workerName = config.loadConfig()?.agentName || os.hostname() || 'muse-worker',
  signal,
  onProgress,
  executeOfflineRender = null
} = {}) {
  const maxCount = Math.max(1, Math.min(50, parseInt(count, 10) || 1));
  const completed = [];
  const failed = [];
  const skipped = [];
  const selectedQueue = [];
  const explicitChannel = Boolean(channelName || channelFolderId);
  const explicitVideoMode = String(videoMode || '').trim().toLowerCase();
  const preferIds = new Set((preferTaskIds || []).map(t => String(t || '').trim().toUpperCase()).filter(Boolean));
  const preferNames = new Set((preferTitles || []).map(t => String(t || '').trim().toLowerCase()).filter(Boolean));
  const isPreferredEntry = (entry) => Boolean(entry && (
    preferIds.has(String(entry.row?.taskId || '').trim().toUpperCase())
    || preferNames.has(String(entry.row?.title || '').trim().toLowerCase())
  ));
  let resolvedChannelName = channelName;
  let resolvedChannelFolderId = channelFolderId;
  let resolvedVideoMode = explicitVideoMode;
  // Quota parks (Dec 8, 2026 — autocontinue): titles whose delivery
  // failed on a full Drive are excluded from this invocation's claims
  // until their park expires, so the queue moves on to the next
  // deliverable job instead of re-claiming the same title every pass.
  const quotaParkMs = Math.max(1000, Number(process.env.MUSE_DRIVE_QUOTA_PARK_MS) || autocontinue.QUOTA_PARK_MS_DEFAULT);
  const quotaParks = autocontinue.readQuotaParks(config.WORK_ROOT, { parkMs: quotaParkMs });
  const excludedTaskIds = [...new Set([
    ...(excludeTaskIds || []).map(t => String(t || '').trim()).filter(Boolean),
    ...[...quotaParks.keys()].filter(Boolean)
  ])];

  for (let pass = 0; pass < maxCount; pass += 1) {
    if (signal?.aborted) break;
    if (!explicitChannel && rootFolderId) {
      const nextChan = await selectNextRootChannelCandidate(drive, rootFolderId, { retryUncompleted, queuedOnly, workerName, preferTaskIds, preferTitles, excludeTaskIds: excludedTaskIds, onlyPreferred });
      if (!nextChan) break;
      resolvedChannelName = nextChan.channelName;
      resolvedChannelFolderId = nextChan.channelFolderId;
      resolvedVideoMode = explicitVideoMode || nextChan.videoMode || 'long';
    }
    const state = await withQueueRetry(() => inspectChannelDriveState(drive, {
      rootFolderId,
      channelName: resolvedChannelName,
      channelFolderId: resolvedChannelFolderId,
      videoMode: resolvedVideoMode || 'long',
      repairSheet: !dryPick
    }));
    const { target, classifiedRows, mp4ByTaskId } = state;

    if (pass === 0) {
      for (const entry of classifiedRows) {
        if (!entry.classification.pickable) {
          skipped.push({ taskId: entry.row.taskId, title: entry.row.title, category: entry.classification.category });
        }
        // Loud max-attempts (Dec 8, 2026 — autocontinue): a row at
        // MAX_CLAIM_ATTEMPTS is never picked again, so it must be
        // NAMED once per pass — a human has to reset attempts in the
        // sheet. Silently skipping it would lose the title exactly
        // the way VE010 was nearly lost.
        const attempts = parseInt(entry.row.attempts, 10) || 0;
        if (entry.classification.category === 'UNCOMPLETED' && attempts >= driveClient.MAX_CLAIM_ATTEMPTS) {
          log.warn(`[DriveQueue] MAX-ATTEMPTS: ${entry.row.taskId} "${entry.row.title}" is at ${attempts}/${driveClient.MAX_CLAIM_ATTEMPTS} attempts — it will never be picked again until a human resets attempts in the sheet; skipping, not dropping silently`);
        }
        // Loud quota-park (Dec 8, 2026 — autocontinue): a parked
        // title is excluded from this pass by the quota park, with
        // the exact free/needed bytes and the park expiry, so the
        // operator knows WHEN it retries.
        const parkKey = String(entry.row.taskId || '').trim().toUpperCase();
        if (parkKey && quotaParks.has(parkKey)) {
          const park = quotaParks.get(parkKey);
          const parkedMs = Date.parse(String(park.parkedAt || ''));
          const until = Number.isFinite(parkedMs) ? new Date(parkedMs + quotaParkMs).toISOString() : 'unknown';
          log.warn(`[DriveQueue] QUOTA-PARKED: ${entry.row.taskId} "${entry.row.title}" needs ${Number(park.neededBytes) || 0} bytes, ${Number(park.freeBytes) || 0} bytes free — parked until ${until}; skipping until then`);
        }
      }
    }

    // A dry pick is a READ-ONLY probe: it lists what would be
    // picked and never resumes, claims, marks, or renders — the
    // own-lease resume below must not fire for it (Nov 30, 2026:
    // a --dry-pick probe otherwise started producing TC018).
    const rawOwnLease = ownLeaseEntry(classifiedRows.filter(e => !excludedTaskIds.includes(String(e.row.taskId || '').toUpperCase())), workerName);
    const ownLease = rawOwnLease && (!onlyPreferred || isPreferredEntry(rawOwnLease)) ? rawOwnLease : null;
    const rawOrderedCandidates = driveClient.orderedSheetCandidates(classifiedRows, { queuedOnly, retryUncompleted, preferTaskIds, preferTitles, excludeTaskIds: excludedTaskIds });
    const orderedCandidates = onlyPreferred ? rawOrderedCandidates.filter(isPreferredEntry) : rawOrderedCandidates;
    const nextEntry = orderedCandidates[0] || null;
    if (!nextEntry && !ownLease) break;

    if (dryPick) {
      for (const e of orderedCandidates.slice(0, maxCount)) {
        selectedQueue.push({
          channelName: target.channelFolder.name,
          taskId: e.row.taskId,
          title: e.row.title,
          category: e.classification.category,
          queuedPriority: Boolean(e.classification.queuedPriority),
          museAction: e.classification.museAction,
          targetFileName: driveFileName(e.row.title, e.row.taskId),
          videosFolderId: target.videosFolder.id
        });
      }
      break;
    }

    // TC010 resume (Nov 30, 2026): a row WE claimed with a lease that
    // is still valid is our own unfinished job from a previous (dead)
    // process — the sheet row is the only copy that survives when no
    // marker was written (pre-fix claims). Resume it in place: same
    // jobId / workDir, no new claim, claimTime and attempts unchanged.
    // A live process holding a marker (same job or a different one)
    // means one video is already producing — this pass does nothing.
    if (ownLease) {
      const resumeJob = buildOfflineDriveJob({
        target,
        row: ownLease.row,
        channelName: target.channelFolder.name,
        engine,
        durationMinutes,
        voice,
        rootFolderId,
        channelDefaults
      });
      const active = config.readActiveJob();
      if (active && active.executorPid !== process.pid && require('./processIdentity').alive(Number(active.executorPid), active)) break;
      const resumeWorkDir = config.workDir(resumeJob.jobId);
      fs.mkdirSync(resumeWorkDir, { recursive: true });
      log.info(`[DriveQueue] Resuming own lease ${ownLease.row.taskId || resumeJob.jobId}: ${resumeJob.title} (claimed ${ownLease.row.claimTime || 'unknown'}, lease to ${ownLease.row.leaseExpiry || 'unknown'})`);
      writeDriveClaimMarker(resumeJob, {
        spreadsheetId: target.sheetFile.id,
        channelFolderId: target.channelFolder.id,
        videosFolderId: target.videosFolder.id,
        row: ownLease.row,
        workerName,
        nonce: extractClaimNonce(ownLease.row),
        attempts: parseInt(ownLease.row.attempts, 10) || 1
      });
      const resumeOutcome = await executeDriveJob({
        drive,
        target,
        row: ownLease.row,
        job: resumeJob,
        workDir: resumeWorkDir,
        workerName,
        attempts: parseInt(ownLease.row.attempts, 10) || 1,
        signal,
        onProgress,
        executeOfflineRender,
        onlyExistingMaster
      });
      if (resumeOutcome.completed) completed.push(resumeOutcome.completed);
      else failed.push(resumeOutcome.failed);
      continue;
    }


    // Shared-pool strict 1-by-1 claiming: never pre-divide or bulk-mark
    // queued rows onto one worker ahead of claiming. Transition at most the
    // single row about to be claimed through QUEUED -> PROCESSING -> COMPLETED.
    if (!queuedOnly && orderedCandidates[0] && String(orderedCandidates[0].row.status || '').trim().toUpperCase() !== 'QUEUED') {
      await driveClient.updateSheetRowState(drive, {
        spreadsheetId: target.sheetFile.id,
        taskId: orderedCandidates[0].row.taskId,
        title: orderedCandidates[0].row.title,
        rowNumber: orderedCandidates[0].row.rowNumber,
        patch: { status: 'QUEUED', category: 'PENDING', museAction: 'PICK_NEXT' }
      }).catch(() => {});
    }
    let claimRes;
    try {
      claimRes = await withQueueRetry(() => driveClient.claimNextSheetRow(drive, {
        spreadsheetId: target.sheetFile.id,
        workerName,
        mp4ByTaskId,
        retryUncompleted,
        queuedOnly,
        preferTaskIds,
        preferTitles,
        onlyPreferred,
        excludeTaskIds: excludedTaskIds,
        lockFolderId: target.channelFolder.id,
        jitterMs: claimJitterMs != null ? claimJitterMs : (executeOfflineRender ? 0 : null)
      }));
    } catch (error) {
      log.warn(`[DriveQueue] Sheet claim failed after retries (${error.message}); stopping this pass — the queue is retried on the next pass`);
      break;
    }
    if (!claimRes.claimed || !claimRes.row) {
      if (claimRes.raceYielded) continue;
      break;
    }
    const row = claimRes.row;
    const attempts = claimRes.attempts || ((parseInt(row.attempts, 10) || 0) + 1);

    const job = buildOfflineDriveJob({
      target,
      row,
      channelName: target.channelFolder.name,
      engine,
      durationMinutes,
      voice,
      rootFolderId,
      channelDefaults
    });
    const workDir = config.workDir(job.jobId);
    fs.mkdirSync(workDir, { recursive: true });
    // Resume across re-claim (Dec 7, 2026): this row may be the same
    // title re-queued under a new row number, with a previous
    // attempt's verified checkpoints still on disk. Adopt them into
    // the new dir now — after the strict claim above, so a rival-held
    // lease never reaches this point — and the existing checkpoint
    // machinery resumes media/render instead of redoing them.
    const adopted = adoptPriorAttemptCheckpoints(job, workDir);
    if (adopted) {
      log.info(`[DriveQueue] Adopted prior attempt ${adopted.priorJobId} checkpoints into ${job.jobId} (${adopted.tier}, ${adopted.copiedFiles} files, ${adopted.mediaShots} verified media shots)`);
    }
    log.info(`[DriveQueue] Producing ${job.taskId || job.jobId}: ${job.title} -> ${target.channelFolder.name}/Videos/${job.drive.targetFileName}`);

    // Durable claim marker BEFORE any script/media work (TC010, Nov 30,
    // 2026): the sheet row alone does not survive a daemon restart as a
    // resume — the new process must find this job in work/active-job.json.
    writeDriveClaimMarker(job, {
      spreadsheetId: target.sheetFile.id,
      channelFolderId: target.channelFolder.id,
      videosFolderId: target.videosFolder.id,
      row,
      workerName,
      nonce: claimRes.nonce || '',
      attempts
    });

    // Claim lock heartbeat (touch every lease/3) + release on settle,
    // whatever the outcome — an orphaned lock would block the title
    // for a full lease.
    const lockHeartbeat = driveClaimLock.startClaimLockHeartbeat(drive, claimRes.claimLock);
    let outcome;
    try {
      outcome = await executeDriveJob({
        drive,
        target,
        row,
        job,
        workDir,
        workerName,
        attempts,
        signal,
        onProgress,
        executeOfflineRender,
        onlyExistingMaster
      });
    } finally {
      lockHeartbeat?.stop?.();
      await driveClaimLock.releaseClaimLock(drive, claimRes.claimLock);
    }
    if (outcome.completed) completed.push(outcome.completed);
    else {
      failed.push(outcome.failed);
      if (outcome.failed?.taskId && !excludedTaskIds.includes(outcome.failed.taskId)) {
        excludedTaskIds.push(outcome.failed.taskId);
      }
    }
  }

  return {
    ok: failed.length === 0,
    channelName: resolvedChannelName || '',
    completedCount: completed.length,
    failedCount: failed.length,
    skippedCount: skipped.length,
    ...(dryPick ? { picks: selectedQueue } : {}),
    completed,
    failed
  };
}

module.exports = {
  inspectChannelDriveState,
  listRootChannels,
  selectNextRootChannelCandidate, sharedDiscovery, sharedDiscoveryWithoutCatalog,
  validateDiscoveredScans, connectorDiscoveryScans,
  summarizeChannelScan,
  scanFailureReason,
  formatDriveScanSummary,
  runPublishedCleanupPass,
  buildOfflineDriveJob,
  runOfflineDriveQueue,
  executeDriveJob,
  findExistingDriveMaster,
  ownLeaseEntry,
  extractClaimNonce,
  adoptPriorAttemptCheckpoints,
  verifyPriorAttempt,
  driveJobSlug,
  countVerifiedMediaShots,
  writeDriveClaimMarker,
  clearDriveClaimMarker,
  driveClaimDigest,
  readDriveProgressOutbox,
  appendDriveProgressEvent
};
