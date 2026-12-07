'use strict';

// Strict sheet claims (Dec 7, 2026 — operator order: two Muse workers
// must never accept the same job, enforced through the Google Sheet).
//
// The claim is ONE write (Status + Assigned Worker + Claim Time +
// Lease Expiry + Attempts + per-claim nonce together) — one row-range
// values.update when available, one whole-sheet write from a FRESH
// re-read when the Sheets API is disabled (the production CSV path,
// where the only write is a whole-sheet rewrite). The candidate row
// is re-read fresh immediately before the write, the handshake
// re-read requires our worker AND our nonce, a failed handshake
// releases best-effort (only when the row still carries OUR nonce —
// a same-named rival's claim is left alone), and a lost lease STOPS
// the job instead of letting it run on (TC018 kept working after its
// lease was stolen).
//
// The fake Drive below is an in-memory sheet (array of rows) with
// range-read support, recording every write so the tests can tell a
// claim write from a release from a settle.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

// Point the worker state at a scratch dir BEFORE requiring the libs:
// lib/config.js reads MUSE_WORK_DIR at load time.
const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sheet-claim-strict-work-'));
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

function liveClaim(worker, nonce, leaseMinutes = 30) {
  return {
    worker,
    claimTime: new Date().toISOString(),
    leaseExpiry: new Date(Date.now() + leaseMinutes * 60 * 1000).toISOString(),
    progress: `0% · Claimed by ${worker} · #${nonce}`
  };
}

function createFakeDrive({ rowUpdateAvailable = true } = {}) {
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
  // Every write, in order: { kind: 'row' | 'sheet', rowNumber?, worker?, progress? }.
  const writes = [];
  let nextSeq = 1;
  // Optional hook run inside updateSheetRowValues AFTER our write lands
  // (simulates a rival overwriting the row before our verify re-read).
  let afterRowWrite = null;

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
      writes.push({ kind: 'sheet' });
      return { source: 'sheets_api', sheetsApiDisabled: false };
    },
    async updateSheetRowValues({ spreadsheetId, rowNumber, row }) {
      if (!rowUpdateAvailable) return { ok: false, reason: 'sheets_api_disabled' };
      const serialized = driveClient.serializeSheetRows([row]).slice(1)[0];
      const next = [...values];
      next[rowNumber - 1] = serialized;
      values = next;
      writes.push({ kind: 'row', rowNumber, worker: row.worker, progress: row.progress });
      if (typeof afterRowWrite === 'function') await afterRowWrite({ rowNumber, row });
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
  // Overwrite one row in place (a rival worker's claim, a theft, ...).
  const setRow = (taskId, rowArray) => {
    const parsed = driveClient.parseSheetRows(values);
    const target = parsed.rows.find(r => r.taskId === taskId);
    if (!target) return false;
    values[target.rowNumber - 1] = rowArray;
    return true;
  };

  return {
    rootId, chFolderId, videosFolderId, sheetId, drive, writes,
    setRows: rows => { values = [driveClient.TITLE_SHEET_HEADERS, ...rows]; },
    readRow, setRow,
    setAfterRowWrite: fn => { afterRowWrite = fn; },
    get values() { return values; }
  };
}

