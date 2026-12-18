'use strict';

// Drive never-times-out regression suite (Dec 18, 2026 user order:
// "the videos get auto picked from the sheets or pool and then auto
// upload to drive that never timeout").
//
// Root causes pinned here:
//  - lease renewal waited a full lease/3 tick after a transient
//    failure, so two blips could lapse the 45-min lease mid-upload;
//  - upload init/chunk/status retried only 3 times, then threw and
//    burned a sheet attempt until finished masters stranded at
//    max-attempts;
//  - a 404/410 expired resumable session mid-upload threw instead
//    of re-initialising and continuing;
//  - orphan masters with no drive-job.json had no identity, so
//    recovery listed them every cycle but could never match,
//    adopt, or upload them;
//  - one channel scan failure must never block auto-pick from the
//    channels that scanned.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SUITE_WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-never-timeout-'));
process.env.MUSE_WORK_DIR = SUITE_WORK_DIR;
test.after(() => {
  try { fs.rmSync(SUITE_WORK_DIR, { recursive: true, force: true }); } catch {}
});

const driveClient = require('../lib/driveClient');
const jobRunner = require('../lib/jobRunner');

function resp(status, { json = null, text = '', headers = {} } = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    text: async () => (json !== null ? JSON.stringify(json) : text),
    json: async () => json
  };
}

// Fake resumable-upload Google with scriptable transient failures
// and session expiry.
function makeFakeGoogle({ chunkFailures = 0, expireFirstSessionAfterFirstChunk = false, existingFiles = [] } = {}) {
  const state = { sessions: new Map(), files: new Map(), seq: 0, initCount: 0, putRanges: [], chunkFailuresLeft: chunkFailures, expired: false };
  for (const f of existingFiles) state.files.set(f.id, f);
  async function fetchImpl(url, options = {}) {
    const u = String(url);
    const method = String(options.method || 'GET').toUpperCase();
    const headers = new Headers(options.headers || {});
    if (/\/drive\/v3\/files\/[^/?]+/.test(u) && method === 'GET') {
      const id = decodeURIComponent(u.split('/files/')[1].split('?')[0]);
      const f = state.files.get(id);
      return f ? resp(200, { json: f }) : resp(404, { json: { error: { message: 'not found' } } });
    }
    if (u.startsWith('https://www.googleapis.com/drive/v3/files') && method === 'GET') {
      return resp(200, { json: { files: [...state.files.values()] } });
    }
    if (u.includes('upload/drive/v3/files') && u.includes('uploadType=resumable')) {
      state.initCount += 1;
      const uri = `https://upload.example/session-${++state.seq}`;
      const total = Number(headers.get('X-Upload-Content-Length') || 0);
      const meta = JSON.parse(String(options.body || '{}'));
      state.sessions.set(uri, { total, received: 0, name: meta.name, parents: meta.parents || [] });
      return resp(200, { headers: { location: uri } });
    }
    if (u.startsWith('https://upload.example/')) {
      const session = state.sessions.get(u);
      if (!session) return resp(404, { text: 'session gone' });
      const range = headers.get('Content-Range') || '';
      const statusQuery = range.startsWith('bytes */');
      if (statusQuery) {
        if (session.received >= session.total) {
          const f = { id: `file-${u.split('-').pop()}`, name: session.name, size: String(session.total), parents: session.parents, webViewLink: 'https://drive.example/view' };
          state.files.set(f.id, f);
          return resp(200, { json: f });
        }
        return resp(308, { headers: session.received > 0 ? { range: `bytes=0-${session.received - 1}` } : {} });
      }
      if (state.chunkFailuresLeft > 0) {
        state.chunkFailuresLeft -= 1;
        return resp(503, { text: 'backend error' });
      }
      const m = range.match(/bytes (\d+)-(\d+)\/(\d+)/);
      const start = Number(m[1]); const end = Number(m[2]);
      state.putRanges.push([start, end]);
      session.received = Math.max(session.received, end + 1);
      if (expireFirstSessionAfterFirstChunk && !state.expired && u.endsWith('session-1') && session.received < session.total) {
        state.expired = true;
        state.sessions.delete(u);
        return resp(410, { text: 'session expired' });
      }
      if (session.received >= session.total) {
        const f = { id: `file-${u.split('-').pop()}`, name: session.name, size: String(session.total), parents: session.parents, webViewLink: 'https://drive.example/view' };
        state.files.set(f.id, f);
        return resp(200, { json: f });
      }
      return resp(308, { headers: { range: `bytes=0-${session.received - 1}` } });
    }
    throw new Error(`unexpected fetch ${method} ${u}`);
  }
  return { fetchImpl, state };
}

