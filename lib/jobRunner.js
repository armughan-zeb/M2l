'use strict';

/**
 * One Muse job from claim to delivered artifacts.
 *
 * Checkpoints live in work/<jobId>/:
 *   job.json          exact dispatched payload plus its digest
 *   script.txt        accepted narration
 *   video.mp4         local copy of the rendered master
 *   thumbnail.jpg     delivered thumbnail
 *   video-meta.json   bytes/sha256/digest of the saved master
 *
 * A retry of the same run reuses these files. A materially different payload
 * archives the old folder instead of deleting it.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const log = require('./log');
const scriptAdapter = require('../adapters/script');
const videoAdapter = require('../adapters/video');
const thumbnailAdapter = require('../adapters/thumbnail');
const ffmpeg = require('./ffmpeg');
const { validateMasterManifest } = require('./masterManifestGuard');
const { resolveVideoStyle, resolveVideoMode } = require('./videoStyle');
const { sleep } = require('./sleep');
const { cleanupStage, cleanupAllStagesForJob } = require('./stageCleanup');
const { isTransientCmsError, retryDelayMs, cmsRetryOptions } = require('./cmsRetry');
const { isInferenceClassError } = require('./failureClass');
const driveClient = require('./driveClient');
const driveQueue = require('./driveQueue');
const driveReceipt = require('./driveReceipt');
const autocontinue = require('./autocontinue');
const { pruneDeliveredJob } = require('./pruneDelivered');
const { driveFileName } = require('./driveNaming');

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

// THUMBNAILS SKIPPED (Nov 10, 2026): this worker delivers script + video
// only — no thumbnail generation, no thumbnail upload. VIDZEO_SKIP_THUMBNAILS=1
// is the package default (Dockerfile / docker-compose.yml / setup.sh .env).
// An explicit per-call `skipThumbnail` option (from --skip-thumbnail) wins
// over the env var. If the CMS ever rejects a delivery without a thumbnail,
// the fallback is a single frame-grab — see AGENT_TRAINING.md — not a
// thumbnail pipeline.
function thumbnailsSkipped() {
  const envVal = String(process.env.VIDZEO_SKIP_THUMBNAILS ?? '1').trim();
  return envVal !== '0' && envVal !== 'false';
}

function payloadDigest(job) {
  return materialDigest(job);
}

// RESUME RULE (Nov 10, 2026 — BNSF incident, job r_mw85awoskks8lh):
// same job ID = same job. The CMS re-stamped ONLY `createdAt` when it
// re-dispatched a finished job, and the old raw-JSON digest treated that
// as a different job: prepareWorkDir archived the finished work and the
// daemon re-rendered ~2.5h of video that already existed. The digest must
// therefore identify the job's MATERIAL content, never CMS bookkeeping.
// Volatile fields are stripped at every depth and keys are sorted, so two
// dispatches of the same job hash identically regardless of field order.
// (Dec 10, 2026 — CR013, job r_mxd8xz1nhlyasd: the CMS re-dispatched a
// finished 585s master with ONLY `channel.channelTitles[].status` changed
// — queue states of SIBLING titles in the same channel — and the daemon
// archived the verified master and re-rendered the whole video. Sibling
// title statuses are CMS bookkeeping, not this job's content, so the
// whole `channelTitles` snapshot is volatile: the job's own row state
// is read from the sheet, never from this payload snapshot.)
const VOLATILE_PAYLOAD_FIELDS = new Set([
  'createdAt', 'updatedAt', 'dispatchedAt', 'claimedAt', 'startedAt',
  'attempt', 'runId', 'resumeScript', 'channelTitles',
  // Dec 11 deep fix: claim/queue bookkeeping the CMS re-stamps on
  // every dispatch. None of these change what the video IS; treating
  // them as material archived finished masters and re-rendered them.
  'status', 'progress', 'worker', 'workerId', 'assignedWorker',
  'leaseExpiry', 'claimTime', 'attempts', 'heartbeatAt', 'lastHeartbeatAt',
  'lastProgressAt', 'queuePosition'
]);

function canonicalPayload(value) {
  if (Array.isArray(value)) return value.map(canonicalPayload);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (VOLATILE_PAYLOAD_FIELDS.has(key)) continue;
      out[key] = canonicalPayload(value[key]);
    }
    return out;
  }
  return value;
}

function materialDigest(job) {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalPayload(job)), 'utf8').digest('hex');
}

// Pre-Nov-10 digest (raw JSON, order- and timestamp-sensitive). Only used
// as a transition accept-list: work written before this change carries the
// raw digest in job.json / video-meta.json, and it must still be recognised
// as the same job until it is re-labelled by a run of the new code.
function legacyPayloadDigest(job) {
  return crypto.createHash('sha256').update(JSON.stringify(job), 'utf8').digest('hex');
}

function readJson(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); }
  catch { return null; }
}

// Checkpoint writes are atomic (temp + fsync + rename, lib/config.js):
// a VM reboot mid-write used to leave a torn job.json / video-meta.json
// behind, and the resume path reads these files to decide whether to
// reuse the script and the master.
function writeJson(filePath, value) {
  config.writeJsonAtomic(filePath, value);
}

// How many recent daemon log lines ride along with every CMS progress
// call (see lib/log.js). The CMS job page shows them next to the stage.
const PROGRESS_LOG_LINES = Math.max(1, Math.min(100, Number(process.env.MUSE_PROGRESS_LOG_LINES) || 30));

function progressCheckpointFile(directory) {
  return path.join(directory, 'progress.json');
}

/**
 * The live stage checkpoint: stage/progress/detail, rewritten atomically
 * on every report() — i.e. on every stage transition AND on every Vidnets
 * poll update during the render — not just at claim/render time. A daemon
 * killed mid-render (VM reboot, SIGKILL) leaves an accurate pointer
 * behind, so the resume probe reports where the job really was instead
 * of the hardcoded "script 5%".
 */
function writeProgressCheckpoint(directory, jobId, state) {
  try {
    const prior = readJson(progressCheckpointFile(directory));
    const reportedAt = new Date().toISOString();
    const event = {
      eventId: crypto.randomUUID(),
      stage: state.stage,
      progress: state.progress,
      detail: String(state.detail || '').slice(0, 600),
      reportedAt
    };
    const history = prior?.jobId === jobId && Array.isArray(prior.events) ? prior.events : [];
    writeJson(progressCheckpointFile(directory), {
      jobId, ...event, updatedAt: reportedAt, events: [...history.slice(-31), event]
    });
    return event;
  } catch (error) {
    log.warn(`Could not write the progress checkpoint for ${jobId} (non-fatal): ${error.message}`);
  }
}

function readProgressCheckpoint(directory) {
  // CMS reconnect fix (Dec 3, 2026): Drive jobs historically wrote
  // only progress-checkpoint.json, while CMS jobs write progress.json —
  // the shared readers (heartbeat, queue snapshot, resume) all read
  // progress.json. Drive jobs now write both (see driveQueue.js), but
  // a job already mid-flight when the fix lands has only the old file,
  // so fall back to it instead of reporting the job at 0%.
  const saved = readJson(progressCheckpointFile(directory))
    || readJson(path.join(directory, 'progress-checkpoint.json'));
  if (!saved || typeof saved.stage !== 'string' || !Number.isFinite(Number(saved.progress))) return null;
  return {
    stage: saved.stage,
    progress: Math.max(0, Math.min(100, Number(saved.progress))),
    detail: String(saved.detail || ''),
    updatedAt: saved.updatedAt || ''
  };
}

function progressOutboxFile(directory) {
  return path.join(directory, 'progress-outbox.json');
}

// RESUME FIX (Dec 5, 2026): does this work dir hold real progress worth
// preserving across a restart — a finished master, a script, a media
// checkpoint with shots, or any reported progress? A released claim
// with nothing on disk is safe to let go; one with work on disk must
// resume in place instead of being re-picked as a new job.
function hasLocalProgress(workDir) {
  try {
    if (fs.existsSync(path.join(workDir, 'video.mp4'))) return true;
    if (fs.existsSync(path.join(workDir, 'script.txt'))) return true;
    const progress = readProgressCheckpoint(workDir);
    if (progress && Number(progress.progress) > 0) return true;
    const mediaCheckpoint = path.join(workDir, 'documentary-project', 'media-checkpoint.json');
    if (fs.existsSync(mediaCheckpoint)) {
      const parsed = JSON.parse(fs.readFileSync(mediaCheckpoint, 'utf8'));
      if (parsed?.shots && Object.keys(parsed.shots).length > 0) return true;
    }
  } catch { /* unreadable counts as no progress */ }
  return false;
}

// Durable progress outbox (Nov 28, 2026 — CMS integration): the live
// progress.json checkpoint only ever holds the LATEST stage, so a
// report() that cannot reach the CMS used to vanish — after a hours-long
// outage the CMS job page jumped from e.g. "script 10%" straight to
// "video 99%", with every stage in between silently dropped. Every
// report that exhausts its retries is appended here instead (the file IS
// the queue — there is no separate in-memory copy for a restart to lose)
// and replayed in order when the CMS answers again. The queue is capped;
// dropping the oldest beyond the cap is logged, never silent.
const PROGRESS_OUTBOX_MAX_EVENTS = 500;
const PROGRESS_FLUSH_MAX_EVENTS = 50;

function readProgressOutbox(directory) {
  const saved = readJson(progressOutboxFile(directory));
  if (!saved || !Array.isArray(saved.events)) return [];
  return saved.events.filter(event => event && typeof event.stage === 'string');
}

function writeProgressOutbox(directory, jobId, events) {
  writeJson(progressOutboxFile(directory), { jobId, updatedAt: new Date().toISOString(), events });
}

function enqueueProgressEvent(directory, jobId, event) {
  try {
    const events = readProgressOutbox(directory);
    const entry = {
      eventId: event.eventId || crypto.randomUUID(),
      stage: event.stage,
      progress: event.progress,
      detail: String(event.detail || '').slice(0, 600),
      advancing: event.advancing !== false,
      reportedAt: event.reportedAt || new Date().toISOString(),
      attempt: Number(event.attempt) || 1,
      ...(event.scriptText ? { scriptText: event.scriptText } : {})
    };
    events.push(entry);
    if (events.length > PROGRESS_OUTBOX_MAX_EVENTS) {
      const dropped = events.length - PROGRESS_OUTBOX_MAX_EVENTS;
      events.splice(0, dropped);
      log.warn(`Progress outbox for ${jobId} capped at ${PROGRESS_OUTBOX_MAX_EVENTS} events; dropped the ${dropped} oldest (still in the progress.json history)`);
    }
    writeProgressOutbox(directory, jobId, events);
    return entry;
  } catch (error) {
    log.warn(`Could not queue progress for ${jobId} (non-fatal): ${error.message}`);
    return null;
  }
}

// Per-directory CMS reachability, in memory only: a failed send marks
// the directory down so the next report() does not burn another probe
// call on its pre-flush — the 8s keepalive is the prober and clears the
// flag on its next success. A restart clears the flag (safe: the first
// flush then probes once) while the outbox file itself survives.
const cmsDownDirectories = new Set();
const flushInFlightByDir = new Map();

function markCmsUp(directory) { cmsDownDirectories.delete(directory); }
function markCmsDown(directory) { cmsDownDirectories.add(directory); }

/**
 * Replay queued progress events in order. Best-effort and never throws:
 * a transient failure stops the replay (the rest stays queued) and marks
 * the CMS down; 401/409 also stop it — the caller's own send surfaces
 * those. At most PROGRESS_FLUSH_MAX_EVENTS per call, so a long outage's
 * backlog drains over successive reports/keepalives instead of stalling
 * one stage transition. The remainder is persisted after every event, so
 * a kill mid-replay never re-sends what already landed (the CMS can also
 * dedupe on eventId).
 */
async function flushProgressOutbox(client, directory, jobId, { attempt = 1, force = false } = {}) {
  if (!directory || !jobId || !client || typeof client.progress !== 'function') {
    return { flushed: 0, remaining: 0, skipped: true };
  }
  if (flushInFlightByDir.has(directory)) return flushInFlightByDir.get(directory);
  const run = (async () => {
    if (!force && cmsDownDirectories.has(directory)) {
      return { flushed: 0, remaining: readProgressOutbox(directory).length, skipped: true };
    }
    let queue = readProgressOutbox(directory);
    if (!queue.length) return { flushed: 0, remaining: 0 };
    let flushed = 0;
    for (const event of queue.slice(0, PROGRESS_FLUSH_MAX_EVENTS)) {
      try {
        await client.progress(jobId, event.stage, event.progress, event.detail, event.advancing !== false, {
          eventId: event.eventId, attempt: Number(event.attempt) || attempt, replayed: true,
          ...(event.scriptText ? { scriptText: event.scriptText } : {})
        });
      } catch (error) {
        if (error.status === 401 || error.status === 409) {
          return { flushed, remaining: queue.length - flushed, terminal: error.status };
        }
        if (isTransientCmsError(error)) markCmsDown(directory);
        return { flushed, remaining: queue.length - flushed, error: error.message };
      }
      flushed += 1;
      queue = queue.slice(1);
      try { writeProgressOutbox(directory, jobId, queue); } catch { /* outbox write is best-effort */ }
    }
    markCmsUp(directory);
    return { flushed, remaining: queue.length };
  })();
  flushInFlightByDir.set(directory, run);
  try { return await run; }
  finally { flushInFlightByDir.delete(directory); }
}

/**
 * Acknowledge progress events the CMS has received (Dec 3, 2026 — CMS
 * reconnect fix): removes the delivered eventIds from the durable
 * outbox file beside the job and returns how many events remain. The
 * daemon's heartbeat drain calls this after a successful heartbeat
 * that carried those events as log lines; a failed heartbeat leaves
 * them queued for the next attempt. Best-effort and never throws.
 */
function acknowledgeProgressOutbox(directory, deliveredEventIds) {
  try {
    if (!directory || !Array.isArray(deliveredEventIds) || !deliveredEventIds.length) {
      return readProgressOutbox(directory).length;
    }
    const delivered = new Set(deliveredEventIds.map(String));
    const remaining = readProgressOutbox(directory).filter(event => !delivered.has(String(event.eventId)));
    const saved = readJson(progressOutboxFile(directory));
    writeProgressOutbox(directory, saved?.jobId || '', remaining);
    return remaining.length;
  } catch {
    return readProgressOutbox(directory).length;
  }
}

// The CMS has no job record for Drive-queue jobs: POST
// /jobs/drv_*/progress and /jobs/drv_*/sync both return 404 "Muse job
// not found" (proven live Dec 3, 2026 — also for the bare taskId), so
// the /progress replay and /sync backfill that reconnect a CMS job can
// never land for one. Drive-job progress travels on the heartbeat
// (stage/%/detail/logs) and the sheet row only. Callers MUST use this
// predicate before attempting a flush/sync for the active job: trying
// anyway burns a call per heartbeat and hides the real channel.
function cmsSyncSupportedForJob(active) {
  return !active?.driveClaim;
}

async function syncSavedProgress(client, request, active) {
  if (!active || request.jobId !== active.jobId) return;
  const saved = readJson(progressCheckpointFile(config.workDir(active.jobId)));
  const logs = saved?.jobId === active.jobId && Array.isArray(saved.events) ? saved.events : [];
  const latest = logs.at(-1) || (saved?.jobId === active.jobId && saved.updatedAt
    ? { stage: saved.stage, progress: saved.progress, detail: saved.detail, reportedAt: saved.updatedAt }
    : null);
  if (!latest) return;
  await client.sync(active.jobId, { requestId: request.id, attempt: active.attempt || 1, latest, logs });
}

function prepareWorkDir(job, digest) {
  const directory = config.workDir(job.jobId);
  const marker = path.join(directory, 'job.json');
  const previous = readJson(marker);
  // Archive ONLY when the job materially changed. A re-dispatch that only
  // re-stamps CMS bookkeeping (createdAt, attempt, ...) is the SAME job:
  // its script, checkpoints and master stay in place so the run resumes
  // instead of starting over. Markers written before the material digest
  // existed carry only the raw digest, so fall back to comparing the raw
  // digests for those — a mismatch there still archives, as before.
  const previousJob = previous && previous.job && typeof previous.job === 'object' ? previous.job : null;
  const materiallyChanged = previousJob
    ? materialDigest(previousJob) !== materialDigest(job)
    : Boolean(previous && previous.digest && previous.digest !== digest);
  if (previous && materiallyChanged) {
    const archiveRoot = path.join(config.WORK_ROOT, 'archive');
    fs.mkdirSync(archiveRoot, { recursive: true });
    const archive = path.join(archiveRoot, `${job.jobId}-${Date.now()}`);
    fs.renameSync(directory, archive);
    fs.mkdirSync(directory, { recursive: true });
    log.warn(`Job ${job.jobId} was re-dispatched with different content; previous worker files archived at ${archive}`);
  }
  writeJson(marker, { digest, materialDigest: materialDigest(job), job, savedAt: new Date().toISOString() });
  try {
    for (const entry of fs.readdirSync(directory)) {
      if (entry.endsWith('.tmp')) fs.rmSync(path.join(directory, entry), { force: true });
    }
  } catch { /* ignore */ }
  return directory;
}

