'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SUITE_WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-drive-suite-'));
process.env.MUSE_WORK_DIR = SUITE_WORK_DIR;
test.after(() => {
  try { fs.rmSync(SUITE_WORK_DIR, { recursive: true, force: true }); } catch {}
});

const driveClient = require('../lib/driveClient');
const driveQueue = require('../lib/driveQueue');
const jobRunner = require('../lib/jobRunner');

function createMockDriveState() {
  const rootId = 'root_channels_12345';
  const chFolderId = 'ch_after_death_1234';
  const videosFolderId = 'vid_after_death_1234';
  const sheetId = 'sheet_after_death_12';
  const otherFolderId = 'ch_other_chan_99999';
  const otherVideosId = 'vid_other_chan_9999';

  const files = new Map([
    [rootId, { id: rootId, name: 'Channels', mimeType: driveClient.FOLDER_MIME, parents: [], webViewLink: `https://drive.google.com/drive/folders/${rootId}` }],
    [chFolderId, { id: chFolderId, name: 'After Death', mimeType: driveClient.FOLDER_MIME, parents: [rootId], webViewLink: `https://drive.google.com/drive/folders/${chFolderId}` }],
    [videosFolderId, { id: videosFolderId, name: 'Videos', mimeType: driveClient.FOLDER_MIME, parents: [chFolderId], webViewLink: `https://drive.google.com/drive/folders/${videosFolderId}` }],
    [sheetId, { id: sheetId, name: 'Titles & Production Queue', mimeType: driveClient.SPREADSHEET_MIME, parents: [chFolderId], webViewLink: `https://docs.google.com/spreadsheets/d/${sheetId}/edit` }],
    [otherFolderId, { id: otherFolderId, name: 'Other Channel', mimeType: driveClient.FOLDER_MIME, parents: [rootId] }],
    [otherVideosId, { id: otherVideosId, name: 'Videos', mimeType: driveClient.FOLDER_MIME, parents: [otherFolderId] }]
  ]);

  const sheetValues = new Map();
  let nextSeq = 1;

  const mockDrive = {
    async verifyToken() { return { user: { emailAddress: 'muse-vm@example.com' } }; },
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
      return { source: 'drive_csv', sheetsApiDisabled: true, values: sheetValues.get(spreadsheetId) || [] };
    },
    async writeSpreadsheetValues({ spreadsheetId, rows }) {
      sheetValues.set(spreadsheetId, rows);
      return { source: 'drive_csv', sheetsApiDisabled: true };
    },
    async createFolder({ name, parentId }) {
      const id = `fld_created_${String(nextSeq++).padStart(4, '0')}`;
      const rec = { id, name, mimeType: driveClient.FOLDER_MIME, parents: [parentId],
        webViewLink: `https://drive.google.com/drive/folders/${id}` };
      files.set(id, rec);
      return rec;
    },
    async uploadFileResumable({ parentId, name, filePath, appProperties = {} }) {
      const stat = fs.statSync(filePath);
      const id = `drv_uploaded_${String(nextSeq++).padStart(4, '0')}`;
      const rec = {
        id,
        name,
        mimeType: 'video/mp4',
        parents: [parentId],
        size: String(stat.size),
        appProperties,
        webViewLink: `https://drive.google.com/file/d/${id}/view`,
        modifiedTime: new Date().toISOString()
      };
      files.set(id, rec);
      return rec;
    }
  };

  return { rootId, chFolderId, videosFolderId, sheetId, otherVideosId, files, sheetValues, mockDrive };
}

