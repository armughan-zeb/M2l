'use strict';

// CMS reconnect after restart — Drive jobs (Dec 3, 2026).
//
// Proven live Dec 3, 2026: POST /jobs/drv_*/progress and /jobs/drv_*/sync
// both return 404 "Muse job not found" (also for the bare taskId), while
// the heartbeat succeeds with active:true. The CMS has no job record
// for Drive-queue jobs, so the daemon's /progress replay and /sync
// backfill can never land for one — and executeDriveJob never attempted
// them anyway: it reported progress ONLY to the sheet row and the
// latest-only local checkpoint, so a VM reboot or CMS outage silently
// dropped every stage in between, and the resume path never announced
// the worker was back.
//
// These tests pin the fix:
//   1. executeDriveJob appends every progress report to a durable
//      progress-outbox.json beside the job, in order.
//   2. resumeDriveClaim announces the resume (onResumed) before the
//      long execution starts, so the daemon can force an immediate
//      heartbeat carrying it.
//   3. buildHeartbeatLogs merges the durable outbox (oldest first) with
//      the in-memory ring lines, capped, reporting exactly which events
//      the heartbeat carried for acknowledgement.
//   4. acknowledgeProgressOutbox removes delivered events and keeps
//      the rest, in order.
//   5. cmsSyncSupportedForJob is false for Drive-claim markers (no CMS
//      record) and true for CMS jobs.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

// Point the worker state at a scratch dir BEFORE requiring the libs:
// lib/config.js reads MUSE_WORK_DIR at load time.
const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-reconnect-drive-work-'));
process.env.MUSE_WORK_DIR = workRoot;

const config = require('../lib/config');
const driveClient = require('../lib/driveClient');
const driveQueue = require('../lib/driveQueue');
const jobRunner = require('../lib/jobRunner');
const agent = require('../muse-agent');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function sheetRow(taskId, title, status, extra = {}) {
  return [
    taskId, title, status,
    extra.worker || '', extra.claimTime || '', extra.leaseExpiry || '',
    extra.attempts || '', extra.videoLink || '', extra.error || '',
    extra.completedAt || '', extra.date || '', extra.description || '',
    extra.category || '', extra.museAction || '', extra.youtubeUrl || '',
    extra.progress || ''
  ];
}

function createFakeDrive() {
  const rootId = 'root_channels_12345';
  const chFolderId = 'ch_after_death_1234';
  const videosFolderId = 'vid_after_death_1234';
  const sheetId = 'sheet_after_death_12';
  const files = new Map([
    [rootId, { id: rootId, name: 'Channels', mimeType: driveClient.FOLDER_MIME, parents: [] }],
    [chFolderId, { id: chFolderId, name: 'After Death', mimeType: driveClient.FOLDER_MIME, parents: [rootId] }],
    [videosFolderId, { id: videosFolderId, name: 'Videos', mimeType: driveClient.FOLDER_MIME, parents: [chFolderId] }],
    [sheetId, { id: sheetId, name: 'Titles & Production Queue', mimeType: driveClient.SPREADSHEET_MIME, parents: [chFolderId] }]
  ]);
  let values = [driveClient.TITLE_SHEET_HEADERS];
  let nextSeq = 1;
  const drive = {
    async getFile(id) {
      const f = files.get(id);
      if (!f) throw new Error('Drive file not found: ' + id);
      return f;
    },
    async findByQuery({ parentId = '', name = '', mimeType = '' } = {}) {
      return [...files.values()].filter(f =>
        !f.trashed &&
        (!parentId || (f.parents || []).includes(parentId)) &&
        (!name || f.name === name) &&
        (!mimeType || f.mimeType === mimeType)
      );
    },
    async listFiles({ q = '' } = {}) {
      const pMatch = q.match(/'([^']+)' in parents/);
      return [...files.values()].filter(f => !f.trashed && (!pMatch || (f.parents || []).includes(pMatch[1])));
    },
    async readSpreadsheetValues({ range = 'A1:Z2000' } = {}) {
      const m = String(range || '').match(/^A(\d+):P\1$/);
      if (m) {
        const idx = Number(m[1]) - 1;
        return { source: 'sheets_api', sheetsApiDisabled: false, values: values[idx] ? [values[idx]] : [] };
      }
      return { source: 'sheets_api', sheetsApiDisabled: false, values: [...values] };
    },
    async writeSpreadsheetValues({ rows }) {
      values = rows;
      return { source: 'sheets_api', sheetsApiDisabled: false };
    },
    async updateSheetRowValues({ rowNumber, row }) {
      const serialized = driveClient.serializeSheetRows([row]).slice(1)[0];
      const next = [...values];
      next[rowNumber - 1] = serialized;
      values = next;
      return { ok: true, source: 'sheets_api' };
    },
    async uploadFileResumable({ parentId, name, filePath, appProperties = {} }) {
      const stat = fs.statSync(filePath);
      const id = `drv_uploaded_${String(nextSeq++).padStart(4, '0')}`;
      const rec = {
        id, name, mimeType: 'video/mp4', parents: [parentId],
        size: String(stat.size), appProperties,
        webViewLink: `https://drive.google.com/file/d/${id}/view`,
        modifiedTime: new Date().toISOString()
      };
      files.set(id, rec);
      return rec;
    }
  };
  const readRow = taskId => {
    const parsed = driveClient.parseSheetRows(values);
    return parsed.rows.find(r => r.taskId === taskId) || null;
  };
  return {
    rootId, chFolderId, videosFolderId, sheetId, drive,
    setRows: rows => { values = [driveClient.TITLE_SHEET_HEADERS, ...rows]; },
    readRow
  };
}

