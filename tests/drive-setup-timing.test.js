'use strict';

// Fix 1(d) — Drive setup timing harness.
//
// Drives the deliverSaved pre-upload sequence (resolveDriveCredentials +
// resolveChannelTarget + updateSheetRowState) twice against a stub Drive
// whose every call costs a fixed latency, and reports call counts + wall
// ms for run 1 (cold) and run 2 (warm). On the unmodified code run 2
// costs the same as run 1: credentials are re-fetched from the CMS,
// the channel target is re-resolved file by file, and the sheet state
// re-reads the whole sheet. After Fix 1 the second run reuses the
// in-process caches and the row-number cache, so only the row-range
// sheet read + row write remain.
//
// Calls only public driveClient functions, so the same harness runs
// against the base code and the fixed code.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

// Point the worker state at a scratch dir BEFORE requiring driveClient:
// lib/config.js reads MUSE_WORK_DIR at load time.
const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-setup-timing-work-'));
process.env.MUSE_WORK_DIR = workRoot;

const driveClient = require('../lib/driveClient');

const LATENCY_MS = 400;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function createCountingDrive({ latencyMs = LATENCY_MS } = {}) {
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
  let values = [
    driveClient.TITLE_SHEET_HEADERS,
    ['AD010', 'What Happens Seconds After Death', 'planned', '', '', '', '', '', '', '', '2026-12-01', '', 'PENDING', 'PICK_NEXT', '', '']
  ];
  const calls = {
    cmsCalls: 0,
    getFile: 0,
    findByQuery: 0,
    fullReads: 0,
    rangeReads: [],
    rowWrites: 0,
    fullWrites: 0
  };

  const cmsClient = {
    async driveCredentials() {
      calls.cmsCalls += 1;
      await sleep(latencyMs);
      return {
        drive: {
          enabled: true,
          clientId: 'stub-client-id',
          clientSecret: 'stub-client-secret',
          refreshToken: 'stub-refresh-token',
          rootFolderId: rootId
        }
      };
    }
  };

  const drive = {
    async getFile(id) {
      calls.getFile += 1;
      await sleep(latencyMs);
      const f = files.get(id);
      if (!f) throw new Error('Drive file not found: ' + id);
      return f;
    },
    async findByQuery({ parentId = '', name = '', mimeType = '' } = {}) {
      calls.findByQuery += 1;
      await sleep(latencyMs);
      return [...files.values()].filter(f =>
        !f.trashed &&
        (!parentId || (f.parents || []).includes(parentId)) &&
        (!name || f.name === name) &&
        (!mimeType || f.mimeType === mimeType)
      );
    },
    async readSpreadsheetValues({ spreadsheetId, range = 'A1:Z2000' } = {}) {
      await sleep(latencyMs);
      const m = String(range || '').match(/^A(\d+):P\1$/);
      if (m) {
        calls.rangeReads.push(range);
        const idx = Number(m[1]) - 1;
        return { source: 'sheets_api', sheetsApiDisabled: false, values: values[idx] ? [values[idx]] : [] };
      }
      calls.fullReads += 1;
      return { source: 'sheets_api', sheetsApiDisabled: false, values: [...values] };
    },
    async writeSpreadsheetValues({ spreadsheetId, rows }) {
      calls.fullWrites += 1;
      await sleep(latencyMs);
      values = rows;
      return { source: 'sheets_api', sheetsApiDisabled: false };
    },
    async updateSheetRowValues({ spreadsheetId, rowNumber, row }) {
      calls.rowWrites += 1;
      await sleep(latencyMs);
      const serialized = driveClient.serializeSheetRows([row]).slice(1)[0];
      const next = [...values];
      next[rowNumber - 1] = serialized;
      values = next;
      return { ok: true, source: 'sheets_api' };
    }
  };

  return { rootId, chFolderId, videosFolderId, sheetId, drive, cmsClient, calls, getValues: () => values };
}

function snapshot(calls) {
  return {
    cmsCalls: calls.cmsCalls,
    getFile: calls.getFile,
    findByQuery: calls.findByQuery,
    fullReads: calls.fullReads,
    rangeReads: calls.rangeReads.length,
    rowWrites: calls.rowWrites,
    fullWrites: calls.fullWrites
  };
}

function diff(after, before) {
  const out = {};
  for (const key of Object.keys(after)) out[key] = after[key] - before[key];
  return out;
}

// The deliverSaved pre-upload sequence: credentials, channel target,
// then the 98% sheet-state write. No upload, no CMS report.
async function runPreUploadSequence(drive, cmsClient, ids) {
  const creds = await driveClient.resolveDriveCredentials({ cmsClient });
  if (!creds.enabled) throw new Error('stub CMS credentials were not accepted');
  const target = await driveClient.resolveChannelTarget(drive, {
    rootFolderId: ids.rootId,
    channelName: 'After Death',
    channelFolderId: ids.chFolderId,
    videosFolderId: ids.videosFolderId,
    titlesSheetId: ids.sheetId
  });
  if (!target.sheetFile?.id) throw new Error('stub channel target has no sheet');
  await driveClient.updateSheetRowState(drive, {
    spreadsheetId: ids.sheetId,
    taskId: 'AD010',
    title: 'What Happens Seconds After Death',
    patch: {
      status: 'PROCESSING',
      category: 'IN_PROGRESS',
      museAction: 'SKIP_RUNNING',
      worker: 'timing-harness',
      progress: '98% · Uploading test.mp4 to Drive Videos',
      error: ''
    }
  });
}

