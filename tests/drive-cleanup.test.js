'use strict';

// Published-video Drive cleanup (Dec 9, 2026 — Armughan order):
// videos already published to YouTube can be deleted from Drive to
// free space; the local master is never touched and a published video
// without a local master is never deleted.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SUITE_WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-drive-cleanup-'));
process.env.MUSE_WORK_DIR = SUITE_WORK_DIR;
test.after(() => {
  try { fs.rmSync(SUITE_WORK_DIR, { recursive: true, force: true }); } catch {}
});

const driveClient = require('../lib/driveClient');
const driveCleanup = require('../lib/driveCleanup');
const driveQueue = require('../lib/driveQueue');

function classifiedRow(row, category) {
  return { row, classification: { category, pickable: false, needsRepair: false } };
}

test('planPublishedCleanup: only published rows with a Drive file AND a local master are candidates', () => {
  const rows = [
    classifiedRow({ taskId: 'PUB1', title: 'Published One', youtubeUrl: 'https://youtube.com/watch?v=aaa' }, 'PUBLISHED'),
    classifiedRow({ taskId: 'PUB2', title: 'Published Two', youtubeUrl: 'https://youtube.com/watch?v=bbb' }, 'PUBLISHED'),
    classifiedRow({ taskId: 'PUB3', title: 'Published No Drive File', youtubeUrl: 'https://youtube.com/watch?v=ccc' }, 'PUBLISHED'),
    classifiedRow({ taskId: 'QUE1', title: 'Still Queued', youtubeUrl: '' }, 'PENDING'),
    classifiedRow({ taskId: 'COM1', title: 'Completed Not Published', youtubeUrl: '' }, 'COMPLETED')
  ];
  const mp4ByTaskId = new Map([
    ['PUB1', { id: 'drv_pub1', name: 'Published One - PUB1.mp4', size: '100', modifiedTime: '2026-11-01T00:00:00Z' }],
    ['PUB2', { id: 'drv_pub2', name: 'Published Two - PUB2.mp4', size: '200', modifiedTime: '2026-10-01T00:00:00Z' }],
    ['QUE1', { id: 'drv_que1', name: 'Still Queued - QUE1.mp4', size: '50', modifiedTime: '2026-09-01T00:00:00Z' }],
    ['COM1', { id: 'drv_com1', name: 'Completed Not Published - COM1.mp4', size: '60', modifiedTime: '2026-09-01T00:00:00Z' }]
  ]);
  // PUB2 has NO local master — the Drive copy must stay.
  const localMasters = new Map([
    ['PUB1', { jobId: 'drv_pub1_1', dir: '/work/drv_pub1_1', masterBytes: 100 }],
    ['QUE1', { jobId: 'drv_que1_1', dir: '/work/drv_que1_1', masterBytes: 50 }],
    ['COM1', { jobId: 'drv_com1_1', dir: '/work/drv_com1_1', masterBytes: 60 }]
  ]);
  const planned = driveCleanup.planPublishedCleanup({ classifiedRows: rows, mp4ByTaskId, localMasters });
  assert.deepEqual(planned.map(c => c.taskId), ['PUB1']);
  assert.equal(planned[0].driveFileId, 'drv_pub1');
  assert.equal(planned[0].localJobId, 'drv_pub1_1');
});

test('planPublishedCleanup: oldest published first', () => {
  const rows = [
    classifiedRow({ taskId: 'NEW', title: 'New Published', youtubeUrl: 'https://youtube.com/watch?v=new' }, 'PUBLISHED'),
    classifiedRow({ taskId: 'OLD', title: 'Old Published', youtubeUrl: 'https://youtube.com/watch?v=old' }, 'PUBLISHED')
  ];
  const mp4ByTaskId = new Map([
    ['NEW', { id: 'd_new', name: 'New Published - NEW.mp4', size: '10', modifiedTime: '2026-12-01T00:00:00Z' }],
    ['OLD', { id: 'd_old', name: 'Old Published - OLD.mp4', size: '10', modifiedTime: '2026-11-01T00:00:00Z' }]
  ]);
  const localMasters = new Map([
    ['NEW', { jobId: 'j_new', dir: '/w/j_new', masterBytes: 10 }],
    ['OLD', { jobId: 'j_old', dir: '/w/j_old', masterBytes: 10 }]
  ]);
  const planned = driveCleanup.planPublishedCleanup({ classifiedRows: rows, mp4ByTaskId, localMasters });
  assert.deepEqual(planned.map(c => c.taskId), ['OLD', 'NEW']);
});

