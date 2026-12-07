'use strict';

// Fix 2(c) — executeJob's Drive lease for CMS jobs targeting Drive.
//
// establishDriveLeaseForJob stamps the fingerprint (worker + claimTime
// + fresh nonce + leaseExpiry) on the sheet row at job start and starts
// the renewal timer; a row live-held by another worker is logged and
// skipped, never stolen. executeJob wires it in and stops the timer
// beside the keepalive. A full executeJob run (script + render) is not
// driven here — the helper is the unit under test, with the same fake
// in-memory sheet the lease tests use.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

// Point the worker state at a scratch dir BEFORE requiring the libs:
// lib/config.js reads MUSE_WORK_DIR at load time.
const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jobrunner-lease-work-'));
process.env.MUSE_WORK_DIR = workRoot;

const driveClient = require('../lib/driveClient');
const jobRunner = require('../lib/jobRunner');
const config = require('../lib/config');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function workerName() {
  return config.loadConfig()?.agentName || os.hostname() || 'muse-agent';
}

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
  const sheetId = 'sheet_after_death_12';
  let values = [driveClient.TITLE_SHEET_HEADERS];
  const updates = [];
  const drive = {
    async readSpreadsheetValues({ spreadsheetId, range = 'A1:Z2000' } = {}) {
      const m = String(range || '').match(/^A(\d+):P\1$/);
      if (m) {
        const idx = Number(m[1]) - 1;
        return { source: 'sheets_api', sheetsApiDisabled: false, values: values[idx] ? [values[idx]] : [] };
      }
      return { source: 'sheets_api', sheetsApiDisabled: false, values: [...values] };
    },
    async writeSpreadsheetValues({ spreadsheetId, rows }) {
      values = rows;
      return { source: 'sheets_api', sheetsApiDisabled: false };
    },
    async updateSheetRowValues({ spreadsheetId, rowNumber, row }) {
      const serialized = driveClient.serializeSheetRows([row]).slice(1)[0];
      const next = [...values];
      next[rowNumber - 1] = serialized;
      values = next;
      updates.push({ progress: row.progress, leaseExpiry: row.leaseExpiry, rowNumber });
      return { ok: true, source: 'sheets_api' };
    }
  };
  const readRow = taskId => {
    const parsed = driveClient.parseSheetRows(values);
    return parsed.rows.find(r => r.taskId === taskId) || null;
  };
  return {
    sheetId, drive, updates,
    setRows: rows => { values = [driveClient.TITLE_SHEET_HEADERS, ...rows]; },
    readRow
  };
}

function driveJob(taskId, sheetId) {
  return {
    jobId: `r_lease_${taskId.toLowerCase()}_01`,
    taskId,
    title: 'Lease Establishment Episode',
    deliveryDestination: 'google_drive',
    drive: {
      destination: 'google_drive',
      titlesSheetId: sheetId,
      taskId
    }
  };
}

test('establishDriveLeaseForJob stamps the fingerprint and renews it', async () => {
  const fake = createFakeDrive();
  fake.setRows([sheetRow('AD030', 'Lease Establishment Episode', 'planned', { category: 'PENDING' })]);

  const established = await jobRunner.establishDriveLeaseForJob({
    client: {},
    job: driveJob('AD030', fake.sheetId),
    driveOverride: fake.drive,
    leaseMs: 2000
  });
  assert.ok(established, 'a free row must get a lease');
  assert.ok(established.timer, 'a renewal timer must be returned');

  const stamped = fake.readRow('AD030');
  assert.equal(stamped.worker, workerName());
  assert.ok(stamped.claimTime, 'claimTime must be stamped');
  assert.ok(stamped.progress.includes(`#${established.nonce}`), 'nonce must ride in the progress text');
  assert.equal(stamped.claimTime, established.claimTime);
  const firstExpiry = Date.parse(stamped.leaseExpiry);
  assert.ok(firstExpiry > Date.now(), 'lease must run into the future');

  // The timer renews every leaseMs/3 (~666ms): the expiry must advance
  // past the stamped value within a few seconds.
  await sleep(2500);
  const renewed = fake.readRow('AD030');
  assert.ok(Date.parse(renewed.leaseExpiry) > firstExpiry, 'renewal timer must advance the lease');
  assert.equal(renewed.worker, workerName(), 'renewal must preserve the worker');
  assert.ok(renewed.progress.includes(`#${established.nonce}`), 'renewal must preserve the nonce');

  // Stopping the timer stops the renewals.
  clearInterval(established.timer);
  const updatesAtStop = fake.updates.length;
  await sleep(1500);
  assert.equal(fake.updates.length, updatesAtStop, 'no renewal writes after the timer stops');
});