test('drive setup timing: second pre-upload sequence reuses cached creds/target/row', async () => {
  const { drive, cmsClient, calls, ...ids } = createCountingDrive();

  const t0 = Date.now();
  await runPreUploadSequence(drive, cmsClient, ids);
  const run1Ms = Date.now() - t0;
  const run1 = snapshot(calls);

  const t1 = Date.now();
  await runPreUploadSequence(drive, cmsClient, ids);
  const run2Ms = Date.now() - t1;
  const run2 = diff(snapshot(calls), run1);

  // The harness report: call counts + wall ms for both runs.
  console.log(JSON.stringify({
    harness: 'drive-setup-timing',
    latencyMsPerCall: LATENCY_MS,
    run1: { ...run1, wallMs: run1Ms },
    run2: { ...run2, wallMs: run2Ms }
  }, null, 2));

  assert.equal(run2.cmsCalls, 0, '2nd run must not re-fetch Drive credentials from the CMS');
  assert.equal(run2.getFile, 0, '2nd run must not re-resolve the channel target');
  assert.equal(run2.findByQuery, 0, '2nd run must not re-resolve the channel target');
  assert.equal(run2.fullReads, 0, '2nd sheet-state write must not re-read the whole sheet');
  assert.ok(run2Ms < run1Ms, `2nd run (${run2Ms}ms) must be faster than the cold run (${run1Ms}ms)`);
});

// Fix 1(c): the pre-upload CMS report ('Uploading ORIGINAL master...')
// must be fired, not awaited — a report that hangs (dead CMS, 3
// attempts x 15s timeout + backoff) must not stall the Drive upload.
test('deliverSaved pre-upload report does not stall the Drive upload', async t => {
  const jobRunner = require('../lib/jobRunner');
  const { drive, calls, ...ids } = createCountingDrive();
  drive.uploadFileResumable = async ({ parentId, name, filePath }) => {
    uploadStartedAt = Date.now();
    const stat = fs.statSync(filePath);
    return {
      id: 'drv_uploaded_0001',
      name,
      parents: [parentId],
      size: String(stat.size),
      webViewLink: 'https://drive.google.com/file/d/drv_uploaded_0001/view'
    };
  };

  const jobWorkDir = path.join(workRoot, 'r_drive_fireforget_01');
  fs.mkdirSync(jobWorkDir, { recursive: true });
  const videoFile = path.join(jobWorkDir, 'video.mp4');
  fs.writeFileSync(videoFile, Buffer.concat([Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109]), Buffer.alloc(4096, 1)]));

  const job = {
    jobId: 'r_drive_fireforget_01',
    runId: 'r_drive_fireforget_01',
    taskId: 'AD010',
    title: 'What Happens Seconds After Death',
    saveToDrive: true,
    deliveryDestination: 'google_drive',
    targetDurationMinutes: 1,
    channel: { id: 'c_ad', name: 'After Death' },
    drive: {
      saveToDrive: true,
      destination: 'google_drive',
      rootFolderId: ids.rootId,
      channelName: 'After Death',
      channelFolderId: ids.chFolderId,
      videosFolderId: ids.videosFolderId,
      titlesSheetId: ids.sheetId,
      targetFileName: 'AD010_video.mp4',
      taskId: 'AD010'
    }
  };

  let uploadStartedAt = 0;
  let releaseReport;
  const reportGate = new Promise(resolve => { releaseReport = resolve; });
  const report = async (stage, progress, detail) => {
    // The pre-upload report hangs: on the old code the upload waits
    // for it; on the fixed code the upload starts regardless.
    if (stage === 'video' && progress === 99 && String(detail || '').includes('Uploading ORIGINAL')) {
      await reportGate;
    }
  };
  const mockCmsClient = {
    async complete() { return { ok: true }; }
  };

  const startedAt = Date.now();
  let delivery;
  try {
    const deliveryPromise = jobRunner.deliverToDestination({
      client: mockCmsClient,
      job,
      attempt: 1,
      resolvedStyle: { engine: 'vidzeo', style: 'documentary' },
      scriptText: 'What happens in the final seconds is documented.',
      wordCount: 8,
      videoPath: videoFile,
      renderMeta: { engine: 'vidzeo', videoStyle: 'documentary' },
      forceDrive: true,
      driveOverride: drive,
      report
    });
    // Give the delivery up to 5s to reach the upload while the
    // pre-upload report is still gated (the stub Drive costs 400ms
    // per call before the report even fires).
    const deadline = Date.now() + 5000;
    while (!uploadStartedAt && Date.now() < deadline) await sleep(50);
    assert.ok(uploadStartedAt > 0, 'Drive upload must start while the pre-upload CMS report is still hanging');
    assert.ok(uploadStartedAt - startedAt < 5000, 'Drive upload must not wait out the report');
    releaseReport();
    delivery = await deliveryPromise;
  } finally {
    releaseReport?.();
  }
  assert.equal(delivery.destination, 'google_drive');
  assert.ok(delivery.driveDelivery?.fileId);
});