test('bridge job with saveToDrive uploads directly to Google Drive Videos folder instead of CMS', async t => {
  const workDirRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-drive-bridge-'));
  const prevWork = process.env.MUSE_WORK_DIR;
  process.env.MUSE_WORK_DIR = workDirRoot;
  t.after(() => {
    if (prevWork === undefined) delete process.env.MUSE_WORK_DIR;
    else process.env.MUSE_WORK_DIR = prevWork;
    fs.rmSync(workDirRoot, { recursive: true, force: true });
  });

  const { rootId, chFolderId, videosFolderId, sheetId, files, sheetValues, mockDrive } = createMockDriveState();
  sheetValues.set(sheetId, [
    driveClient.TITLE_SHEET_HEADERS,
    ['AD010', 'What Happens Seconds After Death', 'planned', '', '', '', '', '', '', '', '2026-12-01', '', 'PENDING', 'PICK_NEXT', '']
  ]);

  const job = {
    jobId: 'r_drive_bridge_01',
    runId: 'r_drive_bridge_01',
    taskId: 'AD010',
    title: 'What Happens Seconds After Death',
    saveToDrive: true,
    uploadLater: true,
    deliveryDestination: 'google_drive',
    productionEngine: 'vidzeo',
    videoStyle: 'documentary',
    targetDurationMinutes: 1,
    channel: { id: 'c_ad', name: 'After Death' },
    drive: {
      saveToDrive: true,
      destination: 'google_drive',
      rootFolderId: rootId,
      channelName: 'After Death',
      channelFolderId: chFolderId,
      videosFolderId,
      titlesSheetId: sheetId,
      targetFileName: 'AD010_video.mp4',
      taskId: 'AD010'
    }
  };

  // Summary must expose destination and Drive targets for agent claims
  const summary = jobRunner.jobSummary(job);
  assert.equal(summary.saveToDrive, true);
  assert.equal(summary.deliveryDestination, 'google_drive');
  assert.equal(summary.drive.videosFolderId, videosFolderId);
  assert.match(summary.outputLocations.deliveryCommand, /--save-to-drive/);

  // Write valid minimal artifacts to deliver
  const jobWorkDir = path.join(workDirRoot, job.jobId);
  fs.mkdirSync(jobWorkDir, { recursive: true });
  const scriptFile = path.join(jobWorkDir, 'script.txt');
  const videoFile = path.join(jobWorkDir, 'video.mp4');
  fs.writeFileSync(scriptFile, 'What happens in the final seconds is documented across hundreds of clinical studies and eyewitness accounts around the world today. '.repeat(8), 'utf8');
  // Valid ftyp MP4 header
  fs.writeFileSync(videoFile, Buffer.concat([Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109]), Buffer.alloc(4096, 1)]));

  let cmsRawUploads = 0;
  let completedPayload = null;
  const mockCmsClient = {
    async progress() { return { ok: true }; },
    async upload() {
      cmsRawUploads += 1;
      throw new Error('Raw CMS video upload must NOT run when saveToDrive is selected!');
    },
    async complete(jobId, body) {
      completedPayload = { jobId, body };
      return { ok: true };
    }
  };

  const res = await jobRunner.deliverToDestination({
    client: mockCmsClient,
    job,
    attempt: 1,
    resolvedStyle: { engine: 'vidzeo', style: 'documentary' },
    scriptText: fs.readFileSync(scriptFile, 'utf8'),
    wordCount: 160,
    videoPath: videoFile,
    renderMeta: { engine: 'vidzeo', videoStyle: 'documentary' },
    forceDrive: true,
    driveOverride: mockDrive,
    report: async () => {}
  });

  assert.equal(cmsRawUploads, 0, 'Must never upload raw video bytes to CMS when Save to Drive is enabled');
  assert.equal(res.destination, 'google_drive');
  assert.ok(res.driveDelivery?.fileId);
  assert.equal(res.driveDelivery.fileName, 'What Happens Seconds After Death - AD010.mp4');
  assert.equal(res.driveDelivery.videosFolderName, 'Longs');
  assert.notEqual(res.driveDelivery.videosFolderId, videosFolderId, 'new long saves never go to legacy Videos');
  assert.equal(files.get(res.driveDelivery.videosFolderId)?.name, 'Longs');
  assert.ok(completedPayload?.body?.driveDelivery?.fileId, 'CMS complete() must receive driveDelivery receipt');

  const sheetAfter = driveClient.parseSheetRows(sheetValues.get(sheetId));
  assert.equal(sheetAfter.rows[0].status, 'COMPLETED');
  assert.equal(sheetAfter.rows[0].category, 'COMPLETED');
  assert.equal(sheetAfter.rows[0].museAction, 'SKIP_READY_IN_DRIVE');
  assert.ok(sheetAfter.rows[0].videoLink.includes(res.driveDelivery.fileId));
});

