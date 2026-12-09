'use strict';

// Deliver-existing-master (Dec 9, 2026 — CZ022/CZ018 re-production loop).
//
// Live cost: CZ022 was re-rendered three times and CZ018 three times
// even though verified finished masters already existed on disk. Each
// cycle re-rendered a finished video and parked again on the same full
// Drive instead of doing new work: the Drive claim path went straight
// to production because executeDriveJob never checked for an existing
// master (the CMS path's resolveClaim does — decideClaim 'deliver').
//
// These tests pin the fix, at the exact production entry point
// (runOfflineDriveQueue → claim → executeDriveJob):
//   1. a claimed title with a verified master is DELIVERED — the
//      render stub is never invoked and the master bytes on disk are
//      untouched;
//   2. no master -> production proceeds exactly as today;
//   3. a master that fails validation (0 bytes, or >= 1 MB of
//      garbage that ffprobe rejects) -> production proceeds;
//   4. a quota failure while delivering the existing master parks
//      the delivery (exact bytes) with no re-render, row UNCOMPLETED;
//   5. findExistingDriveMaster itself: valid -> path, missing /
//      too-small / unparseable -> '' (never throws).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);

// Point the worker state at a scratch dir BEFORE requiring the libs:
// lib/config.js reads MUSE_WORK_DIR at load time.
const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deliver-master-work-'));
process.env.MUSE_WORK_DIR = workRoot;

const config = require('../lib/config');
const log = require('../lib/log');
const driveClient = require('../lib/driveClient');
const driveQueue = require('../lib/driveQueue');
const { createDriveClient } = require('../lib/driveClient');

const { afterEach } = require('node:test');
afterEach(() => {
  try { config.clearActiveJob(); } catch { /* already clear */ }
});

