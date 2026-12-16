'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-mandatory-drive-'));
process.env.MUSE_WORK_DIR = WORK_DIR;
process.env.MUSE_CMS_RETRY_BASE_MS = '10';
process.env.MUSE_CMS_RETRY_MAX_MS = '50';

test.after(() => {
  try { fs.rmSync(WORK_DIR, { recursive: true, force: true }); } catch {}
});

const driveClient = require('../lib/driveClient');
const driveQueue = require('../lib/driveQueue');
const jobRunner = require('../lib/jobRunner');
const ffmpeg = require('../lib/ffmpeg');
const autocontinue = require('../lib/autocontinue');
const { applyRemoteRepoUpdate, checkRemoteAhead } = require('../lib/selfUpdate');

function makeDriveHarness({ channelName = 'After Death', rows = [], preloadedVideos = [] } = {}) {
  const rootId = 'root_ch';
  const chId = 'ch_after_death';
  const vidId = 'vid_after_death';
  const sheetId = 'sheet_after_death';
  const otherChId = 'ch_other';
  const otherVidId = 'vid_other';
  const otherSheetId = 'sheet_other';

  const files = new Map([
    [rootId, { id: rootId, name: 'Channels', mimeType: driveClient.FOLDER_MIME, parents: [] }],
    [chId, { id: chId, name: channelName, mimeType: driveClient.FOLDER_MIME, parents: [rootId], webViewLink: `https://drive.google.com/drive/folders/${chId}` }],
    [vidId, { id: vidId, name: 'Videos', mimeType: driveClient.FOLDER_MIME, parents: [chId], webViewLink: `https://drive.google.com/drive/folders/${vidId}` }],
    [sheetId, { id: sheetId, name: 'Titles & Production Queue', mimeType: driveClient.SPREADSHEET_MIME, parents: [chId] }],
    [otherChId, { id: otherChId, name: 'Other Channel', mimeType: driveClient.FOLDER_MIME, parents: [rootId], webViewLink: `https://drive.google.com/drive/folders/${otherChId}` }],
    [otherVidId, { id: otherVidId, name: 'Videos', mimeType: driveClient.FOLDER_MIME, parents: [otherChId] }],
    [otherSheetId, { id: otherSheetId, name: 'Titles & Production Queue', mimeType: driveClient.SPREADSHEET_MIME, parents: [otherChId] }]
  ]);
  for (const pv of preloadedVideos) {
    files.set(pv.id, pv);
  }

  const sheetValues = new Map([
    [sheetId, [driveClient.SHEET_HEADERS, ...rows]],
    [otherSheetId, [driveClient.SHEET_HEADERS, ['OC001', 'Fresh Other Video', 'QUEUED', '', '', '', '', '', '', '', '', '', 'PENDING', 'PICK_NEXT', '', '']]]
  ]);
  let uploadCalls = 0;

  return {
    rootId,
    chId,
    vidId,
    sheetId,
    get uploadCalls() { return uploadCalls; },
    files,
    sheetValues,
    drive: {
      rootFolderId: rootId,
      async verifyToken() { return { user: { emailAddress: 'worker@example.com' } }; },
      async getFile(id) {
        const f = files.get(id);
        if (!f) throw new Error(`File not found: ${id}`);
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
        return { source: 'sheets_api', sheetsApiDisabled: false, values: sheetValues.get(spreadsheetId) || [driveClient.SHEET_HEADERS] };
      },
      async writeSpreadsheetValues({ spreadsheetId, rows: nextRows }) {
        sheetValues.set(spreadsheetId, nextRows);
        return { source: 'sheets_api', sheetsApiDisabled: false };
      },
      async uploadFileResumable({ parentId, name, filePath, appProperties = {} }) {
        uploadCalls += 1;
        const size = fs.statSync(filePath).size;
        const id = `drv_up_${uploadCalls}`;
        const rec = {
          id,
          name,
          mimeType: 'video/mp4',
          parents: [parentId],
          size: String(size),
          appProperties,
          webViewLink: `https://drive.google.com/file/d/${id}/view`,
          modifiedTime: new Date().toISOString()
        };
        files.set(id, rec);
        return rec;
      }
    }
  };
}

