'use strict';

// Autocontinue + hungry queue claiming (Dec 8, 2026 — VE010).
//
// Live cost: VE010 ("How Every GTA Villain Died") was at 74% render
// when its sheet lease expired during a daemon outage. The job was
// dropped, the worker moved on to a fresh After Death video, and the
// 74% of verified local work sat stranded — the orphan scan only
// covers FINISHED masters, so an in-progress job with checkpoints
// but no live claim was invisible to the poll loop. The same night
// the daemon produced one video in hours (CR013) while three
// finished masters waited on a full Drive, because nothing
// re-attempted a claim the moment a job settled.
//
// These tests pin the third auto-recovery pillar:
//   1. stuck in-progress jobs are found (verified checkpoints, no
//      finished master, no live claim) — including lease-lost
//      tombstoned dirs, whose checkpoints are adoptable;
//   2. finished masters with no delivery receipt come first,
//      including the killed-between-render-and-delivery shape
//      (stage 'video', 99%, stale progress) — and a completed job
//      no longer looks orphaned (stage 'completed');
//   3. the claim scan prefers a stuck title over a fresh QUEUED row
//      in the stuck divert only, and quota-parked titles are
//      excluded until their park expires;
//   4. a quota-exceeded delivery parks (exact free/needed bytes,
//      master kept, row UNCOMPLETED) and the queue moves on to the
//      next deliverable job;
//   5. the quota gate blocks the upload init itself (no init
//      attempted) and a race 403 at init is tagged, not retried;
//   6. a row at MAX_CLAIM_ATTEMPTS is logged loudly, never silently
//      skipped; hungry claiming re-claims back-to-back with no wait
//      and warms the next scan only when bounded.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);

// Point the worker state at a scratch dir BEFORE requiring the libs:
// lib/config.js reads MUSE_WORK_DIR at load time.
const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'autocontinue-work-'));
process.env.MUSE_WORK_DIR = workRoot;

const config = require('../lib/config');
const log = require('../lib/log');
const driveClient = require('../lib/driveClient');
const driveQueue = require('../lib/driveQueue');
const { findOrphanedDriveDeliveries } = require('../lib/jobRunner');
const autocontinue = require('../lib/autocontinue');
const { createDriveClient } = require('../lib/driveClient');

const { afterEach } = require('node:test');
afterEach(() => {
  try { config.clearActiveJob(); } catch { /* already clear */ }
});

const NOW = Date.parse('2026-12-08T06:00:00Z');
const iso = ms => new Date(ms).toISOString();
const MIN = 60 * 1000;
const MB = 1024 * 1024;

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function writeDummy(file, bytes = 2048, fill = 1) {
  writeFile(file, Buffer.alloc(bytes, fill));
}

function writeProgress(dir, { stage = 'Drive', progress = 95, mtimeMs = NOW, detail = null } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'progress.json');
  fs.writeFileSync(file, JSON.stringify({
    stage, progress,
    detail: detail ?? `${progress}% · Uploading Test - VE016.mp4 to Drive Videos`,
    updatedAt: iso(mtimeMs),
  }) + '\n', 'utf8');
  fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
  return file;
}

// A real ≥1 MB 1920x1080 video with audio, so the stub render's
// master passes validateVideoMaster (pattern from
// tests/resume-across-reclaim.test.js).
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

// Seed a stuck in-progress dir: the VE010 shape — verified media
// checkpoints, narration, a lease-lost tombstone, NO finished master
// (a master would make it orphan territory, not stuck-progress).
function seedStuckDir(dir, { taskId = 'VE010', title = 'How Every GTA Villain Died', verifiedShots = 3, leaseLost = true } = {}) {
  writeFile(path.join(dir, 'drive-job.json'), JSON.stringify({
    jobId: path.basename(dir), taskId, title, channelFolderId: '', rowNumber: 5, claimedAt: iso(NOW - 5 * 60 * MIN)
  }, null, 2));
  writeFile(path.join(dir, 'script.txt'), 'The villains of GTA, and how each one died.\n');
  const shots = {};
  for (let i = 0; i < verifiedShots; i++) {
    const assetPath = `footage/shot-${i + 1}.mp4`;
    shots[String(i)] = { assetType: 'video', assetPath, source: `https://commons.wikimedia.org/wiki/File:GTA${i + 1}.webm`, query: `gta villain ${i + 1}`, beat: 'beat' };
    writeDummy(path.join(dir, 'documentary-project', 'public', assetPath), 2048, (i % 250) + 1);
  }
  writeFile(path.join(dir, 'documentary-project', 'media-checkpoint.json'), JSON.stringify({ shots }));
  if (leaseLost) {
    writeFile(path.join(dir, 'lease-lost.json'), JSON.stringify({ jobId: path.basename(dir), taskId, title, reason: 'expired' }));
  }
  writeProgress(dir, { stage: 'video', progress: 74, detail: '74% · Rendered frame 3047/19108', mtimeMs: NOW - 30 * MIN });
  return dir;
}

// --- findStuckDriveJobs ----------------------------------------------------