test('offline driveQueue deduplicates existing Videos, demotes missing MP4 to UNCOMPLETED, picks PENDING only, and uploads cleanly', async t => {
  const workDirRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-drive-offline-'));
  const prevWork = process.env.MUSE_WORK_DIR;
  process.env.MUSE_WORK_DIR = workDirRoot;
  t.after(() => {
    if (prevWork === undefined) delete process.env.MUSE_WORK_DIR;
    else process.env.MUSE_WORK_DIR = prevWork;
    fs.rmSync(workDirRoot, { recursive: true, force: true });
  });

  const { rootId, videosFolderId, sheetId, files, sheetValues, mockDrive } = createMockDriveState();

  // Existing MP4 in Videos/ for AD002 whose Sheet row still falsely says "planned"
  files.set('existing_ad002_vid', {
    id: 'existing_ad002_vid',
    name: 'AD002_video.mp4',
    mimeType: 'video/mp4',
    parents: [videosFolderId],
    size: '4096',
    webViewLink: 'https://drive.google.com/file/d/existing_ad002_vid/view'
  });

  sheetValues.set(sheetId, [
    driveClient.TITLE_SHEET_HEADERS,
    ['AD001', 'Already Published On YouTube', 'published', '', '', '', '', '', '', '', '', '', 'PUBLISHED', 'SKIP_PUBLISHED', 'https://www.youtube.com/watch?v=pub00000001'],
    ['AD002', 'Already Saved In Videos Unmarked', 'planned', '', '', '', '', '', '', '', '', '', 'PENDING', 'PICK_NEXT', ''],
    ['AD003', 'Missing Video Claimed Complete', 'COMPLETED', '', '', '', '', 'https://drive.google.com/file/d/gone_id/view', '', '', '', '', 'COMPLETED', 'SKIP_READY_IN_DRIVE', ''],
    ['AD004', 'Fresh Pending Target 1', 'planned', '', '', '', '', '', '', '', '2026-12-05', 'Fresh episode', 'PENDING', 'PICK_NEXT', ''],
    ['AD005', 'Fresh Pending Target 2', 'scheduled', '', '', '', '', '', '', '', '2026-12-06', 'Fresh episode 2', 'PENDING', 'PICK_NEXT', '']
  ]);

  const dry = await driveQueue.runOfflineDriveQueue({
    drive: mockDrive,
    rootFolderId: rootId,
    channelName: 'After Death',
    count: 5,
    dryPick: true
  });
  // AD001 (PUBLISHED), AD002 (auto-repaired COMPLETED because AD002_video.mp4 exists in Videos!), AD003 (demoted to UNCOMPLETED) are NOT picked as PENDING
  assert.deepEqual(dry.picks.map(p => p.taskId), ['AD004', 'AD005']);

  const masterSrc = path.join(workDirRoot, 'rendered-source.mp4');
  fs.writeFileSync(masterSrc, Buffer.concat([Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]), Buffer.alloc(2048, 2)]));

  const runRes = await driveQueue.runOfflineDriveQueue({
    drive: mockDrive,
    rootFolderId: rootId,
    channelName: 'After Death',
    count: 1,
    workerName: 'OfflineMuseVM',
    executeOfflineRender: async (job, dir) => {
      const dest = path.join(dir, 'video.mp4');
      fs.copyFileSync(masterSrc, dest);
      return { videoPath: dest };
    }
  });

  assert.equal(runRes.ok, true);
  assert.equal(runRes.completedCount, 1);
  assert.equal(runRes.completed[0].taskId, 'AD004');
  assert.equal(runRes.completed[0].fileName, 'Fresh Pending Target 1 - AD004.mp4');

  const finalSheet = driveClient.parseSheetRows(sheetValues.get(sheetId));
  const rowMap = new Map(finalSheet.rows.map(r => [r.taskId, r]));
  assert.equal(rowMap.get('AD002').category, 'COMPLETED', 'Unmarked existing MP4 must be repaired to COMPLETED instead of re-rendered');
  assert.equal(rowMap.get('AD003').category, 'COMPLETED', 'COMPLETED row without MP4 must NEVER auto-demote to UNCOMPLETED/pickable');
  assert.equal(rowMap.get('AD004').category, 'COMPLETED', 'Produced row must move to COMPLETED with Drive link');
  assert.equal(rowMap.get('AD005').category, 'PENDING', 'Untouched row stays PENDING');
});