function savedVideo(directory, digest, extraDigests = [], { jobId = '', engine = '' } = {}) {
  const meta = readJson(path.join(directory, 'video-meta.json'));
  const file = path.join(directory, 'video.mp4');
  // Accept the current digest plus any transition digests (a master saved
  // before the material-digest change carries the raw digest).
  if (!meta || ![digest, ...extraDigests].includes(meta.digest) || !Number.isFinite(Number(meta.bytes))) return null;
  // Never reuse a master produced by a different style/engine (e.g. documentary vs stickman).
  const recordedEngine = String(meta.engine || '').trim().toLowerCase();
  if (engine && recordedEngine && recordedEngine !== 'agent' && recordedEngine !== 'unknown' && recordedEngine !== engine) {
    const isRecordedStickman = ['stickman', '2d-stickman', '2d_stickman'].includes(recordedEngine);
    const isExpectedStickman = engine === 'stickman';
    if (isRecordedStickman !== isExpectedStickman) return null;
  }
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size !== Number(meta.bytes) || stat.size < 1024 * 1024) return null;
    if (!validateMasterManifest(file, { jobId, engine }).ok) return null;
    return file;
  } catch {
    return null;
  }
}

// A reused master must roughly fit the job's target length. This is
// NOT a render-quality floor (validateVideoMaster deliberately has
// none) — it stops a master made for a 1-minute spec being delivered
// after the CMS intentionally re-spec'd the job to 10 minutes, while
// bookkeeping-only re-dispatches still deliver.
function masterDurationFitsJob(check, job) {
  const targetSec = Number(job?.targetDurationMinutes) * 60;
  const duration = Number(check?.master?.duration);
  if (!Number.isFinite(targetSec) || targetSec <= 0) return true;
  if (!Number.isFinite(duration) || duration <= 0) return true;
  return duration >= targetSec * 0.5;
}

// Dec 11 deep fix: a finished master on disk, validated the way the
// Drive path validates (findExistingDriveMaster): file exists,
// ffprobe master checks pass, manifest provenance names this job.
// No digest/meta gate — a Drive-path master has no video-meta.json
// and a re-dispatched CMS job has a new digest; both used to fall
// through to media fetching with a finished video sitting on disk.
async function findValidMasterOnDisk(directory, job, engine = '') {
  const file = path.join(directory, 'video.mp4');
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size < 1024 * 1024) return null;
  } catch { return null; }
  if (!validateMasterManifest(file, { jobId: job.jobId, engine }).ok) return null;
  const check = await ffmpeg.validateVideoMaster(file, job.targetDurationMinutes);
  if (!check.ok) {
    log.warn(`Existing master for ${job.jobId} failed validation (${check.failures.join('; ')}); not reusing it`);
    return null;
  }
  if (!masterDurationFitsJob(check, job)) {
    log.warn(`Existing master for ${job.jobId} is ${Math.round(check.master.duration)}s but the job now targets ${job.targetDurationMinutes} min; not reusing it`);
    return null;
  }
  return file;
}

function savedScript(directory) {
  return scriptAdapter.readSavedScript(directory);
}

function workDirPath(jobId) {
  return path.join(config.WORK_ROOT, config.safeJobId(jobId));
}

function thumbnailCandidates(directory) {
  return ['thumbnail.jpg', 'thumbnail.jpeg', 'thumbnail.png', 'thumbnail.webp']
    .map(name => path.join(directory, name))
    .filter(file => {
      try { return fs.statSync(file).isFile() && fs.statSync(file).size >= 1024; }
      catch { return false; }
    });
}

function readWorkDirState(directory) {
  if (!directory) return null;
  let marker = null;
  try { marker = readJson(path.join(directory, 'job.json')); } catch { marker = null; }
  const progress = readProgressCheckpoint(directory);
  const scriptText = scriptAdapter.readSavedScript(directory);
  const meta = readJson(path.join(directory, 'video-meta.json'));
  const videoFile = path.join(directory, 'video.mp4');
  let hasMaster = false;
  try {
    // Dec 11 deep fix: video-meta.json is NOT required. A master
    // produced by the Drive queue path never writes one, so the old
    // meta-gated check reported "no master" for a finished 209 MB
    // video.mp4 and the job went back into media fetching. The file
    // on disk is the signal; pickValidatedMaster (ffprobe + manifest
    // provenance) is the gate before anything is delivered. When a
    // meta file does exist, a byte-size mismatch still disqualifies
    // (truncated/replaced file).
    const stat = fs.statSync(videoFile);
    hasMaster = stat.isFile() && stat.size >= 1024 * 1024
      && (!meta || !Number.isFinite(Number(meta.bytes)) || stat.size === Number(meta.bytes));
  } catch { hasMaster = false; }
  const thumbnails = thumbnailCandidates(directory);
  const hasAnything = Boolean(marker || scriptText || hasMaster || progress);
  if (!hasAnything) return null;
  return {
    directory,
    payload: marker && marker.job && typeof marker.job === 'object' ? marker.job : null,
    digest: marker && typeof marker.digest === 'string' ? marker.digest : '',
    progress,
    scriptText,
    hasMaster,
    masterPath: hasMaster ? videoFile : '',
    masterMeta: meta,
    thumbnailPath: thumbnails[0] || ''
  };
}

function newestArchiveDir(jobId) {
  const archiveRoot = path.join(config.WORK_ROOT, 'archive');
  let entries = [];
  try {
    entries = fs.readdirSync(archiveRoot)
      .filter(name => name.startsWith(`${jobId}-`))
      .map(name => ({ name, full: path.join(archiveRoot, name) }))
      .filter(entry => { try { return fs.statSync(entry.full).isDirectory(); } catch { return false; } });
  } catch { return ''; }
  if (!entries.length) return '';
  entries.sort((a, b) => fs.statSync(b.full).mtimeMs - fs.statSync(a.full).mtimeMs);
  return entries[0].full;
}

function findExistingWork(jobId) {
  const live = readWorkDirState(workDirPath(jobId));
  if (live) return { ...live, source: 'work' };
  const archive = newestArchiveDir(jobId);
  if (!archive) return null;
  const archived = readWorkDirState(archive);
  if (!archived) return null;
  return { ...archived, source: 'archive' };
}

function restoreArchivedWork(job, archiveDir) {
  const directory = workDirPath(job.jobId);
  const digest = payloadDigest(job);
  const currentMarker = path.join(directory, 'job.json');
  let aside;
  if (fs.existsSync(directory)) {
    const archiveRoot = path.join(config.WORK_ROOT, 'archive');
    fs.mkdirSync(archiveRoot, { recursive: true });
    aside = path.join(archiveRoot, `${job.jobId}-${Date.now()}-superseded`);
    fs.renameSync(directory, aside);
  }
  try {
    fs.renameSync(archiveDir, directory);
  } catch (error) {
    if (aside && !fs.existsSync(directory)) {
      try { fs.renameSync(aside, directory); }
      catch (rollbackError) { log.warn(`Work remains at ${aside}: ${rollbackError.message}`); }
    }
    throw error;
  }
  if (aside) log.warn(`Job ${job.jobId}: partial work preserved at ${aside}`);
  writeJson(currentMarker, { digest, materialDigest: materialDigest(job), job, savedAt: new Date().toISOString() });
  const metaFile = path.join(directory, 'video-meta.json');
  const meta = readJson(metaFile);
  if (meta && meta.digest && meta.digest !== digest) {
    writeJson(metaFile, { ...meta, digest, relabelledAt: new Date().toISOString() });
  }
  return directory;
}

function decideClaim(existing, job) {
  if (!existing) return { decision: 'fresh', reason: 'no local work for this job id' };
  // Dec 11 deep fix: a finished master wins over digest drift. The
  // material digest still moves for CMS bookkeeping nobody listed
  // yet, and every such move archived a finished video and
  // re-rendered it. Same jobId + same title + a master on disk is
  // the same job; pickValidatedMaster (ffprobe + manifest
  // provenance naming this job) is the real gate before delivery.
  // A different TITLE is a different video — never deliver that.
  if (existing.hasMaster) {
    const priorTitle = String(existing.payload?.title || '').trim().toLowerCase();
    const jobTitle = String(job?.title || '').trim().toLowerCase();
    if (priorTitle && jobTitle && priorTitle !== jobTitle) {
      return {
        decision: 'fresh',
        reason: `finished master in ${existing.source} work dir is for a different title — not delivering it`
      };
    }
    // An intentional re-spec of length (1 min -> 10 min) is a
    // different video: fresh run, not deliver and not resume the
    // short job's narration/media into the long one.
    const priorMinutes = Number(existing.payload?.targetDurationMinutes);
    const jobMinutes = Number(job?.targetDurationMinutes);
    if (Number.isFinite(priorMinutes) && priorMinutes > 0
      && Number.isFinite(jobMinutes) && jobMinutes > priorMinutes * 2) {
      return {
        decision: 'fresh',
        reason: `job re-spec'd from ${priorMinutes} to ${jobMinutes} minutes — the finished master no longer fits`
      };
    }
    return { decision: 'deliver', reason: `finished master in ${existing.source} work dir`, source: existing.source };
  }
  if (existing.payload && materialDigest(existing.payload) !== materialDigest(job)) {
    const changed = changedTopLevelKeys(existing.payload, job);
    return {
      decision: 'fresh',
      reason: `archived work is for a materially different job (changed: ${changed.join(', ') || 'payload'}) — not resuming it`
    };
  }
  if (existing.scriptText || existing.progress) {
    return { decision: 'resume', reason: `mid-run work in ${existing.source} work dir`, source: existing.source };
  }
  return { decision: 'fresh', reason: 'local work dir has no script or progress to resume' };
}

function changedTopLevelKeys(a, b) {
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  const changed = [];
  for (const key of [...keys].sort()) {
    if (VOLATILE_PAYLOAD_FIELDS.has(key)) continue;
    if (JSON.stringify(canonicalPayload((a || {})[key])) !== JSON.stringify(canonicalPayload((b || {})[key]))) changed.push(key);
  }
  return changed;
}

function resolveDeliveryTarget() {
  // Muse agents always deliver completed masters directly to Google Drive and
  // never send raw completed video bytes to the CMS.
  return 'google_drive';
}

/**
 * Drive filename for a CMS job (Nov 30, 2026 — QUEUE + RESILIENCE):
 * "<Title> - <TaskID>.mp4". The title wins over a stale explicit
 * drive.targetFileName from the CMS (the CMS may still send the old
 * "<TaskID>_video.mp4" name); the explicit name is used only when the
 * title is missing, and the legacy "<TaskID>_video.mp4" form is the
 * last resort. The TaskID stays in the name and in appProperties, so
 * every TaskID-based matcher keeps working.
 */
function targetDriveFileName(job) {
  const tid = String(job?.taskId || job?.drive?.taskId || job?.jobId || 'video').trim();
  const named = driveFileName(job?.title, tid);
  if (named !== 'video.mp4') return named;
  const fromDrive = String(job?.drive?.targetFileName || job?.outputLocations?.driveFileName || '').trim();
  if (fromDrive) return fromDrive.endsWith('.mp4') ? fromDrive : `${fromDrive}.mp4`;
  return `${tid}_video.mp4`;
}

async function deliverToDestination({
  client,
  job,
  attempt,
  resolvedStyle,
  scriptText,
  wordCount,
  scriptMeta = {},
  scriptWarnings = [],
  videoPath,
  thumbnailPath = '',
  renderMeta = {},
  thumbSource = 'skipped',
  forceDrive = false,
  driveOverride = null,
  report,
  // STRICT CLAIMS (Dec 7, 2026): the sheet lease fingerprint
  // { nonce, claimTime } established by executeJob, when present.
  // Both sheet writes below refuse a row that changed hands, so a
  // lease lost during the upload can never clobber the new owner's
  // claim. Omitted (deliverSaved) keeps the previous behaviour.
  driveLease = null,
  signal = null
}) {
  const destination = resolveDeliveryTarget(job, forceDrive);
  const workerName = config.loadConfig()?.agentName || require('os').hostname() || 'muse-agent';
  // Ownership guard for this delivery's sheet writes, when a lease
  // fingerprint is available (see updateSheetRowState expectOwner).
  const driveLeaseOwner = driveLease && driveLease.nonce
    ? { worker: workerName, nonce: driveLease.nonce, claimTime: driveLease.claimTime || '' }
    : null;
  // Fix 1(c): a pre-upload report is FIRED, not awaited. report() writes
  // the local progress checkpoint synchronously before its first await,
  // so the resume source of truth is still written; the outbox +
  // keepalive surface the stage. Awaiting it stalled the upload by up
  // to ~59s (3 attempts x 15s timeout + backoff) whenever the CMS was
  // down. Post-delivery reports stay awaited (with .catch) as before.
  const reportFireAndForget = (stage, progress, detail) => {
    try {
      const pending = report(stage, progress, detail);
      if (pending && typeof pending.catch === 'function') {
        pending.catch(error => {
          log.warn(`Could not report ${stage} progress to the CMS: ${error.message}`);
        });
      }
    } catch (error) {
      log.warn(`Could not report ${stage} progress to the CMS: ${error.message}`);
    }
  };
  const sha = renderMeta?.sha256 || await sha256File(videoPath);
  const bytes = fs.statSync(videoPath).size;
  const metaBase = {
    worker: workerName,
    attempt: Number(attempt) || 1,
    deliveryDestination: destination,
    scriptQuality: { publishable: scriptMeta.publishable !== false, warnings: scriptWarnings },
    productionEngine: renderMeta?.engine || resolvedStyle.engine,
    videoStyle: renderMeta?.videoStyle || resolvedStyle.style,
    video: {
      bytes,
      sha256: sha,
      engine: renderMeta?.engine || resolvedStyle.engine,
      videoStyle: renderMeta?.videoStyle || resolvedStyle.style
    },
    thumbnail: { sha256: '' },
    thumbnailSource: thumbSource,
    reviewPerformed: false,
    factualAudit: null
  };

  if (destination === 'google_drive') {
    let drive = driveOverride || (client && client.driveOverride) || null;
    let creds = { rootFolderId: job.drive?.rootFolderId || drive?.rootFolderId || '' };
    if (!drive) {
      creds = await driveClient.resolveDriveCredentials({ cmsClient: client });
      if (!creds.enabled) {
        throw new Error('Save to Drive was requested, but neither local Drive credentials (.muse-drive.json) nor CMS Google Drive credentials are available.');
      }
      drive = driveClient.createDriveClient(creds);
    }
    const target = await driveClient.resolveChannelTarget(drive, {
      rootFolderId: job.drive?.rootFolderId || creds.rootFolderId || drive?.rootFolderId || '',
      channelName: job.drive?.channelName || job.channel?.name || '',
      channelFolderId: job.drive?.channelFolderId || '',
      videosFolderId: job.drive?.videosFolderId || '',
      titlesSheetId: job.drive?.titlesSheetId || '',
      // Mode from CMS orientation/mode/format/aspect or width+height,
      // fail-closed on conflict — never a duration guess. Longs save
      // to <channel>/Longs, shorts to <channel>/Shorts.
      videoMode: job.drive?.videoMode || job.videoMode || resolveVideoMode(job).mode
    });
    // Title recovery (Nov 30, 2026 — QUEUE + RESILIENCE): the sheet is
    // the source of truth for titles. If the job payload arrived
    // without a title, recover it from the sheet row before naming the
    // Drive file — never upload a title-less name when the sheet knows.
    const taskId = String(job.taskId || job.drive?.taskId || '').trim();
    let jobTitle = String(job.title || '').trim();
    if (!jobTitle && target.sheetFile?.id && taskId) {
      jobTitle = await driveClient.titleFromSheet(drive, {
        spreadsheetId: target.sheetFile.id,
        taskId
      }).catch(() => '');
    }
    const fileName = targetDriveFileName({ ...job, title: jobTitle || job.title });
    if (target.sheetFile?.id) {
      const preUploadRes = await driveClient.updateSheetRowState(drive, {
        spreadsheetId: target.sheetFile.id,
        taskId,
        title: jobTitle,
        expectOwner: driveLeaseOwner,
        patch: {
          status: 'PROCESSING',
          category: 'IN_PROGRESS',
          museAction: 'SKIP_RUNNING',
          worker: workerName,
          progress: `98% · Uploading ${fileName} to Drive ${target.destinationLabel}`,
          error: ''
        }
      }).catch(() => ({ ok: false }));
      if (preUploadRes && preUploadRes.reason === 'not_owner') {
        log.warn(`[DriveLease] Sheet row for ${taskId} is no longer ours — the pre-upload sheet write was refused; the delivery continues to the CMS receipt but the row is left alone`);
      }
    }

    // DRIVE RECEIPT FIX (Dec 5, 2026): VC006 + VC008 proved the bytes can
    // land in Drive while the receipt never fires. Before re-uploading,
    // check whether this exact master is already there — if so, record
    // the receipt instead of uploading the same bytes again.
    let uploaded = await driveReceipt.verifyDriveDelivery(drive, {
      parentId: target.videosFolder.id,
      name: fileName,
      expectedBytes: bytes,
      expectedSha256: sha
    }).catch(() => null);
    if (!uploaded && target.legacyVideosFolder?.id) {
      uploaded = await driveReceipt.verifyDriveDelivery(drive, {
        parentId: target.legacyVideosFolder.id,
        name: fileName,
        expectedBytes: bytes,
        expectedSha256: sha
      }).catch(() => null);
      if (uploaded) log.info(`Drive delivery: master already in legacy Drive Videos (${fileName}) — adopting receipt, not re-uploading to ${target.destinationLabel}`);
    }
    if (uploaded) {
      log.info(`Drive delivery: master already in Drive (${fileName}, ${Math.round(bytes / 1e6)} MB) — recording the receipt instead of re-uploading`);
    } else {
      // DRIVE RULE (Nov 29, 2026 — operator order, STRICT): the ORIGINAL
      // master uploads as-is to Google Drive, at any size — never shrunk,
      // transcoded, or re-encoded. Resumable 8 MB chunks, no size cap.
      // The session file persists the resumable-upload session, so a
      // reboot mid-upload resumes from the server's byte offset.
      log.info(`Drive delivery: uploading ORIGINAL master to Google Drive (${fileName}, ${Math.round(bytes / 1e6)} MB) — no transcode, no shrink, no size cap`);
      reportFireAndForget('video', 99, `Uploading ORIGINAL master to Google Drive ${target.destinationLabel} (${fileName}, ${Math.round(bytes / 1e6)} MB, no shrink)`);
      let lastLoggedPct = -1;
      try {
        uploaded = await drive.uploadFileResumable({
          parentId: target.videosFolder.id,
          name: fileName,
          filePath: videoPath,
          mimeType: 'video/mp4',
          appProperties: {
            vidzeoType: 'channel_video',
            vidzeoChannelId: String(job.channel?.id || job.drive?.channelId || ''),
            vidzeoTaskId: taskId,
            vidzeoRunId: String(job.runId || job.jobId || '')
          },
          sessionFile: path.join(config.workDir(job.jobId), 'drive-upload-session.json'),
          signal,
          onProgress: ev => {
            if (ev.percent >= lastLoggedPct + 20 || ev.percent === 100) {
              lastLoggedPct = ev.percent;
              log.info(`Google Drive upload (${fileName}): ${ev.percent}%`);
              // Upload state is distinct from render: CMS stays at 99
              // with live upload percent until the receipt verifies.
              reportFireAndForget('video', 99,
                `Uploading ORIGINAL master to Google Drive ${target.destinationLabel} · ${ev.percent}% (${fileName})`);
            }
          }
        });
      } catch (uploadErr) {
        if (driveClient.isDriveQuotaError(uploadErr)) {
          // Quota park (Dec 8, 2026 — autocontinue): the master stays
          // on disk and the delivery is parked for retry; the error
          // still propagates so the job settles without delivery.
          autocontinue.writeQuotaPark(workDirPath(job.jobId), {
            jobId: job.jobId,
            taskId,
            title: jobTitle,
            ...((uploadErr && uploadErr.quota) || {})
          });
          const q = (uploadErr && uploadErr.quota) || {};
          log.warn(`[DriveQuota] Delivery of ${fileName} parked: need ${Number(q.neededBytes) || 0} bytes, ${Number(q.freeBytes) || 0} bytes free — retry after the park expires, master kept on disk`);
        }
        throw uploadErr;
      }
    }

    const completedAt = new Date().toISOString();
    const driveDelivery = {
      ok: true,
      fileId: uploaded.id,
      fileName: uploaded.name || fileName,
      videoUrl: uploaded.webViewLink,
      bytes: Number(uploaded.size) || bytes,
      sha256: sha,
      channelFolderId: target.channelFolder.id,
      channelFolderUrl: target.channelFolder.webViewLink || job.drive?.channelFolderUrl || `https://drive.google.com/drive/folders/${target.channelFolder.id}`,
      videosFolderId: target.videosFolder.id,
      videosFolderName: target.videosFolderName,
      destination: target.destinationLabel,
      sheetId: target.sheetFile?.id || job.drive?.titlesSheetId || '',
      taskId
    };

    // DRIVE RECEIPT FIX: record the receipt FIRST (drive-delivered.json +
    // log line + progress 100%), then update the sheet best-effort. A
    // sheet failure must never lose a delivery whose bytes are already
    // in Drive — the receipt file is what replays to the CMS.
    log.info(`Uploaded master directly to Google Drive (${driveDelivery.fileName} -> ${driveDelivery.videoUrl}); skipping raw CMS video upload`);
    const completionPayload = {
      scriptText,
      wordCount,
      driveDelivery,
      meta: metaBase
    };
    const deliveryReceiptPath = path.join(workDirPath(job.jobId), 'drive-delivered.json');
    try {
      writeJson(deliveryReceiptPath, { jobId: job.jobId, attempt: Number(attempt) || 1, payload: completionPayload, savedAt: completedAt });
    } catch {}
    try {
      await report('video', 100, `Saved directly to Google Drive (${driveDelivery.fileName})`);
    } catch (error) {
      log.warn(`Could not report Drive delivery to CMS: ${error.message}`);
    }
    if (target.sheetFile?.id) {
      try {
        const completedRes = await driveClient.updateSheetRowState(drive, {
          spreadsheetId: target.sheetFile.id,
          taskId,
          title: jobTitle,
          expectOwner: driveLeaseOwner,
          patch: {
            status: 'COMPLETED',
            category: 'COMPLETED',
            museAction: 'SKIP_READY_IN_DRIVE',
            worker: workerName,
            progress: '100% · Saved in Drive Videos',
            videoLink: uploaded.webViewLink,
            completedAt,
            leaseExpiry: '',
            error: ''
          }
        });
        if (completedRes && completedRes.reason === 'not_owner') {
          log.warn(`[DriveLease] Sheet row for ${taskId} is no longer ours — the COMPLETED write was refused and the row left alone; the Drive receipt + CMS completion still stand`);
        }
      } catch (error) {
        log.warn(`Drive delivery receipt recorded but the sheet row could not be marked COMPLETED (${error.message}); the receipt replays to the CMS on reconnect`);
      }
    }
    // Quota (Dec 14, 2026): receipt verified above — prune heavy
    // intermediates, keep master/manifest/script/checkpoints.
    try {
      const pruned = pruneDeliveredJob(workDirPath(job.jobId));
      if (pruned.pruned) log.info(`[Prune] ${job.jobId} delivered: freed ${Math.round(pruned.bytesFreed / 1048576)}MB of intermediates`);
    } catch { /* never blocks delivery */ }

    try {
      await client.complete(job.jobId, completionPayload);
      try { fs.unlinkSync(deliveryReceiptPath); } catch {}
      try { writeJson(path.join(workDirPath(job.jobId), 'cms-settled.json'), { jobId: job.jobId, settledAt: new Date().toISOString(), status: 'completed', fileId: driveDelivery.fileId }); } catch {}
      autocontinue.clearDeliveryPark(workDirPath(job.jobId));
      log.info(`Job ${job.jobId} settled via direct Google Drive delivery`);
      return { destination: 'google_drive', driveDelivery };
    } catch (completeErr) {
      if (isTransientCmsError(completeErr)) {
        log.warn(`Saved ${driveDelivery.fileName} to Google Drive while CMS was offline (${completeErr.message}); receipt queued for CMS reconnect`);
        return { destination: 'google_drive', driveDelivery, cmsOfflineDeferred: true };
      }
      if ([403, 404, 409].includes(completeErr?.status)) {
        preserveDisputedReceipt(deliveryReceiptPath, job.jobId, completionPayload, completeErr.status);
        autocontinue.clearDeliveryPark(workDirPath(job.jobId));
        log.warn(`Saved ${driveDelivery.fileName} to Google Drive; CMS returned HTTP ${completeErr.status} on completion (${completeErr.message}) — preserved Drive upload and cleared park`);
        return { destination: 'google_drive', driveDelivery, cmsStaleReconciled: true };
      }
      throw completeErr;
    }
  }

  throw new Error('Muse agents require Google Drive delivery; direct raw video uploads to CMS are disabled.');
}