test('findLocalMasters: only dirs with a master and an identity count', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-cleanup-masters-'));
  try {
    const withMaster = path.join(root, 'drv_pub1_1');
    fs.mkdirSync(withMaster, { recursive: true });
    fs.writeFileSync(path.join(withMaster, 'drive-job.json'), JSON.stringify({ taskId: 'pub1', title: 'Published One' }));
    fs.writeFileSync(path.join(withMaster, 'video.mp4'), Buffer.alloc(123));
    const noIdentity = path.join(root, 'drv_noid_1');
    fs.mkdirSync(noIdentity, { recursive: true });
    fs.writeFileSync(path.join(noIdentity, 'video.mp4'), Buffer.alloc(456));
    const noMaster = path.join(root, 'drv_nomaster_1');
    fs.mkdirSync(noMaster, { recursive: true });
    fs.writeFileSync(path.join(noMaster, 'drive-job.json'), JSON.stringify({ taskId: 'nomaster', title: 'No Master' }));
    const jobJsonFallback = path.join(root, 'drv_pub2_1');
    fs.mkdirSync(jobJsonFallback, { recursive: true });
    fs.writeFileSync(path.join(jobJsonFallback, 'job.json'), JSON.stringify({ taskId: 'PUB2', title: 'Published Two' }));
    fs.writeFileSync(path.join(jobJsonFallback, 'video.mp4'), Buffer.alloc(789));
    const found = driveCleanup.findLocalMasters(root);
    assert.deepEqual([...found.keys()].sort(), ['PUB1', 'PUB2']);
    assert.equal(found.get('PUB1').masterBytes, 123);
    assert.equal(found.get('PUB2').masterBytes, 789);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('executePublishedCleanup: deletes until the target free space, then empties trash once', async () => {
  const deleted = [];
  let trashEmptied = 0;
  let freeBytes = 100;
  const fakeDrive = {
    async deleteFile(id) { deleted.push(id); },
    async emptyTrash() { trashEmptied += 1; },
    async getDriveQuota() { return { limitBytes: 1000, usageBytes: 1000 - freeBytes, freeBytes }; }
  };
  const candidates = [
    { taskId: 'A', title: 'A', youtubeUrl: 'https://youtube.com/watch?v=a', driveFileId: 'f_a', driveFileName: 'A - A.mp4', sizeBytes: 400, modifiedTime: '', localJobId: 'j_a', localMasterBytes: 400 },
    { taskId: 'B', title: 'B', youtubeUrl: 'https://youtube.com/watch?v=b', driveFileId: 'f_b', driveFileName: 'B - B.mp4', sizeBytes: 400, modifiedTime: '', localJobId: 'j_b', localMasterBytes: 400 },
    { taskId: 'C', title: 'C', youtubeUrl: 'https://youtube.com/watch?v=c', driveFileId: 'f_c', driveFileName: 'C - C.mp4', sizeBytes: 400, modifiedTime: '', localJobId: 'j_c', localMasterBytes: 400 }
  ];
  // Target 800: free 100 + 400 (A) = 500, + 400 (B) = 900 >= 800, so C stays.
  const report = await driveCleanup.executePublishedCleanup({
    drive: fakeDrive, candidates, freeBytes: 100, targetFreeBytes: 800, maxFiles: 10, dryRun: false,
    logger: { info() {}, warn() {} }
  });
  assert.deepEqual(deleted, ['f_a', 'f_b']);
  assert.equal(trashEmptied, 1);
  assert.equal(report.bytesFreed, 800);
  assert.deepEqual(report.deleted.map(d => d.taskId), ['A', 'B']);
});

test('executePublishedCleanup: dry run deletes nothing, maxFiles caps the pass, a failed delete is skipped', async () => {
  const deleted = [];
  const fakeDrive = {
    async deleteFile(id) {
      if (id === 'f_bad') throw new Error('Drive 500');
      deleted.push(id);
    },
    async emptyTrash() {},
    async getDriveQuota() { return { limitBytes: 1000, usageBytes: 900, freeBytes: 100 }; }
  };
  const candidates = [
    { taskId: 'BAD', title: 'Bad', youtubeUrl: '', driveFileId: 'f_bad', driveFileName: 'Bad - BAD.mp4', sizeBytes: 100, modifiedTime: '', localJobId: 'j_bad', localMasterBytes: 100 },
    { taskId: 'OK', title: 'Ok', youtubeUrl: '', driveFileId: 'f_ok', driveFileName: 'Ok - OK.mp4', sizeBytes: 100, modifiedTime: '', localJobId: 'j_ok', localMasterBytes: 100 },
    { taskId: 'EXTRA', title: 'Extra', youtubeUrl: '', driveFileId: 'f_extra', driveFileName: 'Extra - EXTRA.mp4', sizeBytes: 100, modifiedTime: '', localJobId: 'j_extra', localMasterBytes: 100 }
  ];
  const dry = await driveCleanup.executePublishedCleanup({
    drive: fakeDrive, candidates, freeBytes: 0, targetFreeBytes: 100000, maxFiles: 10, dryRun: true,
    logger: { info() {}, warn() {} }
  });
  assert.deepEqual(deleted, []);
  assert.equal(dry.deleted.length, 3);
  assert.equal(dry.dryRun, true);

  const capped = await driveCleanup.executePublishedCleanup({
    drive: fakeDrive, candidates, freeBytes: 0, targetFreeBytes: 100000, maxFiles: 2, dryRun: false,
    logger: { info() {}, warn() {} }
  });
  // f_bad fails (skipped), f_ok deleted, cap of 2 attempts reached — EXTRA untouched.
  assert.deepEqual(deleted, ['f_ok']);
  assert.deepEqual(capped.deleted.map(d => d.taskId), ['OK']);
  assert.equal(capped.skipped.length, 1);
  assert.equal(capped.skipped[0].taskId, 'BAD');
});

test('executePublishedCleanup: a drive client without delete is a no-op, not a crash', async () => {
  const report = await driveCleanup.executePublishedCleanup({
    drive: {}, candidates: [{ taskId: 'A', driveFileId: 'f_a', sizeBytes: 10 }], freeBytes: 0,
    logger: { info() {}, warn() {} }
  });
  assert.equal(report.ran, false);
  assert.equal(report.reason, 'drive-client-no-delete');
});

// --- pass level: runPublishedCleanupPass against a fake Drive ----------

function createMockDriveForCleanup({ freeBytes }) {
  const rootId = 'root_channels_12345';
  const chFolderId = 'ch_nostalgic_brit_1';
  const videosFolderId = 'vid_nostalgic_brit_1';
  const sheetId = 'sheet_nostalgic_brit_1';
  const pubFileId = 'drv_published_nb001';

  const files = new Map([
    [rootId, { id: rootId, name: 'Channels', mimeType: driveClient.FOLDER_MIME, parents: [], webViewLink: `https://drive.google.com/drive/folders/${rootId}` }],
    [chFolderId, { id: chFolderId, name: 'Nostalgic Brit', mimeType: driveClient.FOLDER_MIME, parents: [rootId], webViewLink: `https://drive.google.com/drive/folders/${chFolderId}` }],
    [videosFolderId, { id: videosFolderId, name: 'Videos', mimeType: driveClient.FOLDER_MIME, parents: [chFolderId], webViewLink: `https://drive.google.com/drive/folders/${videosFolderId}` }],
    [sheetId, { id: sheetId, name: 'Titles & Production Queue', mimeType: driveClient.SPREADSHEET_MIME, parents: [chFolderId], webViewLink: `https://docs.google.com/spreadsheets/d/${sheetId}/edit` }],
    [pubFileId, { id: pubFileId, name: 'Published One - NB001.mp4', mimeType: 'video/mp4', parents: [videosFolderId], size: '500', modifiedTime: '2026-11-20T00:00:00Z', webViewLink: `https://drive.google.com/file/d/${pubFileId}/view`, appProperties: { vidzeoTaskId: 'NB001' } }]
  ]);

  const headers = ['Task ID', 'Title', 'Status', 'Assigned Worker', 'Claim Time', 'Lease Expiry', 'Attempts', 'Video Link', 'Error', 'Completed At', 'Scheduled Date', 'Description', 'Category', 'Muse Action', 'YouTube URL', 'Worker Progress'];
  const sheetValues = [
    headers,
    ['NB001', 'Published One', 'COMPLETED', 'ag 1', '', '', '1', `https://drive.google.com/file/d/${pubFileId}/view`, '', '2026-11-20', '', '', 'PUBLISHED', 'SKIP_PUBLISHED', 'https://www.youtube.com/watch?v=published1', 'Saved in Drive'],
    ['NB002', 'Queued Next', 'QUEUED', '', '', '', '0', '', '', '', '', '', '', '', '', '']
  ];

  const deleted = [];
  let trashEmptied = 0;
  let free = freeBytes;
  const mockDrive = {
    deleted,
    get trashEmptied() { return trashEmptied; },
    async verifyToken() { return { user: { emailAddress: 'muse-vm@example.com' } }; },
    async getDriveQuota() { return { limitBytes: 1000000, usageBytes: 1000000 - free, freeBytes: free }; },
    async getFile(id) {
      const f = files.get(id);
      if (!f) throw new Error('Drive file not found: ' + id);
      return f;
    },
    async listFiles({ q = '' } = {}) {
      const pMatch = q.match(/'([^']+)' in parents/);
      const nameMatch = q.match(/name = '([^']+)'/);
      const mimeMatch = q.match(/mimeType = '([^']+)'/);
      return [...files.values()].filter(f =>
        !f.trashed &&
        (!pMatch || (f.parents || []).includes(pMatch[1])) &&
        (!nameMatch || f.name === nameMatch[1]) &&
        (!mimeMatch || f.mimeType === mimeMatch[1])
      );
    },
    async findByQuery({ parentId = '', name = '', mimeType = '' } = {}) {
      return [...files.values()].filter(f =>
        !f.trashed &&
        (!parentId || (f.parents || []).includes(parentId)) &&
        (!name || f.name === name) &&
        (!mimeType || f.mimeType === mimeType)
      );
    },
    async readSpreadsheetValues({ spreadsheetId }) {
      return { source: 'drive_csv', sheetsApiDisabled: true, values: sheetValues };
    },
    async writeSpreadsheetValues() { throw new Error('cleanup pass must not write sheets'); },
    async deleteFile(id) {
      const f = files.get(id);
      if (!f) throw new Error('Drive file not found: ' + id);
      f.trashed = true;
      free += Number(f.size) || 0;
      deleted.push(id);
      return {};
    },
    async emptyTrash() {
      trashEmptied += 1;
      for (const f of files.values()) {
        if (f.trashed) files.delete(f.id);
      }
      return {};
    }
  };
  return { mockDrive, rootId, pubFileId };
}

