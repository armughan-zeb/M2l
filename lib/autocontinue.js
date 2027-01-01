'use strict';

/**
 * Autocontinue + hungry queue claiming (Dec 8, 2026 — VE010).
 *
 * Live cost: VE010 ("How Every GTA Villain Died") was at 74% render
 * when its sheet lease expired during a daemon outage. The job was
 * dropped, the worker moved on to a fresh After Death video, and the
 * 74% of verified local work sat stranded — the existing orphan scan
 * only covers FINISHED masters, so an in-progress job with
 * checkpoints but no live claim was invisible to the poll loop. The
 * same night the daemon produced one video in hours (CR013) while
 * three finished masters waited on a full Drive, because nothing
 * re-attempted a claim the moment a job settled.
 *
 * This module is the third auto-recovery pillar (after daemon
 * liveness + pool self-heal). It is deliberately free of requires
 * from the repo libs (fs/path only) so jobRunner and driveQueue can
 * both use it without a require cycle:
 *
 *   - findStuckDriveJobs: local work dirs with verified media
 *     checkpoints but no finished master and no live claim — the
 *     VE010 shape. A lease-lost tombstone does NOT exclude a dir:
 *     the tombstone blocks retrying the SAME attempt, but the title
 *     is re-claimable as a NEW attempt and the checkpoints are
 *     adoptable (adoptPriorAttemptCheckpoints excludes only the
 *     tombstone file itself).
 *   - quota-park helpers: a Drive-quota failure parks a delivery for
 *     30 minutes (drive-quota-parked.json beside the job). Parked
 *     work is skipped by the orphan/stuck scans AND by the sheet
 *     claim (excludeTaskIds), so the queue moves on to the next
 *     deliverable job instead of spinning on a full Drive.
 *   - orderStuckWork: the poll-loop priority — finished masters
 *     first (oldest), then stuck in-progress jobs (oldest), then
 *     fresh queue work.
 *   - shouldWarmNextDriveScan: the hungry-claim bound — warm the
 *     next Drive scan only when a job just settled and no scan is
 *     running and no candidate is cached. One background scan at
 *     most; never a hot loop.
 */

const fs = require('fs');
const path = require('path');

// A quota-parked delivery is not retried for 30 minutes (env override
// MUSE_DRIVE_QUOTA_PARK_MS in the daemon; the pure helpers take it as
// a parameter). Long enough to let a human free Drive space, short
// enough that a freed Drive resumes deliveries on its own.
const QUOTA_PARK_MS_DEFAULT = 30 * 60 * 1000;
const QUOTA_PARK_FILE = 'drive-quota-parked.json';
// Delivery park (Dec 12, 2026 — head-of-line blocking): a finished
// master whose delivery fails transiently (CMS down, Drive fetch
// failed) parks beside the job with exponential backoff and the
// active-job marker is cleared, so the worker claims the next job
// instead of seven accepted jobs waiting behind one blocked
// delivery. The orphan scan re-admits the master once the park
// expires; a CMS re-dispatch retries it sooner.
const DELIVERY_PARK_FILE = 'delivery-parked.json';
const DELIVERY_PARK_BASE_MS_DEFAULT = 2 * 60 * 1000;
const DELIVERY_PARK_MAX_MS = 30 * 60 * 1000;
// A finished master whose progress has not moved in 10 minutes is
// stuck, not live: the same activity window the watchdog uses
// (lib/watchdogIdle.js DEFAULT_RECENT_ACTIVITY_MS).
const ORPHAN_STALE_MS = 10 * 60 * 1000;

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// Count verified media shots in a work dir: the same rule adoption
// uses (driveQueue.countVerifiedMediaShots) — a checkpoint shot
// counts only when its asset file is really on disk at >= 1 KB.
function countVerifiedMediaShots(dir) {
  try {
    const ckpt = readJsonFile(path.join(dir, 'documentary-project', 'media-checkpoint.json'));
    const shots = (ckpt && typeof ckpt.shots === 'object' && ckpt.shots) || {};
    let n = 0;
    for (const entry of Object.values(shots)) {
      const assetPath = entry && typeof entry.assetPath === 'string' ? entry.assetPath : '';
      if (!assetPath) continue;
      try {
        const full = path.join(dir, 'documentary-project', 'public', assetPath);
        if (fs.statSync(full).isFile() && fs.statSync(full).size >= 1024) n += 1;
      } catch { /* a missing asset is not verified */ }
    }
    return n;
  } catch {
    return 0;
  }
}

