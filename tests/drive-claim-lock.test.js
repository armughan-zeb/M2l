'use strict';
// Drive claim locks + safe CSV (Dec 19, 2026).
const test = require('node:test');
const assert = require('node:assert/strict');
const driveClaimLock = require('../lib/driveClaimLock');
const driveClient = require('../lib/driveClient');

function fakeDrive({ nowStart = Date.parse('2026-12-19T12:00:00Z') } = {}) {
  let now = nowStart;
  let seq = 0;
  const files = new Map();
  return {
    files,
    advance(ms) { now += ms; },
    nowFn: () => now,
    async listFiles({ q }) {
      const m = q.match(/name contains '([^']+)'/);
      const prefix = m ? m[1] : '';
      return [...files.values()].filter(f => !f.trashed && f.name.startsWith(prefix));
    },
    async createTextFile({ parentId, name, content }) {
      seq += 1;
      const file = {
        id: `file-${seq}`, name, parents: [parentId], content,
        createdTime: new Date(now).toISOString(),
        modifiedTime: new Date(now).toISOString(), trashed: false
      };
      files.set(file.id, file);
      return file;
    },
    async deleteDriveFile(id) { files.delete(id); return {}; },
    async touchDriveFile(id) {
      const f = files.get(id);
      if (f) f.modifiedTime = new Date(now).toISOString();
      return f;
    }
  };
}

test('lock race: earliest lock wins, loser yields and deletes own lock', async () => {
  const drive = fakeDrive();
  const a = await driveClaimLock.acquireClaimLock(drive, {
    folderId: 'chan', taskId: 'TC1', worker: 'ag 1', nonce: 'aaa111', nowFn: drive.nowFn
  });
  assert.equal(a.acquired, true);
  drive.advance(1000);
  const b = await driveClaimLock.acquireClaimLock(drive, {
    folderId: 'chan', taskId: 'TC1', worker: 'ag 2', nonce: 'bbb222', nowFn: drive.nowFn
  });
  assert.equal(b.acquired, false);
  assert.equal(b.reason, 'held');
  const locks = await driveClaimLock.listLocks(drive, 'chan', 'TC1');
  assert.equal(locks.length, 1, 'loser lock deleted');
  assert.equal(locks[0].id, a.lock.fileId);
});

test('expired lock takeover: dead worker lock deleted, new claim wins', async () => {
  const drive = fakeDrive();
  const a = await driveClaimLock.acquireClaimLock(drive, {
    folderId: 'chan', taskId: 'TC2', worker: 'ag 1', nonce: 'aaa111',
    leaseMs: 45 * 60 * 1000, nowFn: drive.nowFn
  });
  assert.equal(a.acquired, true);
  drive.advance(46 * 60 * 1000); // past lease, no heartbeat
  const b = await driveClaimLock.acquireClaimLock(drive, {
    folderId: 'chan', taskId: 'TC2', worker: 'ag 2', nonce: 'bbb222',
    leaseMs: 45 * 60 * 1000, nowFn: drive.nowFn
  });
  assert.equal(b.acquired, true);
  const locks = await driveClaimLock.listLocks(drive, 'chan', 'TC2');
  assert.equal(locks.length, 1);
  assert.equal(locks[0].id, b.lock.fileId);
});

test('heartbeat touch keeps lock live past original lease', async () => {
  const drive = fakeDrive();
  const a = await driveClaimLock.acquireClaimLock(drive, {
    folderId: 'chan', taskId: 'TC3', worker: 'ag 1', nonce: 'aaa111',
    leaseMs: 45 * 60 * 1000, nowFn: drive.nowFn
  });
  drive.advance(40 * 60 * 1000);
  await driveClaimLock.touchClaimLock(drive, a.lock);
  drive.advance(40 * 60 * 1000); // 80min since claim, 40 since touch
  const b = await driveClaimLock.acquireClaimLock(drive, {
    folderId: 'chan', taskId: 'TC3', worker: 'ag 2', nonce: 'bbb222',
    leaseMs: 45 * 60 * 1000, nowFn: drive.nowFn
  });
  assert.equal(b.acquired, false);
  assert.equal(b.reason, 'held');
});

test('lock API failure degrades to unavailable, never throws', async () => {
  const drive = {
    async listFiles() { throw new Error('Drive 503'); },
    async createTextFile() { throw new Error('Drive 503'); },
    async deleteDriveFile() {}
  };
  const res = await driveClaimLock.acquireClaimLock(drive, {
    folderId: 'chan', taskId: 'TC4', worker: 'ag 1', nonce: 'aaa111'
  });
  assert.equal(res.acquired, false);
  assert.equal(res.reason, 'unavailable');
});

test('safe CSV: clobbered row write re-merges and retries', async () => {
  const headers = driveClient.TITLE_SHEET_HEADERS;
  const row = (status, progress) => ['TC9', 'Title Nine', status, 'ag 1', '2026-12-19T12:00:00.000Z',
    '2026-12-19T12:45:00.000Z', '1', '', '', '', '', '', 'IN_PROGRESS', 'SKIP_RUNNING', '', progress];
  let sheet = [headers, row('PROCESSING', '0% · #abc123')];
  let writes = 0;
  const drive = {
    async readSpreadsheetValues() { return { source: 'drive_csv', values: sheet.map(r => [...r]) }; },
    async writeSpreadsheetValues({ rows }) {
      writes += 1;
      sheet = rows.map(r => [...r]);
      if (writes === 1) {
        // Rival whole-sheet write lands right after ours, clobbering.
        sheet = [headers, row('PROCESSING', '0% · #abc123')];
      }
      return { source: 'drive_csv' };
    }
    // no updateSheetRowValues: CSV path
  };
  const res = await driveClient.updateSheetRowState(drive, {
    spreadsheetId: 'sheet1', taskId: 'TC9',
    expectOwner: { worker: 'ag 1', nonce: 'abc123', claimTime: '2026-12-19T12:00:00.000Z' },
    patch: { progress: '50% · Rendering · #abc123' }
  });
  assert.equal(res.ok, true);
  assert.equal(writes, 2, 'clobber detected, one retry');
  assert.match(sheet[1][15], /50% · Rendering/);
});