test('runPublishedCleanupPass: deletes the published Drive file and empties trash when space is low', async () => {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-cleanup-pass-'));
  try {
    const dir = path.join(workRoot, 'drv_nb001_2');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'drive-job.json'), JSON.stringify({ taskId: 'NB001', title: 'Published One' }));
    fs.writeFileSync(path.join(dir, 'video.mp4'), Buffer.alloc(500));
    const { mockDrive, rootId, pubFileId } = createMockDriveForCleanup({ freeBytes: 100 });
    const report = await driveQueue.runPublishedCleanupPass(mockDrive, rootId, { workRoot });
    assert.equal(report.ran, true);
    assert.deepEqual(report.deleted.map(d => d.taskId), ['NB001']);
    assert.deepEqual(mockDrive.deleted, [pubFileId]);
    assert.equal(mockDrive.trashEmptied, 1);
    assert.equal(report.bytesFreed, 500);
    assert.equal(report.freeBytesAfter, 600);
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
});

test('runPublishedCleanupPass: skips when space is fine, and when the local master is missing', async () => {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-cleanup-pass2-'));
  try {
    // Space fine: no deletion even though a published file exists.
    const { mockDrive, rootId } = createMockDriveForCleanup({ freeBytes: 5 * 1024 * 1024 * 1024 });
    const dir = path.join(workRoot, 'drv_nb001_2');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'drive-job.json'), JSON.stringify({ taskId: 'NB001', title: 'Published One' }));
    fs.writeFileSync(path.join(dir, 'video.mp4'), Buffer.alloc(500));
    const ok = await driveQueue.runPublishedCleanupPass(mockDrive, rootId, { workRoot });
    assert.equal(ok.ran, false);
    assert.equal(ok.reason, 'space-ok');
    assert.deepEqual(mockDrive.deleted, []);

    // Space low but NO local master: nothing is deleted.
    const low = createMockDriveForCleanup({ freeBytes: 100 });
    const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-cleanup-pass3-'));
    try {
      const report = await driveQueue.runPublishedCleanupPass(low.mockDrive, low.rootId, { workRoot: emptyRoot });
      assert.equal(report.ran, true);
      assert.equal(report.reason, 'no-candidates');
      assert.deepEqual(low.mockDrive.deleted, []);
    } finally {
      fs.rmSync(emptyRoot, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
});
