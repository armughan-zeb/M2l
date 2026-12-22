'use strict';

// Queue + resilience (Nov 30, 2026 — operator order): a VM reboot must
// not lose an upload or a video in processing, a network failure must
// retry with backoff and never fail a job, low memory must clear only
// safe junk, every selected video must be processed in order, Drive
// filenames carry the sanitized title + TaskID, the sheet marks
// QUEUED -> PROCESSING -> COMPLETED, the bridge reports per-channel
// queue counts, and two workers can never claim the same video.
// No render runs here: the render step is always a stub.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

// Point the worker state at a scratch dir BEFORE requiring jobRunner:
// lib/config.js reads MUSE_WORK_DIR at load time.
const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-resilience-work-'));
process.env.MUSE_WORK_DIR = workRoot;
process.env.MUSE_CMS_RETRY_BASE_MS = '10';
process.env.MUSE_CMS_RETRY_MAX_MS = '50';

const driveClient = require('../lib/driveClient');
const { driveFileName, parseDriveVideoName, sanitizeTitleForFileName } = require('../lib/driveNaming');
const driveQueue = require('../lib/driveQueue');
const jobRunner = require('../lib/jobRunner');
const { runMemoryJanitor } = require('../lib/memoryJanitor');
const { buildQueueSnapshot } = require('../lib/queueSnapshot');
const config = require('../lib/config');

const sleep = ms => new Promise(r => setTimeout(r, ms));

test('paired daemon claims Sheet submissions without claiming planner inventory or CMS-owned rows', async () => {
  const { sheetId, sheetValues, mockDrive } = createMockDriveState();
  sheetValues.set(sheetId, [
    driveClient.TITLE_SHEET_HEADERS,
    sheetRow('AD901', 'Planner idea', 'planned', 'PENDING'),
    sheetRow('AD902', 'Waiting at CMS', 'IN_PROGRESS', 'IN_PROGRESS', { museAction: 'CMS_OWNED' }),
    sheetRow('AD903', 'Selected for Sheets', 'QUEUED', 'PENDING')
  ]);
  const options = { spreadsheetId: sheetId, workerName: 'Pool worker', queuedOnly: true, jitterMs: 0 };
  const claimed = await driveClient.claimNextSheetRow(mockDrive, options);
  assert.equal(claimed.row.taskId, 'AD903');
  assert.equal((await driveClient.claimNextSheetRow(mockDrive, options)).claimed, false);
});

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function sheetRow(taskId, title, status, category, extra = {}) {
  return [
    taskId, title, status,
    extra.worker || '', extra.claimTime || '', extra.leaseExpiry || '',
    extra.attempts || '', extra.videoLink || '', extra.error || '',
    extra.completedAt || '', extra.date || '', extra.description || '',
    category, extra.museAction || '', extra.youtubeUrl || ''
  ];
}

// ---------------------------------------------------------------------------
// In-memory mock Drive with row-range sheet updates + state recording.
// ---------------------------------------------------------------------------

function createMockDriveState({ latencyMs = 0 } = {}) {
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
  const sheetValues = new Map();
  const recordedStates = []; // { taskId, status } in write order
  let nextSeq = 1;

  const recordRow = (row) => {
    if (row && row.taskId) recordedStates.push({ taskId: row.taskId, status: row.status });
  };

  const mockDrive = {
    async verifyToken() { return { user: { emailAddress: 'muse-vm@example.com' } }; },
    async getFile(id) {
      const f = files.get(id);
      if (!f) throw new Error('Drive file not found: ' + id);
      return f;
    },
    async listFiles({ q = '' } = {}) {
      await sleep(latencyMs);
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
      await sleep(latencyMs);
      return [...files.values()].filter(f =>
        !f.trashed &&
        (!parentId || (f.parents || []).includes(parentId)) &&
        (!name || f.name === name) &&
        (!mimeType || f.mimeType === mimeType)
      );
    },
    async readSpreadsheetValues({ spreadsheetId }) {
      await sleep(latencyMs);
      return { source: 'sheets_api', sheetsApiDisabled: false, values: sheetValues.get(spreadsheetId) || [] };
    },
    async writeSpreadsheetValues({ spreadsheetId, rows }) {
      await sleep(latencyMs);
      sheetValues.set(spreadsheetId, rows);
      for (const row of driveClient.parseSheetRows(rows).rows) recordRow(row);
      return { source: 'sheets_api', sheetsApiDisabled: false };
    },
    async updateSheetRowValues({ spreadsheetId, rowNumber, row }) {
      await sleep(latencyMs);
      const values = driveClient.serializeSheetRows([row]).slice(1)[0];
      const arr = [...(sheetValues.get(spreadsheetId) || [])];
      arr[rowNumber - 1] = values;
      sheetValues.set(spreadsheetId, arr);
      recordRow(row);
      return { ok: true, source: 'sheets_api' };
    },
    async uploadFileResumable({ parentId, name, filePath, appProperties = {} }) {
      const stat = fs.statSync(filePath);
      const id = `drv_uploaded_${String(nextSeq++).padStart(4, '0')}`;
      const rec = {
        id, name, mimeType: 'video/mp4', parents: [parentId],
        size: String(stat.size), appProperties,
        webViewLink: `https://drive.google.com/file/d/${id}/view`,
        modifiedTime: new Date().toISOString()
      };
      files.set(id, rec);
      return rec;
    }
  };

  return { rootId, chFolderId, videosFolderId, sheetId, files, sheetValues, mockDrive, recordedStates };
}

// ---------------------------------------------------------------------------
// (a) An interrupted upload resumes from the finished master.
// ---------------------------------------------------------------------------

function fakeResp(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    text: async () => text,
    json: async () => JSON.parse(text)
  };
}

