'use strict';

// A restart never stops an upload — it resumes (Dec 7, 2026).
//
// The user order: a VM reboot or daemon restart mid-upload must not
// lose the upload; it must resume from the server's byte offset, and
// the same holds for the rest of production (render resumes from
// chunks, job selection restarts at once). The resumable-upload
// session (upload URI + byte offset) already persisted beside the job
// in drive-upload-session.json — but no test ever proved the resume:
// VE016's upload died at 95% on Dec 7 and was never resumed, because
// the watchdog killed the daemon and the marker was gone (fixed in
// lib/watchdogIdle.js + the orphan divert), so the resume path itself
// stayed unproven.
//
// These tests prove it end to end through the real
// driveClient.uploadFileResumable against a fake Google resumable
// upload server: a kill mid-upload leaves a session file with the
// confirmed offset, and a second call — as a restarted daemon would
// make it — asks the server for its offset and sends only the
// remaining bytes, never re-sending what already landed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SUITE_WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-upload-resume-'));
process.env.MUSE_WORK_DIR = SUITE_WORK_DIR;
test.after(() => {
  try { fs.rmSync(SUITE_WORK_DIR, { recursive: true, force: true }); } catch {}
});

const { createDriveClient } = require('../lib/driveClient');

const CHUNK = 8 * 1024 * 1024;

function resp(status, { json = null, text = '', headers = {} } = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    text: async () => (json !== null ? JSON.stringify(json) : text),
    json: async () => json,
  };
}

// Fake Google Drive resumable-upload server. `killOnPut` counts chunk
// PUTs; when the count is reached the request throws a non-transient
// error, the way a killed process simply never completes its request.
function makeFakeGoogle({ killOnPut = 0, statusQuery411Sessions = new Set() } = {}) {
  const state = {
    sessions: new Map(),
    files: new Map(),
    putRanges: [],
    initCount: 0,
    sessionSeq: 0,
    puts: 0,
    killed: false,
  };
  async function fetchImpl(url, options = {}) {
    const u = String(url);
    const method = String(options.method || 'GET').toUpperCase();
    // getFile: /drive/v3/files/<id>
    if (/\/drive\/v3\/files\/[^/?]+/.test(u) && method === 'GET') {
      const id = decodeURIComponent(u.split('/files/')[1].split('?')[0]);
      const f = state.files.get(id);
      if (!f) return resp(404, { json: { error: { message: 'not found' } } });
      return resp(200, { json: f });
    }
    // Drive files list (findByQuery): no exact match yet.
    if (u.startsWith('https://www.googleapis.com/drive/v3/files') && method === 'GET') {
      return resp(200, { json: { files: [] } });
    }
    // Resumable-upload init.
    if (u.includes('upload/drive/v3/files') && u.includes('uploadType=resumable')) {
      state.initCount += 1;
      const uri = `https://upload.example/session-${++state.sessionSeq}`;
      const total = Number(new Headers(options.headers).get('X-Upload-Content-Length') || 0);
      state.sessions.set(uri, { received: 0, totalBytes: total });
      return resp(200, { headers: { location: uri } });
    }
    // Chunk PUT or offset status query on a session URI.
    if (state.sessions.has(u)) {
      const s = state.sessions.get(u);
      const headers = new Headers(options.headers || {});
      const range = headers.get('Content-Range') || '';
      if (range.startsWith('bytes */')) {
        if (statusQuery411Sessions.has(u)) return resp(411, { text: 'Length Required' });
        if (s.received === 0) return resp(308, { headers: {} });
        return resp(308, { headers: { range: `bytes=0-${s.received - 1}` } });
      }
      const m = range.match(/bytes (\d+)-(\d+)\/(\d+)/);
      assert.ok(m, 'chunk PUT must carry a Content-Range, got: ' + range);
      const start = Number(m[1]);
      const end = Number(m[2]);
      const total = Number(m[3]);
      state.puts += 1;
      if (killOnPut > 0 && state.puts === killOnPut) {
        state.killed = true;
        throw new Error('simulated process kill');
      }
      const body = Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body || '');
      assert.equal(body.length, end - start + 1, 'chunk body must match its declared range');
      state.putRanges.push([start, end]);
      s.received = end + 1;
      if (s.received < total) return resp(308, { headers: { range: `bytes=0-${s.received - 1}` } });
      const file = {
        id: 'file-resumed-1',
        name: 'Test - VE016.mp4',
        mimeType: 'video/mp4',
        parents: ['vid-1'],
        size: String(total),
        webViewLink: 'https://drive.google.com/file/d/file-resumed-1/view',
      };
      state.files.set(file.id, file);
      return resp(200, { json: file });
    }
    throw new Error('unexpected fetch: ' + method + ' ' + u);
  }
  return { state, fetchImpl };
}

function makeMaster(dir, bytes) {
  const filePath = path.join(dir, 'video.mp4');
  const fd = fs.openSync(filePath, 'w');
  const chunk = Buffer.alloc(1024 * 1024, 0x61);
  let left = bytes;
  while (left > 0) {
    const n = Math.min(chunk.length, left);
    fs.writeSync(fd, chunk, 0, n);
    left -= n;
  }
  fs.closeSync(fd);
  return filePath;
}

