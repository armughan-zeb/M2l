'use strict';

// Duplication audit top-3 (Dec 19, 2026):
// F1 Sheets connector transport (cell writes + conditional reserve,
//    CSV whole-sheet only as loud last resort)
// F2 lease watchdog (partition past expiry stops the job;
//    renewNow gate before upload/COMPLETED)
// F3 CMS lease establishment fails closed (row present but lease
//    unverifiable -> parked, never produce unguarded)

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dup-top3-work-'));
process.env.MUSE_WORK_DIR = workRoot;

const driveClient = require('../lib/driveClient');
const sheetsConnector = require('../lib/sheetsConnector');
const jobRunner = require('../lib/jobRunner');
const config = require('../lib/config');

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- F1: connector transport ----------

function fakeConnectorExec({ connected = true, reserveChanges = 1 } = {}) {
  const calls = [];
  const execImpl = async (file, args) => {
    calls.push({ file, args });
    const joined = args.join(' ');
    if (joined === 'sheets status') {
      return { stdout: JSON.stringify(connected ? { status: 'connected' } : { status: 'not_connected', reason: 'x' }), stderr: '' };
    }
    if (joined.startsWith('sheets spreadsheets values get')) {
      return { stdout: JSON.stringify({ values: [['Task ID', 'Title'], ['TC1', 'Ep']] }), stderr: '' };
    }
    if (joined.startsWith('sheets spreadsheets values update')) {
      return { stdout: JSON.stringify({ updatedCells: 16 }), stderr: '' };
    }
    if (joined.startsWith('sheets spreadsheets get')) {
      return { stdout: JSON.stringify({ sheets: [{ properties: { sheetId: 0, title: 'Sheet1' } }] }), stderr: '' };
    }
    if (joined.startsWith('sheets spreadsheets batchUpdate')) {
      const reply = reserveChanges ? { findReplace: { occurrencesChanged: reserveChanges } } : { findReplace: {} };
      return { stdout: JSON.stringify({ replies: [reply] }), stderr: '' };
    }
    throw new Error('unexpected CLI call: ' + joined);
  };
  return { execImpl, calls };
}

test('F1 connector: status cached, values get/update argv+JSON, reserve win/lose', async () => {
  const fake = fakeConnectorExec({ reserveChanges: 1 });
  const conn = sheetsConnector.createSheetsConnector({ execImpl: fake.execImpl });
  assert.equal(await conn.available(), true);
  assert.equal(await conn.available(), true);
  assert.equal(fake.calls.filter(c => c.args.join(' ') === 'sheets status').length, 1, 'status cached');

  const values = await conn.valuesGet('sheet1', 'A1:Z');
  assert.deepEqual(values[1], ['TC1', 'Ep']);
  const getCall = fake.calls.find(c => c.args.includes('get') && c.args.includes('values'));
  assert.ok(getCall.args.includes('--params'));
  assert.equal(JSON.parse(getCall.args[getCall.args.indexOf('--params') + 1]).spreadsheetId, 'sheet1');

  await conn.valuesUpdate('sheet1', 'A2:P2', [['TC1']]);
  const upd = fake.calls.find(c => c.args.join(' ').startsWith('sheets spreadsheets values update'));
  assert.equal(JSON.parse(upd.args[upd.args.indexOf('--params') + 1]).valueInputOption, 'RAW');
  assert.deepEqual(JSON.parse(upd.args[upd.args.indexOf('--json') + 1]).values, [['TC1']]);

  assert.equal(await conn.reserveStatus({ spreadsheetId: 'sheet1', rowNumber: 2, expected: 'QUEUED', token: 'CLAIMING-1-abc' }), true);
  const batch = fake.calls.find(c => c.args.join(' ').startsWith('sheets spreadsheets batchUpdate'));
  const body = JSON.parse(batch.args[batch.args.indexOf('--json') + 1]);
  assert.equal(body.requests[0].findReplace.matchEntireCell, true);
  assert.equal(body.requests[0].findReplace.range.startColumnIndex, 2);

  const lose = sheetsConnector.createSheetsConnector({ execImpl: fakeConnectorExec({ reserveChanges: 0 }).execImpl });
  assert.equal(await lose.reserveStatus({ spreadsheetId: 's', rowNumber: 2, expected: 'QUEUED', token: 'T' }), false);
});