function jobSummary(job) {
  const duration = Math.max(1, Number(job.targetDurationMinutes) || Number(job.channel?.scriptSettings?.targetMinutes) || 8);
  const targetWords = Number(job.targetWordCount) || Math.round(duration * 150);
  const minimumWords = Number(job.requirements?.minimumWords) || Math.round(duration * 135);

  const thumbReq = job.requirements?.thumbnail || {};
  const refThumbUrl = thumbReq.referenceUrl || job.titlePackage?.refThumb || job.thumbnailReferences?.[0]?.url || '';
  const refThumbImgUrl = thumbReq.referenceImageUrl || job.titlePackage?.refThumbImageUrl || job.thumbnailReferences?.[0]?.imageUrl || '';
  const concept = job.thumbnailIdea || thumbReq.concept || job.titlePackage?.thumbnailIdea || '';

  const refTranscript = job.titlePackage?.referenceTranscript || job.channel?.scriptSettings?.referenceTranscript || (job.scriptReferences?.[0]?.transcript) || '';
  const refScriptUrl = job.titlePackage?.refScript || job.channel?.scriptSettings?.refScriptUrl || (job.scriptReferences?.[0]?.url) || '';

  const workDir = config.workDir(job.jobId);
  const saveToDrive = true;

  return {
    jobId: job.jobId,
    taskId: job.taskId || job.drive?.taskId || null,
    title: job.title,
    channel: job.channel?.name || job.channel?.id || '',
    channelConfig: job.channel || {},
    saveToDrive,
    uploadLater: true,
    deliveryDestination: 'google_drive',
    drive: job.drive || null,
    targetDurationMinutes: duration,
    targetWordCount: targetWords,
    minimumWords,
    description: job.description || '',
    premise: job.premise || '',
    thumbnailIdea: concept,
    voice: job.voice || job.channel?.videoOptions?.voice || '',
    scriptSettings: job.channel?.scriptSettings || {},
    scriptReferences: job.scriptReferences || [],
    competitors: job.competitors || [],
    thumbnailReferences: job.thumbnailReferences || [],
    titlePackage: job.titlePackage || {},
    requirements: job.requirements || {},
    sceneGuidelines: job.requirements?.sceneGuidelines || {},
    scriptStyle: {
      targetDurationMinutes: duration,
      targetWordCount: targetWords,
      minimumWords,
      tone: job.channel?.scriptSettings?.tone || 'Authoritative, engaging documentary narrative',
      structure: job.channel?.scriptSettings?.customStructure || job.requirements?.sceneGuidelines?.structure || '',
      rules: job.channel?.scriptSettings?.rules || job.requirements?.sceneGuidelines?.sourceGrounding || '',
      refScriptUrl,
      hasReferenceTranscript: Boolean(refTranscript),
      referenceTranscriptPreview: refTranscript ? refTranscript.slice(0, 300) : ''
    },
    thumbnailStyle: {
      concept,
      aspect: thumbReq.aspect || '16:9',
      referenceUrl: refThumbUrl,
      referenceImageUrl: refThumbImgUrl
    },
    outputLocations: job.outputLocations || {
      workDir,
      scriptPath: path.join(workDir, 'script.txt'),
      videoPath: path.join(workDir, 'video.mp4'),
      thumbnailPath: path.join(workDir, 'thumbnail.jpg'),
      deliveryDestination: 'google_drive',
      driveFileName: targetDriveFileName(job),
      deliveryCommand: `node muse-agent.js deliver --job ${job.jobId} --skip-thumbnail --save-to-drive`
    }
  };
}

/**
 * Fix 2(c): establish the sheet lease for a CMS job targeting Drive and
 * start its renewal timer. The fingerprint (worker + claimTime + fresh
 * nonce + leaseExpiry) is written ONLY when the row is not live-held by
 * another worker — a live-held row is logged and skipped, never stolen.
 * A row already live-held by this worker keeps its claimTime and nonce;
 * any other row gets a fresh fingerprint. Returns { timer, nonce,
 * claimTime, rowNumber } or null when no renewal applies (no sheet,
 * no row, no credentials, held by someone else). Never throws: every
 * failure is logged and the job continues without renewal.
 *
 * STRICT CLAIMS (Dec 7, 2026):
 *   - onHeldByOther is called (with { holder, leaseExpiry }) when the
 *     row is live-held by another worker, so the caller can refuse
 *     the job instead of producing a duplicate. The return stays null
 *     (existing contract).
 *   - The stamp is verified by a re-read handshake (worker + nonce,
 *     requireNonce): a stamp that did not land — or was overwritten
 *     in the same instant — establishes no timer.
 *   - onLeaseLost is passed to the renewal timer: a lost lease stops
 *     the job (see executeJob), it never just logs and continues.
 */