test('interrupted Drive upload resumes from the server offset and never re-sends landed bytes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-upload-resume-job-'));
  const totalBytes = 2 * CHUNK + 4 * 1024 * 1024; // 20 MB: chunks 8 + 8 + 4
  const filePath = makeMaster(dir, totalBytes);
  const sessionFile = path.join(dir, 'drive-upload-session.json');
  const { state, fetchImpl } = makeFakeGoogle({ killOnPut: 2 });

  // First attempt: chunk 1 lands, chunk 2 is killed mid-flight.
  const drive1 = createDriveClient({ accessToken: 'fake-token', fetchImpl });
  await assert.rejects(
    () => drive1.uploadFileResumable({ parentId: 'vid-1', name: 'Test - VE016.mp4', filePath, sessionFile }),
    /simulated process kill/,
  );
  assert.equal(state.killed, true);
  assert.equal(state.putRanges.length, 1, 'only the first chunk landed before the kill');
  assert.deepEqual(state.putRanges[0], [0, CHUNK - 1]);
  const saved = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
  assert.equal(saved.uploadedBytes, CHUNK, 'session file keeps the confirmed offset after the kill');
  assert.equal(saved.totalBytes, totalBytes);
  assert.ok(fs.existsSync(sessionFile), 'session file survives the kill');

  // Second attempt, as a restarted daemon would make it: same session
  // file, fresh client. It must ask the server for its offset and
  // send only the remaining bytes.
  const drive2 = createDriveClient({ accessToken: 'fake-token', fetchImpl });
  const uploaded = await drive2.uploadFileResumable({ parentId: 'vid-1', name: 'Test - VE016.mp4', filePath, sessionFile });
  assert.equal(uploaded.id, 'file-resumed-1');
  assert.equal(Number(uploaded.size), totalBytes);
  assert.deepEqual(
    state.putRanges,
    [[0, CHUNK - 1], [CHUNK, 2 * CHUNK - 1], [2 * CHUNK, totalBytes - 1]],
    'the resumed upload re-sent only chunks 2 and 3 — chunk 1 was never uploaded twice',
  );
  assert.equal(state.initCount, 1, 'no fresh upload session was created; the interrupted one was resumed');
  assert.equal(fs.existsSync(sessionFile), false, 'session file is cleared once the upload completes');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('uninterrupted Drive upload completes and clears its session', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-upload-clean-job-'));
  const totalBytes = CHUNK + 1024;
  const filePath = makeMaster(dir, totalBytes);
  const sessionFile = path.join(dir, 'drive-upload-session.json');
  const { state, fetchImpl } = makeFakeGoogle({ killOnPut: 0 });
  const drive = createDriveClient({ accessToken: 'fake-token', fetchImpl });
  const uploaded = await drive.uploadFileResumable({ parentId: 'vid-1', name: 'Test - VE016.mp4', filePath, sessionFile });
  assert.equal(uploaded.id, 'file-resumed-1');
  assert.equal(state.putRanges.length, 2);
  assert.equal(fs.existsSync(sessionFile), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('411 on the saved-session status query re-initialises fresh instead of parking forever', async () => {
  // SW007, Dec 29 2026: 604/682 MB uploaded, daemon restarted, then
  // every recovery retry died on the saved session's zero-body
  // status query with 411 (egress proxy strips Content-Length: 0)
  // and parked 30 min — the fresh-session path was never reached,
  // so a finished master could never deliver. A 411 status query
  // must be treated like an expired session: clear it, init fresh,
  // upload the master, verify the receipt.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-upload-411-job-'));
  const totalBytes = CHUNK + 1024;
  const filePath = makeMaster(dir, totalBytes);
  const sessionFile = path.join(dir, 'drive-upload-session.json');
  const staleUri = 'https://upload.example/session-stale';
  const { state, fetchImpl } = makeFakeGoogle({ statusQuery411Sessions: new Set([staleUri]) });
  state.sessions.set(staleUri, { received: CHUNK, totalBytes });
  fs.writeFileSync(sessionFile, JSON.stringify({
    uploadUri: staleUri, parentId: 'vid-1', name: 'Test - VE016.mp4',
    totalBytes, uploadedBytes: CHUNK, updatedAt: new Date().toISOString(),
  }));
  const drive = createDriveClient({ accessToken: 'fake-token', fetchImpl });
  const uploaded = await drive.uploadFileResumable({ parentId: 'vid-1', name: 'Test - VE016.mp4', filePath, sessionFile });
  assert.equal(uploaded.id, 'file-resumed-1');
  assert.equal(Number(uploaded.size), totalBytes);
  assert.equal(state.initCount, 1, 'a fresh resumable session was initialised after the 411');
  assert.deepEqual(state.putRanges, [[0, CHUNK - 1], [CHUNK, totalBytes - 1]],
    'the fresh session uploaded the whole master');
  assert.equal(fs.existsSync(sessionFile), false, 'session file cleared on completion');
  fs.rmSync(dir, { recursive: true, force: true });
});