function readDriveJobIdentity(dir) {
  const saved = readJsonFile(path.join(dir, 'drive-job.json'));
  if (!saved || typeof saved !== 'object') return { taskId: '', title: '', source: '' };
  return {
    taskId: String(saved.taskId || ''),
    title: String(saved.title || ''),
    source: String(saved.source || '')
  };
}

function readProgress(dir) {
  const progress = readJsonFile(path.join(dir, 'progress.json'));
  if (!progress || typeof progress !== 'object') return { stage: '', progress: 0, detail: '', updatedAt: '' };
  return {
    stage: String(progress.stage || ''),
    progress: Number(progress.progress) || 0,
    detail: String(progress.detail || ''),
    updatedAt: String(progress.updatedAt || '')
  };
}

// --- quota park ------------------------------------------------------------

function readQuotaPark(dir) {
  const park = readJsonFile(path.join(dir, QUOTA_PARK_FILE));
  if (!park || typeof park !== 'object') return null;
  return park;
}

function isQuotaParkedDir(dir, nowMs = Date.now(), parkMs = QUOTA_PARK_MS_DEFAULT) {
  const park = readQuotaPark(dir);
  if (!park) return false;
  const parkedMs = Date.parse(String(park.parkedAt || ''));
  if (!Number.isFinite(parkedMs)) return false;
  return nowMs - parkedMs < Math.max(1000, Number(parkMs) || QUOTA_PARK_MS_DEFAULT);
}

function writeQuotaPark(dir, { jobId = '', taskId = '', title = '', neededBytes = 0, freeBytes = 0, limitBytes = 0, usageBytes = 0, parkedAt = new Date().toISOString() } = {}) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, QUOTA_PARK_FILE), JSON.stringify({
      jobId: String(jobId || ''),
      taskId: String(taskId || ''),
      title: String(title || ''),
      neededBytes: Number(neededBytes) || 0,
      freeBytes: Number(freeBytes) || 0,
      limitBytes: Number(limitBytes) || 0,
      usageBytes: Number(usageBytes) || 0,
      parkedAt: String(parkedAt || new Date().toISOString())
    }, null, 2) + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}

// Fresh quota parks across the whole work root, keyed by upper-cased
// task id ('' when the park carries no task id). The sheet-claim
// layer uses this to exclude parked titles from the next claim.
function readQuotaParks(workRoot, { nowMs = Date.now(), parkMs = QUOTA_PARK_MS_DEFAULT } = {}) {
  const parks = new Map();
  let entries;
  try {
    entries = fs.readdirSync(workRoot, { withFileTypes: true });
  } catch {
    return parks;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(workRoot, entry.name);
    if (!isQuotaParkedDir(dir, nowMs, parkMs)) continue;
    const park = readQuotaPark(dir);
    if (!park) continue;
    parks.set(String(park.taskId || '').trim().toUpperCase(), {
      ...park,
      jobId: entry.name,
      dir
    });
  }
  return parks;
}

// --- delivery park -----------------------------------------------------------

function readDeliveryPark(dir) {
  const park = readJsonFile(path.join(dir, DELIVERY_PARK_FILE));
  if (!park || typeof park !== 'object') return null;
  return park;
}

function isDeliveryParkedDir(dir, nowMs = Date.now()) {
  const park = readDeliveryPark(dir);
  if (!park) return false;
  const retryMs = Date.parse(String(park.retryAfter || ''));
  if (!Number.isFinite(retryMs)) return false;
  return nowMs < retryMs;
}