function makeClient(fetchImpl) {
  return driveClient.createDriveClient({
    clientId: 'test-client', clientSecret: 'test-secret', refreshToken: 'test-refresh',
    accessToken: 'test-access', accessTokenExpiry: Date.now() + 3600_000,
    rootFolderId: 'root', channelDefaults: [], fetchImpl
  });
}

function writeMaster(bytes) {
  const dir = fs.mkdtempSync(path.join(SUITE_WORK_DIR, 'job-'));
  const file = path.join(dir, 'video.mp4');
  fs.writeFileSync(file, Buffer.alloc(bytes, 7));
  return { dir, file };
}

test('lease renewal: transient failure retries sooner than the lease/3 tick and recovers', async () => {
  let reads = 0;
  let writes = 0;
  const claimTime = new Date().toISOString();
  const row = ['NT001', 'Lease Title', 'PROCESSING', 'ag 1', claimTime,
    new Date(Date.now() + 45 * 60_000).toISOString(), '1', '', '', '', '', '', 'IN_PROGRESS', 'SKIP_RUNNING', '', 'Claimed · #abc123'];
  const fakeDrive = {
    readSpreadsheetValues: async () => {
      reads += 1;
      if (reads <= 2) throw new Error('terminated');
      return { values: [driveClient.TITLE_SHEET_HEADERS, row] };
    },
    updateSheetRowValues: async () => { writes += 1; return { ok: true }; },
    writeSpreadsheetValues: async () => { writes += 1; return { ok: true }; }
  };
  const timer = driveClient.startLeaseRenewalTimer(fakeDrive, {
    spreadsheetId: 'sheet', taskId: 'NT001', title: 'Lease Title', worker: 'ag 1',
    nonce: 'abc123', claimTime, leaseMs: 3000 // tick = 1000ms
  });
  try {
    await new Promise(r => setTimeout(r, 1700));
    assert.ok(reads >= 3, `expected fast retries after first tick failure, got ${reads} reads in 1700ms (tick=1000ms)`);
    assert.ok(writes >= 1, 'renewal eventually landed');
  } finally {
    timer.stop();
  }
});

test('upload: three transient failures release the worker, next pass resumes the same session', async () => {
  const { file, dir } = writeMaster(1024);
  const fake = makeFakeGoogle({ chunkFailures: 4 });
  const drive = makeClient(fake.fetchImpl);
  const args = {filePath:file, name:'Resume - NT001.mp4',parentId:'videos',
    sessionFile:path.join(dir,'session.json'),retryBaseMs:1};
  await assert.rejects(drive.uploadFileResumable(args), e => e.driveRetriesExhausted===true);
  assert.ok(fs.existsSync(args.sessionFile));
  assert.equal(fake.state.chunkFailuresLeft,1);
  const out = await drive.uploadFileResumable(args);
  assert.equal(Number(out.size),1024);
  assert.equal(fake.state.initCount,1);
});

