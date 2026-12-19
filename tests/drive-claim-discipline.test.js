'use strict';
// Claim discipline (Dec 19, 2026 operator order): lock first, mark
// immediately, verify; new agents skip live-locked titles; scan
// timeouts retried with reason logging; fail closed on ambiguity.
const test = require('node:test');
const assert = require('node:assert/strict');
const driveClient = require('../lib/driveClient');
const driveQueue = require('../lib/driveQueue');

function sheetRow(taskId, title, status, extra = {}) {
  return [taskId, title, status, extra.worker || '', extra.claimTime || '',
    extra.leaseExpiry || '', extra.attempts || '', '', '', '', '', '',
    extra.category || '', extra.museAction || '', '', extra.progress || ''];
}

function claimFakeDrive(rows, { writeMode = 'apply', lockApiDown = false } = {}) {
  const events = [];
  const files = new Map();
  let sheet = [driveClient.TITLE_SHEET_HEADERS, ...rows];
  let seq = 0;
  const drive = {
    events, files,
    get sheet() { return sheet; },
    async listFiles({ q }) {
      if (lockApiDown) throw new Error('Drive 503 lock list');
      const m = q.match(/name contains '([^']+)'/);
      const prefix = m ? m[1] : '';
      return [...files.values()].filter(f => !f.trashed && f.name.startsWith(prefix));
    },
    async createTextFile({ parentId, name, content }) {
      events.push(`lock:${name}`);
      seq += 1;
      const now = new Date().toISOString();
      const file = { id: `lock-${seq}`, name, parents: [parentId], content, createdTime: now, modifiedTime: now, trashed: false };
      files.set(file.id, file);
      return file;
    },
    async deleteDriveFile(id) { events.push(`unlock:${id}`); files.delete(id); return {}; },
    async touchDriveFile(id) { return files.get(id); },
    async readSpreadsheetValues({ range } = {}) {
      const m = String(range || '').match(/^A(\d+):P\1$/);
      if (m) {
        const idx = Number(m[1]) - 1;
        return { source: 'drive_csv', values: sheet[idx] ? [[...sheet[idx]]] : [] };
      }
      return { source: 'drive_csv', values: sheet.map(r => [...r]) };
    },
    async writeSpreadsheetValues({ rows: next }) {
      events.push('sheet-write');
      if (writeMode === 'apply') sheet = next.map(r => [...r]);
      // writeMode 'clobber': a rival whole-sheet write restores QUEUED.
      return { source: 'drive_csv' };
    }
    // No updateSheetRowValues / reserveStatus: production CSV path.
  };
  return drive;
}

test('lock before mark: lock file created first, then PROCESSING mark verified', async () => {
  const drive = claimFakeDrive([sheetRow('VE100', 'Queued One', 'QUEUED', { category: 'PENDING' })]);
  const res = await driveClient.claimNextSheetRow(drive, {
    spreadsheetId: 'sheet1', workerName: 'ag 1', queuedOnly: true,
    lockFolderId: 'chan1', jitterMs: 0
  });
  assert.equal(res.claimed, true);
  assert.ok(res.claimLock?.fileId, 'claim carries its lock');
  const lockIdx = drive.events.findIndex(e => e.startsWith('lock:claim-VE100-'));
  const writeIdx = drive.events.indexOf('sheet-write');
  assert.ok(lockIdx !== -1 && writeIdx !== -1 && lockIdx < writeIdx,
    `lock must precede sheet mark, events: ${drive.events.join(',')}`);
  const row = drive.sheet[1];
  assert.equal(row[2], 'PROCESSING');
  assert.equal(row[3], 'ag 1');
  assert.ok(Date.parse(row[5]) > Date.now(), 'lease expiry saved');
  assert.match(row[15], new RegExp(`#${res.nonce}`));
});

test('mark verify failure releases lock and yields, never produces', async () => {
  const drive = claimFakeDrive(
    [sheetRow('VE100', 'Queued One', 'QUEUED', { category: 'PENDING' })],
    { writeMode: 'clobber' }
  );
  const res = await driveClient.claimNextSheetRow(drive, {
    spreadsheetId: 'sheet1', workerName: 'ag 1', queuedOnly: true,
    lockFolderId: 'chan1', jitterMs: 0
  });
  assert.equal(res.claimed, false);
  assert.equal(drive.files.size, 0, 'lock released after verify mismatch');
  assert.equal(drive.sheet[1][2], 'QUEUED', 'title left claimable for a clean retry');
});