const MIN = 60 * 1000;
const MB = 1024 * 1024;

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// A real >= 1 MB 1920x1080 video with audio, so the existing master
// passes validateVideoMaster (pattern from tests/autocontinue.test.js).
let masterVideo = '';
async function makeMasterVideo() {
  if (masterVideo) return masterVideo;
  masterVideo = path.join(workRoot, 'master-fixture.mp4');
  await execFileAsync('ffmpeg', ['-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc=duration=15:size=1920x1080:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=15',
    '-c:v', 'libx264', '-b:v', '2M', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest', masterVideo], { timeout: 120000 });
  assert.ok(fs.statSync(masterVideo).size >= 1024 * 1024, 'master fixture must be >= 1 MB');
  return masterVideo;
}

// Seed the CZ022 shape: a finished master in the same work dir the
// re-claim mints (row 2 -> drv_cz022_2), an expired quota park beside
// it (so the title is re-admitted, not excluded), and a Drive-stage
// progress file from the parked delivery attempt.
function seedMasterDir(dir, { taskId = 'CZ022', title = "The King's Washington State Dinner Speech, Explained", master = null, expiredPark = true } = {}) {
  // Times are relative to the REAL clock: the quota-park expiry is
  // evaluated against Date.now(), so a park stamped from a fixed
  // test NOW in the future would still read as fresh and exclude
  // the title from the claim.
  const nowMs = Date.now();
  const isoNow = ms => new Date(ms).toISOString();
  const jobId = path.basename(dir);
  writeFile(path.join(dir, 'drive-job.json'), JSON.stringify({
    jobId, taskId, title, channelFolderId: '', rowNumber: 2, claimedAt: isoNow(nowMs - 12 * 60 * MIN)
  }, null, 2));
  writeFile(path.join(dir, 'script.txt'), "The King's Washington State Dinner Speech, explained.\n");
  writeFile(path.join(dir, 'progress.json'), JSON.stringify({
    stage: 'Drive', progress: 95,
    detail: `95% · Uploading ${title} - ${taskId}.mp4 to Drive Videos`,
    updatedAt: isoNow(nowMs - 60 * MIN),
  }) + '\n', 'utf8');
  if (master) fs.copyFileSync(master, path.join(dir, 'video.mp4'));
  if (expiredPark) {
    writeFile(path.join(dir, 'drive-quota-parked.json'), JSON.stringify({
      jobId, taskId, title,
      neededBytes: master ? fs.statSync(master).size : 141391853,
      freeBytes: 36100895, limitBytes: 16106127360, usageBytes: 16070026465,
      parkedAt: isoNow(nowMs - 31 * MIN)
    }, null, 2));
  }
  return dir;
}

function rmJobDirs(...names) {
  for (const name of names) {
    try { fs.rmSync(path.join(workRoot, name), { recursive: true, force: true }); } catch { /* gone */ }
  }
}

// ---------------------------------------------------------------------------
// Fake Drive: one channel, in-memory sheet + a quota-aware upload stub
// (pattern from tests/autocontinue.test.js).
// ---------------------------------------------------------------------------

const WORKER = 'ag1';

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

function createFakeDrive({ quotaFreeBytes = Infinity } = {}) {
  const rootId = 'root_channels_12345';
  const chFolderId = 'ch_crown_royal_1234';
  const videosFolderId = 'vid_crown_royal_1234';
  const sheetId = 'sheet_crown_royal_1234';
  const files = new Map([
    [rootId, { id: rootId, name: 'Channels', mimeType: driveClient.FOLDER_MIME, parents: [] }],
    [chFolderId, { id: chFolderId, name: 'Crown Royal', mimeType: driveClient.FOLDER_MIME, parents: [rootId] }],
    [videosFolderId, { id: videosFolderId, name: 'Videos', mimeType: driveClient.FOLDER_MIME, parents: [chFolderId] }],
    [sheetId, { id: sheetId, name: 'Titles & Production Queue', mimeType: driveClient.SPREADSHEET_MIME, parents: [chFolderId] }]
  ]);
  let values = [driveClient.TITLE_SHEET_HEADERS];
  let nextSeq = 1;
  let quotaFree = quotaFreeBytes;
  const uploaded = [];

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
      return { source: 'sheets_api', sheetsApiDisabled: false };
    },
    async updateSheetRowValues({ spreadsheetId, rowNumber, row }) {
      const serialized = driveClient.serializeSheetRows([row]).slice(1)[0];
      const next = [...values];
      next[rowNumber - 1] = serialized;
      values = next;
      return { ok: true, source: 'sheets_api' };
    },
    async uploadFileResumable({ parentId, name, filePath, appProperties = {} }) {
      const stat = fs.statSync(filePath);
      if (stat.size > quotaFree) {
        const err = new Error(`Drive quota exceeded: need ${stat.size} bytes, ${quotaFree} bytes free`);
        err.code = driveClient.DRIVE_QUOTA_EXCEEDED;
        err.status = 403;
        err.quota = { limitBytes: null, usageBytes: 0, freeBytes: quotaFree, neededBytes: stat.size };
        throw err;
      }
      const id = `drv_uploaded_${String(nextSeq++).padStart(4, '0')}`;
      const rec = {
        id, name, mimeType: 'video/mp4', parents: [parentId],
        size: String(stat.size), appProperties,
        webViewLink: `https://drive.google.com/file/d/${id}/view`,
        modifiedTime: new Date().toISOString()
      };
      files.set(id, rec);
      uploaded.push(rec);
      return rec;
    }
  };

  const readRow = taskId => {
    const parsed = driveClient.parseSheetRows(values);
    return parsed.rows.find(r => r.taskId === taskId) || null;
  };
  return {
    rootId, chFolderId, videosFolderId, sheetId, drive, readRow, uploaded,
    setQuotaFree: bytes => { quotaFree = bytes; },
    setRows: rows => { values = [driveClient.TITLE_SHEET_HEADERS, ...rows]; },
    get values() { return values; }
  };
}

function cz022Rows() {
  return [
    sheetRow('CZ022', "The King's Washington State Dinner Speech, Explained", 'IN_PROGRESS', {
      worker: 'adeeltor', claimTime: '2026-12-08T17:09:00Z', leaseExpiry: '2026-12-08T17:55:00Z',
      attempts: '1', category: 'VIDEO', progress: '95% · Uploading to Drive Videos'
    }),
    sheetRow('CZ100', 'Fresh Title', 'QUEUED', { category: 'VIDEO' })
  ];
}

// A render stub that must NEVER run: if the fix is missing, the claim
// path re-renders and this throws with a message naming the bug.
function forbiddenRender() {
  let called = 0;
  const stub = async () => {
    called += 1;
    throw new Error('BUG: production ran even though a verified master was on disk');
  };
  stub.called = () => called;
  return stub;
}

// ---------------------------------------------------------------------------
// 1. Verified master -> delivered, never re-rendered.
// ---------------------------------------------------------------------------