async function establishDriveLeaseForJob({ client, job, driveOverride = null, leaseMs = driveClient.DEFAULT_LEASE_MS, onLeaseLost = null, onHeldByOther = null } = {}) {
  const taskId = String(job?.taskId || job?.drive?.taskId || '').trim();
  const spreadsheetId = String(job?.drive?.titlesSheetId || '').trim();
  if (!taskId || !spreadsheetId) return null;
  let drive = driveOverride;
  if (!drive) {
    const creds = await driveClient.resolveDriveCredentials({ cmsClient: client });
    if (!creds.enabled) {
      log.warn(`[DriveLease] No Drive credentials for ${job.jobId} — FAIL CLOSED: Drive job with a sheet row must not produce without a verified sheet lease (duplication guard F3)`);
      return { parked: true, reason: 'no_drive_credentials' };
    }
    drive = driveClient.createDriveClient(creds);
  }
  let rows;
  try {
    const read = await drive.readSpreadsheetValues({ spreadsheetId });
    rows = driveClient.parseSheetRows(read.values).rows;
  } catch (error) {
    log.warn(`[DriveLease] Could not read the sheet for ${job.jobId} (${error.message}) — FAIL CLOSED: parking instead of producing unguarded (F3)`);
    return { parked: true, reason: 'sheet_read_failed' };
  }
  const tidUpper = taskId.toUpperCase();
  const titleLower = String(job.title || '').trim().toLowerCase();
  const row = rows.find(r => String(r.taskId || '').trim().toUpperCase() === tidUpper)
    || (titleLower ? rows.find(r => String(r.title || '').trim().toLowerCase() === titleLower) : null);
  if (!row) {
    // Genuinely no sheet row: documented proceed-without-lease path,
    // logged plainly. The sheet fallback cannot claim a row that
    // does not exist, so no CMS-vs-sheet duplicate window opens.
    log.info(`[DriveLease] No sheet row for ${taskId}; proceeding without sheet lease (no row for sheet fallback to claim)`);
    return null;
  }
  const worker = config.loadConfig()?.agentName || require('os').hostname() || 'muse-agent';
  const rowWorker = String(row.worker || '').trim();
  const rowLeaseMs = Date.parse(row.leaseExpiry || '');
  const rowLive = Number.isFinite(rowLeaseMs) && rowLeaseMs > Date.now();
  if (rowWorker && rowWorker !== worker && rowLive) {
    log.warn(`[DriveLease] Sheet row for ${taskId} is live-held by ${rowWorker} until ${row.leaseExpiry}; NOT establishing a lease — another worker owns this row`);
    try { onHeldByOther?.({ holder: rowWorker, leaseExpiry: row.leaseExpiry }); } catch { /* callback must never break the establish */ }
    return null;
  }
  const existingNonce = String(row.progress || '').match(/#([0-9a-f]{6})\b/);
  const heldByUs = rowWorker === worker && rowLive;
  const nonce = heldByUs && existingNonce ? existingNonce[1] : crypto.randomBytes(3).toString('hex');
  const claimTime = heldByUs && row.claimTime ? row.claimTime : new Date().toISOString();
  const lease = Math.max(1000, Number(leaseMs) || driveClient.DEFAULT_LEASE_MS);
  const leaseExpiry = new Date(Date.now() + lease).toISOString();
  const progress = heldByUs && existingNonce
    ? row.progress
    : `0% · Claimed by ${worker} · #${nonce}`;
  const next = {
    ...row,
    status: 'PROCESSING',
    category: 'IN_PROGRESS',
    museAction: 'SKIP_RUNNING',
    worker,
    claimTime,
    leaseExpiry,
    progress,
    error: ''
  };
  try {
    let stampedByRow = false;
    if (typeof drive.updateSheetRowValues === 'function') {
      const res = await drive.updateSheetRowValues({ spreadsheetId, rowNumber: row.rowNumber, row: next });
      if (res.ok) stampedByRow = true;
      else if (res.reason !== 'sheets_api_disabled') throw new Error('row update unavailable');
    }
    if (!stampedByRow) {
      // Whole-sheet fallback: re-read fresh immediately before the
      // write and re-verify the row is still not live-held — writing
      // from the scan snapshot could erase a concurrent worker's claim.
      const freshRead = await drive.readSpreadsheetValues({ spreadsheetId });
      const freshRows = driveClient.parseSheetRows(freshRead.values).rows;
      const freshRow = freshRows.find(r => Number(r.rowNumber) === Number(row.rowNumber))
        || freshRows.find(r => String(r.taskId || '').trim().toUpperCase() === tidUpper);
      const freshWorker = String(freshRow?.worker || '').trim();
      const freshLeaseMs = Date.parse(freshRow?.leaseExpiry || '');
      if (freshRow && freshWorker && freshWorker !== worker && Number.isFinite(freshLeaseMs) && freshLeaseMs > Date.now()) {
        log.warn(`[DriveLease] Sheet row for ${taskId} was claimed by ${freshWorker} while stamping; NOT establishing a lease`);
        try { onHeldByOther?.({ holder: freshWorker, leaseExpiry: freshRow.leaseExpiry }); } catch { /* never breaks the establish */ }
        return null;
      }
      if (!freshRow) return { parked: true, reason: 'row_vanished_during_stamp' };
      await drive.writeSpreadsheetValues({
        spreadsheetId,
        name: driveClient.TITLES_SHEET_NAME,
        rows: driveClient.serializeSheetRows(freshRows.map(r => (Number(r.rowNumber) === Number(row.rowNumber) ? { ...next, rowNumber: r.rowNumber } : r)))
      });
    }
    // Handshake: the stamp is only established when a re-read shows
    // OUR worker AND OUR nonce. A stamp overwritten in the same
    // instant (or never landed) establishes no timer — the job must
    // not run believing it holds a lease it does not.
    let stampedRow = null;
    try {
      const verifyRead = await drive.readSpreadsheetValues({ spreadsheetId });
      const verifyRows = driveClient.parseSheetRows(verifyRead.values).rows;
      stampedRow = verifyRows.find(r => Number(r.rowNumber) === Number(row.rowNumber))
        || verifyRows.find(r => String(r.taskId || '').trim().toUpperCase() === tidUpper);
    } catch { /* a failed verify means no lease — handled below */ }
    if (!driveClient.claimMatches(stampedRow, worker, claimTime, leaseExpiry, nonce, { requireNonce: true })) {
      log.warn(`[DriveLease] Sheet lease stamp for ${taskId} did not verify on re-read — FAIL CLOSED: parking instead of producing unguarded (F3)`);
      return { parked: true, reason: 'stamp_handshake_failed' };
    }
  } catch (error) {
    log.warn(`[DriveLease] Could not stamp the sheet lease for ${taskId} (${error.message}) — FAIL CLOSED: parking instead of producing unguarded (F3)`);
    return { parked: true, reason: 'stamp_failed' };
  }
  const timer = driveClient.startLeaseRenewalTimer(drive, {
    spreadsheetId,
    taskId,
    title: job.title,
    worker,
    nonce,
    claimTime,
    leaseMs: lease,
    initialLeaseExpiry: leaseExpiry,
    rowNumber: row.rowNumber,
    onLeaseLost
  });
  log.info(`[DriveLease] Sheet lease established for ${taskId} (worker ${worker}, renewing every ${Math.round(lease / 3 / 1000)}s)`);
  return { timer, nonce, claimTime, rowNumber: row.rowNumber };
}

async function executeJob({ client, job, attempt, signal, onBusy, skipThumbnail = false, driveOverride = null }) {
  if (!job || !job.jobId) throw new Error('Muse job payload has no jobId');
  const deliveryTarget = resolveDeliveryTarget(job);
  const skipThumb = skipThumbnail === true || thumbnailsSkipped() || deliveryTarget === 'google_drive';
  const resolvedStyle = resolveVideoStyle(job);
  const digest = payloadDigest(job);
  const directory = prepareWorkDir(job, digest);
  // Ownership stamp: this process is now executing the job. A resume in
  // another process (the daemon's poll loop, or a later daemon after a
  // restart) sees a live executorPid and stands down instead of starting
  // a second render of the same job.
  config.writeActiveJob({ jobId: job.jobId, payload: job, attempt: Number(attempt) || 1, digest, startedAt: new Date().toISOString(), executorPid: process.pid });

  let last = { stage: 'script', progress: 5, detail: 'Muse agent claimed the job' };
  let keepaliveBusy = false;
  let settled = false;
  let pendingScriptCheckpoint = '';
  const report = async (stage, progress, detail, advancing = true) => {
    last = { stage, progress, detail };
    onBusy?.(job.jobId, stage, progress, detail);
    // Checkpoint first, CMS second: the local file is the resume source
    // of truth when the CMS is unreachable, so it must be written even
    // when the progress POST below fails or is retried.
    const event = writeProgressCheckpoint(directory, job.jobId, last);
    const logs = log.recentLines(PROGRESS_LOG_LINES);
    // Replay anything queued while the CMS was down first, so the CMS
    // sees the stages in order instead of jumping to this one. The
    // pre-flush is skipped while the CMS is known down (the keepalive
    // is the prober) so a dead CMS costs no extra call here.
    await flushProgressOutbox(client, directory, job.jobId, { attempt });
    for (let attemptNumber = 0; attemptNumber < 3; attemptNumber += 1) {
      try {
        const response = await client.progress(job.jobId, stage, progress, detail, advancing, { ...event, logs, attempt, ...(pendingScriptCheckpoint ? { scriptText: pendingScriptCheckpoint } : {}) });
        markCmsUp(directory);
        if (response?.scriptSaved) pendingScriptCheckpoint = '';
        return;
      } catch (error) {
        // Authentication and a settled job are terminal. A transient network
        // blip must not destroy a two-hour render.
        if (error.status === 401 || error.status === 409) throw error;
        if (attemptNumber === 2) {
          // Queued, not dropped: the outbox beside the job replays this
          // on reconnect, in order, even across a daemon restart.
          enqueueProgressEvent(directory, job.jobId, { ...event, advancing, attempt, ...(pendingScriptCheckpoint ? { scriptText: pendingScriptCheckpoint } : {}) });
          markCmsDown(directory);
          log.warn(`Could not report ${stage} progress to the CMS: ${error.message} — queued for replay on reconnect`);
          return;
        }
        await sleep(retryDelayMs(attemptNumber, cmsRetryOptions()), signal);
      }
    }
  };

  let commandReportPromise = null;
  let queuedCommandReport = null;
  const flushCommandReport = () => {
    if (commandReportPromise || !queuedCommandReport) return;
    const next = queuedCommandReport;
    queuedCommandReport = null;
    commandReportPromise = report(next.stage, next.progress, next.detail, next.advancing)
      .catch(error => { log.warn(`Could not report ${next.stage} command progress: ${error.message}`); })
      .finally(() => {
        commandReportPromise = null;
        if (queuedCommandReport) flushCommandReport();
      });
  };
  const drainCommandReports = async () => {
    while (commandReportPromise || queuedCommandReport) {
      flushCommandReport();
      if (commandReportPromise) await commandReportPromise;
    }
  };
  const reportFromCommand = (stage, progress, detail, advancing = true) => {
    // Coalesce bursty stdout frame callbacks while preserving the latest
    // progress/detail and keeping at most one progress POST in flight.
    queuedCommandReport = { stage, progress, detail, advancing };
    flushCommandReport();
  };

  let lastKeepaliveWarnAt = 0;
  const keepalive = setInterval(() => {
    if (keepaliveBusy) return;
    keepaliveBusy = true;
    // A keepalive never counts as advancement in the CMS. It only proves the
    // worker is alive while a subprocess, renderer or upload runs between
    // stage transitions, flushing fresh log lines continuously. It never
    // throws into job execution: every failure is logged (at most once a
    // minute) and the job carries on.
    (async () => {
      try {
        // Reconnect drain: while queued progress exists, the keepalive
        // replays it in order instead of re-sending the latest state on
        // top of it. A failed replay means the CMS is still down, so
        // this tick sends nothing rather than burning a second failing
        // call; the next tick probes again.
        if (readProgressOutbox(directory).length) {
          const drained = await flushProgressOutbox(client, directory, job.jobId, { attempt, force: true });
          if (drained.remaining > 0) return;
        }
        const response = await client.progress(job.jobId, last.stage, last.progress, last.detail, false, { logs: log.recentLines(PROGRESS_LOG_LINES), attempt, ...(pendingScriptCheckpoint ? { scriptText: pendingScriptCheckpoint } : {}) });
        markCmsUp(directory);
        lastKeepaliveWarnAt = 0;
        if (response?.scriptSaved) pendingScriptCheckpoint = '';
      } catch (error) {
        if (isTransientCmsError(error)) markCmsDown(directory);
        const now = Date.now();
        if (now - lastKeepaliveWarnAt >= 60000) {
          lastKeepaliveWarnAt = now;
          log.warn(`Keepalive log sync to CMS failed: ${error.message}`);
        }
      } finally {
        keepaliveBusy = false;
      }
    })();
  }, Math.max(4000, Number(process.env.MUSE_PROGRESS_KEEPALIVE_MS) || 8000));

  // Fix 2(c): for CMS jobs targeting Drive, the sheet row's lease is
  // renewed for the whole run (see establishDriveLeaseForJob). The
  // timer stops beside the keepalive in the finally below.
  //
  // STRICT CLAIMS (Dec 7, 2026): a lost lease STOPS the job. The
  // timer aborts a per-job controller; the stages below run on the
  // combined signal (daemon signal + lease signal), so script / render
  // / thumbnail work halts promptly instead of running on after the
  // lease was stolen (TC018). A row live-held by another worker at
  // establish time refuses the job outright — producing it would be a
  // duplicate of the title they own.
  let driveLeaseTimer = null;
  let driveLeaseLostInfo = null;
  let driveLeaseHeldByOther = null;
  let driveLeaseEstablished = null;
  const leaseAbort = new AbortController();
  const driveLeaseLostError = () => driveClient.leaseLostError(
    job.taskId || job.drive?.taskId || job.jobId,
    driveLeaseLostInfo?.reason || 'stolen'
  );
  if (deliveryTarget === 'google_drive' && job?.drive?.titlesSheetId && (job.taskId || job.drive?.taskId)) {
    try {
      const established = await establishDriveLeaseForJob({
        client,
        job,
        driveOverride,
        onLeaseLost: (info) => {
          driveLeaseLostInfo = info || { reason: 'stolen' };
          log.warn(`[DriveLease] Sheet lease lost for ${job.jobId} (${driveLeaseLostInfo.reason}) — stopping the job now; no further media/render/upload work`);
          leaseAbort.abort(driveLeaseLostError());
        },
        onHeldByOther: (info) => { driveLeaseHeldByOther = info; }
      });
      if (established?.timer) driveLeaseTimer = established.timer;
      if (established?.timer) driveLeaseEstablished = established;
      if (established?.parked) {
        throw driveClient.leaseHeldError(
          job.taskId || job.drive?.taskId || job.jobId,
          `lease not established (${established.reason}) — parked, retry when sheet lease can be verified`
        );
      }
    } catch (error) {
      if (error.code === 'DRIVE_LEASE_HELD' || /lease not established/.test(error.message)) throw error;
      log.warn(`[DriveLease] Could not establish the sheet lease for ${job.jobId}: ${error.message} — FAIL CLOSED, refusing the job (F3)`);
      throw driveClient.leaseHeldError(job.taskId || job.drive?.taskId || job.jobId, `lease establish error: ${error.message}`);
    }
    if (driveLeaseHeldByOther) {
      throw driveClient.leaseHeldError(
        job.taskId || job.drive?.taskId || job.jobId,
        driveLeaseHeldByOther.holder
      );
    }
  }
  // Every stage adapter runs on the combined signal: the daemon's abort
  // (shutdown / cancel) OR the lease abort (lease lost / row stolen).
  // Never abort the daemon's own signal — that would kill every job.
  const jobSignal = signal
    ? AbortSignal.any([signal, leaseAbort.signal])
    : leaseAbort.signal;

  try {
    // ---- finished master first (Dec 11 deep fix) ----
    // A verified master on disk goes straight to delivery: no script
    // regeneration, no media fetching, no render. The old order ran
    // the script stage first and only reused a master whose
    // video-meta.json digest matched the re-dispatched payload, so a
    // finished 209 MB master still went back into media fetching.
    let existingMaster = await findValidMasterOnDisk(directory, job, resolvedStyle.engine);
    if (existingMaster) {
      log.info(`Job ${job.jobId}: verified finished master on disk (${existingMaster}) — delivering it, skipping script/media/render`);
      await report('video', 100, 'Verified finished master found on disk — delivering without re-render');
    }
    // ---- narration ----
    let scriptText = savedScript(directory);
    if (!scriptText && typeof job.resumeScript === 'string' && job.resumeScript.trim()) {
      scriptText = job.resumeScript.trim();
      scriptAdapter.saveScript(directory, scriptText, { engine: 'cms-checkpoint' });
    }
    let scriptCheck = scriptText ? scriptAdapter.validateScript(scriptText, job) : null;
    let scriptMeta = readJson(path.join(directory, 'script-meta.json'))?.meta || {};
    if (existingMaster && (!scriptText || !scriptCheck.ok)) {
      // The master already contains the narration audio; ship the
      // saved text as-is (or empty) instead of regenerating.
      if (scriptText) log.warn(`Saved narration for ${job.jobId} does not validate against the current spec; delivering the verified master with it as-is`);
      else log.warn(`No saved narration for ${job.jobId}; delivering the verified master without script text`);
      scriptCheck = { ok: true, words: scriptText.split(/\s+/).filter(Boolean).length, warnings: [] };
    } else if (!scriptText || !scriptCheck.ok) {
      scriptText = '';
      await report('script', 10, 'Generating narration');
      const script = await scriptAdapter.generateScript(job, directory, {
        signal: jobSignal,
        onDetail: detail => reportFromCommand('script', 30, detail),
        onProgress: (progress, detail) => reportFromCommand('script', progress, detail)
      });
      scriptText = script.scriptText;
      scriptMeta = script.meta || {};
      scriptCheck = scriptAdapter.validateScript(scriptText, job);
      if (!scriptCheck.ok) throw new Error(scriptCheck.error);
    }
    await drainCommandReports();
    const editorialIssues = scriptMeta.publishable === false ? (scriptMeta.quality?.issues || []).slice(0, 3) : [];
    const scriptWarnings = [...(scriptCheck.warnings || []), ...editorialIssues].filter(Boolean);
    pendingScriptCheckpoint = scriptText;
    await report('script', 100, `Narration ready (${scriptCheck.words} words)${scriptWarnings.length ? '; warnings: ' + scriptWarnings.join('; ') : ''}`);
    log.info(`Narration ready: ${scriptCheck.words} words`);
    // Stage boundary: reap anything the script command left behind
    // (grandchildren outlive their parent) before the render starts, so
    // the render's memory admission is measured against a clean stage.
    try { await cleanupStage(job.jobId, 'script'); } catch (error) { log.warn(`Script stage cleanup failed (non-fatal): ${error.message}`); }

    // ---- render ----
    // Accept the pre-material-digest raw digest as well: a master saved
    // before that change carries it in video-meta.json and must still be
    // reused instead of re-rendered.
    let videoPath = existingMaster;
    let renderMeta = videoPath ? (readJson(path.join(directory, 'video-meta.json')) || {}) : null;
    let renderThumbnail = '';
    if (videoPath) {
      await report('video', 100, `Reusing the saved ${resolvedStyle.label} master`);
      log.info(`Reusing the completed ${resolvedStyle.label} master from the previous attempt`);
    } else {
      await report('video', 2, `Starting the 1080p render (${resolvedStyle.label})`);
      const rendered = await videoAdapter.render(job, scriptText, directory, {
        onScriptExpanded: text => { scriptText = text; pendingScriptCheckpoint = text; },
        signal: jobSignal,
        attempt,
        onProgress: (progress, detail, advancing) => reportFromCommand('video', progress, detail, advancing)
      });
      await drainCommandReports();
      videoPath = rendered.videoPath;
      renderThumbnail = rendered.thumbnailPath || '';
      renderMeta = {
        digest,
        engine: rendered.meta?.engine || resolvedStyle.engine,
        videoStyle: rendered.meta?.videoStyle || resolvedStyle.style,
        realScenes: rendered.meta?.realScenes,
        totalScenes: rendered.meta?.totalScenes,
        graphicScenes: rendered.meta?.graphicScenes,
        bytes: fs.statSync(videoPath).size,
        sha256: await sha256File(videoPath),
        savedAt: new Date().toISOString()
      };
      writeJson(path.join(directory, 'video-meta.json'), renderMeta);
    }
    // Stage boundary: the render wrapper has exited; reap its leftover
    // launcher/ffmpeg/Chrome grandchildren before validation/upload, so
    // they cannot hold RAM (or a stale Chrome) into the next stage.
    try { await cleanupStage(job.jobId, 'render'); } catch (error) { log.warn(`Render stage cleanup failed (non-fatal): ${error.message}`); }
    if (existingMaster && videoPath === existingMaster) {
      // Already ffprobe-validated + provenance-checked by
      // findValidMasterOnDisk; a second full decode of a 200 MB
      // master buys nothing.
      await report('video', 100, 'Existing master already validated locally');
    } else {
      await report('video', 96, 'Checking duration, resolution, audio and full decode');
      const masterCheck = await ffmpeg.validateVideoMaster(videoPath, job.targetDurationMinutes);
      if (!masterCheck.ok) throw new Error('Rendered master failed local checks: ' + masterCheck.failures.join('; '));
      const manifestCheck = validateMasterManifest(videoPath, { jobId: job.jobId, engine: resolvedStyle.engine });
      if (!manifestCheck.ok) throw new Error('Rendered master failed media checks: ' + manifestCheck.reason);
      await report('video', 100, 'Master validated locally');
    }

    // Upload cap (Nov 10, 2026): masters over ~95 MB are transcoded to fit
    // the ~100 MB CMS/share-link limit before CMS upload, while Google Drive
    // handles large masters directly via resumable chunk upload.
    // DRIVE RULE (Nov 29, 2026 — operator order, STRICT): Drive delivery
    // NEVER shrinks, transcodes, or re-encodes the master, at ANY size
    // (65 MB or 1 GB). The original file uploads as-is.
    if (deliveryTarget !== 'google_drive') {
      const uploadable = await ffmpeg.ensureUploadableMaster(videoPath);
      if (uploadable.transcoded) {
        log.info(`Master was ${Math.round(uploadable.originalBytes / 1e6)} MB; transcoded to ${Math.round(uploadable.bytes / 1e6)} MB for upload (${uploadable.path})`);
        videoPath = uploadable.path;
        renderMeta = { ...renderMeta, bytes: uploadable.bytes, sha256: await sha256File(videoPath) };
      }
    } else {
      log.info(`Drive delivery: keeping ORIGINAL master (${Math.round(fs.statSync(videoPath).size / 1e6)} MB) — no transcode, no shrink, no size cap`);
    }

    // ---- thumbnail (skipped when VIDZEO_SKIP_THUMBNAILS=1 or Save to Drive) ----
    let thumbnailPath = '';
    let thumbSource = 'skipped';
    if (skipThumb) {
      await report('thumbnail', 100, deliveryTarget === 'google_drive'
        ? 'Thumbnail deferred — CMS runs Pikgen when uploading from Saved in Drive'
        : 'Thumbnail skipped — worker delivers script + video only');
      log.info(deliveryTarget === 'google_drive'
        ? 'Thumbnail deferred to CMS Pikgen upload stage (Save to Drive)'
        : 'Thumbnail skipped (VIDZEO_SKIP_THUMBNAILS=1)');
    } else {
      const thumb = await thumbnailAdapter.generate(job, scriptText, videoPath, directory, { signal: jobSignal });
      thumbnailPath = thumb.thumbnailPath;
      thumbSource = thumb.resumed ? 'saved' : String(process.env.MUSE_THUMBNAIL_COMMAND || '').trim() ? 'command' : 'video-frame';
      await report('thumbnail', 100, 'Thumbnail ready');
      log.info('Thumbnail ready');
      try { await cleanupStage(job.jobId, 'thumbnail'); } catch (error) { log.warn(`Thumbnail stage cleanup failed (non-fatal): ${error.message}`); }
    }

    // ---- deliver ----
    // STRICT CLAIMS: never deliver on a lost lease — the Drive upload
    // + sheet COMPLETED write would land a video for a title another
    // worker now owns.
    if (driveLeaseLostInfo) throw driveLeaseLostError();
    const delivered = await deliverToDestination({
      client,
      job,
      attempt,
      resolvedStyle,
      scriptText,
      wordCount: scriptCheck.words,
      scriptMeta,
      scriptWarnings,
      videoPath,
      thumbnailPath,
      renderMeta,
      thumbSource,
      forceDrive: deliveryTarget === 'google_drive',
      driveOverride,
      report,
      // STRICT CLAIMS: the delivery's sheet writes refuse a row that
      // changed hands during the upload (see deliverToDestination).
      driveLease: driveLeaseEstablished
        ? { nonce: driveLeaseEstablished.nonce, claimTime: driveLeaseEstablished.claimTime }
        : null,
      signal: jobSignal
    });
    settled = true;
    const settledResult = {
      ok: true,
      destination: delivered.destination,
      driveDelivery: delivered.driveDelivery || null,
      scriptWords: scriptCheck.words,
      videoPath,
      thumbnailPath
    };
    clearExecutionRetries(directory);
    autocontinue.clearDeliveryPark(directory);
    return settledResult;
  } catch (error) {
    // A stage adapter aborts with its own "was cancelled" error when
    // the lease signal fires; normalize it to the distinctive
    // lease-lost error so the failure path reports the real cause and
    // never retries it into a duplicate.
    if (driveLeaseLostInfo) throw driveLeaseLostError();
    if (error.status === 409) {
      log.warn(`Job ${job.jobId} is no longer active in the CMS; saved work is retained and delivery stopped`);
      settled = true;
      return { ok: false, abandoned: true, error: error.message };
    }
    throw error;
  } finally {
    clearInterval(keepalive);
    if (driveLeaseTimer) (driveLeaseTimer.stop ? driveLeaseTimer.stop() : clearInterval(driveLeaseTimer));
    queuedCommandReport = null;
    if (commandReportPromise) await commandReportPromise.catch(() => {});
    // End-of-job sweep: reap any stage group left over by an error,
    // a timeout kill, or an abandoned (409) job, so a failed job's
    // workers cannot hold RAM into the next CMS attempt. The per-stage
    // cleanups above already handled the success path; this is a no-op
    // verify there. Cleanup never fails the job.
    try { await cleanupAllStagesForJob(job.jobId); } catch (error) { log.warn(`End-of-job stage cleanup failed (non-fatal): ${error.message}`); }
    if (settled) {
      try {
        for (const entry of fs.readdirSync(directory)) {
          if (entry.endsWith('.tmp')) fs.rmSync(path.join(directory, entry), { force: true });
        }
      } catch { /* ignore */ }
      config.clearActiveJob();
    }
  }
}

/**
 * Agent-driven delivery: the operating agent already wrote script.txt and
 * rendered the artifacts. Validate, upload, complete.
 */
async function deliverSaved({ client, job, attempt, signal, scriptFile, videoFile, thumbnailFile, skipThumbnail = false, saveToDrive = false, driveOverride = null, allowInvalidScript = false, skipCmsProgress = false }) {
  const deliveryTarget = resolveDeliveryTarget(job, saveToDrive);
  const skipThumb = skipThumbnail === true || thumbnailsSkipped() || deliveryTarget === 'google_drive';
  const resolvedStyle = resolveVideoStyle(job);
  const digest = payloadDigest(job);
  const directory = prepareWorkDir(job, digest);
  // Ownership stamp: see executeJob — delivering a saved master is also
  // executing the job, so a concurrent resume must stand down.
  config.writeActiveJob({ jobId: job.jobId, payload: job, attempt: Number(attempt) || 1, digest, startedAt: new Date().toISOString(), executorPid: process.pid });

  let settled = false;
  // Real-time logs, mirroring executeJob: every step reports stage/%/
  // detail + recent daemon log lines to the CMS, and writes the local
  // progress checkpoint, so the CMS job page shows the true local state
  // on the deliver path instead of going quiet until completion.
  const report = async (stage, progress, detail) => {
    const event = writeProgressCheckpoint(directory, job.jobId, { stage, progress, detail });
    if (skipCmsProgress || !client || typeof client.progress !== 'function') return;
    // Replay anything queued while the CMS was down first, so the CMS
    // sees the stages in order instead of jumping to this one.
    await flushProgressOutbox(client, directory, job.jobId, { attempt });
    for (let attemptNumber = 0; attemptNumber < 3; attemptNumber += 1) {
      try {
        await client.progress(job.jobId, stage, progress, detail, true, {
          ...event, attempt, logs: log.recentLines(PROGRESS_LOG_LINES)
        });
        markCmsUp(directory);
        return;
      } catch (error) {
        if (error.status === 401 || error.status === 409) throw error;
        if (attemptNumber === 2) {
          // Queued, not dropped: the outbox beside the job replays this
          // on reconnect, in order, even across a daemon restart.
          enqueueProgressEvent(directory, job.jobId, { ...event, advancing: true, attempt });
          markCmsDown(directory);
          log.warn(`Could not report ${stage} progress to the CMS: ${error.message} — queued for replay on reconnect`);
          return;
        }
        await sleep(retryDelayMs(attemptNumber, cmsRetryOptions()), signal);
      }
    }
  };
  // Lease cover for the delivery path (Dec 18 2026): deliverSaved /
  // deliverParkedMaster previously uploaded with NO sheet lease
  // renewal, so a long upload could outlive the 45-min lease and
  // another worker could claim the row mid-delivery. Establish +
  // renew through upload, receipt and sheet completion; a row
  // live-held by another worker refuses delivery outright.
  let deliveryLease = null;
  let deliveryLeaseLost = null;
  let deliveryHeldByOther = null;
  const deliveryLeaseAbort = new AbortController();
  try {
    const scriptPath = scriptFile ? path.resolve(scriptFile) : path.join(directory, 'script.txt');
    let scriptText = '';
    try { scriptText = fs.readFileSync(scriptPath, 'utf8').trim(); }
    catch {
      // Dec 11 deep fix: on the deliver-existing-master path the
      // verified master is the deliverable; a missing narration file
      // must not block it (the master already contains the audio).
      if (!allowInvalidScript) throw new Error(`Narration file is missing: ${scriptPath}`);
      log.warn(`Narration file missing for ${job.jobId} (${scriptPath}); delivering the verified master without script text`);
    }
    const check = scriptAdapter.validateScript(scriptText, job);
    if (!check.ok && !allowInvalidScript) throw new Error(check.error);
    if (!check.ok) log.warn(`Narration for ${job.jobId} does not validate against the current spec (${check.error}); shipping it with its master as-is`);
    scriptAdapter.saveScript(directory, scriptText, { engine: 'agent', words: check.words || scriptText.split(/\s+/).filter(Boolean).length });

    let videoPath = '';
    if (videoFile) {
      const source = path.resolve(videoFile);
      if (!fs.existsSync(source) || !fs.statSync(source).isFile()) throw new Error('Video file is missing: ' + source);
      if (source !== path.join(directory, 'video.mp4')) fs.copyFileSync(source, path.join(directory, 'video.mp4'));
      videoPath = path.join(directory, 'video.mp4');
    } else {
      videoPath = path.join(directory, 'video.mp4');
      if (!fs.existsSync(videoPath)) throw new Error('video.mp4 is missing. Render the master or pass --video <file>.');
    }

    await report('video', 96, 'Agent supplied artifacts; validating the master');
    const masterCheck = await ffmpeg.validateVideoMaster(videoPath, job.targetDurationMinutes);
    if (!masterCheck.ok) throw new Error('Rendered master failed local checks: ' + masterCheck.failures.join('; '));

    // BNSF incident (Nov 10, 2026): a manual deliver shipped another
    // job's all-graphic master because the container checks above cannot
    // see what is IN the video. The manifest beside the master is the
    // provenance: verify ownership and the manifest's scene assignments.
    // Check the OPERATOR-SUPPLIED source file, not the work-dir copy —
    // the manifest sits beside the source, in its output package.
    // The claiming Vidnets job id comes from the work dir's vidnets-job.json.
    const manifestVideoPath = videoFile ? path.resolve(videoFile) : videoPath;
    const manifestCheck = validateMasterManifest(manifestVideoPath, { jobId: job.jobId, engine: resolvedStyle.engine });
    if (manifestCheck.manifestPath) {
      log.info(`Master manifest ${manifestCheck.manifestPath}: ${manifestCheck.realCount}/${manifestCheck.assetCount} verified scenes`);
    } else if (manifestCheck.reason) {
      log.warn(`Master manifest check: ${manifestCheck.reason}`);
    }
    if (!manifestCheck.ok) throw new Error('Rendered master failed provenance checks: ' + manifestCheck.reason);

    // Keep the local master receipt tied to the original bytes.
    const masterPath = videoPath;
    // DRIVE RULE (Nov 29, 2026 — operator order, STRICT): Drive delivery
    // NEVER shrinks, transcodes, or re-encodes the master, at ANY size
    // (65 MB or 1 GB). The original file uploads as-is.
    if (deliveryTarget !== 'google_drive') {
      const uploadable = await ffmpeg.ensureUploadableMaster(videoPath);
      if (uploadable.transcoded) {
        log.info(`Master was ${Math.round(uploadable.originalBytes / 1e6)} MB; transcoded to ${Math.round(uploadable.bytes / 1e6)} MB for upload (${uploadable.path})`);
        videoPath = uploadable.path;
      }
    } else {
      log.info(`Drive delivery: keeping ORIGINAL master (${Math.round(fs.statSync(videoPath).size / 1e6)} MB) — no transcode, no shrink, no size cap`);
    }

    // Thumbnail: skipped when VIDZEO_SKIP_THUMBNAILS=1, --skip-thumbnail, or Save to Drive.
    let thumbnailPath = '';
    let thumbSource = 'skipped';
    if (skipThumb) {
      await report('thumbnail', 100, deliveryTarget === 'google_drive'
        ? 'Thumbnail deferred — CMS runs Pikgen when uploading from Saved in Drive'
        : 'Thumbnail skipped — worker delivers script + video only');
      log.info(deliveryTarget === 'google_drive'
        ? 'Thumbnail deferred to CMS Pikgen upload stage (Save to Drive)'
        : 'Thumbnail skipped (VIDZEO_SKIP_THUMBNAILS=1 or --skip-thumbnail)');
    } else {
      thumbnailPath = thumbnailFile ? path.resolve(thumbnailFile) : '';
      if (thumbnailPath) {
        if (!fs.existsSync(thumbnailPath)) throw new Error('Thumbnail file is missing: ' + thumbnailPath);
        const extension = ['.jpg', '.jpeg', '.png', '.webp'].includes(path.extname(thumbnailPath).toLowerCase())
          ? path.extname(thumbnailPath).toLowerCase() : '.jpg';
        const destination = path.join(directory, `thumbnail${extension}`);
        if (destination !== thumbnailPath) fs.copyFileSync(thumbnailPath, destination);
        thumbnailPath = destination;
      } else {
        thumbnailPath = (await thumbnailAdapter.generate(job, scriptText, videoPath, directory, { signal })).thumbnailPath;
      }
      const thumbCheck = await ffmpeg.validateThumbnail(thumbnailPath, '16:9');
      if (!thumbCheck.ok) throw new Error('Thumbnail failed local checks: ' + thumbCheck.error);
      thumbSource = String(process.env.MUSE_THUMBNAIL_COMMAND || '').trim() ? 'command' : 'video-frame';
    }

    const masterSha = await sha256File(masterPath);
    writeJson(path.join(directory, 'video-meta.json'), {
      digest,
      engine: resolvedStyle.explicit ? resolvedStyle.engine : 'agent',
      videoStyle: resolvedStyle.style,
      bytes: fs.statSync(masterPath).size,
      sha256: masterSha,
      savedAt: new Date().toISOString()
    });

    if (deliveryTarget === 'google_drive') {
      deliveryLease = await establishDriveLeaseForJob({
        client, job, driveOverride,
        onLeaseLost: (info) => {
          deliveryLeaseLost = info || { reason: 'stolen' };
          log.warn(`[DriveLease] Sheet lease lost during delivery of ${job.jobId} (${deliveryLeaseLost.reason}) — stopping the upload, row left alone`);
          deliveryLeaseAbort.abort(driveClient.leaseLostError(job.taskId || job.drive?.taskId || job.jobId, deliveryLeaseLost.reason));
        },
        onHeldByOther: (info) => { deliveryHeldByOther = info; }
      }).catch((error) => ({ parked: true, reason: `establish_error: ${error.message}` }));
      if (deliveryLease?.parked) {
        throw driveClient.leaseHeldError(
          job.taskId || job.drive?.taskId || job.jobId,
          `delivery lease not established (${deliveryLease.reason}) — parked, master retained`
        );
      }
      if (deliveryHeldByOther) {
        throw driveClient.leaseHeldError(job.taskId || job.drive?.taskId || job.jobId, deliveryHeldByOther.holder);
      }
      // F2 gate: successful renewal immediately before upload.
      if (deliveryLease?.timer?.renewNow) {
        let gate;
        try { gate = await deliveryLease.timer.renewNow(); } catch (error) {
          throw driveClient.leaseLostError(job.taskId || job.drive?.taskId || job.jobId, `pre-upload renewal failed: ${error.message}`);
        }
        if (!gate?.ok) throw driveClient.leaseLostError(job.taskId || job.drive?.taskId || job.jobId, gate?.reason || 'stolen');
      }
    }
    const delivered = await deliverToDestination({
      client,
      job,
      attempt,
      resolvedStyle: { ...resolvedStyle, engine: resolvedStyle.explicit ? resolvedStyle.engine : 'agent' },
      scriptText,
      wordCount: check.words,
      videoPath,
      thumbnailPath,
      renderMeta: { engine: resolvedStyle.explicit ? resolvedStyle.engine : 'agent', videoStyle: resolvedStyle.style, sha256: masterSha },
      thumbSource,
      forceDrive: deliveryTarget === 'google_drive',
      driveOverride,
      report,
      driveLease: deliveryLease ? { nonce: deliveryLease.nonce, claimTime: deliveryLease.claimTime } : null,
      signal: signal ? AbortSignal.any([signal, deliveryLeaseAbort.signal]) : deliveryLeaseAbort.signal
    });
    if (deliveryLeaseLost) throw driveClient.leaseLostError(job.taskId || job.drive?.taskId || job.jobId, deliveryLeaseLost.reason);
    settled = true;
    return {
      ok: true,
      destination: delivered.destination,
      driveDelivery: delivered.driveDelivery || null,
      scriptWords: check.words,
      videoPath,
      thumbnailPath
    };
  } catch (error) {
    if (error.status === 409) {
      autocontinue.clearDeliveryPark(directory);
      log.warn(`Job ${job.jobId} is no longer active in the CMS; saved work is retained`);
      settled = true;
      return { ok: false, abandoned: true, error: error.message };
    }
    throw error;
  } finally {
    if (deliveryLease?.timer) (deliveryLease.timer.stop ? deliveryLease.timer.stop() : clearInterval(deliveryLease.timer));
    // Same end-of-job sweep as executeJob: a thumbnail command run by
    // deliverSaved registers its group, and it must not outlive delivery.
    try { await cleanupAllStagesForJob(job.jobId); } catch (error) { log.warn(`End-of-job stage cleanup failed (non-fatal): ${error.message}`); }
    if (settled) config.clearActiveJob();
  }
}

/**
 * Re-attach to a job saved by a crashed worker. A CMS job that has already
 * finished or failed is detected before any stage runs.
 *
 * CMS-outage resilience (Nov 9, 2026): a transient CMS error (502/503/530,
 * transport failure) while probing the saved job used to throw out of
 * start-up and kill the daemon within ~1s of every restart, for hours.
 * The probe then retried with exponential backoff (bounded: maxAttempts,
 * default 12) and returned { deferred: true } — the daemon survived, but
 * the job sat idle for the whole outage even though all of its work is
 * local on disk.
 *
 * Pipeline-never-dies (Nov 28, 2026): the probe is now capped at
 * LOCAL_PROBE_ATTEMPTS (2) transient failures. A transient failure tells
 * us nothing about the job's CMS state — it cannot be completed or
 * settled, only unreachable — so after 2 failed probes the job runs
 * locally from its saved checkpoint anyway, and progress reports during
 * execution (report() retries, then syncs best-effort) are the real
 * liveness check. The first successful progress report re-attaches the
 * CMS to the job. Deferred is now only for an aborted resume. Only 409
 * (job settled in the CMS) clears the marker and only 401 / non-transient
 * errors still throw.
 */
const LOCAL_PROBE_ATTEMPTS = 2;

// Double-render guard (Nov 28, 2026): the resume marker's executorPid
// names the process that owns the run. Returns that pid when a RIVAL
// executor is alive, else 0. A pid that is dead, absent, malformed, or
// our own is not a rival: a dead pid means the owner is gone and the job
// is resumable; our own pid means we owned it in an earlier attempt in
// this process (e.g. a deferred resume the poll loop retries), and there
// is no other executor — skipping on our own pid would deadlock the
// retry loop. EPERM (process exists, no permission to signal) counts as
// alive: stand down rather than risk a second render.
function liveExecutorPid(saved) {
  const pid = Number(saved?.executorPid);
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return 0;
  return require('./processIdentity').alive(pid, saved) ? pid : 0;
}

/**
 * Resume a Drive-queue job from a durable claim marker (TC010, Nov 30,
 * 2026). NEVER probes the CMS: a Drive job has no CMS job record, so
 * the CMS probe would 409 and clear the marker. Ownership is verified
 * against the sheet row (worker + claim times + nonce) before any work
 * starts; if the row is gone, completed, or belongs to another worker,
 * the marker is stale and cleared. The saved payload is reused as-is
 * (same jobId / workDir / Drive filename), so a restart continues from
 * the saved script, render checkpoints and upload session.
 */
// Keep an inaccessible Sheet from blocking every other channel. The
// worker owns just one active marker. An unreadable claim is preserved in
// its original work directory and the next scan must re-prove ownership.
function deferUnreadableClaim(result, failures) {
  if (failures < 3 || !result?.deferred ||
      !['sheet-unreadable', 'channel-unresolvable', 'lease-unconfirmed'].includes(result.reason)) return false;
  const saved = config.readActiveJob();
  if (!saved?.driveClaim || saved.jobId !== result.jobId || liveExecutorPid(saved)) return false;
  const file = path.join(config.workDir(saved.jobId), 'deferred-drive-claim.json');
  config.writeJsonAtomic(file, { saved, reason: result.reason, deferredAt: new Date().toISOString() }, { mode: 0o600 });
  config.clearActiveJob();
  return true;
}

async function resumeDriveClaim(saved, { signal, onProgress = null, onResumed = null, executeOfflineRender = null, driveOverride = null } = {}) {
  const claim = saved?.driveClaim;
  if (!claim) return null;
  const job = saved.payload;
  const rivalPid = liveExecutorPid(saved);
  if (rivalPid) {
    log.warn(`Saved Drive job ${job.jobId} is already running under pid ${rivalPid}; skipping the resume so it is not rendered twice`);
    return { skipped: true, jobId: job.jobId, executorPid: rivalPid, reason: 'already-running' };
  }
  // Take ownership before touching Drive: a rival resume reading the
  // marker after this point sees our live pid and stands down.
  config.writeActiveJob({ ...saved, executorPid: process.pid });
  let drive = driveOverride;
  if (!drive) {
    const savedDrive = driveClient.loadSavedDriveConfig();
    if (!savedDrive?.clientId || !savedDrive?.clientSecret || !savedDrive?.refreshToken) {
      log.warn(`No saved Drive credentials for saved Drive job ${job.jobId}; keeping the resume marker — the job resumes when Drive is configured`);
      return { deferred: true, jobId: job.jobId, reason: 'no-drive-credentials' };
    }
    drive = driveClient.createDriveClient(savedDrive);
  }
  let rows;
  try {
    const read = await drive.readSpreadsheetValues({ spreadsheetId: claim.spreadsheetId });
    rows = driveClient.parseSheetRows(read.values).rows;
  } catch (error) {
    log.warn(`Could not re-read the sheet for saved Drive job ${job.jobId} (${error.message}); keeping the marker to retry on the next startup`);
    return { deferred: true, jobId: job.jobId, reason: 'sheet-unreadable' };
  }
  const row = rows.find(r => String(r.taskId || '') === String(claim.taskId || '') && Number(r.rowNumber) === Number(claim.rowNumber))
    || rows.find(r => String(r.taskId || '') === String(claim.taskId || ''));
  // A terminal row must never be restamped PROCESSING on reboot.
  if (row && (/^(COMPLETED|PUBLISHED|DONE|ARCHIVED|READY_TO_UPLOAD)$/i.test(row.status) ||
      /^(COMPLETED|PUBLISHED|ARCHIVED)$/i.test(row.category) || row.youtubeUrl ||
      row.title.trim().toLowerCase() !== String(job.title || '').trim().toLowerCase())) {
    config.clearActiveJob();
    return { ok: true, alreadyDelivered: /^(COMPLETED|PUBLISHED|DONE|READY_TO_UPLOAD)$/i.test(row.status) };
  }
  if (!row || !driveClient.claimMatches(row, claim.worker, claim.claimTime, claim.leaseExpiry, claim.nonce)) {
    // RESUME FIX (Dec 5, 2026): a released claim used to clear the marker
    // outright, so the title was re-picked as a NEW job id and the work
    // redone (VE029 was abandoned this way). A lease only expires — the
    // claim is still ours when the row carries our fingerprint (or none)
    // and nobody else holds it live. Re-stamp the lease in place and keep
    // the job id + checkpoints instead of clearing. renewSheetRowLease
    // refuses a row live-held by another worker or carrying a foreign
    // fingerprint, so a genuinely stolen claim still clears.
    const workDir = config.workDir(job.jobId);
    const sameTitle = Boolean(row) &&
      String(row.title || '').trim().toLowerCase() === String(job.title || '').trim().toLowerCase();
    let restamped = false;
    if (row && sameTitle && hasLocalProgress(workDir)) {
      try {
        const renewed = await driveClient.renewSheetRowLease(drive, {
          spreadsheetId: claim.spreadsheetId,
          taskId: claim.taskId,
          title: job.title,
          worker: claim.worker,
          nonce: claim.nonce,
          claimTime: claim.claimTime,
          rowNumber: claim.rowNumber
        });
        if (renewed?.ok) {
          log.info(`Saved Drive job ${job.jobId} lease had expired but the row is still ours — re-stamped the lease to ${renewed.leaseExpiry} and resuming in place (same job id, checkpoints kept)`);
          config.writeActiveJob({ ...saved, driveClaim: { ...claim, leaseExpiry: renewed.leaseExpiry }, executorPid: process.pid });
          restamped = true;
        }
      } catch (error) {
        if (driveClient.isTransientDriveError(error)) return { deferred: true, jobId: job.jobId, reason: 'lease-unconfirmed' };
        throw error;
      }
    }
    if (!restamped) {
      log.warn(`Saved Drive job ${job.jobId} is no longer claimed by this worker on the sheet; clearing the resume marker`);
      config.clearActiveJob();
      return null;
    }
  }
  if (String(row.status || '').trim().toUpperCase() === 'COMPLETED') {
    log.info(`Saved Drive job ${job.jobId} already COMPLETED on the sheet; clearing the resume marker`);
    config.clearActiveJob();
    return { ok: true, alreadyDelivered: true };
  }
  let target;
  try {
    target = await driveClient.resolveChannelTarget(drive, {
      channelFolderId: claim.channelFolderId,
      videosFolderId: claim.videosFolderId,
      titlesSheetId: claim.spreadsheetId,
      videoMode: job.videoMode || job.drive?.videoMode || 'long'
    });
  } catch (error) {
    log.warn(`Could not resolve the Drive channel for saved Drive job ${job.jobId} (${error.message}); keeping the marker to retry on the next startup`);
    return { deferred: true, jobId: job.jobId, reason: 'channel-unresolvable' };
  }
  // Re-check right before executing: the sheet read above takes seconds
  // and a rival executor may have taken ownership in that window. A
  // marker that vanished means another process settled the job.
  const fresh = config.readActiveJob();
  if (!fresh) return null;
  const lateRivalPid = liveExecutorPid(fresh);
  if (lateRivalPid) {
    log.warn(`Saved Drive job ${job.jobId} was claimed by pid ${lateRivalPid} while verifying; skipping the resume so it is not rendered twice`);
    return { skipped: true, jobId: job.jobId, executorPid: lateRivalPid, reason: 'already-running' };
  }
  const workDir = config.workDir(job.jobId);
  fs.mkdirSync(workDir, { recursive: true });
  const liveClaim = config.readActiveJob()?.driveClaim || claim;
  log.info(`Resuming saved Drive job ${job.jobId}: ${job.title} (claimed ${liveClaim.claimTime || 'unknown'}, lease to ${liveClaim.leaseExpiry || 'unknown'})`);
  // CMS reconnect fix (Dec 3, 2026): a Drive resume previously never
  // told the CMS the worker was back — unlike the CMS-job resume, which
  // probes with "Worker reconnected; resuming saved work". Announce the
  // resume (the daemon forces an immediate heartbeat carrying it) BEFORE
  // the long execution starts, so the CMS shows the worker connected
  // with this job at once instead of on the next 20s tick. The
  // announcement never blocks the resume.
  if (typeof onResumed === 'function') {
    const savedProgress = readProgressCheckpoint(workDir);
    const resumeDetail = savedProgress?.detail
      ? `Worker reconnected; resuming saved work (was Drive ${savedProgress.progress}% — ${savedProgress.detail})`
      : 'Worker reconnected; resuming saved work';
    try {
      await onResumed({ jobId: job.jobId, stage: 'Drive', progress: savedProgress ? savedProgress.progress : 0, detail: resumeDetail });
    } catch { /* announcement is best-effort */ }
  }
  const outcome = await driveQueue.executeDriveJob({
    drive,
    target,
    row,
    job,
    workDir,
    workerName: claim.worker,
    attempts: saved.attempt || 1,
    signal,
    onProgress,
    executeOfflineRender
  });
  // executeDriveJob settles the sheet row and clears the marker itself.
  if (outcome.completed) return { ok: true, jobId: job.jobId, ...outcome.completed };
  return { ok: false, jobId: job.jobId, ...outcome.failed };
}

async function resumeActiveJob({ client, signal, onBusy, onProgress = null, onResumed = null, maxAttempts, executeJob: executeJobOverride, executeOfflineRender = null, driveOverride = null }) {
  const saved = config.readActiveJob();
  if (!saved) return null;
  // A Supabase-queue marker has no CMS job record: probing the
  // CMS 404s ('Muse job not found'), which used to loop the daemon
  // resume for ~40 min and block the Supabase reclaim (PM001, Dec 28).
  // Never probe CMS for it — the poll loop reclaims via Supabase
  // claimNext({preferJobId}) and executeSupabaseJob resumes from
  // checkpoints. Marker (lease token) is retained.
  if (saved.supabaseClaim) {
    return { supabaseResume: true, jobId: saved.jobId || saved.supabaseClaim.jobId };
  }
  // A Drive-queue marker has no CMS job record either: it must NEVER
  // go through the CMS probe below (it would 409 and clear the
  // marker). Route it to the Drive resume, which verifies the sheet.
  if (saved.driveClaim) {
    const driveProgress = onProgress || (typeof onBusy === 'function'
      ? (driveJob, detailText) => {
          const m = String(detailText || '').match(/(\d{1,3})%/);
          onBusy(driveJob.jobId, 'Drive', m ? Number(m[1]) : 0, String(detailText || ''));
        }
      : null);
    return resumeDriveClaim(saved, { signal, onProgress: driveProgress, onResumed, executeOfflineRender, driveOverride });
  }
  const job = saved.payload;
  const rivalPid = liveExecutorPid(saved);
  if (rivalPid) {
    // Another executor is already running this job — resuming here would
    // start a second render of the same job (Nov 28, 2026: an external
    // executeJob runner and the daemon's resume both rendered
    // t_rebuild_20261128 at once). Skip; the marker stays so the poll
    // loop retries after the owner settles it.
    log.warn(`Saved job ${job.jobId} is already running under pid ${rivalPid}; skipping the resume so it is not rendered twice`);
    return { skipped: true, jobId: job.jobId, executorPid: rivalPid, reason: 'already-running' };
  }
  // Take ownership before probing: a rival resume in another process
  // that reads the marker after this point sees our live pid and stands
  // down. executeJob re-stamps the same pid when it starts.
  config.writeActiveJob({ ...saved, executorPid: process.pid });
  const directory = config.workDir(job.jobId);
  // Resume from the live stage checkpoint, not from the start: the
  // progress.json written on every report() says where the job really
  // was when the daemon died (e.g. video 45% — Finding media). Without
  // it the CMS job page jumps back to "script 5%" on every restart and
  // the operator cannot tell a resume from a fresh claim.
  const savedProgress = readProgressCheckpoint(directory);
  const probeStage = savedProgress?.stage || 'script';
  const probeProgress = savedProgress ? savedProgress.progress : 5;
  const probeDetail = savedProgress?.detail
    ? `Worker reconnected; resuming saved work (was ${savedProgress.stage} ${savedProgress.progress}% — ${savedProgress.detail})`
    : 'Worker reconnected; resuming saved work';
  log.info(`Resuming saved Muse job ${job.jobId} (attempt ${saved.attempt || 1})${savedProgress ? ` from ${savedProgress.stage} ${savedProgress.progress}%` : ''}`);
  const options = cmsRetryOptions();
  const attempts = Math.max(1, Math.floor(Number(maxAttempts) || options.maxAttempts));
  // The probe only ever needs to distinguish "CMS answered" from "CMS
  // unreachable": two transient failures is enough to call it unreachable
  // and run locally. maxAttempts above that is clamped, not honoured.
  const probeCap = Math.min(attempts, LOCAL_PROBE_ATTEMPTS);
  let probed = false;
  let proceedLocal = false;
  for (let attempt = 0; attempt < probeCap; attempt += 1) {
    try {
      const response = await client.progress(job.jobId, probeStage, probeProgress, probeDetail, true, {
        attempt: saved.attempt || 1, logs: log.recentLines(PROGRESS_LOG_LINES)
      });
      if (response?.completed) {
        config.clearActiveJob();
        return { ok: true, alreadyDelivered: true };
      }
      probed = true;
      break;
    } catch (error) {
      if (error.status === 409) {
        log.warn('The saved Muse job is no longer active in the CMS; clearing the local resume marker');
        config.clearActiveJob();
        return null;
      }
      if (error.status === 401) throw error;
      if (!isTransientCmsError(error)) throw error;
      if (attempt === probeCap - 1) {
        log.warn(`CMS unreachable after ${probeCap} resume probe(s) for job ${job.jobId} (${error.message}); running locally from the saved checkpoint — progress will sync to the CMS best-effort`);
        // The probe itself never landed, so queue it: on reconnect the
        // CMS learns the job resumed (and from where) instead of only
        // seeing the next stage transition.
        enqueueProgressEvent(directory, job.jobId, {
          eventId: crypto.randomUUID(), stage: probeStage, progress: probeProgress,
          detail: probeDetail, advancing: true, reportedAt: new Date().toISOString(),
          attempt: saved.attempt || 1
        });
        markCmsDown(directory);
        proceedLocal = true;
        break;
      }
      const delay = retryDelayMs(attempt, options);
      log.warn(`CMS unavailable while resuming job ${job.jobId} (attempt ${attempt + 1}/${probeCap}, ${error.message}); retrying in ${Math.round(delay / 1000)}s — saved work retained`);
      await sleep(delay, signal);
      if (signal?.aborted) {
        return { deferred: true, jobId: job.jobId, attempts: attempt + 1, error: 'resume aborted' };
      }
    }
  }
  if (!probed && !proceedLocal) {
    return { deferred: true, jobId: job.jobId, attempts, error: 'resume probe did not complete' };
  }
  // CMS reconnect fix (Dec 3, 2026): the probe above already told the
  // CMS the worker is back; force an immediate heartbeat carrying the
  // resumed job so the CMS shows it at once instead of on the next
  // 20s tick. Best-effort — the announcement never blocks the resume.
  if (typeof onResumed === 'function') {
    try {
      await onResumed({ jobId: job.jobId, stage: probeStage, progress: probeProgress, detail: probeDetail });
    } catch { /* announcement is best-effort */ }
  }
  if (!fs.existsSync(path.join(directory, 'job.json'))) {
    log.warn('Saved job has no worker checkpoint; clearing the resume marker');
    config.clearActiveJob();
    return null;
  }
  // Re-check right before executing: the CMS probes above take seconds,
  // and a rival executor may have taken ownership in that window. A
  // marker that vanished means another process settled the job.
  const fresh = config.readActiveJob();
  if (!fresh) return null;
  const lateRivalPid = liveExecutorPid(fresh);
  if (lateRivalPid) {
    log.warn(`Saved job ${job.jobId} was claimed by pid ${lateRivalPid} while probing; skipping the resume so it is not rendered twice`);
    return { skipped: true, jobId: job.jobId, executorPid: lateRivalPid, reason: 'already-running' };
  }
  // executeJob override is a test seam: production always runs the real
  // executeJob; tests inject a stub to prove the resume reached it.
  const runJob = executeJobOverride || executeJob;
  try {
    return await runJob({ client, job, attempt: saved.attempt || 1, signal, onBusy });
  } catch (error) {
    return reportExecutionFailure(client, job.jobId, saved.attempt || 1, error, signal);
  }
}

function isMemoryOrOomError(error) {
  if (!error) return false;
  if (error.code === 'MEMORY_PRESSURE_WAIT') return true;
  const msg = String(error.message || '');
  return /\b(MEMORY_PRESSURE_WAIT|ENOMEM|SIGKILL|SIGSEGV|out of memory|Cannot allocate memory|Allocation failed|JS heap|exit code 137|killed)\b|BLOCKED:.*available memory/i.test(msg);
}

function isRetryableExecutionError(error) {
  if (!error) return false;
  // STRICT CLAIMS: a lost or held sheet lease is never retryable —
  // retrying would re-run a job another worker owns and produce a
  // duplicate. The job fails loudly at the CMS instead.
  if (error.code === 'DRIVE_LEASE_LOST' || error.code === 'DRIVE_LEASE_HELD') return false;
  if (isInferenceClassError(error)) return true;
  if (error.retryable === true || error.code === 'MEMORY_PRESSURE_WAIT') return true;
  const status = Number(error.status);
  if (status === 401 || status === 409) return false;
  const msg = String(error.message || '');
  if (/Style isolation violation|OpenRouter|missing required files|has no jobId|Narration file is missing|failed verification/i.test(msg)) {
    return false;
  }
  // Drive / Google API / network failures are transient (Nov 30, 2026 —
  // QUEUE + RESILIENCE): a network drop or a Drive 5xx/429 must never
  // mark the job failed — the job retries and the finished master is
  // re-uploaded, never re-rendered.
  if (driveClient.isTransientDriveError(error)) return true;
  if (isMemoryOrOomError(error)) return true;
  return /\b(INACTIVITY_TIMEOUT|WALL_TIMEOUT|Remotion|Chromium|Chrome|SIGTERM|Target closed|Protocol error|ENOSPC|ETIMEDOUT|ECONNRESET|EAI_AGAIN|timed out|stalled)\b/i.test(msg);
}

function executionRetriesPath(directory) {
  return path.join(directory, 'execution-retries.json');
}

function readExecutionRetries(directory) {
  return readJson(executionRetriesPath(directory)) || { count: 0, history: [] };
}

function recordExecutionRetry(directory, error) {
  const prev = readExecutionRetries(directory);
  const count = (Number(prev.count) || 0) + 1;
  const entry = { count, error: String(error?.message || '').slice(0, 300), at: new Date().toISOString() };
  const next = { count, history: [...(Array.isArray(prev.history) ? prev.history.slice(-9) : []), entry], updatedAt: entry.at };
  writeJson(executionRetriesPath(directory), next);
  return next;
}

function clearExecutionRetries(directory) {
  try { fs.rmSync(executionRetriesPath(directory), { force: true }); } catch { /* ignore */ }
}

// Delivery park (Dec 12, 2026 — head-of-line blocking): when the
// master is finished and only DELIVERY failed transiently (CMS down,
// Drive fetch failed, quota), retaining the active-job marker made
// the whole queue wait behind one blocked delivery — seven accepted
// jobs sat idle for a day. Park instead: marker file with backoff
// beside the job, active marker cleared, worker claims the next
// job. The orphan scan re-admits the master after the park expires
// (executeJob re-validates it before delivering); a CMS re-dispatch
// retries sooner. No master on disk = no park: mid-render work
// keeps the marker and resumes as before.
function parkUndeliveredMaster(jobId, error) {
  const directory = workDirPath(jobId);
  let masterBytes = 0;
  try {
    const stat = fs.statSync(path.join(directory, 'video.mp4'));
    if (stat.isFile()) masterBytes = stat.size;
  } catch { /* no master */ }
  if (masterBytes < 1024 * 1024) return null;
  if (fs.existsSync(path.join(directory, 'drive-delivered.json'))) return null;
  if (fs.existsSync(path.join(directory, 'lease-lost.json'))) return null;
  const marker = readJson(path.join(directory, 'job.json'));
  const payload = marker && marker.job && typeof marker.job === 'object' ? marker.job : {};
  const park = autocontinue.writeDeliveryPark(directory, {
    jobId,
    taskId: String(payload.taskId || payload.drive?.taskId || ''),
    title: String(payload.title || ''),
    error: error?.message || ''
  });
  if (!park) return null;
  const active = config.readActiveJob();
  if (active && active.jobId === jobId) config.clearActiveJob();
  log.warn(`[DeliveryPark] ${jobId}: finished master (${Math.round(masterBytes / 1e6)} MB) parked after delivery failure (${String(error?.message || '').slice(0, 120)}); retry after ${park.retryAfter} (park #${park.count}) — worker moves to the next job`);
  return { deferred: true, parked: true, jobId, error: error.message, retryAfter: park.retryAfter, parkCount: park.count };
}

function isDeliveryClassError(error) {
  if (!error) return false;
  if (error.code === 'DRIVE_LEASE_LOST' || error.code === 'DRIVE_LEASE_HELD') return false;
  if (isTransientCmsError(error)) return true;
  if (driveClient.isDriveQuotaError(error)) return true;
  if (driveClient.isTransientDriveError(error)) return true;
  return /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|network/i.test(String(error.message || ''));
}

async function reportExecutionFailure(client, jobId, attempt, error, signal) {
  // Log the ORIGINAL error first: the CMS report below can itself fail
  // (outage), and its error would otherwise mask the real cause — Nov 28,
  // 2026: a render ENOENT surfaced only as "CMS returned HTTP 530".
  log.warn(`Job ${jobId} execution failed: ${error.message}`);
  if (signal?.aborted || error.status === 401) throw error;
  if (isTransientCmsError(error)) {
    return parkUndeliveredMaster(jobId, error) || { deferred: true, jobId, error: error.message };
  }
  const inferenceClass = isInferenceClassError(error);
  const envOuterRetries = process.env.MUSE_JOB_MAX_RETRIES;
  const maxOuterRetries = (envOuterRetries !== undefined && String(envOuterRetries).trim() !== '')
    ? Math.max(0, Math.min(50, Math.floor(Number(envOuterRetries) || 0)))
    : (inferenceClass || isMemoryOrOomError(error) ? 12 : 2);
  const directory = workDirPath(jobId);
  // Finished master + delivery-class failure parks and moves on,
  // even though the error is also "retryable" — retrying in place
  // is exactly the head-of-line block. The park backoff replaces
  // the in-place retry loop for this shape.
  if (isDeliveryClassError(error)) {
    const parked = parkUndeliveredMaster(jobId, error);
    if (parked) return parked;
  }
  if (maxOuterRetries > 0 && isRetryableExecutionError(error)) {
    const current = readExecutionRetries(directory);
    // Inference/script/syntax class: persistent retries never convert
    // to a terminal CMS fail — after the in-place budget the job is
    // parked/deferred with marker + checkpoints and resumes again.
    if (inferenceClass || (Number(current.count) || 0) < maxOuterRetries) {
      const updated = recordExecutionRetry(directory, error);
      const savedProgress = readProgressCheckpoint(directory);
      log.warn(`Deferring retryable execution error for ${jobId} (persistent retry ${updated.count}/${maxOuterRetries}); retaining active-job marker and checkpoints`);
      try {
        await client.progress?.(
          jobId,
          savedProgress?.stage || 'video',
          savedProgress ? savedProgress.progress : 70,
          `Interrupted (${String(error.message || '').slice(0, 120)}); automatic retry ${updated.count}/${maxOuterRetries} queued from checkpoint`,
          false,
          { attempt, logs: log.recentLines(PROGRESS_LOG_LINES) }
        );
      } catch { /* best effort only; retry must still proceed */ }
      return { deferred: true, retryable: true, retryCount: updated.count, jobId, error: error.message };
    }
  }
  try {
    await client.fail(jobId, error.message, attempt);
  } catch (reportError) {
    if (reportError.status === 401) throw reportError;
    if (reportError.status !== 409) {
      return parkUndeliveredMaster(jobId, reportError) || { deferred: true, jobId, error: reportError.message };
    }
  }
  clearExecutionRetries(directory);
  config.clearActiveJob();
  return { ok: false, error: error.message };
}

async function pickValidatedMaster(existing, job) {
  const candidates = [];
  if (existing.masterPath) candidates.push(existing.masterPath);
  for (const candidate of candidates) {
    try {
      const check = await ffmpeg.validateVideoMaster(candidate, job.targetDurationMinutes);
      if (!check.ok) {
        log.warn(`Candidate master ${candidate} failed validation for ${job.jobId}: ${check.failures.join('; ')}`);
        continue;
      }
      if (!masterDurationFitsJob(check, job)) {
        log.warn(`Candidate master ${candidate} is ${Math.round(check.master.duration)}s but ${job.jobId} now targets ${job.targetDurationMinutes} min; not delivering it`);
        continue;
      }
      const resolvedStyle = resolveVideoStyle(job);
      const manifestCheck = validateMasterManifest(candidate, { jobId: job.jobId, engine: resolvedStyle.engine });
      if (!manifestCheck.ok) {
        log.warn(`Candidate master ${candidate} failed provenance checks for ${job.jobId}: ${manifestCheck.reason}`);
        continue;
      }
      return candidate;
    } catch (error) {
      log.warn(`Could not validate candidate master ${candidate} for ${job.jobId}: ${error.message}`);
    }
  }
  return '';
}

async function pickArchivedThumbnail(existing) {
  if (!existing.thumbnailPath) return '';
  try {
    const check = await ffmpeg.validateThumbnail(existing.thumbnailPath, '16:9');
    if (check.ok) return existing.thumbnailPath;
    log.warn(`Archived thumbnail ${existing.thumbnailPath} failed validation (${check.error}); a frame will be grabbed from the master instead`);
  } catch (error) {
    log.warn(`Could not validate archived thumbnail ${existing.thumbnailPath}: ${error.message}`);
  }
  return '';
}

async function resolveClaim({ client, job, attempt, signal, onBusy }) {
  if (!job || !job.jobId) throw new Error('Muse job payload has no jobId');
  const active = config.readActiveJob();
  if (active && active.jobId !== job.jobId) {
    log.warn(`Job ${job.jobId} claimed while ${active.jobId} is still active on this worker; not starting it — one video at a time`);
    return { ok: false, decision: 'busy', jobId: job.jobId, activeJobId: active.jobId };
  }

  const directory = workDirPath(job.jobId);
  const report = async (stage, progress, detail) => {
    const event = writeProgressCheckpoint(directory, job.jobId, { stage, progress, detail });
    onBusy?.(job.jobId, stage, progress, detail);
    try {
      // Replay anything queued while the CMS was down first, so the CMS
      // sees the stages in order instead of jumping to this one.
      await flushProgressOutbox(client, directory, job.jobId, { attempt });
      await client.progress(job.jobId, stage, progress, detail, true, {
        ...event, attempt, logs: log.recentLines(PROGRESS_LOG_LINES)
      });
      markCmsUp(directory);
    } catch (error) {
      // A claim-time report never fails the claim: the job runs locally
      // either way. Transient failures are queued for replay on
      // reconnect; terminal ones (401/409) are not — the job is settled
      // or the credential is dead, so there is nothing to replay to.
      if (isTransientCmsError(error)) {
        markCmsDown(directory);
        enqueueProgressEvent(directory, job.jobId, { ...event, advancing: true, attempt });
      }
      log.warn(`Could not report ${stage} progress to the CMS: ${error.message}`);
    }
  };

  const existing = findExistingWork(job.jobId);
  let mode = 'fresh';
  let reason = 'no local work for this job id';
  let source = '';
  if (existing) {
    const decision = decideClaim(existing, job);
    mode = decision.decision;
    reason = decision.reason;
    source = decision.source || '';
  }
  log.info(`Claim for ${job.jobId}: ${mode} — ${reason}`);

  if (mode === 'deliver') {
    // Dec 11 deep fix: validate the MASTER first. The old order ran
    // script validation first and dropped to a FRESH run (full
    // re-render) when the archived narration no longer validated
    // against a re-dispatched job spec — even with a finished,
    // verified master on disk. The narration that produced the
    // master ships with it; a word-count mismatch against a new
    // spec is a warning, never a reason to re-render.
    const master = await pickValidatedMaster(existing, job);
    if (master) {
      const scriptCheck = scriptAdapter.validateScript(existing.scriptText, job);
      if (!scriptCheck.ok) {
        log.warn(`Archived narration for ${job.jobId} does not validate against the current job (${scriptCheck.error}); delivering the verified master with its original narration anyway — no re-render`);
      }
      await report('video', 90, `Delivering the existing master for ${job.jobId} (${reason}) — no re-render`);
      log.info(`Delivering existing master for ${job.jobId} from ${master}`);
      const thumbnailFile = await pickArchivedThumbnail(existing);
      const delivered = await deliverSaved({
        client,
        job,
        attempt,
        signal,
        scriptFile: path.join(existing.directory, 'script.txt'),
        videoFile: master,
        thumbnailFile,
        allowInvalidScript: true
      });
      return { ...delivered, decision: 'deliver', source, videoPath: delivered.videoPath };
    }
    log.warn(`Recorded master for ${job.jobId} failed validation; resuming from the saved narration instead of re-rendering from scratch`);
    mode = 'resume';
    reason = 'recorded master failed validation; resuming from the saved narration';
  }

  if (mode === 'resume') {
    let resumeDir = existing.directory;
    if (existing.source === 'archive') {
      resumeDir = restoreArchivedWork(job, existing.directory);
    }
    const savedProgress = readProgressCheckpoint(resumeDir);
    const from = savedProgress
      ? `${savedProgress.stage} ${savedProgress.progress}% — ${savedProgress.detail}`
      : 'the saved narration';
    await report(
      savedProgress?.stage || 'script',
      savedProgress ? savedProgress.progress : 5,
      `Resuming existing work for ${job.jobId} from ${from} — same job, not a fresh run`
    );
    log.info(`Resuming existing work for ${job.jobId} from ${from}`);
    const result = await executeJob({ client, job, attempt, signal, onBusy });
    return { ...result, decision: 'resume', source };
  }

  log.info(`No local work for ${job.jobId}; starting a fresh run`);
  const result = await executeJob({ client, job, attempt, signal, onBusy });
  return { ...result, decision: 'fresh' };
}

async function inspectClaim(job) {
  const existing = findExistingWork(job.jobId);
  const decision = decideClaim(existing, job);
  return { existing, decision };
}

function preserveDisputedReceipt(file, jobId, payload, status) {
  const dir = path.dirname(file);
  // Keep the actual proof for reconciliation without ever replaying under
  // another worker or treating an HTTP conflict as CMS acceptance.
  writeJson(path.join(dir, 'drive-reconciliation.json'), {
    jobId, status, payload, recordedAt: new Date().toISOString()
  });
  writeJson(path.join(dir, 'cms-settled.json'), {
    jobId, status, cmsAccepted: false, fileId: payload.driveDelivery.fileId,
    reconciliationRequired: true, settledAt: new Date().toISOString()
  });
  try { fs.unlinkSync(file); } catch {}
}

const receiptDrains = new Map();
function flushCompletedReceipts(client, workRoot = config.WORK_ROOT) {
  if (!receiptDrains.has(workRoot)) {
    receiptDrains.set(workRoot, drainCompletedReceipts(client, workRoot).finally(() => receiptDrains.delete(workRoot)));
  }
  return receiptDrains.get(workRoot);
}

async function drainCompletedReceipts(client, workRoot) {
  if (!client || typeof client.complete !== 'function' || !fs.existsSync(workRoot)) return { flushed: 0 };
  let flushed = 0;
  let entries = [];
  try { entries = fs.readdirSync(workRoot, { withFileTypes: true }); } catch { return { flushed: 0 }; }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'archive') continue;
    const receiptPath = path.join(workRoot, entry.name, 'drive-delivered.json');
    if (!fs.existsSync(receiptPath)) continue;
    try {
      const saved = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      const jobId = saved?.jobId || entry.name;
      if (!saved?.payload?.driveDelivery) continue;
      await client.complete(jobId, saved.payload);
      try { fs.unlinkSync(receiptPath); } catch {}
      try { writeJson(path.join(workRoot, entry.name, 'cms-settled.json'), { jobId, settledAt: new Date().toISOString(), status: 'completed', fileId: saved.payload.driveDelivery?.fileId || '' }); } catch {}
      flushed += 1;
      log.info(`Replayed offline Drive delivery receipt for ${jobId} to CMS`);
    } catch (error) {
      if ([403, 404, 409].includes(error.status)) {
        const saved = readJson(receiptPath);
        if (saved?.payload?.driveDelivery) {
          preserveDisputedReceipt(receiptPath, saved.jobId || entry.name, saved.payload, error.status);
          log.warn(`Drive receipt for ${entry.name} requires CMS reconciliation (HTTP ${error.status})`);
        }
      } else if (isTransientCmsError(error) || error.status === 401) {
        break;
      } else {
        log.warn(`Could not replay Drive delivery receipt in ${entry.name}: ${error.message}`);
      }
    }
  }
  return { flushed };
}