// (a) A row worker A just claimed (live lease) is rejected for worker B.
test('(a) worker B cannot claim a row worker A just claimed; it takes another row or nothing', async () => {
  const fake = createFakeDrive();
  fake.setRows([
    sheetRow('AD301', 'Strict Claim One', 'planned', { category: 'PENDING' }),
    sheetRow('AD302', 'Strict Claim Two', 'planned', { category: 'PENDING' })
  ]);

  const claimA = await driveClient.claimNextSheetRow(fake.drive, {
    spreadsheetId: fake.sheetId, workerName: 'Worker-A', jitterMs: 0, leaseMs: 60000
  });
  assert.equal(claimA.claimed, true);
  assert.equal(claimA.row.taskId, 'AD301');

  const claimB = await driveClient.claimNextSheetRow(fake.drive, {
    spreadsheetId: fake.sheetId, workerName: 'Worker-B', jitterMs: 0, leaseMs: 60000,
    retryUncompleted: true
  });
  assert.equal(claimB.claimed, true, 'B must still get work');
  assert.equal(claimB.row.taskId, 'AD302', 'B must take the other row, never A’s live row');
  assert.notEqual(claimB.nonce, claimA.nonce, 'each claim carries its own nonce');

  // With only one row, B gets nothing at all.
  const solo = createFakeDrive();
  solo.setRows([sheetRow('AD303', 'Strict Claim Solo', 'planned', { category: 'PENDING' })]);
  const soloA = await driveClient.claimNextSheetRow(solo.drive, {
    spreadsheetId: solo.sheetId, workerName: 'Worker-A', jitterMs: 0, leaseMs: 60000
  });
  assert.equal(soloA.claimed, true);
  const soloB = await driveClient.claimNextSheetRow(solo.drive, {
    spreadsheetId: solo.sheetId, workerName: 'Worker-B', jitterMs: 0, leaseMs: 60000,
    retryUncompleted: true
  });
  assert.equal(soloB.claimed, false, 'no free row means no claim for B');
  assert.equal(soloB.row, null);
});

// (b) A claim write overwritten before the verify re-read aborts and
// starts no work — and the release must NOT erase the rival's claim.
test('(b) a claim overwritten before the handshake aborts; the rival claim survives untouched', async () => {
  const fake = createFakeDrive();
  fake.setRows([sheetRow('AD304', 'Strict Claim Race', 'planned', { category: 'PENDING' })]);
  // The rival overwrites our claim the instant our write lands, before
  // our verify re-read — the worst interleaving the handshake exists for.
  fake.setAfterRowWrite(async () => {
    fake.setRow('AD304', sheetRow('AD304', 'Strict Claim Race', 'PROCESSING', {
      category: 'IN_PROGRESS',
      ...liveClaim('RivalWorker', 'ffffff')
    }));
  });

  const claim = await driveClient.claimNextSheetRow(fake.drive, {
    spreadsheetId: fake.sheetId, workerName: 'Worker-A', jitterMs: 0, leaseMs: 60000
  });
  assert.equal(claim.claimed, false, 'the overwritten claim must not verify');
  // (The loop then re-scans, finds the row live-held by the rival,
  // and returns unclaimed — the exact return shape is incidental.)

  const row = fake.readRow('AD304');
  assert.equal(row.worker, 'RivalWorker', 'the rival claim must survive — our release must not erase it');
  assert.ok(row.progress.includes('#ffffff'), 'the rival nonce must survive');
  assert.equal(row.status, 'PROCESSING');
  // Exactly one row write (ours) and no release write after the rival
  // overwrote us: the release saw a foreign nonce and stood down.
  assert.equal(fake.writes.filter(w => w.kind === 'row').length, 1, 'no release write may follow a rival overwrite');
  assert.equal(fake.writes.filter(w => w.kind === 'sheet').length, 0, 'a claim must never fall back to a whole-sheet write');
});

