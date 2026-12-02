'use strict';

// Dec 1 item 7 — daemon re-dispatches held claims. Two mechanisms were
// pinned in logs (diagnosis subagent a46d3adb):
//
// Mechanism B (this file's main fix): a daemon restart re-files the same
// request id while the first worker still holds its claim. The transport
// re-created <id>.request.json alongside the live
// <id>.request.json.claimed-<worker> file, a second worker claimed the
// same id, and the first worker's composed draft was discarded
// (CLAIM-LOST) — X-12 script, 54s after the first claim. The fix: when
// a claim already exists, wait on the existing claim's answer instead of
// filing a duplicate, and never clean up files the waiter never owned.
//
// Mechanism A (also covered): the 300s claim-rescue relay — a worker
// composing a 66-130-shot plan cannot heartbeat mid-turn, so its
// heartbeat goes stale and the spool "rescues" a live claim. The rescue
// now (a) leaves a trace in worker.log, not stderr-only (the Nov 30
// relay left zero evidence), and (b) treats a fresh answer tmp file — a
// worker in final validation — as proof of life.
//
// These tests drive the real CLI against a temp spool dir (no live pool).
// Run: node --test tests/inference-spool-redispatch.test.js

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const spoolScript = path.join(__dirname, '..', 'scripts', 'muse-inference-spool.cjs');

function tmpSpool() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'spool-redispatch-'));
}

function heartbeat(spool, workerId, ageMs) {
  fs.writeFileSync(
    path.join(spool, `worker-alive-${workerId}.json`),
    JSON.stringify({ updatedAt: Date.now() - ageMs }),
  );
}

function utcLine(dateMs, text) {
  return new Date(dateMs).toISOString().slice(0, 19).replace('T', ' ') + ' UTC ' + text + '\n';
}