test('mandatory Drive delivery: resolveDeliveryTarget always returns google_drive and deliverToDestination never uploads video to CMS', async () => {
  assert.equal(jobRunner.resolveDeliveryTarget({ jobId: 'r_force_drive_1', saveToDrive: false, deliveryDestination: 'cms' }), 'google_drive');
  assert.equal(jobRunner.resolveDeliveryTarget({ jobId: 'r_force_drive_2' }, false), 'google_drive');

  const harness = makeDriveHarness();
  const jobId = 'r_force_drive_3';
  const jobDir = path.join(WORK_DIR, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const videoPath = path.join(jobDir, 'video.mp4');
  fs.writeFileSync(videoPath, Buffer.alloc(1024 * 1024 + 256, 7));

  const uploads = [];
  const completes = [];
  const client = {
    async upload(id, kind, filePath) {
      uploads.push({ id, kind, filePath });
      return { ok: true };
    },
    async complete(id, body) {
      completes.push({ id, body });
      return { ok: true };
    }
  };
  const job = {
    jobId,
    taskId: 'AD099',
    title: 'Mandatory Drive Master',
    saveToDrive: false,
    deliveryDestination: 'cms',
    channel: { id: 'ch1', name: 'After Death' },
    drive: {
      rootFolderId: harness.rootId,
      channelFolderId: harness.chId,
      videosFolderId: harness.vidId,
      titlesSheetId: harness.sheetId
    }
  };

  const res = await jobRunner.deliverToDestination({
    client,
    job,
    attempt: 1,
    resolvedStyle: { engine: 'documentary', style: 'documentary' },
    scriptText: Array.from({ length: 150 }, (_, i) => `word${i}`).join(' '),
    wordCount: 150,
    videoPath,
    thumbnailPath: '',
    forceDrive: false,
    driveOverride: harness.drive,
    report: async () => {}
  });

  assert.equal(res.destination, 'google_drive');
  assert.equal(uploads.length, 0, 'completed MP4 must NEVER be uploaded to CMS');
  assert.equal(harness.uploadCalls, 1, 'video uploaded once to Google Drive');
  assert.equal(completes.length, 1);
  assert.equal(completes[0].body.driveDelivery.ok, true);
  assert.equal(fs.existsSync(path.join(jobDir, 'cms-settled.json')), true, 'cms-settled tombstone written');
  assert.equal(jobRunner.findOrphanedDriveDeliveries(WORK_DIR, { nowMs: Date.now() + 3600_000 }).some(o => o.jobId === jobId), false, 'completed job never re-picked as orphan');
});

test('deliverParkedMaster recovers parked CMS-run master straight to Google Drive even when CMS returns 409', async () => {
  const harness = makeDriveHarness();
  const jobId = 'r_tc006_parked';
  const dir = path.join(WORK_DIR, jobId);
  fs.mkdirSync(dir, { recursive: true });
  const videoPath = path.join(dir, 'video.mp4');
  fs.writeFileSync(videoPath, Buffer.alloc(1024 * 1024 + 1024, 3));
  fs.writeFileSync(path.join(dir, 'script.txt'), Array.from({ length: 150 }, (_, i) => `word${i}`).join(' ') + '\n');
  const job = {
    jobId,
    taskId: 'TC006',
    title: 'Parked Master Recovery',
    targetDurationMinutes: 1,
    targetWordCount: 150,
    requirements: { minimumWords: 60 },
    productionEngine: 'documentary',
    channel: { id: 'c_tc', name: 'After Death' },
    drive: { rootFolderId: harness.rootId, channelFolderId: harness.chId, videosFolderId: harness.vidId, titlesSheetId: harness.sheetId }
  };
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ digest: 'd1', job, attempt: 1, savedAt: '2026-12-15T00:00:00Z' }));
  fs.writeFileSync(path.join(dir, 'delivery-parked.json'), JSON.stringify({
    jobId, taskId: 'TC006', title: job.title, error: 'CMS returned HTTP 530', count: 1,
    parkedAt: '2026-12-15T00:00:00Z', retryAfter: '2026-12-15T00:01:00Z'
  }));

  const orphans = jobRunner.findOrphanedDriveDeliveries(WORK_DIR, { nowMs: Date.now() });
  const tc006 = orphans.find(o => o.jobId === jobId);
  assert.ok(tc006, 'expired delivery park is surfaced in orphans');
  assert.equal(tc006.hasJobPayload, true);

  const origValidate = ffmpeg.validateVideoMaster;
  ffmpeg.validateVideoMaster = async () => ({ ok: true, failures: [], master: { duration: 60, width: 1920, height: 1080, hasVideo: true, hasAudio: true } });
  let progressCalls = 0;
  try {
    const client = {
      async progress() { progressCalls += 1; throw Object.assign(new Error('reassigned'), { status: 409 }); },
      async complete() { throw Object.assign(new Error('reassigned on CMS'), { status: 409 }); }
    };
    const res = await jobRunner.deliverParkedMaster({ client, jobId, driveOverride: harness.drive });
    assert.equal(res.ok, true);
    assert.equal(res.destination, 'google_drive');
    assert.equal(harness.uploadCalls, 1, 'parked master uploaded straight to Google Drive');
    assert.equal(progressCalls, 0, 'skipCmsProgress skips CMS progress calls while delivering parked master');
    assert.equal(fs.existsSync(path.join(dir, 'delivery-parked.json')), false, 'delivery park cleared');
    assert.equal(fs.existsSync(path.join(dir, 'cms-settled.json')), true, 'cms-settled tombstone recorded on 409 reconcile');
  } finally {
    ffmpeg.validateVideoMaster = origValidate;
  }
});

