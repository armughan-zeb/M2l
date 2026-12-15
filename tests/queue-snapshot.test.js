'use strict';

/**
 * CMS queue snapshot tests.
 *
 * Hermetic: temp work roots with fake job dirs (including one corrupt
 * dir), and a fake CMS client that records calls and throws for one job.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { buildQueueSnapshot, syncQueueToCms } = require('../lib/queueSnapshot');

function makeWorkRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-snapshot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function jobDir(root, name, job, progress) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  if (job !== undefined) {
    fs.writeFileSync(path.join(dir, 'job.json'), typeof job === 'string' ? job : JSON.stringify(job));
  }
  if (progress !== undefined) {
    fs.writeFileSync(path.join(dir, 'progress.json'), typeof progress === 'string' ? progress : JSON.stringify(progress));
  }
  return dir;
}

test('active job first, rest by updatedAt desc; corrupt and empty dirs skipped', (t) => {
  const root = makeWorkRoot(t);
  jobDir(root, 'job-a', { job: { jobId: 'job-a', title: 'Alpha' } },
    { stage: 'video', progress: 42, updatedAt: '2026-11-29T10:00:00.000Z' });
  jobDir(root, 'job-b', { jobId: 'job-b', title: 'Beta' },
    { stage: 'media', progress: 10, updatedAt: '2026-11-29T12:00:00.000Z' });
  jobDir(root, 'job-c', { job: { jobId: 'job-c' } });
  jobDir(root, 'job-corrupt', '{not json');
  fs.mkdirSync(path.join(root, 'job-empty'));

  const snapshot = buildQueueSnapshot(root, 'job-a');

  assert.equal(snapshot.active.jobId, 'job-a');
  assert.deepEqual(snapshot.jobs.map((job) => job.jobId), ['job-a', 'job-b', 'job-c']);
  assert.deepEqual(snapshot.jobs[0], {
    jobId: 'job-a', title: 'Alpha', channel: '', attempt: 1, stage: 'video', progress: 42, updatedAt: '2026-11-29T10:00:00.000Z'
  });
  assert.equal(snapshot.jobs[2].title, 'job-c'); // title falls back to jobId
  assert.equal(snapshot.jobs[2].stage, '');
  assert.equal(snapshot.jobs[2].progress, null);
  assert.equal(snapshot.jobs[2].updatedAt, '');
});

test('without an active job the list is purely updatedAt desc', (t) => {
  const root = makeWorkRoot(t);
  jobDir(root, 'job-old', { job: { jobId: 'job-old', title: 'Old' } },
    { stage: 'video', progress: 90, updatedAt: '2026-11-28T10:00:00.000Z' });
  jobDir(root, 'job-new', { job: { jobId: 'job-new', title: 'New' } },
    { stage: 'script', progress: 5, updatedAt: '2026-11-29T10:00:00.000Z' });

  const snapshot = buildQueueSnapshot(root, '');

  assert.equal(snapshot.active, null);
  assert.deepEqual(snapshot.jobs.map((job) => job.jobId), ['job-new', 'job-old']);
});

test('caps at 50 jobs with the active job first', (t) => {
  const root = makeWorkRoot(t);
  jobDir(root, 'job-active', { job: { jobId: 'job-active', title: 'Active' } },
    { stage: 'video', progress: 50, updatedAt: '2026-11-29T00:30:00.000Z' });
  for (let i = 0; i < 55; i += 1) {
    const updatedAt = new Date(Date.UTC(2026, 10, 29, 0, i, 0)).toISOString();
    jobDir(root, `job-${String(i).padStart(2, '0')}`, { job: { jobId: `job-${String(i).padStart(2, '0')}`, title: `Job ${i}` } },
      { stage: 'video', progress: i, updatedAt });
  }

  const snapshot = buildQueueSnapshot(root, 'job-active');

  assert.equal(snapshot.jobs.length, 50);
  assert.equal(snapshot.jobs[0].jobId, 'job-active');
  // The 49 kept non-active jobs are the most recently updated ones.
  assert.equal(snapshot.jobs[1].jobId, 'job-54');
  assert.equal(snapshot.jobs[49].jobId, 'job-06');
});

test('never throws on a missing work root', () => {
  assert.deepEqual(buildQueueSnapshot('/nonexistent/work/root', 'job-a'), { active: null, jobs: [], channels: [] });
});

test('syncQueueToCms syncs every job and never throws when one fails', async () => {
  const calls = [];
  const client = {
    sync: async (jobId, body) => {
      calls.push({ jobId, body });
      if (jobId === 'job-b') throw new Error('boom');
    }
  };
  const snapshot = {
    active: { jobId: 'job-a', title: 'Alpha', stage: 'video', progress: 42, updatedAt: '2026-11-29T10:00:00.000Z' },
    jobs: [
      { jobId: 'job-a', title: 'Alpha', stage: 'video', progress: 42, updatedAt: '2026-11-29T10:00:00.000Z' },
      { jobId: 'job-b', title: 'Beta', stage: 'media', progress: 10, updatedAt: '2026-11-29T12:00:00.000Z' },
      { jobId: 'job-c', title: 'job-c', stage: '', progress: null, updatedAt: '' }
    ]
  };

  const result = await syncQueueToCms(client, snapshot);

  assert.deepEqual(result, { synced: 2, failed: 1, skippedDead: 0 });
  assert.deepEqual(calls.map((call) => call.jobId), ['job-a', 'job-b', 'job-c']);
  assert.deepEqual(calls[0].body, {
    attempt: 1,
    latest: { stage: 'video', progress: 42, detail: '', reportedAt: '2026-11-29T10:00:00.000Z' },
    logs: []
  });
});

test('syncQueueToCms stops early when the CMS circuit breaker opens', async () => {
  const calls = [];
  const client = {
    sync: async (jobId) => {
      calls.push(jobId);
      throw Object.assign(new Error('Could not reach the CMS: circuit open'), { code: 'CIRCUIT_OPEN' });
    }
  };
  const result = await syncQueueToCms(client, {
    jobs: [
      { jobId: 'job-1', title: '1', stage: '', progress: null, updatedAt: '' },
      { jobId: 'job-2', title: '2', stage: '', progress: null, updatedAt: '' }
    ]
  });
  assert.deepEqual(result, { synced: 0, failed: 1, skippedDead: 0 });
  assert.deepEqual(calls, ['job-1']);
});

test('syncQueueToCms with an empty snapshot returns zero counts', async () => {
  const client = { sync: async () => { throw new Error('should not be called'); } };
  assert.deepEqual(await syncQueueToCms(client, { active: null, jobs: [] }), { synced: 0, failed: 0, skippedDead: 0 });
  assert.deepEqual(await syncQueueToCms(null, null), { synced: 0, failed: 0, skippedDead: 0 });
});

// QUEUE-SNAPSHOT SYNC FIX (Dec 5, 2026): the Dec 4 probe proved the
// snapshot failed for all 18 local jobs — dead jobs (not-found,
// cancelled, wrong attempt) must not fail the whole snapshot, and the
// payload must carry the attempt id /sync validates.
test('syncQueueToCms skips CMS-dead jobs instead of failing the snapshot', async (t) => {
  const { clearDeadSyncJobs } = require('../lib/queueSnapshot');
  clearDeadSyncJobs();
  const calls = [];
  const client = {
    sync: async (jobId, body) => {
      calls.push({ jobId, body });
      if (jobId === 'job-dead-404') throw Object.assign(new Error('Muse job not found'), { status: 404 });
      if (jobId === 'job-dead-attempt') throw new Error('This sync belongs to a different Muse job attempt or request');
      if (jobId === 'job-cancelled') throw new Error('This job was cancelled');
      return { ok: true };
    }
  };
  const snapshot = {
    jobs: [
      { jobId: 'job-live', title: 'Live', stage: 'video', progress: 50, updatedAt: '', attempt: 2 },
      { jobId: 'job-dead-404', title: 'Gone', stage: '', progress: null, updatedAt: '' },
      { jobId: 'job-dead-attempt', title: 'Stale', stage: '', progress: null, updatedAt: '' },
      { jobId: 'job-cancelled', title: 'Cancelled', stage: '', progress: null, updatedAt: '' }
    ]
  };
  const result = await syncQueueToCms(client, snapshot);
  assert.deepEqual(result, { synced: 1, failed: 0, skippedDead: 3 }, 'dead jobs must not count as failures');
  assert.deepEqual(calls.map((c) => c.jobId), ['job-live', 'job-dead-404', 'job-dead-attempt', 'job-cancelled']);
  // The live job's payload carries its attempt id.
  assert.equal(calls[0].body.attempt, 2, 'the sync payload must carry the attempt /sync validates');

  // A second sync does not re-call the dead jobs (remembered in-process).
  calls.length = 0;
  const again = await syncQueueToCms(client, snapshot);
  assert.deepEqual(again, { synced: 1, failed: 0, skippedDead: 3 });
  assert.deepEqual(calls.map((c) => c.jobId), ['job-live']);
  clearDeadSyncJobs();
});

test('buildQueueSnapshot carries the active job attempt from the caller', (t) => {
  const root = makeWorkRoot(t);
  jobDir(root, 'job-active', { job: { jobId: 'job-active', title: 'Active' } },
    { stage: 'video', progress: 50, updatedAt: '2026-11-29T00:30:00.000Z' });
  jobDir(root, 'job-old', { job: { jobId: 'job-old', title: 'Old' } },
    { stage: 'video', progress: 90, updatedAt: '2026-11-28T10:00:00.000Z' });

  const snapshot = buildQueueSnapshot(root, 'job-active', 3);
  assert.equal(snapshot.active.attempt, 3, 'the active job takes the live marker attempt');
  assert.equal(snapshot.jobs.find((j) => j.jobId === 'job-old').attempt, 1, 'other jobs default to 1');
});

test('buildChannelSummaries excludes terminal and local scratch folders from queued counts', (t) => {
  const { buildChannelSummaries } = require('../lib/queueSnapshot');
  const summaries = buildChannelSummaries([
    { jobId: 'r_active', title: 'Live', channel: 'VI Explainers', stage: 'video', progress: 40 },
    { jobId: 'r_done', title: 'Done', channel: 'VI Explainers', stage: 'video', progress: 100 },
    { jobId: 'r_fail', title: 'Failed', channel: 'VI Explainers', stage: 'failed', progress: 20 },
    { jobId: 'local_dev_scratch', title: 'Scratch', channel: 'VI Explainers', stage: 'script', progress: 5 },
    { jobId: 'r_real_wait', title: 'Queued', channel: 'VI Explainers', stage: 'script', progress: 0 }
  ], 'r_active');
  assert.deepEqual(summaries, [{
    name: 'VI Explainers',
    queued: 1,
    processing: 1,
    processingJobId: 'r_active',
    processingTitle: 'Live'
  }]);
});

test('buildQueueSnapshot excludes non-active drv_* and settled/delivered folders so stale Drive work never floods Shared Pool', (t) => {
  const root = makeWorkRoot(t);
  jobDir(root, 'drv_ad038_23', { jobId: 'drv_ad038_23', taskId: 'AD038', title: 'Stale Drive Job' },
    { stage: 'Drive', progress: 15, updatedAt: '2026-12-07T15:36:33.056Z' });
  const deliveredDir = jobDir(root, 'r_delivered_1', { job: { jobId: 'r_delivered_1', title: 'Delivered' } },
    { stage: 'video', progress: 99, updatedAt: '2026-12-10T10:00:00.000Z' });
  fs.writeFileSync(path.join(deliveredDir, 'drive-delivered.json'), '{"ok":true}\n');
  jobDir(root, 'drv_ve099_12', { jobId: 'drv_ve099_12', taskId: 'VE099', title: 'Active Drive Job' },
    { stage: 'video', progress: 55, updatedAt: '2026-12-15T12:00:00.000Z' });

  const snapshot = buildQueueSnapshot(root, 'drv_ve099_12');
  assert.equal(snapshot.active?.jobId, 'drv_ve099_12');
  assert.deepEqual(snapshot.jobs.map(j => j.jobId), ['drv_ve099_12']);
});