function writeDeliveryPark(dir, { jobId = '', taskId = '', title = '', error = '', baseMs = 0, nowMs = Date.now() } = {}) {
  try {
    const prev = readDeliveryPark(dir);
    const count = (Number(prev?.count) || 0) + 1;
    const base = Math.max(1000, Number(baseMs) || Number(process.env.MUSE_DELIVERY_PARK_MS) || DELIVERY_PARK_BASE_MS_DEFAULT);
    const backoffMs = Math.min(DELIVERY_PARK_MAX_MS, base * (2 ** (count - 1)));
    const park = {
      jobId: String(jobId || ''),
      taskId: String(taskId || ''),
      title: String(title || ''),
      error: String(error || '').slice(0, 300),
      count,
      parkedAt: new Date(nowMs).toISOString(),
      retryAfter: new Date(nowMs + backoffMs).toISOString()
    };
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, DELIVERY_PARK_FILE), JSON.stringify(park, null, 2) + '\n', 'utf8');
    return park;
  } catch {
    return null;
  }
}

function clearDeliveryPark(dir) {
  try { fs.rmSync(path.join(dir, DELIVERY_PARK_FILE), { force: true }); } catch { /* ignore */ }
}

// --- stuck in-progress jobs ------------------------------------------------

function findStuckDriveJobs(workRoot, { activeJobIds = new Set(), nowMs = Date.now(), quotaParkMs = QUOTA_PARK_MS_DEFAULT } = {}) {
  const found = [];
  let entries;
  try {
    entries = fs.readdirSync(workRoot, { withFileTypes: true });
  } catch {
    return found;
  }
  const active = activeJobIds instanceof Set ? activeJobIds : new Set(activeJobIds || []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (active.has(entry.name)) continue;
    const dir = path.join(workRoot, entry.name);
    // Delivered already: nothing to resume.
    if (fs.existsSync(path.join(dir, 'drive-delivered.json'))) continue;
    // A finished master is orphan territory (deliver first), not a
    // stuck in-progress job — even when its upload never started.
    try {
      const master = fs.statSync(path.join(dir, 'video.mp4'));
      if (master.isFile() && master.size > 0) continue;
    } catch { /* no master — the stuck-progress shape */ }
    // Superseded by a newer attempt (adoption copied its checkpoints
    // there) — the title is visible through the new dir, not this one.
    if (fs.existsSync(path.join(dir, 'superseded-by.json'))) continue;
    // A fresh quota park means "Drive is full, do not touch this
    // again yet" — the park expiry re-admits it.
    if (isQuotaParkedDir(dir, nowMs, quotaParkMs)) continue;
    const mediaShots = countVerifiedMediaShots(dir);
    if (mediaShots <= 0) continue;
    const { taskId, title, source } = readDriveJobIdentity(dir);
    const progress = readProgress(dir);
    found.push({
      jobId: entry.name,
      taskId,
      title,
      source,
      mediaShots,
      hasLeaseLost: fs.existsSync(path.join(dir, 'lease-lost.json')),
      stage: progress.stage,
      progress: progress.progress,
      detail: progress.detail,
      updatedAt: progress.updatedAt
    });
  }
  found.sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)));
  return found;
}

// --- Supabase stuck-job resume (Jan 1, 2027 — BF011) -----------------------
//
// A Supabase-sourced job (q_* id, drive-job source 'supabase') has NO
// sheet row, so the Drive onlyPreferred pass can never re-claim it.
// Its only resume path is claimNext({ preferJobId }) re-leasing it in
// the backend. That preference used to come ONLY from
// work/active-job.json; when the marker was gone (BF011 parked at
// director 62% with 240 verified shots, marker missing after the
// Dec 31 stop/restart), preferJobId was null, the backend never
// returned the job, and the poll loop spun silently. Stuck local
// q_* jobs with verified checkpoints are therefore resume
// candidates in their own right, marker or no marker.
function isSupabaseStuckJob(job) {
  if (!job || !/^q_[a-z0-9]+$/i.test(String(job.jobId || ''))) return false;
  const source = String(job.source || '').trim().toLowerCase();
  return source === 'supabase' || source === '';
}

