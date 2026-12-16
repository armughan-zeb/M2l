'use strict';

/**
 * CMS queue snapshot: list every known local job so the CMS can show the
 * whole queue, not just the active job.
 *
 *   const { buildQueueSnapshot, syncQueueToCms } = require('./queueSnapshot');
 *   const snapshot = buildQueueSnapshot(config.WORK_ROOT, activeJobId);
 *   // { active: { jobId, title, stage, progress, updatedAt } | null,
 *   //   jobs: [ { jobId, title, stage, progress, updatedAt }, ... ] }
 *   await syncQueueToCms(client, snapshot); // { synced, failed }
 *
 * Only the small job.json / progress.json files are read — never script
 * files or media. A corrupt or unreadable job directory is skipped, and
 * buildQueueSnapshot never throws. syncQueueToCms is best-effort per job
 * (sequential, each call in its own try/catch) and never throws either.
 *
 * The snapshot also carries a per-channel summary (`channels`: queued
 * count + the one processing job per channel) for the CMS heartbeat, so
 * his laptop view shows the queue per channel (Nov 30, 2026 — QUEUE +
 * RESILIENCE).
 */

const fs = require('node:fs');
const path = require('node:path');

const MAX_JOBS = 50;

function readJsonObject(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function toJobEntry(dirName, jobJson) {
  // job.json is either the bare claim payload or wrapped as { job: ... }.
  const payload = jobJson.job && typeof jobJson.job === 'object' ? jobJson.job : jobJson;
  if (!payload || typeof payload !== 'object') return null;
  const jobId = String(payload.jobId || dirName || '');
  if (!jobId) return null;
  return {
    jobId,
    title: String(payload.title || jobId),
    // Channel this job belongs to (Nov 30, 2026 — QUEUE + RESILIENCE):
    // the heartbeat's per-channel summary is built from this.
    channel: String(payload.channel?.name || payload.drive?.channelName || payload.channelName || ''),
    // CMS attempt this job belongs to (Dec 5, 2026 — QUEUE-SNAPSHOT
    // SYNC FIX): /sync validates the attempt, so the snapshot must
    // carry it. The claim payload rarely stores one (it lives on the
    // active-job marker); the caller passes the active job's attempt
    // and the rest default to 1.
    attempt: Number(payload.attempt) || 1,
    stage: '',
    progress: null,
    updatedAt: ''
  };
}

/**
 * Per-channel summary from the snapshot jobs: queued count + the one
 * processing job. "queued" is the local known queue — claimed /
 * in-progress / retryable work this daemon knows about — not the CMS's
 * full selection list; the full Drive sheet queue lives in the sheet,
 * which the heartbeat deliberately does not re-read every 20s.
 */
function buildChannelSummaries(jobs, activeJobId) {
  const byChannel = new Map();
  for (const job of jobs) {
    const name = job.channel || 'Unassigned';
    if (!byChannel.has(name)) {
      byChannel.set(name, { name, queued: 0, processing: 0, processingJobId: '', processingTitle: '' });
    }
    const summary = byChannel.get(name);
    const stageLower = String(job.stage || '').toLowerCase();
    const isTerminal = job.progress === 100 || ['failed', 'error', 'cancelled', 'complete', 'completed', 'delivered'].includes(stageLower);
    if (activeJobId && job.jobId === String(activeJobId)) {
      summary.processing = 1;
      summary.processingJobId = job.jobId;
      summary.processingTitle = job.title;
    } else if (!isTerminal && !/^local[_-]/i.test(String(job.jobId || ''))) {
      summary.queued += 1;
    }
  }
  return [...byChannel.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function buildQueueSnapshot(workRoot, activeJobId, activeAttempt = 1) {
  const found = [];
  try {
    const entries = fs.readdirSync(workRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(workRoot, entry.name);
      // Historical offline Drive dirs (delivered, lease-lost, or parked)
      // and non-active drv_* checkpoints must never be reported on
      // heartbeats as "queued in worker local memory"; the Google Sheet
      // itself is the shared Drive queue.
      const isSettledOrParked =
        fs.existsSync(path.join(dir, 'drive-delivered.json')) ||
        fs.existsSync(path.join(dir, 'lease-lost.json')) ||
        fs.existsSync(path.join(dir, 'delivery-parked.json')) ||
        fs.existsSync(path.join(dir, 'drive-quota-parked.json'));
      if (isSettledOrParked && (!activeJobId || entry.name !== String(activeJobId))) continue;

      // Offline sheet jobs (Dec 12, 2026) stamp drive-job.json, not
      // job.json — without this fallback an offline-claimed job and
      // its COMPLETED state were invisible in the heartbeat snapshot,
      // so a reconnected CMS never saw work done while it was down.
      const jobJson = readJsonObject(path.join(dir, 'job.json'))
        || readJsonObject(path.join(dir, 'drive-job.json'));
      if (!jobJson) continue; // corrupt or unreadable job dir: skip it
      const job = toJobEntry(entry.name, jobJson);
      if (!job) continue;
      if ((/^drv_/i.test(job.jobId) || /^drv_/i.test(entry.name)) && job.jobId !== String(activeJobId || '')) continue;
      const progressJson = readJsonObject(path.join(dir, 'progress.json'));
      if (progressJson) {
        if (typeof progressJson.stage === 'string') job.stage = progressJson.stage;
        if (Number.isFinite(Number(progressJson.progress))) job.progress = Number(progressJson.progress);
        if (typeof progressJson.updatedAt === 'string') job.updatedAt = progressJson.updatedAt;
        else if (typeof progressJson.reportedAt === 'string') job.updatedAt = progressJson.reportedAt;
      }
      found.push(job);
    }
  } catch {
    return { active: null, jobs: [], channels: [] };
  }

  // Active first; the rest by updatedAt desc (ISO strings compare
  // lexicographically; jobs without a timestamp sort last). Cap at 50.
  // The active job's attempt comes from its live marker (the claim
  // payload does not store one); the rest keep their recorded attempt.
  const byUpdatedAtDesc = (a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '');
  let active = null;
  const rest = [];
  for (const job of found) {
    if (activeJobId && job.jobId === String(activeJobId) && !active) {
      job.attempt = Number(activeAttempt) || job.attempt || 1;
      active = job;
    } else rest.push(job);
  }
  rest.sort(byUpdatedAtDesc);
  const jobs = (active ? [active, ...rest] : [...found].sort(byUpdatedAtDesc)).slice(0, MAX_JOBS);
  return { active, jobs, channels: buildChannelSummaries(jobs, activeJobId) };
}

// QUEUE-SNAPSHOT SYNC FIX (Dec 5, 2026): the Dec 4 probe proved the
// per-heartbeat snapshot sync failed for ALL 18 local non-drv jobs —
// 9x "This sync belongs to a different Muse job attempt or request",
// 1x cancelled, 8x "Muse job not found". /sync validates the attempt
// and the snapshot sent none, so it could never land; and one dead job
// kept the whole snapshot unsynced (failed > 0) forever. Two changes:
//   - the sync payload now carries the attempt id per job;
//   - a job the CMS rules dead (not-found, cancelled, wrong attempt)
//     is counted as skippedDead, never as failed, and remembered in
//     this process (keyed jobId:attempt, so a re-claim under a new
//     attempt is synced again) instead of being retried every heartbeat.
const deadSyncJobs = new Set();

function isDeadSyncError(error) {
  const status = error?.status;
  if (status === 404 || (status === 403 && /belongs to another Muse agent/i.test(error.message))) return true;
  const message = String(error?.message || '');
  return /muse job not found/i.test(message)
    || /different muse job attempt/i.test(message)
    || /cancelled/i.test(message);
}

function clearDeadSyncJobs() {
  deadSyncJobs.clear();
}

async function syncQueueToCms(client, snapshot) {
  const jobs = snapshot && Array.isArray(snapshot.jobs) ? snapshot.jobs : [];
  let synced = 0;
  let failed = 0;
  let skippedDead = 0;
  for (const job of jobs) {
    const attempt = Number(job.attempt) || 1;
    const deadKey = `${job.jobId}:${attempt}`;
    if (deadSyncJobs.has(deadKey)) {
      skippedDead += 1;
      continue;
    }
    try {
      await client.sync(job.jobId, {
        attempt,
        latest: {
          stage: job.stage || '',
          progress: job.progress,
          detail: '',
          reportedAt: job.updatedAt || ''
        },
        logs: []
      });
      synced += 1;
    } catch (error) {
      if (error?.code === 'CIRCUIT_OPEN') {
        failed += 1;
        break;
      }
      if (isDeadSyncError(error)) {
        deadSyncJobs.add(deadKey);
        skippedDead += 1;
      } else {
        failed += 1;
      }
    }
  }
  return { synced, failed, skippedDead };
}

module.exports = { buildQueueSnapshot, buildChannelSummaries, syncQueueToCms, clearDeadSyncJobs };