test('(a) an interrupted Drive upload resumes from the finished master without re-rendering', async t => {
  const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-resilience-upload-'));
  t.after(() => fs.rmSync(jobDir, { recursive: true, force: true }));
  const masterPath = path.join(jobDir, 'video.mp4');
  const TOTAL = 20 * 1024 * 1024; // 3 chunks of 8 MB / 8 MB / 4 MB
  fs.writeFileSync(masterPath, Buffer.alloc(TOTAL, 7));
  const shaBefore = sha256File(masterPath);
  const sessionFile = path.join(jobDir, 'drive-upload-session.json');
  const parentId = 'videos-folder-1';
  const sessionUri = 'https://upload.example/session-1';
  const uploadedRecord = {
    id: 'file-1', name: 'Test Title - AD100.mp4', mimeType: 'video/mp4',
    parents: [parentId], size: String(TOTAL),
    webViewLink: 'https://drive.google.com/file/d/file-1/view'
  };
  const calls = { init: 0, statusQuery: 0, chunks: [] };
  let phase = 'first'; // 'first' dies mid-upload; 'second' resumes

  const fetchImpl = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('oauth2.googleapis.com/token')) {
      return fakeResp(200, { access_token: 'tok-1', expires_in: 3600, token_type: 'Bearer' });
    }
    if (u.startsWith('https://www.googleapis.com/drive/v3/files/') && u.includes('?fields=')) {
      return fakeResp(200, uploadedRecord);
    }
    if (u.startsWith('https://www.googleapis.com/drive/v3/files')) {
      return fakeResp(200, { files: [] }); // findByQuery: no existing file
    }
    if (u.startsWith('https://www.googleapis.com/upload/drive/v3/files')) {
      calls.init += 1;
      return fakeResp(200, {}, { location: sessionUri });
    }
    if (u === sessionUri) {
      const range = String(options.headers?.['Content-Range'] || '');
      if (range.startsWith('bytes */')) {
        calls.statusQuery += 1;
        // Google reports the bytes it already holds for this session.
        return fakeResp(308, '', { range: 'bytes=0-8388607' });
      }
      const m = range.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
      assert.ok(m, `unexpected Content-Range: ${range}`);
      const start = Number(m[1]);
      const end = Number(m[2]);
      calls.chunks.push({ phase, range });
      if (phase === 'first') {
        if (start === 0) return fakeResp(308, '', { range: 'bytes=0-8388607' });
        // The VM "dies" mid-upload: a plain (non-transient) abort.
        throw new Error('simulated VM reboot mid-upload');
      }
      if (start === 8388608) return fakeResp(308, '', { range: 'bytes=0-16777215' });
      if (start === 16777216) return fakeResp(200, uploadedRecord);
      throw new Error(`unexpected chunk start ${start} in resume phase`);
    }
    throw new Error(`unexpected fetch: ${u}`);
  };

  const drive = driveClient.createDriveClient({
    clientId: 'id', clientSecret: 'sec', refreshToken: 'tok', fetchImpl
  });

  // First attempt: chunk 1 lands, then the upload is interrupted.
  await assert.rejects(
    drive.uploadFileResumable({ parentId, name: 'Test Title - AD100.mp4', filePath: masterPath, sessionFile }),
    /simulated VM reboot/
  );
  assert.equal(fs.existsSync(sessionFile), true, 'the session file must survive the interruption');
  const saved = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
  assert.equal(saved.uploadUri, sessionUri);
  assert.equal(saved.totalBytes, TOTAL);
  assert.equal(saved.uploadedBytes, 8388608, 'chunk 1 (8 MB) was already on the server');
  assert.equal(sha256File(masterPath), shaBefore, 'the finished master is untouched by the interruption');

  // Second attempt (after the "reboot"): resumes from the server offset.
  phase = 'second';
  const uploaded = await drive.uploadFileResumable({ parentId, name: 'Test Title - AD100.mp4', filePath: masterPath, sessionFile });
  assert.equal(uploaded.id, 'file-1');
  assert.equal(calls.init, 1, 'no second init: the saved session was resumed');
  assert.equal(calls.statusQuery, 1, 'the resume asked Google for the server offset');
  assert.deepEqual(
    calls.chunks.filter(c => c.phase === 'second').map(c => c.range),
    ['bytes 8388608-16777215/20971520', 'bytes 16777216-20971519/20971520'],
    'the resumed upload sent only the missing bytes, never chunk 1 again'
  );
  assert.equal(fs.existsSync(sessionFile), false, 'the session file is cleared on success');
  assert.equal(sha256File(masterPath), shaBefore, 'the master was never re-rendered or re-read from scratch');
});

// ---------------------------------------------------------------------------
// (b) A network failure retries and does not fail the job.
// ---------------------------------------------------------------------------

test('(b) a network failure retries with backoff and never fails the job on a transient error', async () => {
  // (b1) Drive calls retry transient 5xx errors.
  let attempts = 0;
  const result = await driveClient.withDriveRetry(async () => {
    attempts += 1;
    if (attempts < 3) throw Object.assign(new Error('Google API error (500)'), { status: 500 });
    return 'ok';
  }, { maxAttempts: 5 });
  assert.equal(result, 'ok');
  assert.equal(attempts, 3, 'two transient failures retried, third attempt succeeded');

  // (b2) Drive/network errors classify as retryable at job level.
  const drive500 = Object.assign(new Error('Drive upload chunk failed (500): Internal Error'), { status: 500 });
  assert.equal(jobRunner.isRetryableExecutionError(drive500), true);
  assert.equal(jobRunner.isRetryableExecutionError(new Error('Drive upload chunk failed (500): boom')), true);
  assert.equal(jobRunner.isRetryableExecutionError(new Error('socket hang up while uploading to Drive')), true);
  assert.equal(jobRunner.isRetryableExecutionError(Object.assign(new Error('nope'), { status: 401 })), false);

  // (b3) A transient Drive failure defers the job instead of failing it.
  const jobId = 'r_qr_drive500';
  const jobDir = path.join(workRoot, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(path.join(jobDir, 'job.json'), JSON.stringify({ digest: 'x', job: { jobId, title: 'Test title' } }));
  config.writeActiveJob({ jobId, payload: { jobId, title: 'Test title' }, attempt: 1, digest: 'x', startedAt: new Date().toISOString() });
  try {
    const delivery = await jobRunner.reportExecutionFailure({
      async fail() { assert.fail('A transient Drive error must not fail the job'); }
    }, jobId, 1, drive500);
    assert.equal(delivery.deferred, true);
    assert.equal(config.readActiveJob()?.jobId, jobId, 'the marker + checkpoint survive for the retry');
  } finally {
    config.clearActiveJob();
  }
});

// ---------------------------------------------------------------------------
// (c) The memory janitor never deletes active-job files.
// ---------------------------------------------------------------------------

test('(c) the memory janitor deletes stale junk but never active-job files', t => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-resilience-tmp-'));
  const fakeWorkRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-resilience-workroot-'));
  t.after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(fakeWorkRoot, { recursive: true, force: true });
  });
  const oldMs = Date.now() - 2 * 60 * 60 * 1000;
  const freshMs = Date.now();

  // Stale junk matching safe patterns.
  const staleTmp = path.join(tmpRoot, 'vidzeo-test-old.tmp');
  fs.writeFileSync(staleTmp, 'junk');
  fs.utimesSync(staleTmp, new Date(oldMs), new Date(oldMs));
  const staleDir = path.join(tmpRoot, 'daemon-progress-work-xyz');
  fs.mkdirSync(staleDir, { recursive: true });
  fs.writeFileSync(path.join(staleDir, 'progress.json'), '{}');
  fs.utimesSync(staleDir, new Date(oldMs), new Date(oldMs));
  // A tmp entry named after the active job (matches a safe pattern too).
  const activeNamed = path.join(tmpRoot, 'vidzeo-job-1');
  fs.writeFileSync(activeNamed, 'do not delete');
  fs.utimesSync(activeNamed, new Date(oldMs), new Date(oldMs));
  // Fresh junk (too new) and a non-matching file must survive.
  const freshTmp = path.join(tmpRoot, 'vidzeo-fresh.tmp');
  fs.writeFileSync(freshTmp, 'fresh');
  fs.utimesSync(freshTmp, new Date(freshMs), new Date(freshMs));
  const keepMe = path.join(tmpRoot, 'keep-me.txt');
  fs.writeFileSync(keepMe, 'keep');
  fs.utimesSync(keepMe, new Date(oldMs), new Date(oldMs));
  // The active job's own files under the work root.
  const activeJobDir = path.join(fakeWorkRoot, 'vidzeo-job-1');
  fs.mkdirSync(activeJobDir, { recursive: true });
  fs.writeFileSync(path.join(activeJobDir, 'video.mp4'), 'master');
  fs.writeFileSync(path.join(activeJobDir, 'job.json'), '{}');
  fs.utimesSync(path.join(activeJobDir, 'video.mp4'), new Date(oldMs), new Date(oldMs));

  const report = runMemoryJanitor({
    tmpRoot, workRoot: fakeWorkRoot, activeJobIds: ['vidzeo-job-1'],
    availableMb: 100, availableMbAfter: 1500, minFreeMb: 1200, dropCaches: false
  });
  assert.equal(report.needed, true);
  assert.deepEqual(report.deleted.sort(), ['daemon-progress-work-xyz', 'vidzeo-test-old.tmp']);
  assert.equal(fs.existsSync(staleTmp), false);
  assert.equal(fs.existsSync(staleDir), false);
  assert.equal(fs.existsSync(activeNamed), true, 'a tmp entry named after the active job is never deleted');
  assert.equal(fs.existsSync(freshTmp), true, 'fresh junk is kept');
  assert.equal(fs.existsSync(keepMe), true, 'non-matching files are kept');
  assert.equal(fs.existsSync(path.join(activeJobDir, 'video.mp4')), true, 'active-job files are never touched');
  assert.equal(fs.existsSync(path.join(activeJobDir, 'job.json')), true);

  // Plenty of free memory: nothing is deleted at all.
  const idle = runMemoryJanitor({
    tmpRoot, workRoot: fakeWorkRoot, availableMb: 5000, minFreeMb: 1200, dropCaches: false
  });
  assert.equal(idle.needed, false);
  assert.deepEqual(idle.deleted, []);
  assert.equal(fs.existsSync(freshTmp), true);
});