test('VE011 shape: executeDriveJob detects already-uploaded Drive master via verifyDriveDelivery and settles COMPLETED without re-upload', async () => {
  const workDir = path.join(WORK_DIR, 'drv_ve011_11');
  fs.mkdirSync(workDir, { recursive: true });
  const videoPath = path.join(workDir, 'video.mp4');
  fs.writeFileSync(videoPath, Buffer.alloc(1024 * 1024 + 512, 9));
  fs.writeFileSync(path.join(workDir, 'script.txt'), Array.from({ length: 150 }, (_, i) => `word${i}`).join(' ') + '\n');

  const fileName = 'Existing Master - VE011.mp4';
  const harness = makeDriveHarness({
    rows: [['VE011', 'Existing Master', 'PROCESSING', 'ag1', '2026-12-15T00:00:00Z', '2026-12-17T00:00:00Z', '1', '', '', '', '', '', 'IN_PROGRESS', 'SKIP_RUNNING', '', '95% · Uploading']],
    preloadedVideos: [{
      id: 'drv_existing_ve011',
      name: fileName,
      mimeType: 'video/mp4',
      parents: ['vid_after_death'],
      size: String(fs.statSync(videoPath).size),
      webViewLink: 'https://drive.google.com/file/d/drv_existing_ve011/view',
      modifiedTime: '2026-12-15T00:11:00Z'
    }]
  });

  const origValidate = ffmpeg.validateVideoMaster;
  ffmpeg.validateVideoMaster = async () => ({ ok: true, failures: [], master: { duration: 60, width: 1920, height: 1080, hasVideo: true, hasAudio: true } });
  try {
    const row = driveClient.parseSheetRows(harness.sheetValues.get(harness.sheetId)).rows[0];
    const target = {
      channelFolder: harness.files.get(harness.chId),
      videosFolder: harness.files.get(harness.vidId),
      sheetFile: harness.files.get(harness.sheetId),
      videoMode: 'long'
    };
    const job = driveQueue.buildOfflineDriveJob({
      target, row, channelName: 'After Death', rootFolderId: harness.rootId
    });
    const out = await driveQueue.executeDriveJob({
      drive: harness.drive, target, row, job, workDir, workerName: 'ag1', attempts: 1
    });
    assert.ok(out.completed, 'VE011 settled cleanly');
    assert.equal(harness.uploadCalls, 0, 'verifyDriveDelivery avoided duplicate byte-0 upload');
    assert.equal(out.completed.fileId, 'drv_existing_ve011');
    const updated = driveClient.parseSheetRows(harness.sheetValues.get(harness.sheetId)).rows[0];
    assert.equal(updated.status, 'COMPLETED');
  } finally {
    ffmpeg.validateVideoMaster = origValidate;
  }
});

