'use strict';

// Fix 2 — Drive sheet lease renewal.
//
// A 45-minute lease cannot cover a ~90-minute job: without renewal the
// row becomes claimable again mid-run and a second worker can steal it.
// renewSheetRowLease re-stamps the lease only for the worker that holds
// the fingerprint (worker + claimTime + nonce); a renewal timer in
// executeDriveJob (and in executeJob for CMS jobs targeting Drive) owns
// renewal from then on, and progress reports no longer extend the lease.
//
// The fake Drive below is an in-memory sheet (array of rows) with
// range-read support, recording every row write so the tests can tell a
// renewal (leaseExpiry moves, progress untouched) from a progress write.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

// Point the worker state at a scratch dir BEFORE requiring the libs:
// lib/config.js reads MUSE_WORK_DIR at load time.
const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-lease-work-'));
process.env.MUSE_WORK_DIR = workRoot;

const driveClient = require('../lib/driveClient');
const driveQueue = require('../lib/driveQueue');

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
  // Every row-range write, in order: { progress, leaseExpiry, rowNumber }.
  // A renewal moves leaseExpiry and leaves progress alone; a progress
  // write changes the progress text.
  const updates = [];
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
      for (const row of driveClient.parseSheetRows(rows).rows) {
        updates.push({ progress: row.progress, leaseExpiry: row.leaseExpiry, rowNumber: row.rowNumber });
      }
      return { source: 'sheets_api', sheetsApiDisabled: false };
    },
    async updateSheetRowValues({ spreadsheetId, rowNumber, row }) {
      const serialized = driveClient.serializeSheetRows([row]).slice(1)[0];
      const next = [...values];
      next[rowNumber - 1] = serialized;
      values = next;
      updates.push({ progress: row.progress, leaseExpiry: row.leaseExpiry, rowNumber });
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
    rootId, chFolderId, videosFolderId, sheetId, drive, updates,
    setRows: rows => { values = [driveClient.TITLE_SHEET_HEADERS, ...rows]; },
    readRow,
    get values() { return values; }
  };
}

function countRenewalOnlyUpdates(updates) {
  // A renewal-only update keeps the previous progress text and moves
  // the lease expiry forward. Progress writes change the text.
  let count = 0;
  for (let i = 1; i < updates.length; i += 1) {
    const prev = updates[i - 1];
    const cur = updates[i];
    if (cur.progress === prev.progress
      && Date.parse(cur.leaseExpiry || '') > Date.parse(prev.leaseExpiry || '')) {
      count += 1;
    }
  }
  return count;
}

test('renewSheetRowLease extends the lease and preserves worker/nonce', async () => {
  const fake = createFakeDrive();
  fake.setRows([sheetRow('AD020', 'Lease Test Episode', 'planned', { category: 'PENDING' })]);

  const claim = await driveClient.claimNextSheetRow(fake.drive, {
    spreadsheetId: fake.sheetId,
    workerName: 'LeaseWorker-1',
    jitterMs: 0,
    leaseMs: 60000
  });
  assert.equal(claim.claimed, true);
  assert.equal(claim.row.taskId, 'AD020');

  const before = fake.readRow('AD020');
  const res = await driveClient.renewSheetRowLease(fake.drive, {
    spreadsheetId: fake.sheetId,
    taskId: 'AD020',
    title: 'Lease Test Episode',
    worker: 'LeaseWorker-1',
    nonce: claim.nonce,
    claimTime: claim.claimTime,
    leaseMs: 60000,
    rowNumber: claim.row.rowNumber
  });
  assert.equal(res.ok, true, 'renewal must succeed for the claim owner');
  assert.ok(Date.parse(res.leaseExpiry) > Date.parse(before.leaseExpiry), 'lease expiry must move forward');

  const after = fake.readRow('AD020');
  assert.equal(after.worker, 'LeaseWorker-1');
  assert.equal(after.claimTime, claim.claimTime);
  assert.ok(after.progress.includes(`#${claim.nonce}`), 'nonce must survive the renewal');
  assert.equal(after.leaseExpiry, res.leaseExpiry);
});