test('upload: lost acknowledgement queries the offset before another PUT',async()=>{
  const {file,dir}=writeMaster(1024);
  const fake=makeFakeGoogle();
  let lost=true;
  const drive=makeClient(async(url,options)=>{
    const reply=await fake.fetchImpl(url,options);
    if(lost && fake.state.putRanges.length) { lost=false;throw new Error('fetch failed'); }
    return reply;
  });
  const result=await drive.uploadFileResumable({filePath:file,name:'Ack.mp4',parentId:'videos',
    sessionFile:path.join(dir,'session.json'),retryBaseMs:1});
  assert.equal(Number(result.size),1024);
  assert.equal(fake.state.putRanges.length,1);
});

test('upload: expired session (410) mid-upload re-inits and completes', async () => {
  // >8MB so there are two chunks; first session dies after chunk 1.
  const { file, dir } = writeMaster(8 * 1024 * 1024 + 512);
  const fake = makeFakeGoogle({ expireFirstSessionAfterFirstChunk: true });
  const drive = makeClient(fake.fetchImpl);
  const out = await drive.uploadFileResumable({
    filePath: file, name: 'Session Expiry - NT002.mp4', parentId: 'videos',
    sessionFile: path.join(dir, 'session.json'), retryBaseMs: 1
  });
  assert.equal(Number(out.size), 8 * 1024 * 1024 + 512);
  assert.ok(fake.state.initCount >= 2, `expected re-init, initCount=${fake.state.initCount}`);
});

test('upload: exact name+size already in target folder is adopted, never re-uploaded', async () => {
  const { file, dir } = writeMaster(2048);
  const fake = makeFakeGoogle({
    existingFiles: [{ id: 'existing-1', name: 'Already There - NT003.mp4', size: '2048', parents: ['videos'], webViewLink: 'https://drive.example/existing' }]
  });
  const drive = makeClient(fake.fetchImpl);
  const out = await drive.uploadFileResumable({
    filePath: file, name: 'Already There - NT003.mp4', parentId: 'videos',
    sessionFile: path.join(dir, 'session.json'), retryBaseMs: 1
  });
  assert.equal(out.id, 'existing-1');
  assert.equal(fake.state.initCount, 0);
  assert.equal(fake.state.putRanges.length, 0);
});

test('orphan identity: identity-less drv dir recovers taskId/title/fileName from progress + jobId', () => {
  const root = fs.mkdtempSync(path.join(SUITE_WORK_DIR, 'work-'));
  const dir = path.join(root, 'drv_nt004_9');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'video.mp4'), Buffer.alloc(4096, 3));
  fs.writeFileSync(path.join(dir, 'progress.json'), JSON.stringify({
    stage: 'Drive', progress: 99,
    detail: 'Uploading Some Finished Title - NT004.mp4 (100%)',
    updatedAt: new Date().toISOString()
  }));
  const orphans = jobRunner.findOrphanedDriveDeliveries(root);
  const orphan = orphans.find(o => o.jobId === 'drv_nt004_9');
  assert.ok(orphan, 'orphan found');
  assert.equal(orphan.taskId, 'NT004');
  assert.equal(orphan.title, 'Some Finished Title');
  assert.equal(orphan.fileName, 'Some Finished Title - NT004.mp4');
  assert.equal(orphan.masterBytes, 4096);
});