// ---------------------------------------------------------------------------
// (d) A 3-video queue processes all three in order.
// (f) The sheet marks QUEUED -> PROCESSING -> COMPLETED, titles from the sheet.
// ---------------------------------------------------------------------------

test('(d)+(f) a 3-video queue processes all three in order and the sheet marks QUEUED -> PROCESSING -> COMPLETED', async t => {
  const queueWorkRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-drive-queue3-'));
  const prevWork = process.env.MUSE_WORK_DIR;
  process.env.MUSE_WORK_DIR = queueWorkRoot;
  t.after(() => {
    if (prevWork === undefined) delete process.env.MUSE_WORK_DIR;
    else process.env.MUSE_WORK_DIR = prevWork;
    fs.rmSync(queueWorkRoot, { recursive: true, force: true });
  });

  const { rootId, videosFolderId, sheetId, files, sheetValues, mockDrive, recordedStates } = createMockDriveState();
  sheetValues.set(sheetId, [
    driveClient.TITLE_SHEET_HEADERS,
    sheetRow('AD101', 'First Video Title', 'planned', 'PENDING', { date: '2026-12-01' }),
    sheetRow('AD102', 'Second: A/B Test?', 'planned', 'PENDING', { date: '2026-12-02' }),
    sheetRow('AD103', 'Third Video Title', 'planned', 'PENDING', { date: '2026-12-03' })
  ]);

  const masterSrc = path.join(queueWorkRoot, 'rendered-source.mp4');
  fs.writeFileSync(masterSrc, Buffer.concat([Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]), Buffer.alloc(2048, 2)]));
  const renderOrder = [];

  const res = await driveQueue.runOfflineDriveQueue({
    drive: mockDrive,
    rootFolderId: rootId,
    channelName: 'After Death',
    count: 3,
    workerName: 'QueueWorker',
    executeOfflineRender: async (job, dir) => {
      renderOrder.push(job.taskId);
      const dest = path.join(dir, 'video.mp4');
      fs.copyFileSync(masterSrc, dest);
      return { videoPath: dest };
    }
  });

  assert.equal(res.ok, true, `queue run must succeed: ${JSON.stringify(res.failed)}`);
  assert.equal(res.completedCount, 3);
  assert.deepEqual(res.completed.map(c => c.taskId), ['AD101', 'AD102', 'AD103'], 'all three in sheet order');
  assert.deepEqual(renderOrder, ['AD101', 'AD102', 'AD103']);
  assert.deepEqual(
    res.completed.map(c => c.fileName),
    ['First Video Title - AD101.mp4', 'Second A - B Test - AD102.mp4', 'Third Video Title - AD103.mp4'],
    'Drive filenames carry the sanitized title + TaskID'
  );

  const finalSheet = driveClient.parseSheetRows(sheetValues.get(sheetId));
  const rowMap = new Map(finalSheet.rows.map(r => [r.taskId, r]));
  for (const tid of ['AD101', 'AD102', 'AD103']) {
    assert.equal(rowMap.get(tid).category, 'COMPLETED', `${tid} must end COMPLETED`);
    assert.equal(rowMap.get(tid).status, 'COMPLETED');
  }
  // The sheet lifecycle for each video: QUEUED first, then PROCESSING, then COMPLETED.
  for (const tid of ['AD101', 'AD102', 'AD103']) {
    const states = recordedStates.filter(s => s.taskId === tid).map(s => s.status);
    const q = states.indexOf('QUEUED');
    const p = states.indexOf('PROCESSING');
    const c = states.indexOf('COMPLETED');
    assert.ok(q !== -1 && p !== -1 && c !== -1, `${tid} must pass QUEUED -> PROCESSING -> COMPLETED (saw: ${states.join(',')})`);
    assert.ok(q < p && p < c, `${tid} states out of order: ${states.join(',')}`);
  }
  // Titles come from the sheet: the completed rows still carry them.
  assert.equal(rowMap.get('AD102').title, 'Second: A/B Test?');
});

// ---------------------------------------------------------------------------
// (e) Drive filenames carry the sanitized title + TaskID, verification matches.
// ---------------------------------------------------------------------------

test('(e) Drive filenames carry the sanitized title + TaskID and verification matches both forms', () => {
  assert.equal(sanitizeTitleForFileName('What: Happens? / Now'), 'What Happens - Now');
  assert.equal(sanitizeTitleForFileName('  spaced   out  title  '), 'spaced out title');
  assert.equal(driveFileName('What Happens Seconds After Death', 'AD010'), 'What Happens Seconds After Death - AD010.mp4');
  assert.equal(driveFileName('', 'AD010'), 'AD010_video.mp4', 'no title falls back to the legacy form');
  assert.equal(driveFileName('Title Only', ''), 'video.mp4');
  const long = driveFileName('A'.repeat(300), 'TC999');
  assert.ok(long.endsWith(' - TC999.mp4'), 'the TaskID suffix always survives truncation');
  assert.ok(long.length <= 184, `over-long titles are capped (got ${long.length})`);

  assert.deepEqual(parseDriveVideoName('What Happens Seconds After Death - AD010.mp4'), { taskId: 'AD010', title: 'What Happens Seconds After Death' });
  assert.deepEqual(parseDriveVideoName('AD010_video.mp4'), { taskId: 'AD010', title: '' });
  assert.deepEqual(parseDriveVideoName('AD010.mp4'), { taskId: 'AD010', title: '' });
  assert.deepEqual(parseDriveVideoName('AD010 - old style.mp4'), { taskId: 'AD010', title: '' });
  assert.deepEqual(parseDriveVideoName('not a video.txt'), { taskId: '', title: '' });

  // indexVideosMp4 understands the title-first form; appProperties still wins.
  const byTaskId = driveClient.indexVideosMp4([
    { name: 'First Video Title - AD101.mp4', mimeType: 'video/mp4', size: '100', trashed: false },
    { name: 'AD102_video.mp4', mimeType: 'video/mp4', size: '100', trashed: false },
    { name: 'Misleading Name - AD103.mp4', mimeType: 'video/mp4', size: '100', trashed: false, appProperties: { vidzeoTaskId: 'AD999' } },
    { name: 'Trashed - AD104.mp4', mimeType: 'video/mp4', size: '100', trashed: true }
  ]);
  assert.equal(byTaskId.get('AD101')?.name, 'First Video Title - AD101.mp4');
  assert.equal(byTaskId.get('AD102')?.name, 'AD102_video.mp4');
  assert.equal(byTaskId.get('AD999')?.name, 'Misleading Name - AD103.mp4');
  assert.equal(byTaskId.has('AD103'), false, 'appProperties wins over a misleading filename');
  assert.equal(byTaskId.has('AD104'), false, 'trashed files are ignored');

  // classifySheetRow: a COMPLETED row is verified by its title-first file.
  const mp4s = driveClient.indexVideosMp4([
    { name: 'First Video Title - AD101.mp4', mimeType: 'video/mp4', size: '100', trashed: false }
  ]);
  const verified = driveClient.classifySheetRow(
    { taskId: 'AD101', title: 'First Video Title', status: 'COMPLETED', category: 'COMPLETED' },
    mp4s
  );
  assert.equal(verified.category, 'COMPLETED');
  const missing = driveClient.classifySheetRow(
    { taskId: 'AD105', title: 'Gone', status: 'COMPLETED', category: 'COMPLETED' },
    mp4s
  );
  assert.equal(missing.category, 'COMPLETED', 'COMPLETED without its file stays COMPLETED (never auto-demoted for re-render)');
  assert.equal(missing.pickable, false);
});