// ---------------------------------------------------------------------------
// Orphaned Drive deliveries (Dec 7, 2026 — VE016).
//
// A finished master whose Drive upload never completed AND whose
// active-job marker is gone (watchdog restart mid-upload, before the
// watchdog-idle fix) is invisible to the resume guard: the poll loop
// sees no marker and claims new work while the delivery rots. The
// sheet row alone is not enough to re-attach it — the row cannot tell
// our own finished master from another worker's — so the scan below is
// deliberately narrow: stage Drive in progress.json, a real video.mp4
// on disk, no drive-delivered.json (already delivered), no
// lease-lost.json (lease lost — never retry into a duplicate). The
// daemon gives the Drive queue first shot at these before claiming a
// new CMS job; the queue itself still decides pickability (lease
// expiry, attempts, ownership), so this can never double-claim or
// resurrect a job another worker owns.
// ---------------------------------------------------------------------------
function findOrphanedDriveDeliveries(workRoot, { nowMs = Date.now(), quotaParkMs = autocontinue.QUOTA_PARK_MS_DEFAULT } = {}) {
  const found = [];
  let entries;
  try {
    entries = fs.readdirSync(workRoot, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(workRoot, entry.name);
    if (fs.existsSync(path.join(dir, 'drive-delivered.json'))) continue;
    if (fs.existsSync(path.join(dir, 'cms-settled.json'))) continue;
    if (fs.existsSync(path.join(dir, 'lease-lost.json'))) continue;
    // Superseded by a newer attempt (adoption copied its checkpoints
    // there) — the title is visible through the new dir, not this one.
    if (fs.existsSync(path.join(dir, 'superseded-by.json'))) continue;
    let progress = null;
    try {
      progress = JSON.parse(fs.readFileSync(path.join(dir, 'progress.json'), 'utf8'));
    } catch {
      // A delivery park is orphan evidence on its own (Dec 12,
      // 2026); without one, no progress file means not an orphan.
      if (!autocontinue.readDeliveryPark(dir)) continue;
      progress = {};
    }
    let master;
    try {
      master = fs.statSync(path.join(dir, 'video.mp4'));
    } catch {
      continue;
    }
    if (!master.isFile() || master.size <= 0) continue;
    // Quota-parked masters are skipped until the park expires — the
    // queue moves on to the next deliverable job instead of spinning
    // on a full Drive (autocontinue, Dec 8, 2026).
    if (autocontinue.isQuotaParkedDir(dir, nowMs, quotaParkMs)) continue;
    // Delivery-parked masters (Dec 12, 2026): skipped while the park
    // backoff runs; once expired the park file itself is the orphan
    // evidence (finished master, delivery failed transiently), so
    // the progress-shape test below is bypassed for this shape.
    const deliveryPark = autocontinue.readDeliveryPark(dir);
    if (deliveryPark && autocontinue.isDeliveryParkedDir(dir, nowMs)) continue;
    // Stage 'Drive' is the normal marker — but a job killed during
    // Drive SETUP (credentials, target resolution, sheet rewrite, or
    // the upload init) still reports stage 'video' with a detail like
    // "Uploading ORIGINAL master to Google Drive (...).mp4". CR012
    // died exactly there (Dec 7, quota 403 on the resumable init):
    // stage 'video', 99%, master on disk, no receipt. The detail
    // string is the only trace, so match it too — the master + no
    // receipt + no lease-loss guards stay, so this can never pick a
    // job that is merely rendering.
    //
    // Third shape (autocontinue, Dec 8, 2026): a job killed between
    // render end and delivery start leaves stage 'video' at 99% with
    // no delivery detail at all. Staleness is the guard — a live
    // validation writes progress far more often than 10 minutes, the
    // same activity window the watchdog uses.
    const stage = String(progress?.stage || '');
    const detail = String(progress?.detail || '');
    const percent = Number(progress?.progress) || 0;
    const updatedMs = Date.parse(String(progress?.updatedAt || ''));
    if (!deliveryPark && percent >= 100 && /saved\s+(?:directly\s+)?(?:to|in)\s+(?:google\s+)?drive/i.test(detail)) continue;
    let taskId = '';
    let title = '';
    let channelFolderId = '';
    let source = '';
    let channelName = '';
    let videoMode = '';
    let targetFileName = '';
    let videosFolderId = '';
    try {
      const driveJob = JSON.parse(fs.readFileSync(path.join(dir, 'drive-job.json'), 'utf8'));
      taskId = String(driveJob?.taskId || '');
      title = String(driveJob?.title || '');
      channelFolderId = String(driveJob?.channelFolderId || '');
      source = String(driveJob?.source || '');
      channelName = String(driveJob?.channelName || '');
      videoMode = String(driveJob?.videoMode || '');
      targetFileName = String(driveJob?.targetFileName || '');
      videosFolderId = String(driveJob?.videosFolderId || '');
    } catch { /* drive-job.json is best-effort metadata */ }
    // Fourth shape (Dec 28, 2026 — PM001): a Supabase-sourced job
    // killed by a transient error AFTER rendering but BEFORE the
    // upload stage leaves stage 'video' at 90% "Validating rendered
    // master", a finished master, no receipt — and no sheet row for
    // the claim pass to re-attach it through, so both DeliveryRecovery
    // and Autocontinue were blind to it. Any stale finished master
    // carrying a drive-job identity (task + channel folder) at >=85%
    // is delivery work, whatever lane claimed it; the delivery path
    // re-validates the master (ffprobe + provenance) before upload,
    // so a partial file can never ship through this shape.
    const stale = Number.isFinite(updatedMs) && nowMs - updatedMs >= autocontinue.ORPHAN_STALE_MS;
    const finishedMasterShape = stale
      && master.size >= 1024 * 1024
      && percent >= 85
      && Boolean(taskId && channelFolderId)
      && (source === 'supabase' || /validat|upload|reusing verified|drive/i.test(`${stage} ${detail}`));
    const inDriveDelivery = Boolean(deliveryPark)
      || stage === 'Drive'
      || (stage === 'video' && /uploading/i.test(detail) && /drive/i.test(detail))
      || (stage === 'video' && percent >= 99 && stale)
      || finishedMasterShape;
    if (!inDriveDelivery) continue;
    if (!taskId && deliveryPark?.taskId) taskId = String(deliveryPark.taskId);
    if (!title && deliveryPark?.title) title = String(deliveryPark.title);
    // Identity recovery (Dec 18 2026): pre-drive-job.json orphans
    // (VE026/CZ016/CZ019/VC003) carried empty taskId/title, so the
    // onlyPreferred recovery scan could never match their sheet
    // rows and listed them forever without attempting delivery.
    // The progress detail carries the exact Drive file name
    // ("Uploading <Title> - <TASK>.mp4 ...") and the jobId encodes
    // drv_<task>_<row> — recover identity from both.
    let fileName = '';
    const detailMatch = detail.match(/Uploading\s+(.+?\.mp4)\b/i);
    if (detailMatch) {
      fileName = detailMatch[1].trim();
      const nameMatch = fileName.match(/^(.*)\s+-\s+([A-Za-z]{1,4}\d{2,4})\.mp4$/);
      if (nameMatch) {
        if (!title) title = nameMatch[1].trim();
        if (!taskId) taskId = nameMatch[2].toUpperCase();
      }
    }
    if (!taskId) {
      const idMatch = entry.name.match(/^drv_([a-z]{1,4}\d{2,4})_\d+$/i);
      if (idMatch) taskId = idMatch[1].toUpperCase();
    }
    if (!fileName && targetFileName) fileName = targetFileName;
    if (!fileName && title && taskId) {
      fileName = driveFileName(title, taskId);
    }
    found.push({
      jobId: entry.name,
      taskId,
      title,
      fileName,
      channelFolderId,
      channelName,
      source,
      videoMode: videoMode === 'shorts' ? 'shorts' : 'long',
      videosFolderId,
      progress: Number(progress?.progress) || 0,
      detail: String(progress?.detail || ''),
      masterBytes: master.size,
      updatedAt: String(progress?.updatedAt || ''),
      hasJobPayload: fs.existsSync(path.join(dir, 'job.json')),
      hasDeliveryPark: Boolean(deliveryPark),
    });
  }
  found.sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)));
  return found;
}