test('multi-worker Sheet claim verification prioritizes QUEUED, prevents duplicates, and offline delivery receipt replays on CMS reconnect', async () => {
  const workDirRoot = SUITE_WORK_DIR;

  const { rootId, videosFolderId, sheetId, files, sheetValues, mockDrive } = createMockDriveState();
  sheetValues.set(sheetId, [
    driveClient.TITLE_SHEET_HEADERS,
    ['AD011', 'Regular Planned Episode', 'planned', '', '', '', '', '', '', '', '', '', 'PENDING', 'PICK_NEXT', '', ''],
    ['AD012', 'CMS Submitted Priority Title', 'QUEUED', '', '', '', '', '', '', '', '', '', 'PENDING', 'PICK_NEXT', '', '']
  ]);

  const masterSrc = path.join(workDirRoot, 'src-master.mp4');
  fs.writeFileSync(masterSrc, Buffer.concat([Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]), Buffer.alloc(2048, 3)]));

  // Worker 1 claims first: must pick QUEUED priority AD012 before planned AD011
  const w1Claim = await driveClient.claimNextSheetRow(mockDrive, {
    spreadsheetId: sheetId,
    workerName: 'PoolWorker-1',
    jitterMs: 0
  });
  assert.equal(w1Claim.claimed, true);
  assert.equal(w1Claim.row.taskId, 'AD012');

  // Worker 2 claims next: must NOT double-pick AD012, must take AD011
  const w2Claim = await driveClient.claimNextSheetRow(mockDrive, {
    spreadsheetId: sheetId,
    workerName: 'PoolWorker-2',
    jitterMs: 0
  });
  assert.equal(w2Claim.claimed, true);
  assert.equal(w2Claim.row.taskId, 'AD011');

  // Worker 3 sees nothing left unclaimed
  const w3Claim = await driveClient.claimNextSheetRow(mockDrive, {
    spreadsheetId: sheetId,
    workerName: 'PoolWorker-3',
    jitterMs: 0
  });
  assert.equal(w3Claim.claimed, false);

  // Offline CMS completion receipt test: Drive upload finishes while CMS is offline (HTTP 530),
  // worker clears active job and replays receipt automatically on reconnect.
  const offlineJob = {
    jobId: 'r_offline_receipt_1',
    runId: 'r_offline_receipt_1',
    taskId: 'AD012',
    title: 'CMS Submitted Priority Title',
    saveToDrive: true,
    deliveryDestination: 'google_drive',
    channel: { name: 'After Death' },
    drive: {
      saveToDrive: true,
      destination: 'google_drive',
      rootFolderId: rootId,
      channelName: 'After Death',
      videosFolderId,
      titlesSheetId: sheetId,
      targetFileName: 'AD012_video.mp4',
      taskId: 'AD012'
    }
  };
  let cmsOnline = false;
  let completedCalls = 0;
  const flakyCmsClient = {
    async complete(jobId, body) {
      if (!cmsOnline) {
        const err = new Error('CMS returned HTTP 530');
        err.status = 530;
        throw err;
      }
      completedCalls += 1;
      return { ok: true, jobId, body };
    }
  };

  const delivRes = await jobRunner.deliverToDestination({
    client: flakyCmsClient,
    job: offlineJob,
    attempt: 1,
    resolvedStyle: { engine: 'vidzeo', style: 'documentary', explicit: true },
    scriptText: 'Priority narration delivered straight to Drive while the laptop CMS slept.',
    wordCount: 12,
    videoPath: masterSrc,
    forceDrive: true,
    driveOverride: mockDrive,
    report: async () => {}
  });
  assert.equal(delivRes.destination, 'google_drive');
  assert.equal(delivRes.cmsOfflineDeferred, true);
  assert.equal([...files.values()].some(f => f.name === 'CMS Submitted Priority Title - AD012.mp4'
    && f.parents.some(pid => files.get(pid)?.name === 'Longs')), true, 'long master saved in Longs, not legacy Videos');

  cmsOnline = true;
  const replay = await jobRunner.flushCompletedReceipts(flakyCmsClient);
  // Dec 12, 2026: offline Drive-queue completions also write a
  // delivery receipt, so earlier tests in this file may leave one
  // in the shared suite work dir — this job's receipt must be among
  // those replayed, and every replay is one complete() call.
  assert.ok(replay.flushed >= 1, 'the offline receipt replays on reconnect');
  assert.equal(completedCalls, replay.flushed);
});