function fakeMp4(out) {
  fs.writeFileSync(out, Buffer.concat([Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]), Buffer.alloc(2048, 5)]));
}

test('executeDriveJob appends every progress report to a durable outbox, in order', async t => {
  const fake = createFakeDrive();
  fake.setRows([sheetRow('RC001', 'Reconnect Checkpoint Episode', 'QUEUED', { category: 'PENDING' })]);
  const claim = await driveClient.claimNextSheetRow(fake.drive, {
    spreadsheetId: fake.sheetId, workerName: 'ReconnectRig', jitterMs: 0, leaseMs: 2000
  });
  assert.equal(claim.claimed, true);
  const target = await driveClient.resolveChannelTarget(fake.drive, {
    rootFolderId: fake.rootId, channelFolderId: fake.chFolderId,
    videosFolderId: fake.videosFolderId, titlesSheetId: fake.sheetId
  });
  const job = driveQueue.buildOfflineDriveJob({
    target, row: claim.row, channelName: 'After Death', engine: 'vidzeo',
    durationMinutes: 1, rootFolderId: fake.rootId
  });
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-reconnect-job-'));
  t.after(() => { fs.rmSync(workDir, { recursive: true, force: true }); });
  const videoSrc = path.join(workDir, 'rendered.mp4');
  fakeMp4(videoSrc);

  const outcome = await driveQueue.executeDriveJob({
    drive: fake.drive, target, row: claim.row, job, workDir,
    workerName: 'ReconnectRig', attempts: 1, leaseMs: 2000,
    executeOfflineRender: async (_j, dir, { reportProgress }) => {
      await reportProgress('55% · Mid render frame 900/1800', false);
      await reportProgress('74% · Rendered frame 1332/1800', false);
      return { videoPath: videoSrc };
    }
  });
  assert.ok(outcome.completed, 'fake render must complete: ' + JSON.stringify(outcome.failed || {}));

  // The outbox is a plain file beside the job — it survives a restart
  // because there is no in-memory copy to lose.
  const outboxPath = path.join(workDir, 'progress-outbox.json');
  assert.ok(fs.existsSync(outboxPath), 'progress-outbox.json must exist beside the job');
  const saved = JSON.parse(fs.readFileSync(outboxPath, 'utf8'));
  assert.equal(saved.jobId, job.jobId);
  const events = driveQueue.readDriveProgressOutbox(workDir);
  // No 90% event here: on the executeOfflineRender path (the daemon's
  // real path) the '90% · Validating rendered master' report only exists
  // on the full-pipeline branch — the offline render validates itself.
  // What matters is that every report that DID happen is queued,
  // including the 55/74 reports the 25s sheet throttle skipped, and
  // the 100% completion (Dec 8, 2026 — autocontinue: without it a
  // restart would replay the stale 95% "uploading" event for a job
  // that already landed).
  assert.deepEqual(
    events.map(e => e.progress),
    [25, 55, 74, 95, 100],
    'every report must be queued in order, including the ones the 25s sheet throttle skipped'
  );
  assert.ok(events.every(e => e.stage === 'Drive'), 'all Drive events carry stage Drive');
  assert.ok(events.every(e => typeof e.eventId === 'string' && e.eventId.length > 0), 'every event has an id for dedupe/ack');
  assert.match(events[2].detail, /Rendered frame 1332\/1800/);
  // jobRunner's reader must see the same file (one format, shared drain).
  assert.deepEqual(jobRunner.readProgressOutbox(workDir).map(e => e.progress), [25, 55, 74, 95, 100]);

  // The shared latest-state readers must see the Drive job's real
  // stage too: before this fix the heartbeat read progress.json (never
  // written for Drive jobs) and reported every Drive job at 0%. After
  // a completed delivery the checkpoint says 100% / Saved in Drive
  // Videos (Dec 8, 2026 — autocontinue), never the stale 95%
  // "uploading" — otherwise the orphan scan cannot tell a finished
  // job from a delivery that never landed.
  assert.equal(jobRunner.readProgressCheckpoint(workDir).progress, 100);
  assert.match(jobRunner.readProgressCheckpoint(workDir).detail, /Saved in Drive Videos/);
  assert.ok(fs.existsSync(path.join(workDir, 'progress.json')), 'progress.json must exist for the shared readers');
  assert.ok(fs.existsSync(path.join(workDir, 'progress-checkpoint.json')), 'progress-checkpoint.json stays as the alias');
});