// (c1) A stolen lease stops the job mid-render, before any upload.
test('(c1) a lease stolen mid-render stops the job: no upload, row untouched, state parked', async t => {
  const fake = createFakeDrive();
  fake.setRows([sheetRow('AD305', 'Strict Lease Theft', 'planned', { category: 'PENDING' })]);
  const claim = await driveClient.claimNextSheetRow(fake.drive, {
    spreadsheetId: fake.sheetId, workerName: 'LeaseWorker-1', jitterMs: 0, leaseMs: 1500
  });
  assert.equal(claim.claimed, true);

  const target = await driveClient.resolveChannelTarget(fake.drive, {
    rootFolderId: fake.rootId,
    channelFolderId: fake.chFolderId,
    videosFolderId: fake.videosFolderId,
    titlesSheetId: fake.sheetId
  });
  const job = driveQueue.buildOfflineDriveJob({
    target, row: claim.row, channelName: 'After Death',
    engine: 'vidzeo', durationMinutes: 1, rootFolderId: fake.rootId
  });
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sheet-claim-job-'));
  t.after(() => { fs.rmSync(workDir, { recursive: true, force: true }); });
  const videoSrc = path.join(workDir, 'rendered.mp4');
  fs.writeFileSync(videoSrc, Buffer.concat([Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]), Buffer.alloc(2048, 5)]));

  let uploadCalls = 0;
  const stealingDrive = {
    ...fake.drive,
    async uploadFileResumable(args) {
      uploadCalls += 1;
      return fake.drive.uploadFileResumable(args);
    }
  };

  const outcome = await driveQueue.executeDriveJob({
    drive: stealingDrive,
    target,
    row: claim.row,
    job,
    workDir,
    workerName: 'LeaseWorker-1',
    attempts: 1,
    leaseMs: 1500,
    executeOfflineRender: async () => {
      // Mid-render, a rival steals the row outright.
      await sleep(2500);
      fake.setRow('AD305', sheetRow('AD305', 'Strict Lease Theft', 'PROCESSING', {
        category: 'IN_PROGRESS',
        ...liveClaim('RivalWorker', 'ffffff')
      }));
      // Let the renewal timer (every 500ms) observe the theft.
      await sleep(1500);
      return { videoPath: videoSrc };
    }
  });

  assert.ok(outcome.failed, 'the stolen job must fail, not complete');
  assert.equal(outcome.failed.leaseLost, true, 'the failure must be flagged as a lease loss');
  assert.equal(outcome.failed.transient, false, 'a lease loss is never a retryable/transient failure');
  assert.equal(uploadCalls, 0, 'no upload may start on a lost lease');

  const row = fake.readRow('AD305');
  assert.equal(row.worker, 'RivalWorker', 'the rival row must be untouched by us');
  assert.equal(row.status, 'PROCESSING', 'we must not settle a row we no longer own');
  assert.ok(row.progress.includes('#ffffff'), 'the rival nonce must survive');

  const parked = JSON.parse(fs.readFileSync(path.join(workDir, 'lease-lost.json'), 'utf8'));
  assert.equal(parked.taskId, 'AD305');
  assert.equal(parked.reason, 'stolen');
});

// (c2) A lease stolen during the upload blocks the COMPLETED write.
test('(c2) a lease stolen during upload blocks the COMPLETED write', async t => {
  const fake = createFakeDrive();
  fake.setRows([sheetRow('AD306', 'Strict Upload Theft', 'planned', { category: 'PENDING' })]);
  const claim = await driveClient.claimNextSheetRow(fake.drive, {
    spreadsheetId: fake.sheetId, workerName: 'LeaseWorker-1', jitterMs: 0, leaseMs: 60000
  });
  assert.equal(claim.claimed, true);

  const target = await driveClient.resolveChannelTarget(fake.drive, {
    rootFolderId: fake.rootId,
    channelFolderId: fake.chFolderId,
    videosFolderId: fake.videosFolderId,
    titlesSheetId: fake.sheetId
  });
  const job = driveQueue.buildOfflineDriveJob({
    target, row: claim.row, channelName: 'After Death',
    engine: 'vidzeo', durationMinutes: 1, rootFolderId: fake.rootId
  });
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sheet-claim-job-'));
  t.after(() => { fs.rmSync(workDir, { recursive: true, force: true }); });
  const videoSrc = path.join(workDir, 'rendered.mp4');
  fs.writeFileSync(videoSrc, Buffer.concat([Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]), Buffer.alloc(2048, 5)]));

  const stealingDrive = {
    ...fake.drive,
    async uploadFileResumable(args) {
      // The theft lands mid-upload, after the pre-upload check passed.
      fake.setRow('AD306', sheetRow('AD306', 'Strict Upload Theft', 'PROCESSING', {
        category: 'IN_PROGRESS',
        ...liveClaim('RivalWorker', 'ffffff')
      }));
      return fake.drive.uploadFileResumable(args);
    }
  };

  const outcome = await driveQueue.executeDriveJob({
    drive: stealingDrive,
    target,
    row: claim.row,
    job,
    workDir,
    workerName: 'LeaseWorker-1',
    attempts: 1,
    leaseMs: 60000,
    executeOfflineRender: async () => ({ videoPath: videoSrc })
  });

  assert.ok(outcome.failed, 'the stolen job must fail, not complete');
  assert.equal(outcome.failed.leaseLost, true);

  const row = fake.readRow('AD306');
  assert.notEqual(row.status, 'COMPLETED', 'a stolen row must never be marked COMPLETED by us');
  assert.equal(row.worker, 'RivalWorker');
  assert.ok(fs.existsSync(path.join(workDir, 'lease-lost.json')), 'the loss must be parked');
});

