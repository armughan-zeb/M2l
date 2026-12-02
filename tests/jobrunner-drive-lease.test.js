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
