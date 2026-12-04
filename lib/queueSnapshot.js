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

function buildQueueSnapshot(workRoot, activeJobId) {
  const found = [];
  try {
    const entries = fs.readdirSync(workRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(workRoot, entry.name);
      const jobJson = readJsonObject(path.join(dir, 'job.json'));
      if (!jobJson) continue; // corrupt or unreadable job dir: skip it
      const job = toJobEntry(entry.name, jobJson);
      if (!job) continue;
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
  const byUpdatedAtDesc = (a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '');
  let active = null;
  const rest = [];
  for (const job of found) {
    if (activeJobId && job.jobId === String(activeJobId) && !active) active = job;
    else rest.push(job);
  }
  rest.sort(byUpdatedAtDesc);
  const jobs = (active ? [active, ...rest] : [...found].sort(byUpdatedAtDesc)).slice(0, MAX_JOBS);
  return { active, jobs, channels: buildChannelSummaries(jobs, activeJobId) };
}

async function syncQueueToCms(client, snapshot) {
  const jobs = snapshot && Array.isArray(snapshot.jobs) ? snapshot.jobs : [];
  let synced = 0;
  let failed = 0;
  for (const job of jobs) {
    try {
      await client.sync(job.jobId, {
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
      failed += 1;
      if (error?.code === 'CIRCUIT_OPEN') break;
    }
  }
  return { synced, failed };
}

module.exports = { buildQueueSnapshot, buildChannelSummaries, syncQueueToCms };