test('claimed title with a verified master is delivered without re-rendering', async () => {
  const master = await makeMasterVideo();
  const dir = seedMasterDir(path.join(workRoot, 'drv_cz022_2'), { master });
  const beforeHash = sha256(path.join(dir, 'video.mp4'));
  const beforeSize = fs.statSync(path.join(dir, 'video.mp4')).size;
  const fake = createFakeDrive();
  fake.setRows(cz022Rows());
  const render = forbiddenRender();
  try {
    const run = await driveQueue.runOfflineDriveQueue({
      drive: fake.drive, rootFolderId: fake.rootId, workerName: WORKER,
      count: 1, durationMinutes: 8,
      retryUncompleted: true, queuedOnly: true,
      preferTaskIds: ['CZ022'],
      executeOfflineRender: render
    });
    assert.equal(render.called(), 0, 'production must not run when a verified master exists');
    assert.equal(run.completedCount, 1, 'the existing master must complete under the new claim');
    assert.equal(fake.readRow('CZ022').status, 'COMPLETED', 'the row settles COMPLETED');
    assert.equal(fake.uploaded.length, 1, 'exactly one upload: the existing master');
    assert.equal(Number(fake.uploaded[0].size), beforeSize, 'the uploaded file is the existing master, byte for byte');
    assert.match(fake.uploaded[0].name, /CZ022/, 'the delivered file is the CZ022 master');
    assert.equal(sha256(path.join(dir, 'video.mp4')), beforeHash, 'the master on disk was not rewritten');
    const lines = log.recentLines(300).join('\n');
    assert.match(lines, /Delivering existing verified master for CZ022 — no re-render/, 'the deliver branch is logged');
  } finally {
    rmJobDirs('drv_cz022_2');
  }
});

// ---------------------------------------------------------------------------
// 2. No master -> production proceeds exactly as today.
// ---------------------------------------------------------------------------

test('no master on disk: production proceeds as today', async () => {
  const master = await makeMasterVideo();
  const dir = seedMasterDir(path.join(workRoot, 'drv_cz022_2'));
  const fake = createFakeDrive();
  fake.setRows(cz022Rows());
  let renderCalled = 0;
  try {
    const run = await driveQueue.runOfflineDriveQueue({
      drive: fake.drive, rootFolderId: fake.rootId, workerName: WORKER,
      count: 1, durationMinutes: 8,
      retryUncompleted: true, queuedOnly: true,
      preferTaskIds: ['CZ022'],
      executeOfflineRender: async (job, workDir) => {
        renderCalled += 1;
        const videoPath = path.join(workDir, 'video.mp4');
        fs.copyFileSync(master, videoPath);
        return { videoPath };
      }
    });
    assert.equal(renderCalled, 1, 'production must run when there is no master to deliver');
    assert.equal(run.completedCount, 1, 'the fresh production completes');
    assert.equal(fake.readRow('CZ022').status, 'COMPLETED');
    assert.equal(fake.uploaded.length, 1, 'the fresh master was delivered');
  } finally {
    rmJobDirs('drv_cz022_2');
  }
});

// ---------------------------------------------------------------------------
// 3. Invalid master -> production proceeds (never blocks on a bad file).
// ---------------------------------------------------------------------------

test('zero-byte master falls through to production', async () => {
  const master = await makeMasterVideo();
  const dir = seedMasterDir(path.join(workRoot, 'drv_cz022_2'), { master });
  fs.writeFileSync(path.join(dir, 'video.mp4'), Buffer.alloc(0));
  const fake = createFakeDrive();
  fake.setRows(cz022Rows());
  let renderCalled = 0;
  try {
    const run = await driveQueue.runOfflineDriveQueue({
      drive: fake.drive, rootFolderId: fake.rootId, workerName: WORKER,
      count: 1, durationMinutes: 8,
      retryUncompleted: true, queuedOnly: true,
      preferTaskIds: ['CZ022'],
      executeOfflineRender: async (job, workDir) => {
        renderCalled += 1;
        const videoPath = path.join(workDir, 'video.mp4');
        fs.copyFileSync(master, videoPath);
        return { videoPath };
      }
    });
    assert.equal(renderCalled, 1, 'a zero-byte master is not deliverable; production must run');
    assert.equal(run.completedCount, 1);
  } finally {
    rmJobDirs('drv_cz022_2');
  }
});