// Spawn the transport for one request id; returns { child, stdout, stderr, done }.
// The child waits for <id>.answer.json / <id>.error.json or expiry.
function runSpool(spool, id, expiresInSec) {
  const child = spawn(process.execPath, [spoolScript], {
    env: { ...process.env, MUSE_INFERENCE_SPOOL_DIR: spool },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const done = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  child.stdin.end(JSON.stringify({
    type: 'inference',
    request: { id, expires_at: Math.floor(Date.now() / 1000) + expiresInSec },
    instructions: 'test',
    responseFormat: null,
  }));
  return {
    child,
    stdout: () => stdout,
    stderr: () => stderr,
    done,
    kill: () => { try { child.kill('SIGKILL'); } catch { /* already gone */ } },
  };
}

async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (fn()) return;
    if (Date.now() > deadline) assert.fail(`timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const idA = 'aa'.repeat(16);
const idB = 'bb'.repeat(16);
const idC = 'cc'.repeat(16);
const idD = 'dd'.repeat(16);
const idE = 'ee'.repeat(16);

test('duplicate waiter: existing claim is waited on, never re-filed, answer delivered, claim left alone', async () => {
  const spool = tmpSpool();
  try {
    heartbeat(spool, 'worker-1', 1000);
    heartbeat(spool, 'worker-2', 1000);
    const claim = path.join(spool, `${idA}.request.json.claimed-worker-1`);
    fs.writeFileSync(claim, JSON.stringify({ id: idA }));
    const run = runSpool(spool, idA, 30);
    // The duplicate must not create a second request file while the claim lives.
    await waitFor(() => run.stderr().includes('already claimed'), 5000, 'duplicate-waiter notice');
    assert.equal(fs.existsSync(path.join(spool, `${idA}.request.json`)), false);
    // The first worker delivers its answer; the waiter returns it.
    fs.writeFileSync(path.join(spool, `${idA}.answer.json`), 'hello answer');
    assert.equal(await run.done, 0);
    assert.equal(run.stdout(), 'hello answer');
    // The waiter never owned the claim, so it must not have deleted it.
    assert.equal(fs.existsSync(claim), true);
  } finally {
    fs.rmSync(spool, { recursive: true, force: true });
  }
});

test('duplicate waiter: on expiry it still leaves the live claim alone', async () => {
  const spool = tmpSpool();
  try {
    heartbeat(spool, 'worker-1', 1000);
    heartbeat(spool, 'worker-2', 1000);
    const claim = path.join(spool, `${idB}.request.json.claimed-worker-1`);
    fs.writeFileSync(claim, JSON.stringify({ id: idB }));
    const run = runSpool(spool, idB, 3);
    assert.equal(await run.done, 1);
    assert.equal(fs.existsSync(claim), true);
    assert.equal(fs.existsSync(path.join(spool, `${idB}.request.json`)), false);
  } finally {
    fs.rmSync(spool, { recursive: true, force: true });
  }
});

test('normal path still files, delivers, and cleans up', async () => {
  const spool = tmpSpool();
  try {
    heartbeat(spool, 'worker-1', 1000);
    const run = runSpool(spool, idC, 30);
    await waitFor(() => fs.existsSync(path.join(spool, `${idC}.request.json`)), 3000, 'request filed');
    fs.writeFileSync(path.join(spool, `${idC}.answer.json`), 'normal answer');
    assert.equal(await run.done, 0);
    assert.equal(run.stdout(), 'normal answer');
    assert.equal(fs.existsSync(path.join(spool, `${idC}.request.json`)), false);
    assert.equal(fs.existsSync(path.join(spool, `${idC}.answer.json`)), false);
  } finally {
    fs.rmSync(spool, { recursive: true, force: true });
  }
});

test('stale claim is rescued and the rescue is logged to worker.log', async () => {
  const spool = tmpSpool();
  let run;
  try {
    // Claiming worker dead (heartbeat 200s stale), another worker live.
    heartbeat(spool, 'worker-1', 200000);
    heartbeat(spool, 'worker-2', 1000);
    const claim = path.join(spool, `${idD}.request.json.claimed-worker-1`);
    fs.writeFileSync(claim, JSON.stringify({ id: idD }));
    // Claim time 400s ago, from the worker's CLAIMED log line.
    fs.writeFileSync(
      path.join(spool, 'worker.log'),
      utcLine(Date.now() - 400000, `[worker-1] CLAIMED ${idD}`),
    );
    run = runSpool(spool, idD, 60);
    await waitFor(
      () => fs.existsSync(path.join(spool, `${idD}.request.json`)),
      10000,
      'claim rescued back to an unclaimed request',
    );
    const log = fs.readFileSync(path.join(spool, 'worker.log'), 'utf8');
    assert.match(log, /RESCUED/);
    assert.match(log, new RegExp(idD));
    assert.match(log, /worker-1/);
  } finally {
    if (run) { run.kill(); await run.done; }
    fs.rmSync(spool, { recursive: true, force: true });
  }
});

test('fresh answer tmp blocks the rescue — worker in final validation is alive', async () => {
  const spool = tmpSpool();
  let run;
  try {
    heartbeat(spool, 'worker-1', 200000);
    heartbeat(spool, 'worker-2', 1000);
    const claim = path.join(spool, `${idE}.request.json.claimed-worker-1`);
    fs.writeFileSync(claim, JSON.stringify({ id: idE }));
    fs.writeFileSync(
      path.join(spool, 'worker.log'),
      utcLine(Date.now() - 400000, `[worker-1] CLAIMED ${idE}`),
    );
    // Fresh tmp: the worker wrote its draft and is validating it now.
    fs.writeFileSync(path.join(spool, `${idE}.answer.json.tmp-worker-1-999`), '{"draft": true}');
    run = runSpool(spool, idE, 60);
    await new Promise((r) => setTimeout(r, 6000));
    assert.equal(fs.existsSync(claim), true);
    assert.equal(fs.existsSync(path.join(spool, `${idE}.request.json`)), false);
    const log = fs.readFileSync(path.join(spool, 'worker.log'), 'utf8');
    assert.doesNotMatch(log, /RESCUED/);
  } finally {
    if (run) { run.kill(); await run.done; }
    fs.rmSync(spool, { recursive: true, force: true });
  }
});
