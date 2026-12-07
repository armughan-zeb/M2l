'use strict';

// Fix 3(a) — CMS upload() must go through the circuit breaker like
// call() does. A dead CMS used to get 3 full file re-sends per failed
// upload (httpClient retries), because upload() called uploadFile
// directly and bypassed the breaker. With the breaker gating it, an
// open breaker throws immediately and no file bytes are sent.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const cms = require('../lib/cms');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function startCountingServer(handler) {
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests += 1;
    handler(req, res);
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        get requests() { return requests; }
      });
    });
  });
}

test('cms upload with an open breaker throws instantly and sends no file bytes', async t => {
  const srv = await startCountingServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, artifact: { bytes: 1, sha256: 'x' } }));
  });
  const { server, port } = srv;
  t.after(() => server.close());

  const baseUrl = `http://127.0.0.1:${port}`;
  const client = cms.createClient({ baseUrl, token: 'stub-token' });

  // Trip the breaker with 3 failing heartbeat calls (fetch stubbed to
  // fail, as if the CMS tunnel were down).
  const realFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error('fetch failed');
  };
  t.after(() => { globalThis.fetch = realFetch; });
  try {
    for (let i = 0; i < 3; i += 1) {
      await assert.rejects(client.heartbeat({}), /Could not reach the CMS/);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(cms.cmsBreaker.state('127.0.0.1').state, 'open', 'breaker must be open after 3 failures');

  const tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-upload-')), 'video.mp4');
  fs.writeFileSync(tmpFile, Buffer.alloc(1024 * 100, 7));
  const fetchBefore = fetchCalls;
  const serverBefore = srv.requests;
  const started = Date.now();
  await assert.rejects(
    async () => client.upload('job_breaker_01', 'video', tmpFile),
    error => {
      assert.equal(error.code, 'CIRCUIT_OPEN');
      assert.match(error.message, /circuit open/);
      return true;
    }
  );
  const elapsedMs = Date.now() - started;
  assert.ok(elapsedMs < 2000, `open-breaker upload must fail fast (took ${elapsedMs}ms)`);
  assert.equal(fetchCalls, fetchBefore, 'no fetch call may happen for a breaker-blocked upload');
  assert.equal(srv.requests, serverBefore, 'no file bytes may reach the CMS for a breaker-blocked upload');
  cms.resetCmsBreaker();
});

test('cms upload with a closed breaker sends the file and notes success', async t => {
  cms.resetCmsBreaker();
  t.after(() => cms.resetCmsBreaker());
  let sawPut = 0;
  let sawBytes = 0;
  const { server, port } = await startCountingServer((req, res) => {
    sawPut += 1;
    req.on('data', chunk => { sawBytes += chunk.length; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, artifact: { bytes: sawBytes, sha256: 'abc' } }));
    });
  });
  t.after(() => server.close());

  const client = cms.createClient({ baseUrl: `http://127.0.0.1:${port}`, token: 'stub-token' });
  const tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-upload-')), 'video.mp4');
  fs.writeFileSync(tmpFile, Buffer.alloc(1024 * 10, 3));

  const res = await client.upload('job_breaker_02', 'video', tmpFile);
  assert.equal(res.artifact.sha256, 'abc');
  assert.equal(sawPut, 1, 'the file must actually be PUT to the CMS');
  assert.ok(sawBytes > 0, 'file bytes must be sent on the success path');
  const state = cms.cmsBreaker.state('127.0.0.1');
  assert.equal(state.state, 'closed');
  assert.equal(state.failures, 0);
});

test('cms upload 4xx failure never counts toward the breaker', async t => {
  cms.resetCmsBreaker();
  t.after(() => cms.resetCmsBreaker());
  const { server, port } = await startCountingServer((req, res) => {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'bad request' }));
  });
  t.after(() => server.close());

  const client = cms.createClient({ baseUrl: `http://127.0.0.1:${port}`, token: 'stub-token' });
  const tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-upload-')), 'video.mp4');
  fs.writeFileSync(tmpFile, Buffer.alloc(1024, 1));

  await assert.rejects(client.upload('job_breaker_03', 'video', tmpFile), error => {
    assert.equal(error.status, 400);
    return true;
  });
  const state = cms.cmsBreaker.state('127.0.0.1');
  assert.equal(state.state, 'closed', 'a 4xx is an answer from a live CMS, not a host failure');
  assert.equal(state.failures, 0);
});

test('half-open trial receiving 404/409 closes the breaker instead of wedging trialInFlight', async t => {
  const { createCircuitBreaker } = require('../lib/circuitBreaker');
  let nowMs = 1000;
  const breaker = createCircuitBreaker({ failureThreshold: 3, openMs: 1000, maxOpenMs: 5000, now: () => nowMs });
  let mode = '502';
  const { server, port } = await startCountingServer((req, res) => {
    if (mode === '502') {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'bad gateway' }));
    } else if (mode === '404') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Muse job not found' }));
    } else if (mode === '429') {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'rate limited' }));
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    }
  });
  t.after(() => server.close());

  const client = cms.createClient({ baseUrl: `http://127.0.0.1:${port}`, token: 'stub-token', breaker });
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(client.heartbeat({}), error => error.status === 502);
  }
  assert.equal(breaker.state('127.0.0.1').state, 'open');

  // Window expires -> half-open trial hits 404 (e.g. Drive job sync) -> must close breaker.
  nowMs += 1000;
  mode = '404';
  await assert.rejects(client.sync('drv_missing_1', {}), error => error.status === 404);
  assert.equal(breaker.state('127.0.0.1').state, 'closed', '404 proves CMS is alive and clears trialInFlight');

  mode = '200';
  const hb = await client.heartbeat({});
  assert.equal(hb.ok, true, 'subsequent heartbeat must succeed instead of locking out');

  // Re-trip and prove 429 during half-open re-opens rather than wedging trialInFlight.
  mode = '502';
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(client.heartbeat({}), error => error.status === 502);
  }
  nowMs += 2000;
  mode = '429';
  await assert.rejects(client.heartbeat({}), error => error.status === 429);
  assert.equal(breaker.state('127.0.0.1').state, 'open', '429 during half-open must re-open cleanly');
  nowMs += 4000;
  mode = '200';
  const recovered = await client.heartbeat({});
  assert.equal(recovered.ok, true);
});