test('F1 connector: not_connected degrades gracefully, error kinds mapped', async () => {
  const conn = sheetsConnector.createSheetsConnector({ execImpl: fakeConnectorExec({ connected: false }).execImpl });
  assert.equal(await conn.available(), false);
  assert.equal(sheetsConnector.classifyConnectorError(new Error('x'), '', 'insufficientFilePermissions'), 'permission');
  assert.equal(sheetsConnector.classifyConnectorError(new Error('x'), '', 'not_connected'), 'not_connected');
  assert.equal(sheetsConnector.transportMode({ VIDZEO_SHEETS_TRANSPORT: 'csv' }), 'csv');
  assert.equal(sheetsConnector.transportMode({}), 'auto');
});

test('F1 connector: approval stall opens write circuit breaker, no repeat cards', async () => {
  let writeCalls = 0;
  const execImpl = async (file, args) => {
    const joined = args.join(' ');
    if (joined === 'sheets status') return { stdout: JSON.stringify({ status: 'connected' }), stderr: '' };
    if (joined.startsWith('sheets spreadsheets values get')) {
      return { stdout: JSON.stringify({ values: [['TaskID']] }), stderr: '' };
    }
    if (joined.startsWith('sheets spreadsheets values update') || joined.startsWith('sheets spreadsheets batchUpdate')) {
      writeCalls += 1;
      const err = new Error('approval denied by user');
      err.stderr = 'approval denied by user';
      throw err;
    }
    throw new Error('unexpected CLI call: ' + joined);
  };
  const conn = sheetsConnector.createSheetsConnector({ execImpl });
  await assert.rejects(() => conn.valuesUpdate('s', 'A2:P2', [['x']]), /approval_denied/);
  assert.equal(writeCalls, 1);
  // Breaker open: further writes fail fast, CLI never re-invoked (no new card).
  await assert.rejects(() => conn.valuesUpdate('s', 'A2:P2', [['x']]), /APPROVAL_BLOCKED|approval-blocked/);
  await assert.rejects(
    () => conn.reserveStatus({ spreadsheetId: 's', rowNumber: 2, expected: 'QUEUED', token: 'T' }),
    /APPROVAL_BLOCKED|approval-blocked/);
  assert.equal(writeCalls, 1, 'no repeat connector write while breaker open');
  // Reads unaffected.
  assert.deepEqual(await conn.valuesGet('s', 'A1:Z'), [['TaskID']]);
});

test('F1 driveClient prefers connector for read/row-update/reserve; CSV only when forced', async () => {
  const fake = fakeConnectorExec({ reserveChanges: 1 });
  const conn = sheetsConnector.createSheetsConnector({ execImpl: fake.execImpl });
  const client = driveClient.createDriveClient({
    clientId: 'x', clientSecret: 'y', refreshToken: 'z',
    sheetsConnector: conn,
    fetchImpl: async () => { throw new Error('fetch must not be used for sheet cells when connector connected'); }
  });
  assert.equal(await client.sheetsTransportName(), 'connector');
  const read = await client.readSpreadsheetValues({ spreadsheetId: 'sheet1' });
  assert.equal(read.source, 'sheets_connector');
  const row = driveClient.parseSheetRows([driveClient.TITLE_SHEET_HEADERS,
    ['TC1', 'Ep', 'QUEUED', '', '', '', '', '', '', '', '', '', '', '', '', '']]).rows[0];
  const upd = await client.updateSheetRowValues({ spreadsheetId: 'sheet1', rowNumber: 2, row });
  assert.deepEqual(upd, { ok: true, source: 'sheets_connector' });
  assert.equal(await client.reserveStatus({ spreadsheetId: 'sheet1', rowNumber: 2, expected: 'QUEUED', token: 'CLAIMING-1-abc' }), true);

  const csvClient = driveClient.createDriveClient({
    clientId: 'x', clientSecret: 'y', refreshToken: 'z', sheetsTransport: 'csv', sheetsConnector: conn
  });
  assert.equal(await csvClient.sheetsTransportName(), 'csv');
  assert.deepEqual(await csvClient.updateSheetRowValues({ spreadsheetId: 's', rowNumber: 2, row }),
    { ok: false, reason: 'sheets_api_disabled' });
  assert.equal(await csvClient.reserveStatus({ spreadsheetId: 's', rowNumber: 2, expected: 'QUEUED', token: 'T' }), null);
});