// (d) An expired lease IS reclaimable by another worker.
test('(d) an expired lease is reclaimable by another worker', async () => {
  const fake = createFakeDrive();
  fake.setRows([sheetRow('AD307', 'Strict Expired Lease', 'planned', { category: 'PENDING' })]);
  const claimA = await driveClient.claimNextSheetRow(fake.drive, {
    spreadsheetId: fake.sheetId, workerName: 'Worker-A', jitterMs: 0, leaseMs: 2000
  });
  assert.equal(claimA.claimed, true);

  await sleep(2600); // past the 2s lease, with no renewal running
  const claimB = await driveClient.claimNextSheetRow(fake.drive, {
    spreadsheetId: fake.sheetId, workerName: 'Worker-B', jitterMs: 0, leaseMs: 60000,
    retryUncompleted: true
  });
  assert.equal(claimB.claimed, true, 'an expired lease must become claimable again');
  assert.equal(claimB.row.taskId, 'AD307');
  assert.equal(claimB.row.worker, 'Worker-B');
  assert.notEqual(claimB.nonce, claimA.nonce, 'the reclaim carries a fresh nonce');
});

// (e) The claim write is exactly ONE write — one row-range update
// when available, one whole-sheet write from a FRESH re-read when
// the Sheets API is disabled (the production CSV path). The
// whole-sheet fallback must never clobber another worker's claim on
// a different row.
test('(e) a claim is a single write; without row-range updates it falls back to one fresh-read whole-sheet write', async () => {
  const fake = createFakeDrive();
  fake.setRows([sheetRow('AD308', 'Strict Single Write', 'planned', { category: 'PENDING' })]);
  const claim = await driveClient.claimNextSheetRow(fake.drive, {
    spreadsheetId: fake.sheetId, workerName: 'Worker-A', jitterMs: 0, leaseMs: 60000
  });
  assert.equal(claim.claimed, true);
  assert.equal(fake.writes.filter(w => w.kind === 'row').length, 1, 'the claim must be exactly one row-range update');
  assert.equal(fake.writes.filter(w => w.kind === 'sheet').length, 0, 'a claim must never write the whole sheet when row-range updates work');

  // Sheets API disabled (CSV-only sheet): the claim still lands, via
  // ONE whole-sheet write built from a fresh re-read — and a rival
  // claim on a different row that lands between the scan and the
  // fallback's re-read must survive the write untouched.
  const csvOnly = createFakeDrive({ rowUpdateAvailable: false });
  csvOnly.setRows([
    sheetRow('AD309', 'Strict Csv Only', 'planned', { category: 'PENDING' }),
    sheetRow('AD310', 'Strict Csv Other Row', 'planned', { category: 'PENDING' })
  ]);
  const originalRead = csvOnly.drive.readSpreadsheetValues.bind(csvOnly.drive);
  let fullReads = 0;
  csvOnly.drive.readSpreadsheetValues = async (args) => {
    const res = await originalRead(args);
    if (!/^A\d+:P\d+$/.test(String(args.range || ''))) {
      fullReads += 1;
      if (fullReads === 2) {
        // A rival claims the OTHER row between our scan and the
        // fallback's fresh re-read.
        csvOnly.setRow('AD310', sheetRow('AD310', 'Strict Csv Other Row', 'PROCESSING', {
          category: 'IN_PROGRESS',
          ...liveClaim('RivalWorker', 'ffffff')
        }));
        return { source: 'sheets_api', sheetsApiDisabled: false, values: [...csvOnly.values] };
      }
    }
    return res;
  };
  const csvClaim = await driveClient.claimNextSheetRow(csvOnly.drive, {
    spreadsheetId: csvOnly.sheetId, workerName: 'Worker-A', jitterMs: 0, leaseMs: 60000
  });
  assert.equal(csvClaim.claimed, true, 'a CSV-path claim must still land');
  assert.equal(csvClaim.row.taskId, 'AD309');
  assert.equal(csvOnly.writes.filter(w => w.kind === 'row').length, 0);
  assert.equal(csvOnly.writes.filter(w => w.kind === 'sheet').length, 1, 'the CSV-path claim must be exactly one whole-sheet write');
  const other = csvOnly.readRow('AD310');
  assert.equal(other.worker, 'RivalWorker', 'the fallback write must not clobber the rival row');
  assert.ok(other.progress.includes('#ffffff'));
});