test('unparseable master (>= 1 MB of garbage) falls through to production', async () => {
  const master = await makeMasterVideo();
  const dir = seedMasterDir(path.join(workRoot, 'drv_cz022_2'), { master });
  fs.writeFileSync(path.join(dir, 'video.mp4'), Buffer.alloc(2 * MB, 0x7f));
  const fake = createFakeDrive();
  fake.setRows(cz022Rows());
  let renderCalled = 0;
  try {
    const run = await driveQueue.runOfflineDriveQueue({
      drive: fake.drive, rootFolderId: fake.rootId, workerName: WORKER,
      count: 1, durationMinutes: 8,
      retryUncompleted: true, queuedOnly: true,
      preferTaskIds: ['CZ022'],
      executeOfflineRender: async (job, workDir) => {
        renderCalled += 1;
        const videoPath = path.join(workDir, 'video.mp4');
        fs.copyFileSync(master, videoPath);
        return { videoPath };
      }
    });
    assert.equal(renderCalled, 1, 'a master ffprobe rejects is not deliverable; production must run');
    assert.equal(run.completedCount, 1);
  } finally {
    rmJobDirs('drv_cz022_2');
  }
});

// ---------------------------------------------------------------------------
// 4. Quota failure while delivering the existing master parks it —
//    still no re-render.
// ---------------------------------------------------------------------------

test('quota failure delivering the existing master parks it without re-rendering', async () => {
  const master = await makeMasterVideo();
  const masterBytes = fs.statSync(master).size;
  const dir = seedMasterDir(path.join(workRoot, 'drv_cz022_2'), { master });
  const beforeHash = sha256(path.join(dir, 'video.mp4'));
  const fake = createFakeDrive({ quotaFreeBytes: 1 * MB }); // Drive is full.
  fake.setRows(cz022Rows());
  const render = forbiddenRender();
  try {
    const run = await driveQueue.runOfflineDriveQueue({
      drive: fake.drive, rootFolderId: fake.rootId, workerName: WORKER,
      count: 1, durationMinutes: 8,
      retryUncompleted: true, queuedOnly: true,
      preferTaskIds: ['CZ022'],
      executeOfflineRender: render
    });
    assert.equal(render.called(), 0, 'a quota failure must not trigger a re-render either');
    assert.equal(run.completedCount, 0, 'nothing completes on a full Drive');
    assert.equal(run.failedCount, 1, 'the delivery is recorded as failed/parked');
    assert.equal(fake.uploaded.length, 0, 'nothing was uploaded');
    assert.equal(fake.readRow('CZ022').status, 'UNCOMPLETED', 'the row settles UNCOMPLETED for retry');
    const park = JSON.parse(fs.readFileSync(path.join(dir, 'drive-quota-parked.json'), 'utf8'));
    assert.equal(park.taskId, 'CZ022');
    assert.equal(park.neededBytes, masterBytes, 'the park records the exact bytes the existing master needs');
    assert.equal(park.freeBytes, 1 * MB);
    assert.equal(sha256(path.join(dir, 'video.mp4')), beforeHash, 'the master on disk was not rewritten');
  } finally {
    rmJobDirs('drv_cz022_2');
  }
});

// ---------------------------------------------------------------------------
// 5. findExistingDriveMaster unit pins.
// ---------------------------------------------------------------------------

test('findExistingDriveMaster returns the path only for a valid master', async () => {
  const master = await makeMasterVideo();
  const job = { jobId: 'drv_cz022_2', taskId: 'CZ022', title: 'T', targetDurationMinutes: 8, videoStyle: 'documentary' };
  const dir = path.join(workRoot, 'probe-cz022');
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(await driveQueue.findExistingDriveMaster(job, dir), '', 'no file -> empty');
  fs.writeFileSync(path.join(dir, 'video.mp4'), Buffer.alloc(0));
  assert.equal(await driveQueue.findExistingDriveMaster(job, dir), '', 'zero bytes -> empty');
  fs.writeFileSync(path.join(dir, 'video.mp4'), Buffer.alloc(2 * MB, 0x7f));
  assert.equal(await driveQueue.findExistingDriveMaster(job, dir), '', 'garbage -> empty');
  fs.copyFileSync(master, path.join(dir, 'video.mp4'));
  assert.equal(
    await driveQueue.findExistingDriveMaster(job, dir),
    path.join(dir, 'video.mp4'),
    'a real 1920x1080 master with audio is delivered'
  );
  fs.rmSync(dir, { recursive: true, force: true });
});