test('orphan reconciliation: exact-size Drive copy adopted; different-size published copy adopted without overwrite; claimable row parked', async () => {
  const root = fs.mkdtempSync(path.join(SUITE_WORK_DIR, 'work2-'));
  const mk = (jobId, bytes, fileName) => {
    const dir = path.join(root, jobId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'video.mp4'), Buffer.alloc(bytes, 5));
    fs.writeFileSync(path.join(dir, 'progress.json'), JSON.stringify({
      stage: 'Drive', progress: 99, detail: `Uploading ${fileName} (100%)`, updatedAt: new Date().toISOString()
    }));
    return dir;
  };
  mk('drv_nt005_2', 3000, 'Exact Title - NT005.mp4');
  mk('drv_nt006_3', 9000, 'Published Title - NT006.mp4');
  mk('drv_nt007_4', 4000, 'Claimable Title - NT007.mp4');
  const orphans = jobRunner.findOrphanedDriveDeliveries(root);
  assert.equal(orphans.length, 3);

  const header = ['Task ID', 'Title', 'Status', 'Worker', 'Attempts', 'Lease Expiry', 'Video Link', 'Progress', 'Error'];
  const fakeDrive = {
    readSpreadsheetValues: async () => ({
      values: [header,
        ['NT005', 'Exact Title', 'COMPLETED', 'Muse Worker', '1', '', '', 'Saved in Drive', ''],
        ['NT006', 'Published Title', 'PUBLISHED', 'Muse Worker', '1', '', 'https://drive.google.com/file/d/pubfile6/view', 'Saved in Drive', ''],
        ['NT007', 'Claimable Title', 'QUEUED', '', '1', '', '', '', '']
      ]
    }),
    getFile: async (id) => ({ id, name: 'Published Title - NT006.mp4', size: '1234', parents: ['videos'], webViewLink: 'https://drive.example/pub', trashed: false }),
    findByQuery: async ({ name }) => name === 'Exact Title - NT005.mp4'
      ? [{ id: 'exact5', name, size: '3000', parents: ['videos'], webViewLink: 'https://drive.example/exact', trashed: false }]
      : []
  };
  const rec = await jobRunner.reconcileOrphanReceipts(fakeDrive, root, orphans, {
    channelDefaults: [{ channelName: 'Test', titlesSheetId: 'sheet-1', videosFolderId:'videos' }]
  });
  assert.deepEqual(rec.adopted.map(a => a.taskId).sort(), ['NT005', 'NT006']);
  assert.equal(rec.parked.length, 1);
  assert.equal(rec.parked[0].taskId, 'NT007');
  // Adopted dirs are no longer orphans; claimable one still is.
  const after = jobRunner.findOrphanedDriveDeliveries(root);
  assert.deepEqual(after.map(o => o.jobId), ['drv_nt007_4']);
  // Receipt records the Drive file, and the local master is untouched.
  const receipt = JSON.parse(fs.readFileSync(path.join(root, 'drv_nt006_3', 'drive-delivered.json'), 'utf8'));
  assert.equal(receipt.payload.driveDelivery.fileId, 'pubfile6');
  assert.equal(fs.statSync(path.join(root, 'drv_nt006_3', 'video.mp4')).size, 9000);
});

test('auto-pick: one channel scan failure does not block a QUEUED candidate from a scanned channel', async () => {
  const header = ['Task ID', 'Title', 'Status', 'Worker', 'Attempts', 'Lease Expiry', 'Video Link', 'Progress', 'Error'];
  const driveQueue = require('../lib/driveQueue');
  const fakeDrive = {
    readSpreadsheetValues: async ({ spreadsheetId }) => {
      if (spreadsheetId === 'broken-sheet') throw new Error('terminated');
      return { values: [header, ['NT008', 'Pick Me Title', 'QUEUED', '', '0', '', '', '', '']] };
    },
    listChildren: async () => []
  };
  const reports = [];
  const picked = await driveQueue.selectNextRootChannelCandidate(fakeDrive, 'root', {
    workerName: 'ag 1',
    channelDefaults: [
      { channelName: 'Broken', driveFolderId: 'f1', titlesSheetId: 'broken-sheet' },
      { channelName: 'Good', driveFolderId: 'f2', titlesSheetId: 'good-sheet' }
    ],
    onChannelScanned: (r) => reports.push(r)
  });
  assert.ok(picked, 'a candidate is returned despite the broken channel');
  const taskId = picked?.pickedEntry?.row?.taskId || picked?.row?.taskId;
  assert.equal(taskId, 'NT008');
  assert.ok(reports.some(r => r.channelName === 'Broken' && r.error), 'broken channel reported, not silent');
});