test('lock API unavailable fails closed: no mark, no claim', async () => {
  const drive = claimFakeDrive(
    [sheetRow('VE100', 'Queued One', 'QUEUED', { category: 'PENDING' })],
    { lockApiDown: true }
  );
  const res = await driveClient.claimNextSheetRow(drive, {
    spreadsheetId: 'sheet1', workerName: 'ag 1', queuedOnly: true,
    lockFolderId: 'chan1', jitterMs: 0
  });
  assert.equal(res.claimed, false);
  assert.ok(!drive.events.includes('sheet-write'), 'unlocked title is never marked');
  assert.equal(drive.sheet[1][2], 'QUEUED');
});

// --- Scan-time lock awareness + retry ---

function scanFakeDrive({ rows, locks = [], lockListThrows = false, failReads = 0 }) {
  const deleted = [];
  let reads = 0;
  const drive = {
    deleted,
    async readSpreadsheetValues() {
      reads += 1;
      if (reads <= failReads) {
        throw Object.assign(new Error('Google Drive/Sheets request timed out after 60s'), { code: 'DRIVE_FETCH_TIMEOUT', status: 408 });
      }
      return { source: 'drive_csv', values: [driveClient.TITLE_SHEET_HEADERS, ...rows] };
    },
    async listFiles() {
      if (lockListThrows) throw new Error('Drive 503 lock list');
      return locks.filter(f => !deleted.includes(f.id));
    },
    async deleteDriveFile(id) { deleted.push(id); return {}; }
  };
  return drive;
}

const catalogOpts = {
  queuedOnly: true, workerName: 'ag 2', scanRetryDelayMs: 0,
  catalogUpdatedAt: new Date().toISOString(),
  channelDefaults: [{ driveFolderId: 'chan1', channelName: 'Chan One', titlesSheetId: 'sheet1' }]
};

const twoQueued = [
  sheetRow('VE100', 'First Queued', 'QUEUED', { category: 'PENDING' }),
  sheetRow('VE101', 'Second Queued', 'QUEUED', { category: 'PENDING' })
];

test('scan skips live-locked QUEUED title, picks next (new-agent awareness)', async () => {
  const now = new Date().toISOString();
  const drive = scanFakeDrive({
    rows: twoQueued,
    locks: [{ id: 'l1', name: 'claim-VE100-ag-1-abc123.lock', parents: ['chan1'], createdTime: now, modifiedTime: now, trashed: false }]
  });
  const picked = await driveQueue.selectNextRootChannelCandidate(drive, 'root', catalogOpts);
  assert.equal(picked?.pickedEntry.row.taskId, 'VE101');
});

test('expired lock does not block scan pick and is cleaned up', async () => {
  const old = new Date(Date.now() - 46 * 60 * 1000).toISOString();
  const drive = scanFakeDrive({
    rows: twoQueued,
    locks: [{ id: 'l1', name: 'claim-VE100-ag-1-abc123.lock', parents: ['chan1'], createdTime: old, modifiedTime: old, trashed: false }]
  });
  const picked = await driveQueue.selectNextRootChannelCandidate(drive, 'root', catalogOpts);
  assert.equal(picked?.pickedEntry.row.taskId, 'VE100');
  assert.deepEqual(drive.deleted, ['l1']);
});

test('scan lock list unreadable fails closed: picks nothing', async () => {
  const drive = scanFakeDrive({ rows: twoQueued, lockListThrows: true });
  const picked = await driveQueue.selectNextRootChannelCandidate(drive, 'root', catalogOpts);
  assert.equal(picked, null);
});

test('channel scan retries once after transient timeout and succeeds', async () => {
  const drive = scanFakeDrive({ rows: twoQueued, failReads: 1 });
  const reports = [];
  const picked = await driveQueue.selectNextRootChannelCandidate(drive, 'root', {
    ...catalogOpts, onChannelScanned: r => reports.push(r)
  });
  assert.equal(picked?.pickedEntry.row.taskId, 'VE100');
  assert.ok(reports.every(r => !r.error), `no failed channel after retry: ${JSON.stringify(reports)}`);
});

test('scan failure reason classification: timeout vs 403 vs other', () => {
  assert.equal(driveQueue.scanFailureReason(Object.assign(new Error('timed out after 60s'), { code: 'DRIVE_FETCH_TIMEOUT' })), 'timeout');
  assert.equal(driveQueue.scanFailureReason(Object.assign(new Error('Drive CSV export failed (403): nope'), { status: 403 })), '403');
  assert.equal(driveQueue.scanFailureReason(new Error('socket hang up')), 'other');
});