// (f) A row that stops being claimable between the scan and the write
// is never claimed from the stale snapshot.
test('(f) a row claimed by a rival between scan and write is skipped, never claimed', async () => {
  const fake = createFakeDrive();
  fake.setRows([sheetRow('AD310', 'Strict Stale Scan', 'planned', { category: 'PENDING' })]);
  const scanValues = fake.values;
  // The range re-read (fresh pre-write check) sees the rival's claim;
  // the full scan still sees the stale PENDING row.
  const rivalValues = [
    driveClient.TITLE_SHEET_HEADERS,
    sheetRow('AD310', 'Strict Stale Scan', 'PROCESSING', {
      category: 'IN_PROGRESS',
      ...liveClaim('RivalWorker', 'ffffff')
    })
  ];
  const originalRead = fake.drive.readSpreadsheetValues.bind(fake.drive);
  fake.drive.readSpreadsheetValues = async ({ spreadsheetId, range = 'A1:Z2000' } = {}) => {
    if (/^A\d+:P\d+$/.test(String(range || ''))) {
      const m = String(range).match(/^A(\d+):P\1$/);
      const idx = Number(m[1]) - 1;
      return { source: 'sheets_api', values: rivalValues[idx] ? [rivalValues[idx]] : [] };
    }
    return originalRead({ spreadsheetId, range });
  };
  void scanValues;

  const claim = await driveClient.claimNextSheetRow(fake.drive, {
    spreadsheetId: fake.sheetId, workerName: 'Worker-A', jitterMs: 0, leaseMs: 60000
  });
  assert.equal(claim.claimed, false, 'the stale snapshot must never produce a claim');
  assert.equal(fake.writes.length, 0, 'no claim write may happen for a row that stopped being claimable');
  const row = fake.readRow('AD310');
  assert.equal(row.status, 'planned', 'the scan row must be untouched');
});