test('onlyPreferred + onlyExistingMaster never claims fresh QUEUED work while claimsPaused is active', async () => {
  const harness = makeDriveHarness({
    rows: [['AD001', 'Fresh Queued Video', 'QUEUED', '', '', '', '', '', '', '', '', '', 'PENDING', 'PICK_NEXT', '', '']]
  });
  let rendered = false;
  const res = await driveQueue.runOfflineDriveQueue({
    drive: harness.drive,
    rootFolderId: harness.rootId,
    count: 1,
    queuedOnly: true,
    retryUncompleted: true,
    preferTaskIds: ['VE011'],
    onlyPreferred: true,
    onlyExistingMaster: true,
    workerName: 'ag1',
    executeOfflineRender: async () => { rendered = true; return { videoPath: '' }; }
  });
  assert.equal(res.completedCount, 0);
  assert.equal(res.failedCount, 0);
  assert.equal(rendered, false, 'must never touch or render fresh QUEUED titles during orphan-only recovery');
});

test('selfUpdate realigns diverged patch-equivalent branches cleanly via checkout -B, while holding unique local patches', async () => {
  const gitCalls = [];
  let simulateTreesDiffer = false;
  let cherryHeadToOrigin = '- ebe9411222333\n- 605cd51444555\n';
  let afterRealign = false;
  const fakeExec = async (cmd, args) => {
    gitCalls.push([cmd, ...args].join(' '));
    const joined = args.join(' ');
    if (joined === 'branch --show-current') return { stdout: 'main\n', stderr: '' };
    if (joined === 'status --porcelain=v1') return { stdout: '', stderr: '' };
    if (joined === 'rev-parse --is-inside-work-tree') return { stdout: 'true\n', stderr: '' };
    if (joined === 'rev-parse HEAD') return { stdout: (afterRealign ? '661132d0000000' : 'ebe94110000000') + '\n', stderr: '' };
    if (joined === 'rev-parse origin/main') return { stdout: '661132d0000000\n', stderr: '' };
    if (joined === 'rev-list --count HEAD..origin/main') return { stdout: '2\n', stderr: '' };
    if (joined === 'log --reverse --format=%H HEAD..origin/main') return { stdout: '20b233c\n661132d\n', stderr: '' };
    if (joined === 'cherry HEAD origin/main') return { stdout: '- 20b233c\n- 661132d\n', stderr: '' };
    if (joined === 'merge-base --is-ancestor HEAD origin/main') throw new Error('diverged');
    if (joined === 'diff --quiet HEAD origin/main') {
      if (simulateTreesDiffer) throw new Error('trees differ');
      return { stdout: '', stderr: '' };
    }
    if (joined === 'cherry origin/main HEAD') return { stdout: cherryHeadToOrigin, stderr: '' };
    if (joined === 'checkout -B main origin/main') {
      afterRealign = true;
      return { stdout: '', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };

  const aheadCheck = await checkRemoteAhead({ repoRoot: WORK_DIR, branch: 'main', execFn: fakeExec });
  assert.equal(aheadCheck.ahead, true);
  assert.equal(aheadCheck.aheadCount, 2);

  const applied = await applyRemoteRepoUpdate({ repoRoot: WORK_DIR, branch: 'main', execFn: fakeExec });
  assert.equal(applied.updated, true);
  assert.equal(applied.commit, '661132d0000000');
  assert.ok(gitCalls.some(c => c.includes('checkout -B main origin/main')), 'realigns cleanly via git checkout -B');

  // Unique local patch (`+`) must refuse destructive realignment:
  afterRealign = false;
  simulateTreesDiffer = true;
  cherryHeadToOrigin = '+ deadbeef12345 local work\n';
  const heldCheck = await checkRemoteAhead({ repoRoot: WORK_DIR, branch: 'main', execFn: fakeExec });
  assert.equal(heldCheck.ahead, false);
  const heldApply = await applyRemoteRepoUpdate({ repoRoot: WORK_DIR, branch: 'main', execFn: fakeExec });
  assert.equal(heldApply.updated, false);
  assert.equal(heldApply.status, 'up_to_date');
});