/**
 * Orphan receipt reconciliation (Dec 18, 2026): a finished master
 * whose bytes already landed in Drive — sheet row COMPLETED/PUBLISHED
 * with a Drive link, or an exact name+size file in Drive — is NOT
 * awaiting upload. The old recovery listed such masters every cycle
 * (VE026/CZ016/CZ019/VC003 exact-size in Drive since Dec 3-4;
 * CZ022/VE011 published/completed with a different-size Drive copy)
 * because the local dir had no drive-delivered.json and the
 * onlyPreferred sheet scan can never pick a completed row. Adopt
 * the Drive receipt locally (drive-delivered.json + progress 100%)
 * so the orphan scan stops listing it. A different-size local
 * master is preserved on disk and NEVER uploaded over a published
 * Drive copy. Live-owned / claimable rows are untouched here — the
 * queue claim path owns those.
 */
async function reconcileOrphanReceipts(drive, workRoot, orphans, { channelDefaults = [] } = {}) {
  const adopted = [];
  const parked = [];
  if (!drive || !orphans?.length) return { adopted, parked };
  // Sheet truth first: taskId -> completed/published row + link.
  const sheetRows = new Map();
  const wanted = new Set(orphans.map(o => String(o.taskId || '').toUpperCase()).filter(Boolean));
  if (wanted.size && Array.isArray(channelDefaults)) {
    // Quota discipline (Dec 28, 2026): this used to re-read every
    // channel sheet every 60s cycle and keep going through 429s —
    // the quota never recovered and the poll loop wedged. Now:
    // only the orphans' own channels when known, shared scan cache
    // across passes, and the first quota park stops the sheet phase
    // entirely (Drive exact-match below still runs; retry next cycle
    // after the park window).
    const orphanChannels = new Set(orphans.map(o => String(o.channelName || '').trim().toLowerCase()).filter(Boolean));
    const scoped = orphanChannels.size
      ? channelDefaults.filter(c => orphanChannels.has(String(c.channelName || '').trim().toLowerCase()))
      : [];
    const channelsToRead = scoped.length ? scoped : channelDefaults;
    let quotaParked = false;
    for (const c of channelsToRead) {
      if (quotaParked) break;
      for (const sid of [c.titlesSheetId, c.shortsTitlesSheetId]) {
        if (!sid) continue;
        try {
          const read = await drive.readSpreadsheetValues({ spreadsheetId: sid, sharedScan: true });
          for (const r of driveClient.parseSheetRows(read.values).rows) {
            const tid = String(r.taskId || '').toUpperCase();
            if (!wanted.has(tid)) continue;
            if (sheetRows.has(tid)) sheetRows.set(tid,{ambiguous:true});
            else sheetRows.set(tid, { ...r, sheetId: sid, folderId:sid===c.titlesSheetId ? c.videosFolderId : c.shortsVideosFolderId });
          }
        } catch (error) {
          if (driveClient.sheetsQuota.isSheetsQuotaError(error)) {
            quotaParked = true;
            log.warn(`[DeliveryRecovery] Receipt reconciliation sheet reads quota-parked (${error.message}); Drive exact-match check still runs, sheet phase retries after the park window`);
            break;
          }
          log.warn(`[DeliveryRecovery] Receipt reconciliation sheet read failed (${error.message}); continuing with Drive exact-match check`);
        }
      }
    }
  }
  for (const orphan of orphans) {
    const dir = path.join(workRoot, orphan.jobId);
    const tid = String(orphan.taskId || '').toUpperCase();
    const row = tid ? sheetRows.get(tid) : null;
    if (row?.ambiguous) {
      parked.push({jobId:orphan.jobId,taskId:tid,reason:'Ambiguous task across channel Sheets'});
      continue;
    }
    const folderId = row?.folderId || orphan.videosFolderId || '';
    try {
      let delivery = null;
      let reason = '';
      const rowClosed = row && /^(COMPLETED|PUBLISHED|ARCHIVED)$/i.test(String(row.status || row.category || ''));
      const linkId = String(row?.videoLink || '').match(/\/file\/d\/([A-Za-z0-9_-]+)/)?.[1] || '';
      if (rowClosed && linkId) {
        const file = await drive.getFile(linkId).catch(() => null);
        if (file && !file.trashed && Number(file.size)>0 && file.id===linkId &&
            (!folderId || file.parents?.includes(folderId)) && (!orphan.fileName || file.name===orphan.fileName)) {
          delivery = {
            ok: true,
            fileId: file.id,
            fileName: file.name || orphan.fileName || '',
            videoUrl: file.webViewLink || row.videoLink,
            bytes: Number(file.size) || 0,
            videosFolderId: Array.isArray(file.parents) ? (file.parents[0] || '') : '',
            sheetId: row.sheetId || '',
            taskId: tid
          };
          reason = Number(file.size) === Number(orphan.masterBytes)
            ? 'sheet row closed, Drive copy exact size'
            : `sheet row ${row.status}, Drive copy ${Number(file.size) || 0} bytes vs local master ${orphan.masterBytes} bytes — adopting published receipt, local master preserved, NOT overwriting Drive`;
        }
      }
      if (!delivery && (!row || rowClosed) && folderId && orphan.fileName && orphan.masterBytes > 0 && typeof drive.findByQuery === 'function') {
        const candidates = await drive.findByQuery({ parentId:folderId,name: orphan.fileName });
        const exact = (candidates || []).filter(f => !f.trashed
          && f.parents?.includes(folderId) && String(f.name || '') === orphan.fileName
          && Number(f.size) === Number(orphan.masterBytes));
        if (exact.length === 1) {
          const file = exact[0];
          delivery = {
            ok: true,
            fileId: file.id,
            fileName: file.name,
            videoUrl: file.webViewLink || `https://drive.google.com/file/d/${file.id}/view`,
            bytes: Number(file.size),
            videosFolderId: Array.isArray(file.parents) ? (file.parents[0] || '') : '',
            sheetId: row?.sheetId || '',
            taskId: tid
          };
          reason = 'exact name+size already in Drive';
        } else if (exact.length > 1) {
          parked.push({ jobId: orphan.jobId, taskId: tid, reason: `${exact.length} exact name+size Drive copies — ambiguous, not adopting` });
          continue;
        }
      }
      if (delivery) {
        driveReceipt.recordDriveReceipt({ workDir: dir, jobId: orphan.jobId, delivery });
        // Terminal local stage so no scan re-finds it.
        try {
          const done = JSON.stringify({
            stage: 'completed', progress: 100,
            detail: `100% · Saved in Drive Videos (${delivery.fileName})`,
            updatedAt: new Date().toISOString()
          }) + '\n';
          fs.writeFileSync(path.join(dir, 'progress.json'), done, 'utf8');
          fs.writeFileSync(path.join(dir, 'progress-checkpoint.json'), done, 'utf8');
        } catch { /* receipt file is the record */ }
        autocontinue.clearDeliveryPark(dir);
        log.info(`[DeliveryRecovery] Adopted Drive receipt for ${orphan.jobId} (${tid || '?'}): ${reason}; file ${delivery.fileId}`);
        adopted.push({ jobId: orphan.jobId, taskId: tid, fileId: delivery.fileId, reason });
      } else {
        parked.push({
          jobId: orphan.jobId, taskId: tid,
          reason: row
            ? `sheet row ${row.status || row.category || '?'} attempts ${row.attempts || '?'} — not closed and no exact Drive copy; queue claim path owns delivery`
            : 'no sheet row found and no exact Drive copy; queue claim path owns delivery'
        });
      }
    } catch (error) {
      parked.push({ jobId: orphan.jobId, taskId: tid, reason: `reconciliation failed transiently (${error.message}); retry next cycle` });
    }
  }
  return { adopted, parked };
}