test('stuck scan finds the VE010 shape: checkpoints, no master, lease-lost tombstone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-ve010-'));
  try {
    seedStuckDir(path.join(dir, 'drv_ve010_5'));
    const found = autocontinue.findStuckDriveJobs(dir, { nowMs: NOW });
    assert.equal(found.length, 1, 'the tombstoned dir with checkpoints must be found');
    assert.equal(found[0].jobId, 'drv_ve010_5');
    assert.equal(found[0].taskId, 'VE010');
    assert.equal(found[0].mediaShots, 3);
    assert.equal(found[0].hasLeaseLost, true, 'the tombstone is reported, not a reason to skip');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stuck scan skips finished masters, delivered jobs, live jobs, and checkpoint-less dirs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-skip-'));
  try {
    // Finished master: orphan territory, not stuck-progress.
    const masterDir = path.join(dir, 'drv_ve016_8');
    seedStuckDir(masterDir, { taskId: 'VE016', title: 'Why GTA 6 NPCs Feel Unbelievably Real', leaseLost: false });
    writeDummy(path.join(masterDir, 'video.mp4'), 2 * MB, 3);
    // Delivered already.
    const doneDir = path.join(dir, 'drv_ve017_9');
    seedStuckDir(doneDir, { taskId: 'VE017', title: 'Done already', leaseLost: false });
    writeFile(path.join(doneDir, 'drive-delivered.json'), JSON.stringify({ jobId: 'drv_ve017_9' }));
    // Live job (active marker points at it).
    const liveDir = path.join(dir, 'drv_ve018_10');
    seedStuckDir(liveDir, { taskId: 'VE018', title: 'Live right now', leaseLost: false });
    // Script only, no verified media: not enough to resume from.
    const scriptDir = path.join(dir, 'drv_ve019_11');
    writeFile(path.join(scriptDir, 'drive-job.json'), JSON.stringify({ jobId: 'drv_ve019_11', taskId: 'VE019', title: 'Script only' }));
    writeFile(path.join(scriptDir, 'script.txt'), 'Only a script.\n');
    // Checkpoint with missing assets: 0 verified shots.
    const emptyDir = path.join(dir, 'drv_ve020_12');
    writeFile(path.join(emptyDir, 'drive-job.json'), JSON.stringify({ jobId: 'drv_ve020_12', taskId: 'VE020', title: 'No assets' }));
    writeFile(path.join(emptyDir, 'documentary-project', 'media-checkpoint.json'), JSON.stringify({
      shots: { 0: { assetType: 'video', assetPath: 'footage/gone.mp4' } }
    }));
    const found = autocontinue.findStuckDriveJobs(dir, { nowMs: NOW, activeJobIds: new Set(['drv_ve018_10']) });
    assert.deepEqual(found.map(f => f.jobId), [], 'none of the four shapes is a stuck in-progress job');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stuck scan skips a fresh quota park and re-admits it after the park expires', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-park-'));
  try {
    const stuck = seedStuckDir(path.join(dir, 'drv_ve010_5'));
    autocontinue.writeQuotaPark(stuck, {
      jobId: 'drv_ve010_5', taskId: 'VE010', title: 'How Every GTA Villain Died',
      neededBytes: 239 * MB, freeBytes: 130 * MB, limitBytes: 16 * 1024 * MB, usageBytes: 15 * 1024 * MB,
      parkedAt: iso(NOW - 5 * MIN)
    });
    assert.equal(autocontinue.findStuckDriveJobs(dir, { nowMs: NOW }).length, 0, 'fresh park hides the job');
    assert.equal(autocontinue.findStuckDriveJobs(dir, { nowMs: NOW + 31 * MIN }).length, 1, 'expired park re-admits it');
    const parks = autocontinue.readQuotaParks(dir, { nowMs: NOW });
    assert.equal(parks.has('VE010'), true, 'the park is indexed by task id');
    assert.equal(parks.get('VE010').neededBytes, 239 * MB);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stuck scan orders oldest first and the priority order is orphans, then stuck', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-order-'));
  try {
    const older = seedStuckDir(path.join(dir, 'drv_ve010_5'));
    writeProgress(older, { stage: 'video', progress: 74, detail: '74% · Rendered', mtimeMs: NOW - 120 * MIN });
    const newer = seedStuckDir(path.join(dir, 'drv_ve011_6'), { taskId: 'VE011', title: 'Newer stuck' });
    writeProgress(newer, { stage: 'video', progress: 40, detail: '40% · Rendering', mtimeMs: NOW - 10 * MIN });
    const found = autocontinue.findStuckDriveJobs(dir, { nowMs: NOW });
    assert.deepEqual(found.map(f => f.jobId), ['drv_ve010_5', 'drv_ve011_6'], 'oldest stuck job first');
    const ordered = autocontinue.orderStuckWork({
      orphans: [{ jobId: 'drv_ve016_8', taskId: 'VE016', title: 'Orphan', updatedAt: iso(NOW - 200 * MIN) }],
      stuckJobs: found
    });
    assert.deepEqual(ordered.items.map(i => i.jobId), ['drv_ve016_8', 'drv_ve010_5', 'drv_ve011_6'], 'orphans before stuck jobs');
    assert.deepEqual(ordered.taskIds, ['VE016', 'VE010', 'VE011']);
    assert.equal(ordered.total, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- orphan scan: third shape + park + completed ---------------------------

test('orphan scan finds a master killed between render end and delivery (stale 99%)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orphan-stale-'));
  try {
    const job = path.join(dir, 'drv_cr013_9');
    writeProgress(job, { stage: 'video', progress: 99, detail: '99% · Render complete, validating master', mtimeMs: NOW - 11 * MIN });
    writeDummy(path.join(job, 'video.mp4'), 2 * MB, 4);
    assert.equal(findOrphanedDriveDeliveries(dir, { nowMs: NOW }).length, 1, 'stale 99% master is an orphan');
    // A live validation writes progress far more often than 10 min.
    writeProgress(job, { stage: 'video', progress: 99, detail: '99% · Render complete, validating master', mtimeMs: NOW - 2 * MIN });
    assert.equal(findOrphanedDriveDeliveries(dir, { nowMs: NOW }).length, 0, 'fresh 99% master is still live, not an orphan');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('orphan scan skips a quota-parked master until the park expires', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orphan-park-'));
  try {
    const job = path.join(dir, 'drv_ve016_8');
    writeProgress(job, { stage: 'Drive', progress: 95, mtimeMs: NOW - 60 * MIN });
    writeDummy(path.join(job, 'video.mp4'), 2 * MB, 5);
    assert.equal(findOrphanedDriveDeliveries(dir, { nowMs: NOW }).length, 1, 'unparked orphan is found');
    autocontinue.writeQuotaPark(job, {
      jobId: 'drv_ve016_8', taskId: 'VE016', title: 'Why GTA 6 NPCs Feel Unbelievably Real',
      neededBytes: 169 * MB, freeBytes: 130 * MB, parkedAt: iso(NOW - MIN)
    });
    assert.equal(findOrphanedDriveDeliveries(dir, { nowMs: NOW }).length, 0, 'fresh park hides the orphan');
    assert.equal(findOrphanedDriveDeliveries(dir, { nowMs: NOW + 31 * MIN }).length, 1, 'expired park re-admits it');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('orphan scan ignores a completed job (stage completed)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orphan-done-'));
  try {
    const job = path.join(dir, 'drv_nb019_16');
    writeProgress(job, { stage: 'completed', progress: 100, detail: '100% · Saved in Drive Videos (NB019.mp4)', mtimeMs: NOW - 60 * MIN });
    writeDummy(path.join(job, 'video.mp4'), 2 * MB, 6);
    assert.equal(findOrphanedDriveDeliveries(dir, { nowMs: NOW }).length, 0, 'a completed job must not divert the loop');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- claim ordering: preference + exclusion --------------------------------

function classifiedEntry(taskId, title, category, extra = {}) {
  return {
    row: { taskId, title, attempts: extra.attempts ?? '', rowNumber: extra.rowNumber ?? 1 },
    classification: { category, queuedPriority: extra.queuedPriority ?? false, pickable: true }
  };
}

test('claim order prefers a stuck title over fresh QUEUED rows only when asked', () => {
  const entries = [
    classifiedEntry('VE100', 'Fresh Title', 'PENDING', { queuedPriority: true }),
    classifiedEntry('VE010', 'How Every GTA Villain Died', 'UNCOMPLETED', { attempts: '1' })
  ];
  const def = driveClient.orderedSheetCandidates(entries, { queuedOnly: true, retryUncompleted: true });
  assert.deepEqual(def.map(e => e.row.taskId), ['VE100', 'VE010'], 'default order is unchanged: QUEUED first');
  const pref = driveClient.orderedSheetCandidates(entries, { queuedOnly: true, retryUncompleted: true, preferTaskIds: ['VE010'] });
  assert.deepEqual(pref.map(e => e.row.taskId), ['VE010', 'VE100'], 'the stuck title wins in the divert');
  const byTitle = driveClient.orderedSheetCandidates(entries, { queuedOnly: true, retryUncompleted: true, preferTitles: ['how every gta villain died'] });
  assert.deepEqual(byTitle.map(e => e.row.taskId), ['VE010', 'VE100'], 'preference also matches by title');
});

test('claim order excludes quota-parked titles and never boosts a max-attempts row', () => {
  const entries = [
    classifiedEntry('VE016', 'Parked Title', 'UNCOMPLETED', { attempts: '1' }),
    classifiedEntry('VE100', 'Fresh Title', 'PENDING', { queuedPriority: true }),
    classifiedEntry('VE009', 'Maxed Title', 'UNCOMPLETED', { attempts: '3' })
  ];
  const picked = driveClient.orderedSheetCandidates(entries, {
    queuedOnly: true, retryUncompleted: true,
    preferTaskIds: ['VE016', 'VE009'], excludeTaskIds: ['VE016']
  });
  assert.deepEqual(picked.map(e => e.row.taskId), ['VE100'], 'parked is excluded; max-attempts is capped out even when preferred');
});

// --- hungry pre-warm bound ---------------------------------------------------

test('shouldWarmNextDriveScan warms only on a settle with nothing already running or cached', () => {
  assert.equal(autocontinue.shouldWarmNextDriveScan({ ranJob: true, scanRunning: false, hasCandidate: false }), true);
  assert.equal(autocontinue.shouldWarmNextDriveScan({ ranJob: false, scanRunning: false, hasCandidate: false }), false, 'no settle, no warm');
  assert.equal(autocontinue.shouldWarmNextDriveScan({ ranJob: true, scanRunning: true, hasCandidate: false }), false, 'a scan is already running');
  assert.equal(autocontinue.shouldWarmNextDriveScan({ ranJob: true, scanRunning: false, hasCandidate: true }), false, 'a candidate is already cached');
});

// ---------------------------------------------------------------------------
// Fake Drive: one channel, in-memory sheet (pattern from
// tests/resume-across-reclaim.test.js) + a quota-aware upload stub.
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
  const chFolderId = 'ch_vi_explainers_1234';
  const videosFolderId = 'vid_vi_explainers_1234';
  const sheetId = 'sheet_vi_explainers_1234';
  const files = new Map([
    [rootId, { id: rootId, name: 'Channels', mimeType: driveClient.FOLDER_MIME, parents: [] }],
    [chFolderId, { id: chFolderId, name: 'VI Explainers', mimeType: driveClient.FOLDER_MIME, parents: [rootId] }],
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
        // The real client tags this with the typed code and the quota
        // payload on err.quota; the fake mirrors that contract exactly
        // (size check before any init).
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

function readMediaCheckpoint(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'documentary-project', 'media-checkpoint.json'), 'utf8'));
}

function rmJobDirs(...names) {
  for (const name of names) {
    try { fs.rmSync(path.join(workRoot, name), { recursive: true, force: true }); } catch { /* gone */ }
  }
}

function renderStubFactory(master) {
  return async (job, workDir) => {
    const videoPath = path.join(workDir, 'video.mp4');
    fs.copyFileSync(master, videoPath);
    return { videoPath };
  };
}

// ---------------------------------------------------------------------------
// 1. End to end: the VE010 stuck job is re-claimed (preferred) and resumes
//    from its adopted checkpoints instead of restarting from scratch.
// ---------------------------------------------------------------------------

test('stuck VE010 is re-claimed with preference and resumes from adopted checkpoints', async () => {
  const master = await makeMasterVideo();
  const priorDir = path.join(workRoot, 'drv_ve010_5');
  seedStuckDir(priorDir);
  const priorShots = readMediaCheckpoint(priorDir).shots;
  const fake = createFakeDrive();
  fake.setRows([
    sheetRow('VE010', 'How Every GTA Villain Died', 'IN_PROGRESS', {
      worker: 'adeeltor', claimTime: '2026-12-08T01:09:34Z', leaseExpiry: '2026-12-08T01:55:50Z',
      attempts: '1', category: 'VIDEO', progress: '74% · Rendered frame 3047/19108'
    }),
    sheetRow('VE100', 'Fresh Title', 'QUEUED', { category: 'VIDEO' })
  ]);
  let claimedJob = null;
  try {
    const run = await driveQueue.runOfflineDriveQueue({
      drive: fake.drive, rootFolderId: fake.rootId, workerName: WORKER,
      count: 1, durationMinutes: 8,
      retryUncompleted: true, queuedOnly: true, // the live daemon's Drive-pass flags
      preferTaskIds: ['VE010'],
      executeOfflineRender: async (job, workDir) => {
        claimedJob = job;
        return renderStubFactory(master)(job, workDir);
      }
    });
    assert.equal(run.completedCount, 1, 'the stuck title must complete under the new claim');
    assert.equal(claimedJob.jobId, 'drv_ve010_2', 'the re-claim is a NEW job id at row 2');
    const newDir = path.join(workRoot, 'drv_ve010_2');
    assert.deepEqual(readMediaCheckpoint(newDir).shots, priorShots, 'all 3 verified media shots were adopted, not re-sourced');
    assert.equal(fs.existsSync(path.join(newDir, 'lease-lost.json')), false, 'the tombstone is never copied into the new attempt');
    assert.equal(fake.readRow('VE010').status, 'COMPLETED', 'the row settles COMPLETED');
    assert.equal(fake.uploaded.length, 1, 'the master was delivered');
    assert.match(fake.uploaded[0].name, /VE010/, 'the delivered file is the VE010 master');
    const superseded = JSON.parse(fs.readFileSync(path.join(priorDir, 'superseded-by.json'), 'utf8'));
    assert.equal(superseded.by, 'drv_ve010_2', 'the old dir is marked superseded by the new attempt');
    const stuckNow = autocontinue.findStuckDriveJobs(workRoot, { nowMs: NOW });
    assert.equal(stuckNow.some(f => f.jobId === 'drv_ve010_5'), false, 'the superseded dir is no longer stuck work');
    assert.equal(stuckNow.some(f => f.jobId === 'drv_ve010_2'), false, 'the completed dir is not stuck work either');
    const lines = log.recentLines(300).join('\n');
    assert.match(lines, /Adopted prior attempt drv_ve010_5 checkpoints into drv_ve010_2/, 'adoption is logged');
  } finally {
    rmJobDirs('drv_ve010_2', 'drv_ve010_5');
  }
});

test('without preference the fresh QUEUED title wins and the stuck job is left alone', async () => {
  const master = await makeMasterVideo();
  const priorDir = path.join(workRoot, 'drv_ve010_5');
  seedStuckDir(priorDir);
  const fake = createFakeDrive();
  fake.setRows([
    sheetRow('VE010', 'How Every GTA Villain Died', 'IN_PROGRESS', {
      worker: 'adeeltor', claimTime: '2026-12-08T01:09:34Z', leaseExpiry: '2026-12-08T01:55:50Z',
      attempts: '1', category: 'VIDEO', progress: '74% · Rendered frame 3047/19108'
    }),
    sheetRow('VE100', 'Fresh Title', 'QUEUED', { category: 'VIDEO' })
  ]);
  let claimedJob = null;
  try {
    const run = await driveQueue.runOfflineDriveQueue({
      drive: fake.drive, rootFolderId: fake.rootId, workerName: WORKER,
      count: 1, durationMinutes: 8,
      retryUncompleted: true, queuedOnly: true, // the live daemon's Drive-pass flags
      executeOfflineRender: async (job, workDir) => {
        claimedJob = job;
        return renderStubFactory(master)(job, workDir);
      }
    });
    assert.equal(run.completedCount, 1);
    assert.equal(claimedJob.taskId, 'VE100', 'default order is unchanged: QUEUED first');
    assert.equal(fs.existsSync(path.join(workRoot, 'drv_ve010_2')), false, 'the stuck title was not re-claimed without preference');
    // The scan's repair demotes the expired-lease row to UNCOMPLETED
    // (pickable again) — but the default pass still did not claim it.
    assert.equal(fake.readRow('VE010').status, 'UNCOMPLETED', 'the stuck row was demoted by the repair, not claimed');
  } finally {
    rmJobDirs('drv_ve100_2', 'drv_ve010_5');
  }
});

// ---------------------------------------------------------------------------
// 2. Hungry claiming: back-to-back runs complete two jobs with no poll
//    wait, and a completed job no longer looks orphaned.
// ---------------------------------------------------------------------------

test('hungry claiming: two back-to-back count:1 runs complete two jobs, no idle wait', async () => {
  const master = await makeMasterVideo();
  const fake = createFakeDrive();
  fake.setRows([
    sheetRow('VE100', 'Fresh Title One', 'QUEUED', { category: 'VIDEO' }),
    sheetRow('VE101', 'Fresh Title Two', 'QUEUED', { category: 'VIDEO' })
  ]);
  const render = renderStubFactory(master);
  try {
    const first = await driveQueue.runOfflineDriveQueue({
      drive: fake.drive, rootFolderId: fake.rootId, workerName: WORKER,
      count: 1, durationMinutes: 8, retryUncompleted: true, queuedOnly: true, executeOfflineRender: render
    });
    assert.equal(first.completedCount, 1, 'first run completes the first job');
    assert.equal(fake.readRow('VE100').status, 'COMPLETED');
    // A completed job's local progress says 'completed', so the orphan
    // scan must not see it — otherwise the divert would re-scan it
    // every minute forever.
    const orphansAfterFirst = findOrphanedDriveDeliveries(workRoot, { nowMs: Date.now() });
    assert.equal(orphansAfterFirst.some(o => o.jobId === 'drv_ve100_2'), false, 'the completed job is not an orphan');
    const firstProgress = JSON.parse(fs.readFileSync(path.join(workRoot, 'drv_ve100_2', 'progress.json'), 'utf8'));
    assert.equal(firstProgress.stage, 'completed');
    assert.equal(firstProgress.progress, 100);
    // No sleep, no poll wait between the settle and the next claim:
    // the second run is invoked immediately after the first resolves.
    const second = await driveQueue.runOfflineDriveQueue({
      drive: fake.drive, rootFolderId: fake.rootId, workerName: WORKER,
      count: 1, durationMinutes: 8, retryUncompleted: true, queuedOnly: true, executeOfflineRender: render
    });
    assert.equal(second.completedCount, 1, 'the next claim is attempted immediately after the settle');
    assert.equal(fake.readRow('VE101').status, 'COMPLETED');
    assert.equal(fake.uploaded.length, 2, 'both jobs were delivered');
  } finally {
    rmJobDirs('drv_ve100_2', 'drv_ve101_3');
  }
});

// ---------------------------------------------------------------------------
// 3. Max-attempts rows are logged loudly, never silently skipped.
// ---------------------------------------------------------------------------

test('max-attempts row is logged loudly once per pass, not silently skipped', async () => {
  const fake = createFakeDrive();
  fake.setRows([
    sheetRow('VE009', 'Maxed Title', 'UNCOMPLETED', { attempts: '3', category: 'VIDEO' })
  ]);
  const run = await driveQueue.runOfflineDriveQueue({
    drive: fake.drive, rootFolderId: fake.rootId, workerName: WORKER,
    count: 1, durationMinutes: 8, retryUncompleted: true, queuedOnly: true, executeOfflineRender: renderStubFactory(await makeMasterVideo())
  });
  assert.equal(run.completedCount, 0, 'nothing is pickable');
  assert.equal(run.failedCount, 0, 'nothing failed either');
  // recentLines is an in-memory ring: search the tail directly (a
  // before/after slice is wrong once the ring window slides).
  const lines = log.recentLines(500).join('\n');
  assert.match(lines, /MAX-ATTEMPTS: VE009 "Maxed Title" is at 3\/3 attempts/, 'the row is named with its attempt count');
  assert.match(lines, /resets attempts in the sheet/, 'the human action is named');
});

// ---------------------------------------------------------------------------
// 4. Quota: a full Drive parks the delivery (exact bytes) and the queue
//    moves on to the next deliverable job; the park re-admits on expiry.
// ---------------------------------------------------------------------------

test('quota-exceeded delivery parks and the queue moves on to the next job', async () => {
  const master = await makeMasterVideo();
  const masterBytes = fs.statSync(master).size;
  const fake = createFakeDrive({ quotaFreeBytes: 1 * MB }); // Drive is full: 1 MB free.
  fake.setRows([
    sheetRow('VE016', 'Why GTA 6 NPCs Feel Unbelievably Real', 'QUEUED', { category: 'VIDEO' }),
    sheetRow('VE100', 'Fresh Title', 'QUEUED', { category: 'VIDEO' })
  ]);
  const render = renderStubFactory(master);
  try {
    const first = await driveQueue.runOfflineDriveQueue({
      drive: fake.drive, rootFolderId: fake.rootId, workerName: WORKER,
      count: 1, durationMinutes: 8, retryUncompleted: true, queuedOnly: true, executeOfflineRender: render
    });
    assert.equal(first.failedCount, 1, 'the VE016 delivery fails');
    assert.equal(first.failed[0].taskId, 'VE016');
    assert.equal(first.failed[0].quotaParked, true, 'the failure is flagged quota-parked');
    assert.equal(first.failed[0].quota.neededBytes, masterBytes, 'the park records the exact bytes needed');
    assert.equal(first.failed[0].quota.freeBytes, 1 * MB, 'the park records the exact bytes free');
    // The master is never re-rendered: it stays on disk, the row goes
    // UNCOMPLETED (the attempt really happened), and the log says the
    // numbers once.
    const ve016Dir = path.join(workRoot, 'drv_ve016_2');
    assert.ok(fs.existsSync(path.join(ve016Dir, 'video.mp4')), 'the master is kept on disk');
    assert.equal(fake.readRow('VE016').status, 'UNCOMPLETED', 'the row settles UNCOMPLETED, not QUEUED');
    const park = JSON.parse(fs.readFileSync(path.join(ve016Dir, 'drive-quota-parked.json'), 'utf8'));
    assert.equal(park.neededBytes, masterBytes);
    assert.equal(park.freeBytes, 1 * MB);
    const lines = log.recentLines(400).join('\n');
    assert.match(lines, new RegExp(`QUOTA PARKED VE016.*need ${masterBytes} bytes, ${1 * MB} bytes free`), 'the park is logged once with exact bytes');
    // The orphan scan must not see the parked master while the park is fresh.
    const parkedOrphans = findOrphanedDriveDeliveries(workRoot, { nowMs: Date.now() });
    assert.equal(parkedOrphans.some(o => o.jobId === 'drv_ve016_2'), false, 'the parked master is hidden from the orphan scan');
    // And the queue moves on: the next run claims VE100, not VE016.
    fake.setQuotaFree(Infinity); // space was freed for the next job
    const second = await driveQueue.runOfflineDriveQueue({
      drive: fake.drive, rootFolderId: fake.rootId, workerName: WORKER,
      count: 1, durationMinutes: 8, retryUncompleted: true, queuedOnly: true, executeOfflineRender: render
    });
    assert.equal(second.completedCount, 1, 'the queue moved on to the next deliverable job');
    assert.equal(fake.readRow('VE100').status, 'COMPLETED');
    assert.equal(fake.uploaded.length, 1, 'only VE100 was uploaded');
    assert.match(fake.uploaded[0].name, /VE100/);
    // After the park expires, the VE016 master is visible again.
    const laterOrphans = findOrphanedDriveDeliveries(workRoot, { nowMs: Date.now() + 31 * MIN });
    assert.equal(laterOrphans.some(o => o.jobId === 'drv_ve016_2'), true, 'the park expiry re-admits the master');
  } finally {
    rmJobDirs('drv_ve016_2', 'drv_ve100_3');
  }
});

// ---------------------------------------------------------------------------
// 5. Quota gate on the real client (mocked fetch): the init is never
//    attempted when free < needed, and a race 403 at init is typed,
//    not retried.
// ---------------------------------------------------------------------------

function makeQuotaFetch({ limitBytes, usageBytes, initQuotaError = false }) {
  let initCalls = 0;
  let chunkCalls = 0;
  const sessions = new Map();
  const uploadedById = new Map();
  // apiJson reads res.text() and JSON.parses it — text() must carry
  // the same payload as json(), or the body is lost.
  const respond = (status, payload, headers = {}) => ({
    ok: status >= 200 && status < 300, status,
    headers: { get: name => headers[String(name).toLowerCase()] ?? null },
    json: async () => payload,
    text: async () => JSON.stringify(payload)
  });
  const fetchImpl = async (url, options = {}) => {
    const method = String(options.method || 'GET').toUpperCase();
    const u = String(url);
    if (u.includes('/drive/v3/about')) {
      return respond(200, { storageQuota: { limit: String(limitBytes), usage: String(usageBytes) } });
    }
    if (u.includes('/upload/drive/v3/files?uploadType=resumable') && method === 'POST') {
      initCalls += 1;
      if (initQuotaError) {
        return respond(403, { error: { code: 403, message: 'The user\'s Drive storage quota has been exceeded.' } });
      }
      const sessionUri = `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=qsess${initCalls}`;
      // Capture the init metadata: the post-upload verification calls
      // getFile(id) and requires parents + size, so the session must
      // remember what the init declared. authedFetch wraps headers in
      // a Headers instance, so read them through new Headers().
      let parentId = 'vid_parent';
      let totalBytes = 0;
      let fileName = 'Test - VE016.mp4';
      try {
        const meta = JSON.parse(String(options.body || '{}'));
        if (Array.isArray(meta.parents) && meta.parents[0]) parentId = meta.parents[0];
        if (meta.name) fileName = meta.name;
      } catch { /* metadata is best-effort */ }
      totalBytes = Number(new Headers(options.headers || {}).get('X-Upload-Content-Length')) || 0;
      sessions.set(sessionUri, { received: 0, parentId, totalBytes, fileName });
      return respond(200, {}, { location: sessionUri });
    }
    if (u.includes('upload_id=qsess') && method === 'PUT') {
      chunkCalls += 1;
      const session = sessions.get(u);
      if (session) session.received += 1;
      // The Content-Range header is the authoritative total — take
      // the size from it so the verification record is exact even if
      // the init header was missed.
      const rangeTotal = Number(new Headers(options.headers || {}).get('Content-Range')?.split('/')?.[1]) || 0;
      const totalBytes = rangeTotal || session?.totalBytes || 0;
      const rec = {
        id: 'file_quota_test', name: session?.fileName || 'Test - VE016.mp4',
        parents: [session?.parentId || 'vid_parent'], size: String(totalBytes),
        trashed: false, webViewLink: 'https://drive.google.com/file/d/file_quota_test/view'
      };
      uploadedById.set(rec.id, rec);
      return respond(200, rec);
    }
    if (u.includes('/drive/v3/files') && method === 'GET') {
      // getFile(id) — the post-upload parent/size verification — must
      // return the uploaded record; findByQuery (?q=) returns no match.
      const m = u.match(/\/drive\/v3\/files\/([^?\/]+)/);
      if (m) {
        const rec = uploadedById.get(decodeURIComponent(m[1]));
        if (rec) return respond(200, rec);
        return respond(404, { error: { message: 'not found' } });
      }
      return respond(200, { files: [] });
    }
    return respond(404, { error: { message: 'not found' } });
  };
  return { fetchImpl, counts: () => ({ initCalls, chunkCalls }) };
}

test('quota gate blocks the upload init when free < needed (no init attempted)', async () => {
  const { fetchImpl, counts } = makeQuotaFetch({ limitBytes: 100 * MB, usageBytes: 95 * MB }); // 5 MB free
  const client = createDriveClient({ accessToken: 'fake-token', fetchImpl });
  const file = path.join(workRoot, 'gate-20mb.bin');
  writeFile(file, Buffer.alloc(20 * MB, 2));
  let caught = null;
  try {
    await client.uploadFileResumable({ parentId: 'vid_parent', name: 'Test - VE016.mp4', filePath: file });
  } catch (err) { caught = err; }
  assert.ok(caught, 'the upload must fail');
  assert.equal(caught.code, driveClient.DRIVE_QUOTA_EXCEEDED, 'the error is typed quota, not a generic 403');
  assert.equal(caught.quota.neededBytes, 20 * MB);
  assert.equal(caught.quota.freeBytes, 5 * MB);
  assert.equal(counts().initCalls, 0, 'the gate blocks the init itself — no session was created');
  assert.equal(counts().chunkCalls, 0, 'no bytes were sent');
  fs.rmSync(file, { force: true });
});

test('quota gate lets a fitting upload through, and a race 403 at init is typed not retried', async () => {
  const small = path.join(workRoot, 'gate-2mb.bin');
  writeFile(small, Buffer.alloc(2 * MB, 3));
  // Fitting upload: 2 MB against 5 MB free.
  const okFetch = makeQuotaFetch({ limitBytes: 100 * MB, usageBytes: 95 * MB });
  const okClient = createDriveClient({ accessToken: 'fake-token', fetchImpl: okFetch.fetchImpl });
  const uploaded = await okClient.uploadFileResumable({ parentId: 'vid_parent', name: 'Test - VE100.mp4', filePath: small });
  assert.equal(uploaded.id, 'file_quota_test');
  assert.equal(okFetch.counts().initCalls, 1, 'the init ran once for a fitting file');
  // Race: the gate passed but the init itself returned a quota 403.
  const raceFetch = makeQuotaFetch({ limitBytes: 100 * MB, usageBytes: 95 * MB, initQuotaError: true });
  const raceClient = createDriveClient({ accessToken: 'fake-token', fetchImpl: raceFetch.fetchImpl });
  let caught = null;
  try {
    await raceClient.uploadFileResumable({ parentId: 'vid_parent', name: 'Test - VE101.mp4', filePath: small });
  } catch (err) { caught = err; }
  assert.ok(caught, 'the race 403 must surface');
  assert.equal(caught.code, driveClient.DRIVE_QUOTA_EXCEEDED, 'the race 403 is typed quota');
  assert.equal(raceFetch.counts().initCalls, 1, 'the init was attempted once and not retried');
  assert.equal(raceFetch.counts().chunkCalls, 0, 'no chunk was sent after the quota init failure');
  fs.rmSync(small, { force: true });
});

test('getDriveQuota reports limit, usage and free bytes', async () => {
  const { fetchImpl } = makeQuotaFetch({ limitBytes: 16 * 1024 * MB, usageBytes: 15 * 1024 * MB });
  const client = createDriveClient({ accessToken: 'fake-token', fetchImpl });
  const quota = await client.getDriveQuota();
  assert.equal(quota.limitBytes, 16 * 1024 * MB);
  assert.equal(quota.usageBytes, 15 * 1024 * MB);
  assert.equal(quota.freeBytes, 1024 * MB);
});

// --- Supabase stuck-job resume preference (Jan 1, 2027 — BF011) -------------
// BF011 (q_mya52ubl17kpir) sat at director 62% with 240 verified
// shots but no work/active-job.json, so claimNext preferJobId was
// null and the backend never re-leased it, while the Drive
// onlyPreferred pass spun on it every minute (no sheet row exists).

test('stuck scan reports source so Supabase jobs are identifiable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-sb-source-'));
  try {
    const jobDir = seedStuckDir(path.join(dir, 'q_abc123'), { taskId: 'BF011', title: 'Rihanna', leaseLost: false });
    const identity = JSON.parse(fs.readFileSync(path.join(jobDir, 'drive-job.json'), 'utf8'));
    identity.source = 'supabase';
    fs.writeFileSync(path.join(jobDir, 'drive-job.json'), JSON.stringify(identity));
    const found = autocontinue.findStuckDriveJobs(dir, { nowMs: NOW });
    assert.equal(found.length, 1);
    assert.equal(found[0].source, 'supabase');
    assert.equal(autocontinue.isSupabaseStuckJob(found[0]), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Supabase resume candidates: most-progressed first, last-active wins ties, Drive jobs excluded', () => {
  const stuck = [
    { jobId: 'q_old62', taskId: 'FS009', source: 'supabase', progress: 62, mediaShots: 131, updatedAt: iso(NOW - 30 * 60 * MIN) },
    { jobId: 'q_bf011', taskId: 'BF011', source: 'supabase', progress: 62, mediaShots: 240, updatedAt: iso(NOW - 60 * MIN) },
    { jobId: 'q_low58', taskId: 'TC104', source: 'supabase', progress: 58, mediaShots: 261, updatedAt: iso(NOW - 10 * MIN) },
    { jobId: 'drv_vc014_17', taskId: 'VC014', source: '', progress: 76, mediaShots: 126, updatedAt: iso(NOW - 5 * MIN) },
    { jobId: 'q_drive', taskId: 'XX001', source: 'drive', progress: 90, mediaShots: 10, updatedAt: iso(NOW) }
  ];
  const ordered = autocontinue.orderSupabaseResumeCandidates(stuck, { nowMs: NOW });
  assert.deepEqual(ordered.map(j => j.taskId), ['BF011', 'FS009', 'TC104'],
    'BF011 (62%, most recently active) first; drv_ and non-supabase q_ excluded');
});

test('Supabase resume preference rotates past a job the backend will not re-lease', () => {
  const stuck = [
    { jobId: 'q_bf011', taskId: 'BF011', source: 'supabase', progress: 62, mediaShots: 240, updatedAt: iso(NOW - 60 * MIN) },
    { jobId: 'q_next', taskId: 'CZ077', source: 'supabase', progress: 62, mediaShots: 60, updatedAt: iso(NOW - 120 * MIN) }
  ];
  const tried = new Map([['q_bf011', NOW - MIN]]);
  assert.deepEqual(
    autocontinue.orderSupabaseResumeCandidates(stuck, { nowMs: NOW, triedAtByJobId: tried }).map(j => j.jobId),
    ['q_next'], 'recently-preferred job is skipped so the queue cannot spin on it');
  assert.deepEqual(
    autocontinue.orderSupabaseResumeCandidates(stuck, { nowMs: NOW + 11 * MIN, triedAtByJobId: tried }).map(j => j.jobId),
    ['q_bf011', 'q_next'], 'preference retries after the rotation window');
  assert.deepEqual(
    autocontinue.orderSupabaseResumeCandidates(stuck, { nowMs: NOW, excludeJobIds: new Set(['q_bf011', 'q_next']) }),
    [], 'excluded (active) jobs are never preferred');
});