// ---------- F2: lease watchdog ----------

function fakeLeaseDrive({ failRenewals = false } = {}) {
  const sheetId = 'sheet_watchdog_1';
  let values = [driveClient.TITLE_SHEET_HEADERS,
    ['TCW1', 'Watchdog Ep', 'PROCESSING', 'ag 1', new Date().toISOString(),
     new Date(Date.now() + 3000).toISOString(), '1', '', '', '', '', '', 'IN_PROGRESS', 'SKIP_RUNNING', '', '10% · #abc123']];
  return {
    sheetId,
    async readSpreadsheetValues({ range = 'A1:Z' } = {}) {
      if (failRenewals) throw new Error('network partition: fetch failed');
      const m = String(range).match(/^A(\d+):P\1$/);
      if (m) { const i = Number(m[1]) - 1; return { values: values[i] ? [values[i]] : [] }; }
      return { values: [...values] };
    },
    async updateSheetRowValues({ rowNumber, row }) {
      if (failRenewals) throw new Error('network partition: fetch failed');
      values[rowNumber - 1] = driveClient.serializeSheetRows([row]).slice(1)[0];
      return { ok: true, source: 'fake' };
    },
    async writeSpreadsheetValues({ rows }) { values = rows; return { source: 'fake' }; }
  };
}

test('F2 watchdog: partition crossing expiry-minus-margin stops job', async () => {
  const drive = fakeLeaseDrive({ failRenewals: true });
  let lost = null;
  const timer = driveClient.startLeaseRenewalTimer(drive, {
    spreadsheetId: drive.sheetId, taskId: 'TCW1', title: 'Watchdog Ep',
    worker: 'ag 1', nonce: 'abc123', claimTime: new Date().toISOString(),
    leaseMs: 3000, safetyMarginMs: 500, rowNumber: 2,
    initialLeaseExpiry: new Date(Date.now() + 3000).toISOString(),
    onLeaseLost: info => { lost = info; }
  });
  await sleep(3600);
  assert.ok(lost, 'watchdog must fire');
  assert.equal(lost.reason, 'renewal_deadline');
  timer.stop();
});

test('F2 renewNow: success extends, failure blocks (pre-upload gate)', async () => {
  const okDrive = fakeLeaseDrive();
  const t1 = driveClient.startLeaseRenewalTimer(okDrive, {
    spreadsheetId: okDrive.sheetId, taskId: 'TCW1', title: 'Watchdog Ep',
    worker: 'ag 1', nonce: 'abc123', claimTime: new Date().toISOString(),
    leaseMs: 60000, rowNumber: 2
  });
  const res = await t1.renewNow();
  assert.equal(res.ok, true);
  assert.ok(Date.parse(t1.leaseState().leaseExpiry) > Date.now() + 30000);
  t1.stop();

  const badDrive = fakeLeaseDrive({ failRenewals: true });
  const t2 = driveClient.startLeaseRenewalTimer(badDrive, {
    spreadsheetId: badDrive.sheetId, taskId: 'TCW1', title: 'Watchdog Ep',
    worker: 'ag 1', nonce: 'abc123', claimTime: new Date().toISOString(),
    leaseMs: 60000, rowNumber: 2
  });
  await assert.rejects(() => t2.renewNow(), /partition/);
  t2.stop();
});

// ---------- F3: CMS fail-closed ----------