test('renewSheetRowLease refuses a wrong nonce and leaves the lease alone', async () => {
  const fake = createFakeDrive();
  fake.setRows([sheetRow('AD021', 'Lease Test Episode 2', 'planned', { category: 'PENDING' })]);

  const claim = await driveClient.claimNextSheetRow(fake.drive, {
    spreadsheetId: fake.sheetId,
    workerName: 'LeaseWorker-1',
    jitterMs: 0,
    leaseMs: 60000
  });
  assert.equal(claim.claimed, true);
  const before = fake.readRow('AD021');

  const res = await driveClient.renewSheetRowLease(fake.drive, {
    spreadsheetId: fake.sheetId,
    taskId: 'AD021',
    title: 'Lease Test Episode 2',
    worker: 'LeaseWorker-1',
    nonce: 'ffffff',
    claimTime: claim.claimTime,
    leaseMs: 60000,
    rowNumber: claim.row.rowNumber
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'stolen');

  const after = fake.readRow('AD021');
  assert.equal(after.leaseExpiry, before.leaseExpiry, 'a refused renewal must not move the lease');
});

test('renewSheetRowLease returns notFound for an unknown task', async () => {
  const fake = createFakeDrive();
  fake.setRows([sheetRow('AD022', 'Some Other Episode', 'planned', { category: 'PENDING' })]);
  const res = await driveClient.renewSheetRowLease(fake.drive, {
    spreadsheetId: fake.sheetId,
    taskId: 'AD999',
    title: 'Missing Episode',
    worker: 'LeaseWorker-1',
    nonce: 'abcdef',
    claimTime: new Date().toISOString(),
    leaseMs: 60000
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'notFound');
});

test('a renewed row cannot be stolen past the original lease; an unrenewed expired row can', async () => {
  const fake = createFakeDrive();
  fake.setRows([sheetRow('AD023', 'Steal Test Episode', 'planned', { category: 'PENDING' })]);

  const claim = await driveClient.claimNextSheetRow(fake.drive, {
    spreadsheetId: fake.sheetId,
    workerName: 'LeaseWorker-1',
    jitterMs: 0,
    leaseMs: 4000
  });
  assert.equal(claim.claimed, true);

  // 3s in: renew, so the lease now runs to ~t0+7s instead of t0+4s.
  await sleep(3000);
  const renewed = await driveClient.renewSheetRowLease(fake.drive, {
    spreadsheetId: fake.sheetId,
    taskId: 'AD023',
    title: 'Steal Test Episode',
    worker: 'LeaseWorker-1',
    nonce: claim.nonce,
    claimTime: claim.claimTime,
    leaseMs: 4000,
    rowNumber: claim.row.rowNumber
  });
  assert.equal(renewed.ok, true);

  // t0+5s: past the ORIGINAL expiry, inside the renewed lease.
  await sleep(2000);
  const stealAttempt = await driveClient.claimNextSheetRow(fake.drive, {
    spreadsheetId: fake.sheetId,
    workerName: 'LeaseWorker-2',
    jitterMs: 0,
    leaseMs: 4000,
    retryUncompleted: true
  });
  assert.equal(stealAttempt.claimed, false, 'a live renewed lease must not be stealable');

  // Past the RENEWED expiry with no further renewal: claimable again.
  await sleep(2500);
  const reclaim = await driveClient.claimNextSheetRow(fake.drive, {
    spreadsheetId: fake.sheetId,
    workerName: 'LeaseWorker-2',
    jitterMs: 0,
    leaseMs: 4000,
    retryUncompleted: true
  });
  assert.equal(reclaim.claimed, true, 'an expired lease must become claimable again');
  assert.equal(reclaim.row.taskId, 'AD023');
});

test('executeDriveJob timer keeps the lease alive across a long fake render with zero progress reports', async t => {
  const fake = createFakeDrive();
  fake.setRows([sheetRow('AD024', 'Long Render Episode', 'planned', { category: 'PENDING' })]);

  const claim = await driveClient.claimNextSheetRow(fake.drive, {
    spreadsheetId: fake.sheetId,
    workerName: 'LeaseWorker-1',
    jitterMs: 0,
    leaseMs: 2000
  });
  assert.equal(claim.claimed, true);

  const target = await driveClient.resolveChannelTarget(fake.drive, {
    rootFolderId: fake.rootId,
    channelFolderId: fake.chFolderId,
    videosFolderId: fake.videosFolderId,
    titlesSheetId: fake.sheetId
  });
  const job = driveQueue.buildOfflineDriveJob({
    target,
    row: claim.row,
    channelName: 'After Death',
    engine: 'vidzeo',
    durationMinutes: 1,
    rootFolderId: fake.rootId
  });
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-lease-job-'));
  t.after(() => { fs.rmSync(workDir, { recursive: true, force: true }); });
  const videoSrc = path.join(workDir, 'rendered.mp4');
  fs.writeFileSync(videoSrc, Buffer.concat([Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]), Buffer.alloc(2048, 5)]));

  const updatesBefore = fake.updates.length;
  const outcome = await driveQueue.executeDriveJob({
    drive: fake.drive,
    target,
    row: claim.row,
    job,
    workDir,
    workerName: 'LeaseWorker-1',
    attempts: 1,
    leaseMs: 2000,
    executeOfflineRender: async () => {
      // A 5s render that reports NO progress at all: only the renewal
      // timer may touch the lease during this window.
      await sleep(5000);
      return { videoPath: videoSrc };
    }
  });
  assert.ok(outcome.completed, 'fake render must complete: ' + JSON.stringify(outcome.failed || {}));

  const renewals = countRenewalOnlyUpdates(fake.updates.slice(updatesBefore));
  assert.ok(renewals >= 2, `renewal timer must have re-stamped the lease during the render (saw ${renewals} renewal-only writes)`);

  const finalRow = fake.readRow('AD024');
  assert.equal(finalRow.status, 'COMPLETED');

  // The timer stops when the job settles: no more renewal writes after.
  const updatesAtEnd = fake.updates.length;
  await sleep(1500);
  assert.equal(fake.updates.length, updatesAtEnd, 'no renewal writes after the job settles');
});
