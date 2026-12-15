'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-pool-unstuck-'));
process.env.MUSE_WORK_DIR = workRoot;

const config = require('../lib/config');
const driveClient = require('../lib/driveClient');
const driveQueue = require('../lib/driveQueue');

function fakeMp4(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const header = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  fs.writeFileSync(filePath, Buffer.concat([header, Buffer.alloc(1024 * 1024 + 64, 0x01)]));
}

function makePoolMockDrive() {
  const rootId = 'root_pool_01';
  const folders = [
    { id: 'fld_ch_a', name: 'Crown Royal', parents: [rootId], mimeType: driveClient.FOLDER_MIME },
    { id: 'fld_ch_b', name: 'Vidnets Studios', parents: [rootId], mimeType: driveClient.FOLDER_MIME }
  ];
  const childrenByParent = {
    [rootId]: folders,
    fld_ch_a: [
      { id: 'fld_a_vid', name: driveClient.VIDEOS_FOLDER_NAME, parents: ['fld_ch_a'], mimeType: driveClient.FOLDER_MIME },
      { id: 'sht_a_long', name: driveClient.TITLES_SHEET_NAME, parents: ['fld_ch_a'], mimeType: driveClient.SPREADSHEET_MIME }
    ],
    fld_ch_b: [
      { id: 'fld_b_vid', name: driveClient.VIDEOS_FOLDER_NAME, parents: ['fld_ch_b'], mimeType: driveClient.FOLDER_MIME },
      { id: 'fld_b_shorts', name: driveClient.SHORTS_VIDEOS_FOLDER_NAME, parents: ['fld_ch_b'], mimeType: driveClient.FOLDER_MIME },
      { id: 'sht_b_shorts', name: driveClient.SHORTS_TITLES_SHEET_NAME, parents: ['fld_ch_b'], mimeType: driveClient.SPREADSHEET_MIME }
    ]
  };
  const filesMeta = new Map([
    [rootId, { id: rootId, name: 'Channels', mimeType: driveClient.FOLDER_MIME }],
    ...folders.map(f => [f.id, f]),
    ...childrenByParent.fld_ch_a.map(f => [f.id, f]),
    ...childrenByParent.fld_ch_b.map(f => [f.id, f])
  ]);
  const videosByFolder = new Map([['fld_a_vid', []], ['fld_b_vid', []], ['fld_b_shorts', []]]);
  const sheetValues = new Map([
    ['sht_a_long', [
      driveClient.TITLE_SHEET_HEADERS,
      ['CR101', 'Broken Job Title', 'QUEUED', '', '', '', '0', '', '', '', '', '', 'PENDING', 'PICK_NEXT', '', ''],
      ['CR102', 'Healthy Long Video', 'QUEUED', '', '', '', '0', '', '', '', '', '', 'PENDING', 'PICK_NEXT', '', '']
    ]],
    ['sht_b_shorts', [
      driveClient.TITLE_SHEET_HEADERS,
      ['VS101', 'Healthy Short Video', 'QUEUED', '', '', '', '0', '', '', '', '', '', 'PENDING', 'PICK_NEXT', '', '']
    ]]
  ]);

  let uploadedSeq = 0;
  const mockDrive = {
    async getFile(id) { return filesMeta.get(id) || null; },
    async findByQuery({ parentId, name, mimeType }) {
      const list = childrenByParent[parentId] || [];
      return list.filter(f => (!name || f.name === name) && (!mimeType || f.mimeType === mimeType));
    },
    async listFiles({ q }) {
      const m = String(q || '').match(/'([^']+)' in parents/);
      const pid = m ? m[1] : '';
      if (pid === rootId) return folders;
      return videosByFolder.get(pid) || [];
    },
    async readSpreadsheetValues({ spreadsheetId }) {
      return { values: (sheetValues.get(spreadsheetId) || []).map(r => [...r]) };
    },
    async updateSheetRowValues({ spreadsheetId, rowNumber, row }) {
      const rows = sheetValues.get(spreadsheetId) || [];
      if (!rows[rowNumber - 1]) return { ok: false, reason: 'missing' };
      const next = driveClient.serializeSheetRows([row])[1];
      rows[rowNumber - 1] = next;
      return { ok: true, source: 'sheets_v4' };
    },
    async writeSpreadsheetValues({ spreadsheetId, rows }) {
      sheetValues.set(spreadsheetId, rows.map(r => [...r]));
      return { ok: true, source: 'sheets_v4' };
    },
    async getDriveQuota() {
      return { limitBytes: 100e9, usageBytes: 10e9, freeBytes: 90e9 };
    },
    async uploadFileResumable({ parentId, name, filePath, appProperties }) {
      uploadedSeq += 1;
      const id = `file_up_${uploadedSeq}`;
      const size = fs.statSync(filePath).size;
      const file = {
        id, name, parents: [parentId], size: String(size), mimeType: 'video/mp4',
        webViewLink: `https://drive.google.com/file/d/${id}/view`,
        appProperties
      };
      filesMeta.set(id, file);
      const arr = videosByFolder.get(parentId) || [];
      arr.push(file);
      videosByFolder.set(parentId, arr);
      return file;
    }
  };
  return { rootId, mockDrive, sheetValues, videosByFolder };
}

test('pool mode claims 1-by-1 across Long & Shorts channels, marks worker, and skips failed task without stalling remaining queue', async (t) => {
  t.after(() => {
    config.clearActiveJob();
    fs.rmSync(workRoot, { recursive: true, force: true });
  });

  const { rootId, mockDrive, sheetValues, videosByFolder } = makePoolMockDrive();
  const attempted = [];
  const res = await driveQueue.runOfflineDriveQueue({
    drive: mockDrive,
    rootFolderId: rootId,
    count: 5,
    queuedOnly: true,
    workerName: 'andrewgn012',
    executeOfflineRender: async (job, dir) => {
      attempted.push({ taskId: job.taskId, videoMode: job.videoMode, channelName: job.drive?.channelName });
      if (job.taskId === 'CR101') {
        throw new Error('Synthetic non-transient scene corruption');
      }
      const dest = path.join(dir, 'video.mp4');
      fakeMp4(dest);
      return { videoPath: dest };
    }
  });

  assert.equal(res.failedCount, 1, 'broken task records 1 failure');
  assert.equal(res.completedCount, 2, 'remaining Long and Shorts tasks must still complete cleanly');
  const taskIds = attempted.map(a => a.taskId).sort();
  assert.deepEqual(taskIds, ['CR101', 'CR102', 'VS101']);

  const crRows = driveClient.parseSheetRows(sheetValues.get('sht_a_long')).rows;
  const cr101 = crRows.find(r => r.taskId === 'CR101');
  const cr102 = crRows.find(r => r.taskId === 'CR102');
  assert.equal(cr101.status, 'UNCOMPLETED');
  assert.equal(cr101.worker, 'andrewgn012');
  assert.equal(cr102.status, 'COMPLETED');
  assert.equal(cr102.worker, 'andrewgn012');

  const vsRows = driveClient.parseSheetRows(sheetValues.get('sht_b_shorts')).rows;
  const vs101 = vsRows.find(r => r.taskId === 'VS101');
  assert.equal(vs101.status, 'COMPLETED');
  assert.equal(vs101.worker, 'andrewgn012');
  assert.equal((videosByFolder.get('fld_b_shorts') || []).length, 1, 'Shorts video uploaded into Shorts/ folder');
  assert.equal(config.readActiveJob(), null, 'worker active-job marker must be clear after pool pass');
});