test('resumeDriveClaim announces the resume before executing, so the daemon can heartbeat at once', async t => {
  const fake = createFakeDrive();
  const claimTime = new Date().toISOString();
  const leaseExpiry = new Date(Date.now() + 45 * 60 * 1000).toISOString();
  fake.setRows([sheetRow('RC002', 'Resume Announcement Episode', 'PROCESSING', {
    category: 'IN_PROGRESS', worker: 'ResumeWorker', claimTime, leaseExpiry,
    progress: '0% · Claimed by ResumeWorker · #abcdef'
  })]);
  const target = await driveClient.resolveChannelTarget(fake.drive, {
    rootFolderId: fake.rootId, channelFolderId: fake.chFolderId,
    videosFolderId: fake.videosFolderId, titlesSheetId: fake.sheetId
  });
  const rows = driveClient.parseSheetRows([driveClient.TITLE_SHEET_HEADERS,
    sheetRow('RC002', 'Resume Announcement Episode', 'PROCESSING', {
      category: 'IN_PROGRESS', worker: 'ResumeWorker', claimTime, leaseExpiry,
      progress: '0% · Claimed by ResumeWorker · #abcdef'
    })]).rows;
  const job = driveQueue.buildOfflineDriveJob({
    target, row: rows[0], channelName: 'After Death', engine: 'vidzeo',
    durationMinutes: 1, rootFolderId: fake.rootId
  });
  const jobId = job.jobId;
  const jobDir = path.join(workRoot, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(path.join(jobDir, 'progress-checkpoint.json'), JSON.stringify({
    jobId, stage: 'Drive', progress: 38, detail: '38% · Fetching media for shot 62/147',
    updatedAt: new Date().toISOString(), events: []
  }));
  config.writeActiveJob({
    jobId, payload: job, attempt: 1, digest: 'x', startedAt: new Date().toISOString(),
    driveClaim: {
      spreadsheetId: fake.sheetId, channelFolderId: fake.chFolderId,
      videosFolderId: fake.videosFolderId, rowNumber: rows[0].rowNumber,
      taskId: 'RC002', claimTime, leaseExpiry, nonce: 'abcdef', worker: 'ResumeWorker'
    }
  });
  t.after(() => { try { config.clearActiveJob(); } catch {} fs.rmSync(jobDir, { recursive: true, force: true }); });

  const announced = [];
  // The render itself fails fast on purpose: the announcement must
  // already have happened before executeDriveJob runs.
  const result = await jobRunner.resumeDriveClaim(config.readActiveJob(), {
    driveOverride: fake.drive,
    onResumed: async (info) => { announced.push(info); },
    executeOfflineRender: async () => { throw new Error('boom: render unavailable in test'); }
  });
  assert.equal(result.ok, false, 'the stubbed render must fail the job');
  assert.equal(announced.length, 1, 'onResumed must fire exactly once, before execution');
  assert.equal(announced[0].jobId, jobId);
  assert.equal(announced[0].stage, 'Drive');
  assert.match(announced[0].detail, /Worker reconnected; resuming saved work/);
  assert.match(announced[0].detail, /was Drive 38%/);
});

test('buildHeartbeatLogs merges the durable outbox ahead of ring lines, capped, with ack ids', () => {
  const outbox = [
    { eventId: 'e1', stage: 'Drive', progress: 15, detail: '15% · Writing narration', reportedAt: '2026-12-03T10:00:00.000Z' },
    { eventId: 'e2', stage: 'Drive', progress: 25, detail: '25% · Rendering in Drive queue', reportedAt: '2026-12-03T10:01:00.000Z' },
    { eventId: 'e3', stage: 'Drive', progress: 38, detail: '38% · Fetching media for shot 62/147', reportedAt: '2026-12-03T10:02:00.000Z' }
  ];
  const ring = ['[2026-12-03 10:03:00] [documentary] Still ready for "shot 63"'];
  const full = agent.buildHeartbeatLogs({ ringLines: ring, outboxEvents: outbox, limit: 50 });
  assert.equal(full.lines.length, 4, 'outbox lines (oldest first) then ring lines');
  assert.match(full.lines[0], /Drive 15% — 15% · Writing narration/);
  assert.match(full.lines[2], /Drive 38% — 38% · Fetching media for shot 62\/147/);
  assert.equal(full.lines[3], ring[0]);
  assert.deepEqual(full.deliveredEventIds, ['e1', 'e2', 'e3']);

  // Cap: only what fits is delivered; the rest stays queued.
  const capped = agent.buildHeartbeatLogs({ ringLines: ring, outboxEvents: outbox, limit: 2 });
  assert.deepEqual(capped.lines.map(l => l.slice(0, 30)), full.lines.slice(0, 2).map(l => l.slice(0, 30)));
  assert.deepEqual(capped.deliveredEventIds, ['e1', 'e2']);

  const noOutbox = agent.buildHeartbeatLogs({ ringLines: ring, outboxEvents: [], limit: 50 });
  assert.deepEqual(noOutbox.lines, ring);
  assert.deepEqual(noOutbox.deliveredEventIds, []);
});

test('acknowledgeProgressOutbox removes delivered events and keeps the rest in order', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-outbox-ack-'));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const jobId = 'drv_ack_test';
  const ids = [];
  for (const pct of [15, 25, 38]) {
    const entry = driveQueue.appendDriveProgressEvent(dir, jobId, {
      stage: 'Drive', progress: pct, detail: `${pct}% · step ${pct}`, reportedAt: new Date().toISOString(), attempt: 1
    });
    ids.push(entry.eventId);
  }
  assert.equal(jobRunner.readProgressOutbox(dir).length, 3);
  const remaining = jobRunner.acknowledgeProgressOutbox(dir, [ids[0], ids[1]]);
  assert.equal(remaining, 1);
  assert.deepEqual(jobRunner.readProgressOutbox(dir).map(e => e.progress), [38]);
  // Unknown ids and empty acks are no-ops.
  assert.equal(jobRunner.acknowledgeProgressOutbox(dir, ['no-such-id']), 1);
  assert.equal(jobRunner.acknowledgeProgressOutbox(dir, []), 1);
  assert.equal(jobRunner.acknowledgeProgressOutbox(dir, [ids[2]]), 0);
  assert.deepEqual(jobRunner.readProgressOutbox(dir), []);
});