// Resume order: most-progressed first; ties go to the most recently
// active job (the last job this worker was running — BF011 at 62%
// ahead of equally-progressed older jobs), then most verified shots.
// Candidates already preferred within retryMs are skipped so a
// backend that will not re-lease one job (terminal / max-attempts /
// leased elsewhere) rotates to the next stuck job and then to fresh
// work instead of blocking the queue on a dead preference forever.
const SUPABASE_PREFER_RETRY_MS_DEFAULT = 10 * 60 * 1000;
function orderSupabaseResumeCandidates(stuckJobs = [], { excludeJobIds = new Set(), triedAtByJobId = new Map(), nowMs = Date.now(), retryMs = SUPABASE_PREFER_RETRY_MS_DEFAULT } = {}) {
  const exclude = excludeJobIds instanceof Set ? excludeJobIds : new Set(excludeJobIds || []);
  const tried = triedAtByJobId instanceof Map ? triedAtByJobId : new Map(Object.entries(triedAtByJobId || {}));
  return (stuckJobs || [])
    .filter(job => isSupabaseStuckJob(job) && !exclude.has(job.jobId))
    .filter(job => {
      const triedAt = Number(tried.get(job.jobId)) || 0;
      return !triedAt || nowMs - triedAt >= Math.max(1000, Number(retryMs) || SUPABASE_PREFER_RETRY_MS_DEFAULT);
    })
    .slice()
    .sort((a, b) =>
      (Number(b.progress) || 0) - (Number(a.progress) || 0)
      || String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
      || (Number(b.mediaShots) || 0) - (Number(a.mediaShots) || 0));
}

// --- priority ordering -----------------------------------------------------
//
// Deliver finished masters first (oldest first — the longest-waiting
// delivery has waited longest), then resume stuck in-progress jobs
// (oldest first), and only then claim fresh queue work. The returned
// preferTaskIds / preferTitles are the claim-scan boost keys: a stuck
// title is preferred over a fresh QUEUED row in the stuck divert
// only — the default claim order is unchanged when no preference is
// passed, and the strict claim (fresh re-read + nonce handshake)
// still governs every claim.
function orderStuckWork({ orphans = [], stuckJobs = [] } = {}) {
  const items = [
    ...orphans.map(o => ({ kind: 'orphan', ...o })),
    ...stuckJobs.map(s => ({ kind: 'stuck', ...s }))
  ];
  const taskIds = [];
  const titles = [];
  for (const item of items) {
    if (String(item.taskId || '').trim()) taskIds.push(String(item.taskId).trim());
    if (String(item.title || '').trim()) titles.push(String(item.title).trim());
  }
  return { items, taskIds, titles, total: items.length };
}

// Hungry claiming, bounded: warm the next Drive candidate scan only
// when a job just settled AND no scan is already running AND no
// candidate is cached. Anything else would stack background scans or
// re-scan while a candidate waits — a hot loop by another name.
function shouldWarmNextDriveScan({ ranJob = false, scanRunning = false, hasCandidate = false } = {}) {
  return Boolean(ranJob) && !scanRunning && !hasCandidate;
}

module.exports = {
  QUOTA_PARK_MS_DEFAULT,
  QUOTA_PARK_FILE,
  ORPHAN_STALE_MS,
  countVerifiedMediaShots,
  readQuotaPark,
  isQuotaParkedDir,
  writeQuotaPark,
  readQuotaParks,
  DELIVERY_PARK_FILE,
  readDeliveryPark,
  isDeliveryParkedDir,
  writeDeliveryPark,
  clearDeliveryPark,
  findStuckDriveJobs,
  isSupabaseStuckJob,
  orderSupabaseResumeCandidates,
  SUPABASE_PREFER_RETRY_MS_DEFAULT,
  orderStuckWork,
  shouldWarmNextDriveScan
};