// ---------------------------------------------------------------------------
// (f) Titles come from the sheet; a missing title is recovered from the row.
// ---------------------------------------------------------------------------

test('(f) a missing title is recovered from the sheet row before the Drive file is named', async t => {
  const { rootId, chFolderId, videosFolderId, sheetId, files, sheetValues, mockDrive } = createMockDriveState();
  sheetValues.set(sheetId, [
    driveClient.TITLE_SHEET_HEADERS,
    sheetRow('AD012', 'CMS Submitted Priority Title', 'QUEUED', 'PENDING')
  ]);

  // titleFromSheet reads the title straight from the row.
  assert.equal(
    await driveClient.titleFromSheet(mockDrive, { spreadsheetId: sheetId, taskId: 'AD012' }),
    'CMS Submitted Priority Title'
  );
  assert.equal(await driveClient.titleFromSheet(mockDrive, { spreadsheetId: sheetId, taskId: 'AD999' }), '');
  assert.equal(await driveClient.titleFromSheet(null, { spreadsheetId: sheetId, taskId: 'AD012' }), '');

  // deliverToDestination with an empty job title names the file from the sheet.
  const bridgeWorkRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-drive-title-'));
  const prevWork = process.env.MUSE_WORK_DIR;
  process.env.MUSE_WORK_DIR = bridgeWorkRoot;
  t.after(() => {
    if (prevWork === undefined) delete process.env.MUSE_WORK_DIR;
    else process.env.MUSE_WORK_DIR = prevWork;
    fs.rmSync(bridgeWorkRoot, { recursive: true, force: true });
  });
  const jobWorkDir = path.join(bridgeWorkRoot, 'r_title_recovery_1');
  fs.mkdirSync(jobWorkDir, { recursive: true });
  const videoFile = path.join(jobWorkDir, 'video.mp4');
  fs.writeFileSync(videoFile, Buffer.concat([Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109]), Buffer.alloc(4096, 1)]));

  const job = {
    jobId: 'r_title_recovery_1',
    title: '', // missing in the payload — the sheet must recover it
    taskId: 'AD012',
    deliveryDestination: 'google_drive',
    channel: { id: 'c_ad', name: 'After Death' },
    drive: {
      saveToDrive: true, destination: 'google_drive',
      rootFolderId: rootId, channelName: 'After Death',
      channelFolderId: chFolderId, videosFolderId, titlesSheetId: sheetId,
      targetFileName: 'AD012_video.mp4', // stale CMS-provided legacy name
      taskId: 'AD012'
    }
  };
  const mockCmsClient = {
    async progress() { return { ok: true }; },
    async complete() { return { ok: true }; }
  };
  const res = await jobRunner.deliverToDestination({
    client: mockCmsClient,
    job,
    attempt: 1,
    resolvedStyle: { engine: 'vidzeo', style: 'documentary' },
    scriptText: 'Test narration. '.repeat(20),
    wordCount: 40,
    videoPath: videoFile,
    renderMeta: { engine: 'vidzeo', videoStyle: 'documentary' },
    forceDrive: true,
    driveOverride: mockDrive,
    report: async () => {}
  });
  assert.equal(res.driveDelivery.fileName, 'CMS Submitted Priority Title - AD012.mp4',
    'the sheet title wins over the stale legacy targetFileName');
  assert.equal([...files.values()].some(f => f.name === 'CMS Submitted Priority Title - AD012.mp4' && f.parents.includes(videosFolderId)), true);
});

// ---------------------------------------------------------------------------
// (g) The bridge report carries per-channel queue counts.
// ---------------------------------------------------------------------------

test('(g) the queue snapshot carries per-channel queued + processing counts', t => {
  const snapRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-resilience-snap-'));
  t.after(() => fs.rmSync(snapRoot, { recursive: true, force: true }));
  const jobDir = (dir, payload, progress) => {
    const d = path.join(snapRoot, dir);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'job.json'), JSON.stringify({ job: payload }));
    if (progress) fs.writeFileSync(path.join(d, 'progress.json'), JSON.stringify(progress));
  };
  jobDir('job-a', { jobId: 'job-a', title: 'Alpha', channel: { name: 'After Death' } },
    { stage: 'video', progress: 50, updatedAt: '2026-11-30T10:00:00.000Z' });
  jobDir('job-b', { jobId: 'job-b', title: 'Beta', channel: { name: 'After Death' } },
    { stage: 'media', progress: 10, updatedAt: '2026-11-30T09:00:00.000Z' });
  jobDir('job-c', { jobId: 'job-c', title: 'Gamma', drive: { channelName: 'Train Crew' } },
    { stage: 'script', progress: 0, updatedAt: '2026-11-30T08:00:00.000Z' });
  jobDir('job-d', { jobId: 'job-d', title: 'Delta', channel: { name: 'After Death' } },
    { stage: 'video', progress: 100, updatedAt: '2026-11-30T07:00:00.000Z' });

  const snapshot = buildQueueSnapshot(snapRoot, 'job-a');
  assert.deepEqual(snapshot.channels, [
    { name: 'After Death', queued: 1, processing: 1, processingJobId: 'job-a', processingTitle: 'Alpha' },
    { name: 'Train Crew', queued: 1, processing: 0, processingJobId: '', processingTitle: '' }
  ]);
});

// ---------------------------------------------------------------------------
// (h) Two workers cannot claim the same video.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// (h) Two workers cannot claim the same video.
// ---------------------------------------------------------------------------

