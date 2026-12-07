'use strict';

/**
 * Drive delivery receipt recovery (Dec 5, 2026 — DRIVE RECEIPT FIX).
 *
 * VC006 + VC008 proved the failure: the bytes landed in Drive but no
 * receipt was recorded. These tests drive lib/driveReceipt.js with a
 * fake Drive client and temp work dirs.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { verifyDriveDelivery, recordDriveReceipt, recoverDriveReceipt } = require('../lib/driveReceipt');

const FOLDER = 'videos-folder-id';
const FILE = {
  id: '1h4Y7lXZSEC45Wqypp2ae2YA_UDopSi97',
  name: 'The Hidden Cost of Every Military Vehicle - VC006.mp4',
  parents: [FOLDER],
  trashed: false,
  size: '143404246',
  webViewLink: 'https://drive.google.com/file/d/1h4Y7lXZSEC45Wqypp2ae2YA_UDopSi97/view',
  sha256Checksum: 'abc123def456',
  modifiedTime: '2026-12-05T00:18:44.087Z'
};

function fakeDrive(files) {
  return {
    calls: [],
    async findByQuery({ parentId, name }) {
      this.calls.push({ parentId, name });
      return (files || []).filter((f) => f.name === name && f.parents.includes(parentId));
    }
  };
}

function makeWorkDir(t, progress = { stage: 'Drive', progress: 99, detail: '99% · Uploading (100%)', updatedAt: '2026-12-05T00:18:44.032Z' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-receipt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'progress.json'), JSON.stringify(progress), 'utf8');
  return dir;
}

test('verifyDriveDelivery finds the file by name, folder and exact size', async () => {
  const drive = fakeDrive([FILE]);
  const found = await verifyDriveDelivery(drive, {
    parentId: FOLDER, name: FILE.name, expectedBytes: 143404246
  });
  assert.ok(found, 'must find the delivered file');
  assert.equal(found.id, FILE.id);
  assert.equal(found.size, 143404246);
  assert.equal(found.webViewLink, FILE.webViewLink);
  assert.deepEqual(drive.calls, [{ parentId: FOLDER, name: FILE.name }]);
});

test('verifyDriveDelivery rejects a size mismatch, wrong folder, trashed file and sha mismatch', async () => {
  const wrongSize = await verifyDriveDelivery(fakeDrive([FILE]), {
    parentId: FOLDER, name: FILE.name, expectedBytes: 143404247
  });
  assert.equal(wrongSize, null, 'one byte off is not the delivery');
  const wrongFolder = await verifyDriveDelivery(fakeDrive([FILE]), {
    parentId: 'other-folder', name: FILE.name, expectedBytes: 143404246
  });
  assert.equal(wrongFolder, null, 'same name in another folder is not the delivery');
  const trashed = await verifyDriveDelivery(fakeDrive([{ ...FILE, trashed: true }]), {
    parentId: FOLDER, name: FILE.name, expectedBytes: 143404246
  });
  assert.equal(trashed, null, 'a trashed file is not the delivery');
  const shaMismatch = await verifyDriveDelivery(fakeDrive([FILE]), {
    parentId: FOLDER, name: FILE.name, expectedBytes: 143404246, expectedSha256: 'different'
  });
  assert.equal(shaMismatch, null, 'a different sha is not the delivery');
  const shaMatch = await verifyDriveDelivery(fakeDrive([FILE]), {
    parentId: FOLDER, name: FILE.name, expectedBytes: 143404246, expectedSha256: 'ABC123DEF456'
  });
  assert.ok(shaMatch, 'sha comparison is case-insensitive');
  const noShaReported = await verifyDriveDelivery(fakeDrive([{ ...FILE, sha256Checksum: '' }]), {
    parentId: FOLDER, name: FILE.name, expectedBytes: 143404246, expectedSha256: 'abc123def456'
  });
  assert.ok(noShaReported, 'size alone verifies when Drive reports no sha');
});

test('recordDriveReceipt writes drive-delivered.json and flips progress to 100', async (t) => {
  const dir = makeWorkDir(t);
  const receiptPath = recordDriveReceipt({
    workDir: dir,
    jobId: 'drv_vc006_5',
    attempt: 1,
    delivery: { ok: true, fileId: FILE.id, fileName: FILE.name, videoUrl: FILE.webViewLink, bytes: 143404246 }
  });
  assert.equal(receiptPath, path.join(dir, 'drive-delivered.json'));
  const saved = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  assert.equal(saved.jobId, 'drv_vc006_5');
  assert.equal(saved.payload.driveDelivery.fileId, FILE.id, 'the replay shape needs payload.driveDelivery');
  const progress = JSON.parse(fs.readFileSync(path.join(dir, 'progress.json'), 'utf8'));
  assert.equal(progress.progress, 100);
  assert.equal(progress.stage, 'Drive');
  assert.match(progress.detail, /Saved in Drive Videos/);
});

test('recoverDriveReceipt records the receipt and marks the sheet COMPLETED', async (t) => {
  const dir = makeWorkDir(t);
  const sheetCalls = [];
  const res = await recoverDriveReceipt(fakeDrive([FILE]), {
    videosFolderId: FOLDER,
    fileName: FILE.name,
    expectedBytes: 143404246,
    workDir: dir,
    jobId: 'drv_vc006_5',
    taskId: 'VC006',
    spreadsheetId: 'sheet-id',
    sheetTitle: 'The Hidden Cost of Every Military Vehicle',
    updateSheetRowState: async (drive, args) => { sheetCalls.push(args); return { ok: true }; }
  });
  assert.equal(res.recovered, true);
  assert.equal(res.delivery.fileId, FILE.id);
  assert.equal(res.sheetUpdated, true);
  assert.equal(sheetCalls.length, 1);
  assert.equal(sheetCalls[0].spreadsheetId, 'sheet-id');
  assert.equal(sheetCalls[0].taskId, 'VC006');
  assert.equal(sheetCalls[0].patch.status, 'COMPLETED');
  assert.equal(sheetCalls[0].patch.videoLink, FILE.webViewLink);
  assert.ok(fs.existsSync(path.join(dir, 'drive-delivered.json')), 'receipt file must exist for the CMS replay');
});

test('recoverDriveReceipt still records the receipt when the sheet update throws', async (t) => {
  const dir = makeWorkDir(t);
  const res = await recoverDriveReceipt(fakeDrive([FILE]), {
    videosFolderId: FOLDER,
    fileName: FILE.name,
    expectedBytes: 143404246,
    workDir: dir,
    jobId: 'drv_vc006_5',
    taskId: 'VC006',
    spreadsheetId: 'sheet-id',
    updateSheetRowState: async () => { throw new Error('Sheets API 500'); }
  });
  assert.equal(res.recovered, true, 'a sheet failure must never block the receipt');
  assert.equal(res.sheetUpdated, false);
  assert.ok(fs.existsSync(path.join(dir, 'drive-delivered.json')));
});

test('recoverDriveReceipt reports not-in-drive when the file is absent', async (t) => {
  const dir = makeWorkDir(t);
  const res = await recoverDriveReceipt(fakeDrive([]), {
    videosFolderId: FOLDER,
    fileName: FILE.name,
    expectedBytes: 143404246,
    workDir: dir,
    jobId: 'drv_vc006_5',
    taskId: 'VC006'
  });
  assert.deepEqual(res, { recovered: false, reason: 'not-in-drive' });
  assert.ok(!fs.existsSync(path.join(dir, 'drive-delivered.json')), 'no receipt without a verified file');
});