test('readProgressCheckpoint falls back to progress-checkpoint.json for pre-fix Drive jobs', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-ckpt-fallback-'));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  // A Drive job mid-flight when the fix landed wrote only the old file.
  fs.writeFileSync(path.join(dir, 'progress-checkpoint.json'), JSON.stringify({
    stage: 'Drive', progress: 38, detail: '38% · Fetching media for shot 62/147',
    updatedAt: '2026-12-03T10:39:15.000Z'
  }));
  const viaFallback = jobRunner.readProgressCheckpoint(dir);
  assert.ok(viaFallback, 'the legacy checkpoint must be found');
  assert.equal(viaFallback.progress, 38);
  assert.match(viaFallback.detail, /Fetching media for shot 62\/147/);
  // progress.json wins when both exist (the fixed writer writes both).
  fs.writeFileSync(path.join(dir, 'progress.json'), JSON.stringify({
    stage: 'Drive', progress: 39, detail: '39% · Fetching media for shot 64/147',
    updatedAt: '2026-12-03T10:40:35.000Z'
  }));
  assert.equal(jobRunner.readProgressCheckpoint(dir).progress, 39);
});

test('cmsSyncSupportedForJob is false for Drive-claim markers and true otherwise', () => {
  assert.equal(jobRunner.cmsSyncSupportedForJob({ jobId: 'drv_ve026_26', driveClaim: { taskId: 'VE026' } }), false,
    'a Drive job has no CMS record: /progress and /sync 404 for drv_ ids');
  assert.equal(jobRunner.cmsSyncSupportedForJob({ jobId: 'r_mx123' }), true);
  assert.equal(jobRunner.cmsSyncSupportedForJob({}), true);
  assert.equal(jobRunner.cmsSyncSupportedForJob(null), true);
  assert.equal(jobRunner.cmsSyncSupportedForJob(undefined), true);
});

test('appendDriveProgressEvent keeps the shared outbox file readable by jobRunner', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-outbox-shared-'));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  driveQueue.appendDriveProgressEvent(dir, 'drv_shared_1', {
    stage: 'Drive', progress: 40, detail: '40% · Rendering video scenes', reportedAt: new Date().toISOString(), attempt: 1
  });
  const viaRunner = jobRunner.readProgressOutbox(dir);
  assert.equal(viaRunner.length, 1);
  assert.equal(viaRunner[0].stage, 'Drive');
  assert.equal(viaRunner[0].progress, 40);
});