async function deliverParkedMaster({ client, jobId, driveOverride = null, signal } = {}) {
  const directory = workDirPath(jobId);
  const marker = readJson(path.join(directory, 'job.json'));
  const savedJob = marker && marker.job && typeof marker.job === 'object' ? marker.job : null;
  if (!savedJob || !savedJob.jobId) {
    return { ok: false, skipped: true, reason: 'missing_job_payload' };
  }
  let masterStat = null;
  try { masterStat = fs.statSync(path.join(directory, 'video.mp4')); } catch { masterStat = null; }
  if (!masterStat || !masterStat.isFile() || masterStat.size < 1024 * 1024) {
    return { ok: false, skipped: true, reason: 'missing_master' };
  }
  if (fs.existsSync(path.join(directory, 'drive-delivered.json')) || fs.existsSync(path.join(directory, 'cms-settled.json'))) {
    autocontinue.clearDeliveryPark(directory);
    return { ok: true, alreadyDelivered: true };
  }
  const active = config.readActiveJob();
  if (active && active.jobId && active.jobId !== savedJob.jobId && liveExecutorPid(active)) {
    return { ok: false, skipped: true, reason: 'executor_busy', activeJobId: active.jobId };
  }
  const deliveryPark = autocontinue.readDeliveryPark(directory);
  const attempt = Number(marker.attempt || savedJob.attempt || 1) || 1;
  log.info(`[DeliveryRecovery] Delivering saved master for ${savedJob.jobId} ("${savedJob.title || deliveryPark?.title || ''}") directly to Google Drive`);
  try {
    const result = await deliverSaved({
      client,
      job: savedJob,
      attempt,
      signal,
      skipThumbnail: true,
      saveToDrive: true,
      driveOverride,
      allowInvalidScript: true,
      skipCmsProgress: true
    });
    autocontinue.clearDeliveryPark(directory);
    return result;
  } catch (error) {
    if (signal?.aborted || error?.status === 401) throw error;
    const currentActive = config.readActiveJob();
    if (currentActive && currentActive.jobId === savedJob.jobId) {
      config.clearActiveJob();
    }
    if (isDeliveryClassError(error) || isTransientCmsError(error)) {
      const parked = parkUndeliveredMaster(savedJob.jobId, error);
      if (parked) return parked;
    }
    const parked = autocontinue.writeDeliveryPark(directory, {
      jobId: savedJob.jobId,
      taskId: String(savedJob.taskId || savedJob.drive?.taskId || ''),
      title: String(savedJob.title || ''),
      error: error?.message || 'Parked master delivery failed'
    });
    log.warn(`[DeliveryRecovery] Delivery of ${savedJob.jobId} deferred (${error.message}); parked until ${parked?.retryAfter || 'next window'}`);
    return { deferred: true, parked: true, jobId: savedJob.jobId, error: error.message, retryAfter: parked?.retryAfter || '' };
  }
}