test('establishDriveLeaseForJob never steals a row live-held by another worker', async () => {
  const fake = createFakeDrive();
  const otherWorker = `OtherWorker-${Date.now() % 100000}`;
  const claimTime = new Date().toISOString();
  const leaseExpiry = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  fake.setRows([sheetRow('AD031', 'Lease Establishment Episode', 'planned', {
    category: 'IN_PROGRESS',
    worker: otherWorker,
    claimTime,
    leaseExpiry,
    progress: '10% · Writing narration #123abc'
  })]);

  const established = await jobRunner.establishDriveLeaseForJob({
    client: {},
    job: driveJob('AD031', fake.sheetId),
    driveOverride: fake.drive,
    leaseMs: 2000
  });
  assert.equal(established, null, 'a live-held row must be skipped, never stolen');

  const row = fake.readRow('AD031');
  assert.equal(row.worker, otherWorker);
  assert.equal(row.claimTime, claimTime);
  assert.equal(row.leaseExpiry, leaseExpiry);
  assert.equal(fake.updates.length, 0, 'no sheet write may happen for a skipped row');
});

test('establishDriveLeaseForJob returns null when the row is missing', async () => {
  const fake = createFakeDrive();
  fake.setRows([sheetRow('AD032', 'Some Other Episode', 'planned', { category: 'PENDING' })]);
  const established = await jobRunner.establishDriveLeaseForJob({
    client: {},
    job: driveJob('AD999', fake.sheetId),
    driveOverride: fake.drive,
    leaseMs: 2000
  });
  assert.equal(established, null);
});

// RESUME FIX (Dec 5, 2026): a released Drive claim used to clear the
// resume marker outright, so the title was re-picked as a NEW job id
// and the work redone (VE029 was abandoned this way). When the row is
// still ours (or unclaimed) and local checkpoints exist, the lease is
// re-stamped in place and the job keeps its id. The fake drive has no
// getFile, so resolveChannelTarget throws and the resume defers right
// after the re-stamp — the marker + row state are what these tests
// assert, not the full execution.

function resumeMarker({ jobId, taskId, title, sheetId, claimTime, leaseExpiry, nonce, worker }) {
  const job = { jobId, taskId, title };
  const saved = {
    jobId,
    payload: job,
    attempt: 1,
    driveClaim: {
      spreadsheetId: sheetId,
      channelFolderId: 'chan-folder',
      videosFolderId: 'videos-folder',
      rowNumber: 2,
      taskId,
      claimTime,
      leaseExpiry,
      nonce,
      worker
    }
  };
  config.writeActiveJob(saved);
  return saved;
}

function seedLocalProgress(jobId) {
  const dir = config.workDir(jobId);
  fs.mkdirSync(path.join(dir, 'documentary-project'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'script.txt'), 'FADE IN: test narration', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'documentary-project', 'media-checkpoint.json'),
    JSON.stringify({ shots: { 0: { assetPath: 'images/shot-1.jpg' }, 1: { assetPath: 'images/shot-2.jpg' } } }),
    'utf8'
  );
  return dir;
}