function sheetRow(taskId, title, status, extra = {}) {
  return [taskId, title, status, extra.worker || '', extra.claimTime || '',
    extra.leaseExpiry || '', '', '', '', '', '', '', extra.category || '', '', '', extra.progress || ''];
}
function fakeSheetDrive({ stampLands = true, readFails = false } = {}) {
  let values = [driveClient.TITLE_SHEET_HEADERS];
  return {
    sheetId: 'sheet_failclosed_1',
    setRows(rows) { values = [driveClient.TITLE_SHEET_HEADERS, ...rows]; },
    drive: {
      async readSpreadsheetValues({ range = 'A1:Z' } = {}) {
        if (readFails) throw new Error('sheet read boom');
        const m = String(range).match(/^A(\d+):P\1$/);
        if (m) { const i = Number(m[1]) - 1; return { values: values[i] ? [values[i]] : [] }; }
        return { values: [...values] };
      },
      async updateSheetRowValues({ rowNumber, row }) {
        if (stampLands) values[rowNumber - 1] = driveClient.serializeSheetRows([row]).slice(1)[0];
        return { ok: true, source: 'fake' };
      },
      async writeSpreadsheetValues({ rows }) { values = rows; return { source: 'fake' }; }
    }
  };
}
function cmsJob(taskId, sheetId) {
  return { jobId: 'r_fc_' + taskId.toLowerCase(), taskId, title: 'Fail Closed Ep',
    deliveryDestination: 'google_drive', drive: { titlesSheetId: sheetId, taskId } };
}

test('F3 stamp handshake failure parks (fail closed)', async () => {
  const fake = fakeSheetDrive({ stampLands: false });
  fake.setRows([sheetRow('TCF1', 'Fail Closed Ep', 'QUEUED', { category: 'PENDING' })]);
  const res = await jobRunner.establishDriveLeaseForJob({
    client: {}, job: cmsJob('TCF1', fake.sheetId), driveOverride: fake.drive, leaseMs: 60000
  });
  assert.equal(res.parked, true);
  assert.equal(res.reason, 'stamp_handshake_failed');
});

test('F3 sheet read failure parks; missing row proceeds logged (null)', async () => {
  const bad = fakeSheetDrive({ readFails: true });
  bad.setRows([sheetRow('TCF2', 'Fail Closed Ep', 'QUEUED')]);
  const parked = await jobRunner.establishDriveLeaseForJob({
    client: {}, job: cmsJob('TCF2', bad.sheetId), driveOverride: bad.drive, leaseMs: 60000
  });
  assert.equal(parked.parked, true);
  assert.equal(parked.reason, 'sheet_read_failed');

  const missing = fakeSheetDrive();
  missing.setRows([sheetRow('OTHER', 'Other Ep', 'QUEUED')]);
  const res = await jobRunner.establishDriveLeaseForJob({
    client: {}, job: cmsJob('TCF3', missing.sheetId), driveOverride: missing.drive, leaseMs: 60000
  });
  assert.equal(res, null, 'genuinely no row: documented proceed path');
});

test('F3 successful stamp still establishes lease + timer', async () => {
  const fake = fakeSheetDrive();
  fake.setRows([sheetRow('TCF4', 'Fail Closed Ep', 'QUEUED', { category: 'PENDING' })]);
  const res = await jobRunner.establishDriveLeaseForJob({
    client: {}, job: cmsJob('TCF4', fake.sheetId), driveOverride: fake.drive, leaseMs: 60000
  });
  assert.ok(res.timer);
  assert.equal(typeof res.timer.renewNow, 'function');
  res.timer.stop();
  void config;
});

test('clean data: duplicate/blank taskId, bad status/lease quarantined', () => {
  const mk = (taskId, status, extra = {}) => {
    const row = { taskId, title: 'Ep ' + taskId, status, attempts: '0', category: 'PENDING', ...extra };
    return { row, classification: driveClient.classifySheetRow(row) };
  };
  const classified = [
    mk('TCDUP', 'QUEUED'), mk('TCDUP', 'QUEUED'),
    mk('', 'QUEUED'),
    mk('TCBAD', 'WAT'),
    mk('TCLEASE', 'PROCESSING', { leaseExpiry: 'not-a-date', category: 'IN_PROGRESS' }),
    mk('TCOK', 'QUEUED')
  ];
  const ordered = driveClient.orderedSheetCandidates(classified, { queuedOnly: true, retryUncompleted: true });
  assert.deepEqual(ordered.map(e => e.row.taskId), ['TCOK']);
});