module.exports = {
  executeJob,
  deliverSaved,
  deliverParkedMaster,
  deliverToDestination,
  establishDriveLeaseForJob,
  flushCompletedReceipts,
  resolveDeliveryTarget,
  targetDriveFileName,
  thumbnailsSkipped,
  pickValidatedMaster,
  resumeActiveJob,
  resumeDriveClaim,
  deferUnreadableClaim,
  liveExecutorPid,
  reportExecutionFailure,
  parkUndeliveredMaster,
  isDeliveryClassError,
  isRetryableExecutionError,
  syncSavedProgress,
  resolveClaim,
  inspectClaim,
  findExistingWork,
  decideClaim,
  restoreArchivedWork,
  payloadDigest,
  materialDigest,
  legacyPayloadDigest,
  canonicalPayload,
  prepareWorkDir,
  savedVideo,
  findValidMasterOnDisk,
  sha256File,
  jobSummary,
  readProgressCheckpoint,
  writeProgressCheckpoint,
  enqueueProgressEvent,
  acknowledgeProgressOutbox,
  cmsSyncSupportedForJob,
  flushProgressOutbox,
  readProgressOutbox,
  findOrphanedDriveDeliveries,
  reconcileOrphanReceipts,
  PROGRESS_OUTBOX_MAX_EVENTS,
  PROGRESS_FLUSH_MAX_EVENTS,
  PROGRESS_LOG_LINES
};