// The ownership guard: a sheet write with expectOwner refuses a row
// that changed hands, and succeeds while the row is still ours.
test('updateSheetRowState with expectOwner refuses a stolen row and writes nothing', async () => {
  const fake = createFakeDrive();
  fake.setRows([sheetRow('AD312', 'Strict Owner Guard', 'planned', { category: 'PENDING' })]);
  const claim = await driveClient.claimNextSheetRow(fake.drive, {
    spreadsheetId: fake.sheetId, workerName: 'Worker-A', jitterMs: 0, leaseMs: 60000
  });
  assert.equal(claim.claimed, true);
  const owner = { worker: 'Worker-A', nonce: claim.nonce, claimTime: claim.claimTime };

  const okWrite = await driveClient.updateSheetRowState(fake.drive, {
    spreadsheetId: fake.sheetId, taskId: 'AD312', title: 'Strict Owner Guard',
    rowNumber: claim.row.rowNumber, expectOwner: owner,
    patch: { progress: '10% · Writing narration' }
  });
  assert.equal(okWrite.ok, true, 'a write to our own row must succeed');
  assert.equal(fake.readRow('AD312').progress, '10% · Writing narration');

  // The row is stolen out from under us.
  fake.setRow('AD312', sheetRow('AD312', 'Strict Owner Guard', 'PROCESSING', {
    category: 'IN_PROGRESS',
    ...liveClaim('RivalWorker', 'ffffff')
  }));
  const refused = await driveClient.updateSheetRowState(fake.drive, {
    spreadsheetId: fake.sheetId, taskId: 'AD312', title: 'Strict Owner Guard',
    rowNumber: claim.row.rowNumber, expectOwner: owner,
    patch: { progress: '99% · Uploading' }
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'not_owner');
  const row = fake.readRow('AD312');
  assert.equal(row.worker, 'RivalWorker', 'the refused write must not touch the rival row');
  assert.ok(row.progress.includes('#ffffff'));
});

// A failure settle refused by the ownership guard parks as a lease
// loss instead of overwriting the new owner's claim with QUEUED.
test('a failure settle on a stolen row parks as a lease loss, never settles the row', async t => {
  const fake = createFakeDrive();
  fake.setRows([sheetRow('AD313', 'Strict Settle Guard', 'planned', { category: 'PENDING' })]);
  const claim = await driveClient.claimNextSheetRow(fake.drive, {
    spreadsheetId: fake.sheetId, workerName: 'LeaseWorker-1', jitterMs: 0, leaseMs: 60000
  });
  assert.equal(claim.claimed, true);

  const target = await driveClient.resolveChannelTarget(fake.drive, {
    rootFolderId: fake.rootId,
    channelFolderId: fake.chFolderId,
    videosFolderId: fake.videosFolderId,
    titlesSheetId: fake.sheetId
  });
  const job = driveQueue.buildOfflineDriveJob({
    target, row: claim.row, channelName: 'After Death',
    engine: 'vidzeo', durationMinutes: 1, rootFolderId: fake.rootId
  });
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sheet-claim-job-'));
  t.after(() => { fs.rmSync(workDir, { recursive: true, force: true }); });

  const outcome = await driveQueue.executeDriveJob({
    drive: fake.drive,
    target,
    row: claim.row,
    job,
    workDir,
    workerName: 'LeaseWorker-1',
    attempts: 1,
    leaseMs: 60000,
    executeOfflineRender: async () => {
      // The row is stolen, then the render fails for an unrelated
      // reason. The failure settle must not re-queue the rival's row.
      fake.setRow('AD313', sheetRow('AD313', 'Strict Settle Guard', 'PROCESSING', {
        category: 'IN_PROGRESS',
        ...liveClaim('RivalWorker', 'ffffff')
      }));
      throw new Error('render exploded');
    }
  });

  assert.ok(outcome.failed, 'the job must fail');
  assert.equal(outcome.failed.leaseLost, true, 'a refused settle must surface as a lease loss');
  const row = fake.readRow('AD313');
  assert.equal(row.worker, 'RivalWorker', 'the rival row must be untouched by the settle');
  assert.equal(row.status, 'PROCESSING', 'the row must not be re-queued by us');
  assert.ok(fs.existsSync(path.join(workDir, 'lease-lost.json')), 'the loss must be parked');
});

// The lease-lost error is distinctive and never retryable: the CMS
// failure path must fail it, not defer it for an automatic retry.
test('lease-lost and lease-held errors are never retryable execution errors', async () => {
  const jobRunner = require('../lib/jobRunner');
  assert.equal(jobRunner.isRetryableExecutionError(driveClient.leaseLostError('AD311', 'stolen')), false);
  assert.equal(jobRunner.isRetryableExecutionError(driveClient.leaseHeldError('AD311', 'RivalWorker')), false);
  assert.equal(jobRunner.isRetryableExecutionError(new Error('Google Drive upload timed out')), true);
});