test('resumeDriveClaim re-stamps a released-but-still-ours claim in place', async () => {
  const fake = createFakeDrive();
  const claimTime = '2026-12-03T15:00:00.000Z';
  // The lease timer renewed the row's lease after the marker was
  // written, so the marker's leaseExpiry is stale and claimMatches
  // fails — but the row is still ours.
  const renewedLease = new Date(Date.now() + 45 * 60 * 1000).toISOString();
  const staleLease = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  fake.setRows([sheetRow('VE029', 'I Tested How Long GTA 6 NPCs Remember Your Crimes', 'PROCESSING', {
    category: 'IN_PROGRESS',
    worker: 'ag 1',
    claimTime,
    leaseExpiry: renewedLease,
    progress: '55% · shot 67/77 · #abc123'
  })]);
  seedLocalProgress('drv_ve029_32');
  const saved = resumeMarker({
    jobId: 'drv_ve029_32', taskId: 'VE029',
    title: 'I Tested How Long GTA 6 NPCs Remember Your Crimes',
    sheetId: fake.sheetId, claimTime, leaseExpiry: staleLease, nonce: 'abc123', worker: 'ag 1'
  });
  try {
    const res = await jobRunner.resumeDriveClaim(saved, { driveOverride: fake.drive });
    assert.equal(res?.deferred, true, 'resume defers at channel resolution (fake drive has no getFile)');
    assert.equal(res?.reason, 'channel-unresolvable');
    const marker = config.readActiveJob();
    assert.ok(marker, 'the marker must survive a re-stamp, not be cleared');
    assert.equal(marker.jobId, 'drv_ve029_32', 'same job id — no re-pick as a new job');
    assert.ok(Date.parse(marker.driveClaim.leaseExpiry) > Date.now(), 'the marker must carry the fresh lease');
    const row = fake.readRow('VE029');
    assert.equal(row.status, 'PROCESSING');
    assert.equal(row.worker, 'ag 1');
    assert.ok(Date.parse(row.leaseExpiry) > Date.now(), 'the row lease must be re-stamped into the future');
  } finally {
    config.clearActiveJob();
  }
});

test('resumeDriveClaim still clears a claim live-held by another worker', async () => {
  const fake = createFakeDrive();
  const claimTime = '2026-12-03T15:00:00.000Z';
  fake.setRows([sheetRow('VE030', 'I Tested How Long GTA 6 NPCs Remember Your Crimes', 'PROCESSING', {
    category: 'IN_PROGRESS',
    worker: 'ag 2',
    claimTime: '2026-12-03T16:00:00.000Z',
    leaseExpiry: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    progress: '10% · shot 8/77 · #def456'
  })]);
  seedLocalProgress('drv_ve030_33');
  const saved = resumeMarker({
    jobId: 'drv_ve030_33', taskId: 'VE030',
    title: 'I Tested How Long GTA 6 NPCs Remember Your Crimes',
    sheetId: fake.sheetId, claimTime, leaseExpiry: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    nonce: 'abc123', worker: 'ag 1'
  });
  try {
    const res = await jobRunner.resumeDriveClaim(saved, { driveOverride: fake.drive });
    assert.equal(res, null, 'a stolen claim returns null');
    assert.equal(config.readActiveJob(), null, 'a stolen claim must clear the marker');
  } finally {
    config.clearActiveJob();
  }
});

test('resumeDriveClaim clears a released claim with no local progress to preserve', async () => {
  const fake = createFakeDrive();
  const claimTime = '2026-12-03T15:00:00.000Z';
  fake.setRows([sheetRow('VE031', 'I Tested How Long GTA 6 NPCs Remember Your Crimes', 'PROCESSING', {
    category: 'IN_PROGRESS',
    worker: 'ag 1',
    claimTime,
    leaseExpiry: new Date(Date.now() + 45 * 60 * 1000).toISOString(),
    progress: '55% · shot 67/77 · #abc123'
  })]);
  // No seedLocalProgress: nothing on disk is worth preserving, so the
  // old behaviour (clear + let the queue re-pick) stands.
  const saved = resumeMarker({
    jobId: 'drv_ve031_34', taskId: 'VE031',
    title: 'I Tested How Long GTA 6 NPCs Remember Your Crimes',
    sheetId: fake.sheetId, claimTime, leaseExpiry: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    nonce: 'abc123', worker: 'ag 1'
  });
  try {
    const res = await jobRunner.resumeDriveClaim(saved, { driveOverride: fake.drive });
    assert.equal(res, null);
    assert.equal(config.readActiveJob(), null, 'no local progress means nothing to preserve');
  } finally {
    config.clearActiveJob();
  }
});