test('(h) two workers sharing one agent name cannot claim the same video', async () => {
  const { sheetId, sheetValues, mockDrive } = createMockDriveState({ latencyMs: 5 });
  sheetValues.set(sheetId, [
    driveClient.TITLE_SHEET_HEADERS,
    sheetRow('AD201', 'Race Target One', 'planned', 'PENDING'),
    sheetRow('AD202', 'Race Target Two', 'planned', 'PENDING')
  ]);

  const claim = () => driveClient.claimNextSheetRow(mockDrive, {
    spreadsheetId: sheetId,
    workerName: 'SharedWorker', // same name on purpose: the claim fingerprint must still separate them
    jitterMs: 30
  });
  const [first, second] = await Promise.all([claim(), claim()]);

  assert.equal(first.claimed, true, 'one worker must claim a video');
  assert.equal(second.claimed, true, 'the other worker must claim a video');
  assert.notEqual(first.row.taskId, second.row.taskId, 'never the same video twice');
  assert.deepEqual([first.row.taskId, second.row.taskId].sort(), ['AD201', 'AD202']);
  assert.equal(first.row.worker, 'SharedWorker');
  assert.equal(second.row.worker, 'SharedWorker');

  // The sheet itself shows two distinct claims with distinct tokens.
  const finalSheet = driveClient.parseSheetRows(sheetValues.get(sheetId));
  const claimed = finalSheet.rows.filter(r => r.status === 'PROCESSING');
  assert.equal(claimed.length, 2);
  const tokens = claimed.map(r => (String(r.progress || '').match(/#([0-9a-f]{6})\b/) || [])[1]);
  assert.equal(new Set(tokens).size, 2, 'each claim carries its own token');
});

// ---------------------------------------------------------------------------
// (i)–(iv) TC010 resume (Nov 30, 2026): a daemon restart 21s after a Drive
// claim knocked the job out — the claim lived only in memory. The claim
// is now durable (sheet row + work/active-job.json marker) before any
// script/media work, and a fresh daemon resumes its own lease.
// ---------------------------------------------------------------------------

function sheetRowWithProgress(taskId, title, status, category, extra = {}) {
  // sheetRow() builds the first 15 columns; the nonce lives in the 16th
  // ('Worker Progress') column.
  return [...sheetRow(taskId, title, status, category, extra), extra.progress || ''];
}

function fakeMp4(dest) {
  fs.writeFileSync(dest, Buffer.concat([Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]), Buffer.alloc(2048, 3)]));
}

test('(i) an own-lease IN_PROGRESS row is resumed after a restart — no new claim, claimTime and attempts unchanged', async t => {
  assert.equal(config.readActiveJob(), null, 'no marker may be left over from an earlier test');
  const claimTime = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const leaseExpiry = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  const { rootId, sheetId, sheetValues, mockDrive } = createMockDriveState();
  sheetValues.set(sheetId, [
    driveClient.TITLE_SHEET_HEADERS,
    sheetRowWithProgress('TC010', "America's Forgotten Nuclear-Powered Train: The X-12 Locomotive That Never Ran", 'PROCESSING', 'IN_PROGRESS', {
      worker: 'QueueWorker', claimTime, leaseExpiry, progress: '10% · Writing narration #abcdef'
    })
  ]);
  t.after(() => {
    config.clearActiveJob();
    fs.rmSync(path.join(workRoot, 'drv_tc010_2'), { recursive: true, force: true });
  });

  const res = await driveQueue.runOfflineDriveQueue({
    drive: mockDrive,
    rootFolderId: rootId, // no channel given: candidate selection must still pick it (own-lease priority)
    count: 1,
    workerName: 'QueueWorker',
    executeOfflineRender: async (job, dir) => {
      assert.equal(job.jobId, 'drv_tc010_2', 'the resumed job keeps its deterministic jobId');
      const dest = path.join(dir, 'video.mp4');
      fakeMp4(dest);
      return { videoPath: dest };
    }
  });

  assert.equal(res.ok, true, `resume run must succeed: ${JSON.stringify(res.failed)}`);
  assert.equal(res.completedCount, 1);
  assert.equal(res.completed[0].taskId, 'TC010');
  const finalSheet = driveClient.parseSheetRows(sheetValues.get(sheetId));
  const row = finalSheet.rows.find(r => r.taskId === 'TC010');
  assert.equal(row.status, 'COMPLETED');
  assert.equal(row.category, 'COMPLETED');
  assert.equal(row.claimTime, claimTime, 'the resume must NOT re-claim: claimTime unchanged');
  assert.equal(row.attempts, '', 'the resume must NOT re-claim: attempts unchanged');
  assert.equal(config.readActiveJob(), null, 'the marker is cleared once the job settles');
});

test('(ii) a rival worker lease is never resumed and the row is untouched', async t => {
  const claimTime = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const leaseExpiry = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  const { rootId, sheetId, sheetValues, mockDrive } = createMockDriveState();
  sheetValues.set(sheetId, [
    driveClient.TITLE_SHEET_HEADERS,
    sheetRowWithProgress('TC011', 'Rival Worker Video', 'PROCESSING', 'IN_PROGRESS', {
      worker: 'OtherWorker', claimTime, leaseExpiry, progress: '10% · Writing narration #123456'
    })
  ]);
  t.after(() => config.clearActiveJob());

  const res = await driveQueue.runOfflineDriveQueue({
    drive: mockDrive,
    rootFolderId: rootId,
    count: 1,
    workerName: 'QueueWorker',
    executeOfflineRender: async () => { assert.fail('a rival lease must never be produced'); }
  });

  assert.equal(res.completedCount, 0);
  assert.equal(res.failedCount, 0);
  const finalSheet = driveClient.parseSheetRows(sheetValues.get(sheetId));
  const row = finalSheet.rows.find(r => r.taskId === 'TC011');
  assert.equal(row.status, 'PROCESSING', 'the rival row is untouched');
  assert.equal(row.worker, 'OtherWorker');
  assert.equal(row.claimTime, claimTime);
  assert.equal(config.readActiveJob(), null, 'no marker is written for a rival lease');
});

test('(iii) the durable claim marker is written at claim time and cleared on settle', async t => {
  const { rootId, sheetId, sheetValues, mockDrive } = createMockDriveState();
  sheetValues.set(sheetId, [
    driveClient.TITLE_SHEET_HEADERS,
    sheetRow('AD301', 'Marker Lifecycle Video', 'planned', 'PENDING')
  ]);
  t.after(() => {
    config.clearActiveJob();
    fs.rmSync(path.join(workRoot, 'drv_ad301_2'), { recursive: true, force: true });
  });

  let capturedMarker = null;
  const res = await driveQueue.runOfflineDriveQueue({
    drive: mockDrive,
    rootFolderId: rootId,
    channelName: 'After Death',
    count: 1,
    workerName: 'QueueWorker',
    executeOfflineRender: async (job, dir) => {
      // Mid-execution: the marker must already be durable, before any
      // script/media work could have been lost to a restart.
      capturedMarker = config.readActiveJob();
      const dest = path.join(dir, 'video.mp4');
      fakeMp4(dest);
      return { videoPath: dest };
    }
  });

  assert.equal(res.ok, true, `claim run must succeed: ${JSON.stringify(res.failed)}`);
  assert.equal(res.completedCount, 1);
  assert.ok(capturedMarker, 'the marker must exist while the job is producing');
  assert.equal(capturedMarker.jobId, 'drv_ad301_2');
  assert.equal(capturedMarker.payload.taskId, 'AD301');
  assert.ok(capturedMarker.driveClaim, 'the marker carries the Drive claim');
  assert.equal(capturedMarker.driveClaim.spreadsheetId, sheetId);
  assert.equal(capturedMarker.driveClaim.taskId, 'AD301');
  assert.equal(capturedMarker.driveClaim.worker, 'QueueWorker');
  assert.match(capturedMarker.driveClaim.nonce || '', /^[0-9a-f]{6}$/, 'the marker carries the per-claim nonce');
  assert.ok(capturedMarker.driveClaim.claimTime, 'the marker carries the claim time');
  assert.ok(capturedMarker.driveClaim.leaseExpiry, 'the marker carries the lease expiry');
  assert.equal(config.readActiveJob(), null, 'the marker is cleared once the job settles');
  const finalSheet = driveClient.parseSheetRows(sheetValues.get(sheetId));
  assert.equal(finalSheet.rows.find(r => r.taskId === 'AD301').status, 'COMPLETED');
});

test('(v) a dry pick is read-only: it never resumes an own lease, claims, marks, or renders', async t => {
  const claimTime = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const leaseExpiry = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  const { rootId, sheetId, sheetValues, mockDrive } = createMockDriveState();
  sheetValues.set(sheetId, [
    driveClient.TITLE_SHEET_HEADERS,
    sheetRowWithProgress('TC010', "America's Forgotten Nuclear-Powered Train: The X-12 Locomotive That Never Ran", 'PROCESSING', 'IN_PROGRESS', {
      worker: 'QueueWorker', claimTime, leaseExpiry, progress: '10% · Writing narration #abcdef'
    }),
    sheetRow('AD401', 'Dry Pick Candidate', 'planned', 'PENDING')
  ]);
  t.after(() => {
    config.clearActiveJob();
    fs.rmSync(path.join(workRoot, 'drv_tc010_2'), { recursive: true, force: true });
  });

  const res = await driveQueue.runOfflineDriveQueue({
    drive: mockDrive,
    rootFolderId: rootId,
    count: 50,
    workerName: 'QueueWorker',
    dryPick: true,
    executeOfflineRender: async () => { assert.fail('a dry pick must never render'); }
  });

  assert.equal(res.completedCount, 0, 'a dry pick produces nothing');
  assert.equal(res.failedCount, 0);
  assert.deepEqual(res.picks.map(p => p.taskId), ['AD401'], 'a dry pick lists only the PENDING candidate');
  assert.equal(config.readActiveJob(), null, 'a dry pick writes no marker');
  const finalSheet = driveClient.parseSheetRows(sheetValues.get(sheetId));
  const leaseRow = finalSheet.rows.find(r => r.taskId === 'TC010');
  assert.equal(leaseRow.status, 'PROCESSING', 'the own-lease row is untouched by a dry pick');
  assert.equal(leaseRow.claimTime, claimTime);
  assert.equal(leaseRow.leaseExpiry, leaseExpiry);
  const pendingRow = finalSheet.rows.find(r => r.taskId === 'AD401');
  assert.equal(pendingRow.status, 'planned', 'a dry pick does not mark PENDING rows QUEUED');
  assert.equal(fs.existsSync(path.join(workRoot, 'drv_tc010_2')), false, 'a dry pick creates no work dir');
});

test('(iv) startup resume from a Drive marker completes the job without probing the CMS', async t => {
  const claimTime = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const leaseExpiry = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  const { chFolderId, videosFolderId, sheetId, sheetValues, mockDrive } = createMockDriveState();
  sheetValues.set(sheetId, [
    driveClient.TITLE_SHEET_HEADERS,
    sheetRowWithProgress('TC010', "America's Forgotten Nuclear-Powered Train: The X-12 Locomotive That Never Ran", 'PROCESSING', 'IN_PROGRESS', {
      worker: 'QueueWorker', claimTime, leaseExpiry, progress: '10% · Writing narration #123abc'
    })
  ]);
  const parsed = driveClient.parseSheetRows(sheetValues.get(sheetId));
  const row = parsed.rows.find(r => r.taskId === 'TC010');
  const target = {
    sheetFile: { id: sheetId, webViewLink: `https://docs.google.com/spreadsheets/d/${sheetId}/edit` },
    channelFolder: { id: chFolderId, name: 'After Death', webViewLink: `https://drive.google.com/drive/folders/${chFolderId}` },
    videosFolder: { id: videosFolderId, webViewLink: `https://drive.google.com/drive/folders/${videosFolderId}` }
  };
  const payload = driveQueue.buildOfflineDriveJob({
    target, row, channelName: 'After Death', engine: 'vidzeo', durationMinutes: 8, voice: '', rootFolderId: ''
  });
  // Seed the marker exactly as a daemon would have written it at claim
  // time, then "restart": resumeActiveJob is the startup entry point.
  config.writeActiveJob({
    jobId: payload.jobId,
    payload,
    attempt: 1,
    digest: driveQueue.driveClaimDigest(payload),
    startedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    executorPid: 999999, // dead pid: the previous daemon is gone
    driveClaim: {
      spreadsheetId: sheetId,
      channelFolderId: chFolderId,
      videosFolderId,
      rowNumber: row.rowNumber,
      taskId: 'TC010',
      claimTime,
      leaseExpiry,
      nonce: '123abc',
      worker: 'QueueWorker'
    }
  });
  t.after(() => {
    config.clearActiveJob();
    fs.rmSync(path.join(workRoot, payload.jobId), { recursive: true, force: true });
  });

  // The CMS client throws on ANY call: a Drive resume must never probe it.
  const throwingCms = new Proxy({}, { get: () => async () => { throw new Error('CMS must not be probed by a Drive resume'); } });
  let renderedJobId = '';
  const resumed = await jobRunner.resumeActiveJob({
    client: throwingCms,
    driveOverride: mockDrive,
    executeOfflineRender: async (job, dir) => {
      renderedJobId = job.jobId;
      const dest = path.join(dir, 'video.mp4');
      fakeMp4(dest);
      return { videoPath: dest };
    }
  });

  assert.equal(resumed?.ok, true, `startup resume must complete the job: ${JSON.stringify(resumed)}`);
  assert.equal(renderedJobId, payload.jobId, 'the saved payload is produced, not a fresh claim');
  assert.equal(config.readActiveJob(), null, 'the marker is cleared once the job settles');
  const finalSheet = driveClient.parseSheetRows(sheetValues.get(sheetId));
  const finalRow = finalSheet.rows.find(r => r.taskId === 'TC010');
  assert.equal(finalRow.status, 'COMPLETED');
  assert.equal(finalRow.claimTime, claimTime, 'the resume must NOT re-claim: claimTime unchanged');
});

test('(x) resumeActiveJob forwards Drive progress callbacks and waitForMemoryWindow triggers reclaimFn', async t => {
  const { waitForMemoryWindow } = require('../adapters/documentary');
  let avail = 1100;
  let reclaimed = 0;
  const finalFree = await waitForMemoryWindow({
    freeMbFn: () => avail,
    reclaimFn: () => { reclaimed += 1; avail = 1650; },
    thresholdMb: 1500,
    waitMs: 1000,
    pollMs: 10,
    jobId: 'mem_reclaim_test'
  });
  assert.equal(reclaimed, 1);
  assert.equal(finalFree, 1650);

  const memFromProc = require('../lib/memoryJanitor').availableMemoryMb({
    readMeminfo: () => 'MemTotal:        8000000 kB\nMemFree:          900000 kB\nMemAvailable:    2457600 kB\n'
  });
  assert.equal(memFromProc, 2400);

  const workRoot = config.WORK_ROOT;
  const claimTime = new Date(Date.now() - 60_000).toISOString();
  const leaseExpiry = new Date(Date.now() + 30 * 60_000).toISOString();
  const { chFolderId, videosFolderId, sheetId, sheetValues, mockDrive } = createMockDriveState();
  const origUpload = mockDrive.uploadFileResumable.bind(mockDrive);
  mockDrive.uploadFileResumable = async (opts) => {
    opts.onProgress?.({ uploadedBytes: 100, totalBytes: 100, percent: 100 });
    return origUpload(opts);
  };
  sheetValues.set(sheetId, [
    driveClient.TITLE_SHEET_HEADERS,
    sheetRowWithProgress('TC099', 'Drive Resume Progress', 'PROCESSING', 'IN_PROGRESS', {
      worker: 'QueueWorker', claimTime, leaseExpiry, progress: '55% · Rendering #456def'
    })
  ]);
  const parsed = driveClient.parseSheetRows(sheetValues.get(sheetId));
  const row = parsed.rows.find(r => r.taskId === 'TC099');
  const target = {
    sheetFile: { id: sheetId, webViewLink: `https://docs.google.com/spreadsheets/d/${sheetId}/edit` },
    channelFolder: { id: chFolderId, name: 'After Death', webViewLink: `https://drive.google.com/drive/folders/${chFolderId}` },
    videosFolder: { id: videosFolderId, webViewLink: `https://drive.google.com/drive/folders/${videosFolderId}` }
  };
  const payload = driveQueue.buildOfflineDriveJob({
    target, row, channelName: 'After Death', engine: 'vidzeo', durationMinutes: 8, voice: '', rootFolderId: ''
  });
  config.writeActiveJob({
    jobId: payload.jobId,
    payload,
    attempt: 1,
    digest: driveQueue.driveClaimDigest(payload),
    startedAt: new Date().toISOString(),
    executorPid: 999998,
    driveClaim: { spreadsheetId: sheetId, channelFolderId: chFolderId, videosFolderId, rowNumber: row.rowNumber, taskId: 'TC099', claimTime, leaseExpiry, nonce: '456def', worker: 'QueueWorker' }
  });
  t.after(() => {
    config.clearActiveJob();
    fs.rmSync(path.join(workRoot, payload.jobId), { recursive: true, force: true });
  });
  const seenBusy = [];
  const res = await jobRunner.resumeActiveJob({
    client: {},
    driveOverride: mockDrive,
    onBusy: (jobId, stage, pct, detail) => seenBusy.push({ jobId, stage, pct, detail }),
    executeOfflineRender: async (job, dir) => {
      const dest = path.join(dir, 'video.mp4');
      fakeMp4(dest);
      return { videoPath: dest };
    }
  });
  assert.equal(res?.ok, true);
  assert.ok(seenBusy.some(b => b.jobId === payload.jobId && b.stage === 'Drive' && /Uploading/.test(b.detail)));
});

test('low-memory resilience: MEMORY_PRESSURE_WAIT & OOM errors preserve checkpoints, scale cache/concurrency, and resume exact chunk', async (t) => {
  const documentary = require('../adapters/documentary');

  // 1. mediaBudgets defaults to low-memory threshold (256 MB) unless overridden.
  assert.equal(documentary.mediaBudgets({}).renderMinFreeMb, 256);
  assert.equal(documentary.mediaBudgets({ MUSE_RENDER_MIN_FREE_MB: '400' }).renderMinFreeMb, 400);

  // 2. waitForMemoryWindow timeout error is marked retryable with MEMORY_PRESSURE_WAIT code.
  await assert.rejects(
    () => documentary.waitForMemoryWindow({
      freeMbFn: () => 120,
      thresholdMb: 400,
      waitMs: 0,
      pollMs: 1,
      jobId: 'mem_block_test'
    }),
    (err) => err && err.retryable === true && err.code === 'MEMORY_PRESSURE_WAIT' && /BLOCKED: only 120 MB available memory/.test(err.message)
  );

  // 3. isRetryableExecutionError classifies OOM / exit code 137 / MEMORY_PRESSURE_WAIT as retryable
  // and keeps active job + render checkpoints instead of discarding work.
  assert.equal(jobRunner.isRetryableExecutionError(new Error('Remotion exited with exit code 137')), true);
  assert.equal(jobRunner.isRetryableExecutionError(new Error('Cannot allocate memory')), true);
  assert.equal(jobRunner.isRetryableExecutionError(Object.assign(new Error('blocked'), { code: 'MEMORY_PRESSURE_WAIT' })), true);

  // 4. executeDriveJob re-queues drv_* job to QUEUED on OOM / MEMORY_PRESSURE_WAIT (resuming saved checkpoints)
  const { chFolderId, videosFolderId, sheetId, sheetValues, mockDrive } = createMockDriveState();
  sheetValues.set(sheetId, [
    driveClient.TITLE_SHEET_HEADERS,
    sheetRow('TC088', 'Low-Memory Resume Title', 'QUEUED', 'PENDING')
  ]);
  const drvTarget = {
    sheetFile: { id: sheetId, webViewLink: `https://docs.google.com/spreadsheets/d/${sheetId}/edit` },
    channelFolder: { id: chFolderId, name: 'After Death', webViewLink: `https://drive.google.com/drive/folders/${chFolderId}` },
    videosFolder: { id: videosFolderId, webViewLink: `https://drive.google.com/drive/folders/${videosFolderId}` }
  };
  const parsedRows = driveClient.parseSheetRows(sheetValues.get(sheetId));
  const row = parsedRows.rows.find(r => r.taskId === 'TC088');
  const drvJob = driveQueue.buildOfflineDriveJob({
    target: drvTarget, row, channelName: 'After Death', engine: 'vidzeo', durationMinutes: 8, voice: '', rootFolderId: ''
  });
  const drvWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drv-lowmem-'));
  t.after(() => fs.rmSync(drvWorkDir, { recursive: true, force: true }));
  const drvRes = await driveQueue.executeDriveJob({
    drive: mockDrive,
    target: drvTarget,
    row,
    job: drvJob,
    workDir: drvWorkDir,
    workerName: 'LowMemWorker',
    executeOfflineRender: async () => {
      const e = new Error('Remotion chunk failed: Cannot allocate memory (exit code 137)');
      e.retryable = true;
      throw e;
    }
  });
  assert.equal(drvRes.failed?.transient, true);
  const afterSheet = driveClient.parseSheetRows(sheetValues.get(sheetId));
  const updatedRow = afterSheet.rows.find(r => r.taskId === 'TC088');
  assert.equal(updatedRow.status, 'QUEUED');
  assert.match(updatedRow.progress, /resuming from checkpoint/i);

  // 5. renderDocumentaryWithCheckpoints scales cacheBytes to 64 MB + concurrency=1 under <1024 MB free RAM,
  // invokes reclaimMemoryFn on OOM failure, leaves completed chunk_0000 intact, and resumes exact chunk_0001.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lowmem-ckpt-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const projectDir = path.join(tmpDir, 'documentary-project');
  fs.mkdirSync(path.join(projectDir, 'render-chunks'), { recursive: true });
  const rawVideo = path.join(tmpDir, 'video.mp4');
  // Pre-seed completed chunk 0 (frames 0..899) and its checkpoint digest
  const chunk0 = path.join(projectDir, 'render-chunks', 'chunk_0000.mp4');
  fs.writeFileSync(chunk0, 'valid-chunk-0');
  fs.writeFileSync(path.join(projectDir, 'render-chunks', 'render-checkpoint.json'), JSON.stringify({
    digest: 'digest-lowmem-1',
    renderPlanDigest: '',
    totalFrames: 1200,
    chunkFrames: 900,
    completed: { 'chunk_0000.mp4': { start: 0, end: 899, mode: 'remotion' } }
  }));
  const seenCalls = [];
  let reclaimCalls = 0;
  let chunk1Attempt = 0;
  await documentary.renderDocumentaryWithCheckpoints({
    jobId: 'lowmem_ckpt_test',
    projectDir,
    rawVideo,
    totalFrames: 1200,
    compositionDigest: 'digest-lowmem-1',
    npxBin: 'npx',
    options: {
      chunkFrames: 900,
      streamRemotion: false,
      readAvailMbFn: () => 434,
      retryDelayFn: () => 0,
      reclaimMemoryFn: () => { reclaimCalls += 1; },
      verifyChunkFn: async (file) => ({ ok: fs.existsSync(file), reason: 'ok' }),
      concatChunksFn: async ({ chunkPaths, outputPath }) => {
        assert.equal(chunkPaths.length, 2);
        fs.writeFileSync(outputPath, 'concat-final');
      },
      runProcessFn: async (_bin, args) => {
        seenCalls.push(args);
        const outArg = args.find(a => a.startsWith('--output=')).slice('--output='.length);
        const framesArg = args.find(a => a.startsWith('--frames=')).slice('--frames='.length);
        assert.equal(framesArg, '900-1199');
        assert.ok(args.includes('--concurrency=1'), 'low memory (<1024 MB) must force concurrency=1');
        assert.ok(args.includes(`--offthreadvideo-cache-size-in-bytes=${64 * 1024 * 1024}`), 'low memory must use 64 MB cacheBytes');
        chunk1Attempt += 1;
        if (chunk1Attempt === 1) {
          throw new Error('Cannot allocate memory (exit code 137)');
        }
        fs.writeFileSync(outArg, 'valid-chunk-1');
      }
    }
  });
  assert.equal(reclaimCalls, 1);
  assert.equal(seenCalls.length, 2);
  assert.equal(fs.readFileSync(rawVideo, 'utf8'), 'concat-final');

  // 6. buildOfflineDriveJob inherits channelDefaults (voice, durationMinutes, engine) when omitted
  const { target: defTarget, row: defRow } = (() => {
    const tObj = {
      sheetFile: { id: 'sheet_vi_explainers', webViewLink: 'https://docs.google.com/spreadsheets/d/sheet_vi_explainers/edit' },
      channelFolder: { id: 'folder_vi_explainers', name: 'VI Explainers', webViewLink: 'https://drive.google.com/drive/folders/folder_vi_explainers' },
      videosFolder: { id: 'vid_vi_explainers', webViewLink: 'https://drive.google.com/drive/folders/vid_vi_explainers' }
    };
    const rObj = { taskId: 'VE099', title: 'Channel Defaults Offline Test', rowNumber: 12 };
    return { target: tObj, row: rObj };
  })();
  const jobWithDefaults = driveQueue.buildOfflineDriveJob({
    target: defTarget,
    row: defRow,
    channelName: 'VI Explainers',
    channelDefaults: [
      { channelName: 'VI Explainers', driveFolderId: 'folder_vi_explainers', avgVideoLength: 10, voice: 'en-US-ChristopherNeural', productionEngine: 'vidzeo' }
    ]
  });
  assert.equal(jobWithDefaults.targetDurationMinutes, 10);
  assert.equal(jobWithDefaults.voice, 'en-US-ChristopherNeural');
  assert.equal(jobWithDefaults.channel.videoOptions.voice, 'en-US-ChristopherNeural');
  const jobOverridden = driveQueue.buildOfflineDriveJob({
    target: defTarget,
    row: defRow,
    channelName: 'VI Explainers',
    durationMinutes: 6,
    voice: 'en-US-AndrewNeural',
    channelDefaults: [
      { channelName: 'VI Explainers', driveFolderId: 'folder_vi_explainers', avgVideoLength: 10, voice: 'en-US-ChristopherNeural', productionEngine: 'vidzeo' }
    ]
  });
  assert.equal(jobOverridden.targetDurationMinutes, 6);
  assert.equal(jobOverridden.voice, 'en-US-AndrewNeural');

  // 7. buildOfflineDriveJob propagates channelId & executeDriveJob writes progress-checkpoint.json with fine-grained %
  const jobWithChanId = driveQueue.buildOfflineDriveJob({
    target: defTarget,
    row: defRow,
    channelName: 'VI Explainers',
    channelDefaults: [
      { channelId: 'c_mwm5dfw9zhrssk', channelName: 'VI Explainers', driveFolderId: 'folder_vi_explainers', avgVideoLength: 10, voice: 'en-US-ChristopherNeural' }
    ]
  });
  assert.equal(jobWithChanId.drive.channelId, 'c_mwm5dfw9zhrssk');
  assert.equal(jobWithChanId.channel.id, 'c_mwm5dfw9zhrssk');

  const ckptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drv-prog-ckpt-'));
  t.after(() => fs.rmSync(ckptDir, { recursive: true, force: true }));
  const { videosFolderId: vf2, sheetId: sh2, sheetValues: sv2, mockDrive: md2 } = createMockDriveState();
  sv2.set(sh2, [driveClient.TITLE_SHEET_HEADERS, sheetRow('VE077', 'Offline Progress Checkpoint', 'QUEUED', 'PENDING')]);
  const pRow = driveClient.parseSheetRows(sv2.get(sh2)).rows[0];
  const pTarget = {
    sheetFile: { id: sh2, webViewLink: `https://docs.google.com/spreadsheets/d/${sh2}/edit` },
    channelFolder: { id: 'folder_vi_explainers', name: 'VI Explainers', webViewLink: 'https://drive.google.com/drive/folders/folder_vi_explainers' },
    videosFolder: { id: vf2, webViewLink: `https://drive.google.com/drive/folders/${vf2}` }
  };
  const pJob = driveQueue.buildOfflineDriveJob({ target: pTarget, row: pRow, channelName: 'VI Explainers', channelDefaults: [{ channelId: 'c_vi', channelName: 'VI Explainers', driveFolderId: 'folder_vi_explainers' }] });
  const reportedTexts = [];
  await driveQueue.executeDriveJob({
    drive: md2,
    target: pTarget,
    row: pRow,
    job: pJob,
    workDir: ckptDir,
    workerName: 'OfflineRig',
    onProgress: (_j, txt) => reportedTexts.push(txt),
    executeOfflineRender: async (_j, dir, { reportProgress }) => {
      await reportProgress('74% · Rendered frame 1332/1800', false);
      const ckpt = JSON.parse(fs.readFileSync(path.join(dir, 'progress-checkpoint.json'), 'utf8'));
      assert.equal(ckpt.stage, 'Drive');
      assert.equal(ckpt.progress, 74);
      assert.match(ckpt.detail, /Rendered frame 1332\/1800/);
      const out = path.join(dir, 'video.mp4');
      fakeMp4(out);
      return { videoPath: out };
    }
  });
  assert.ok(reportedTexts.some(t => /74% · Rendered frame 1332\/1800/.test(t)));
});
