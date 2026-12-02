'use strict';

// Multi-VM onboarding (Nov 30, 2026): a fresh VM must pair to the CMS with
// the code for its intended worker, and only that worker. These tests pin
// the pair flow against a mock CMS — success, expired/wrong code,
// unreachable CMS, the already-paired guard, --expect, distinct deviceIds
// — plus doctor proving the pairing. No live pair is ever attempted: a
// real pair needs a fresh code from the CMS, which only the user can
// generate. All spawned CLIs run with MUSE_CONFIG_FILE / MUSE_WORK_DIR /
// MUSE_BRIDGE_ROOT pointed at scratch dirs, so the live AG1 pairing and
// the running daemon are never touched.

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const REPO_ROOT = path.resolve(__dirname, '..');

process.env.MUSE_PAIR_RETRY_BASE_MS = '10';
process.env.MUSE_PAIR_RETRY_MAX_MS = '50';

const { claimPairing, checkPairedWorker, codeLooksValid, matchesExpected } = require('../lib/pairing');

const AG2 = { id: 'muse_ag2testid', name: 'Muse Agent 2', token: 'muse_test_token_ag2_0000000001' };
const AG3 = { id: 'muse_ag3testid', name: 'Muse Agent 3', token: 'muse_test_token_ag3_0000000002' };

function createMockCms() {
  const claimCalls = new Map();
  const byToken = new Map([[AG2.token, AG2], [AG3.token, AG3]]);
  const flaky = { calls: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* keep {} */ }
      const send = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'GET' && req.url === '/api/muse') return send(200, { ok: true });
      if (req.method === 'POST' && req.url === '/api/muse/pair/claim') {
        const code = String(body.code || '');
        claimCalls.set(code, (claimCalls.get(code) || 0) + 1);
        if (code === 'MUSE-AG02-0001') return send(200, { token: AG2.token, agent: { id: AG2.id, name: AG2.name } });
        if (code === 'MUSE-AG03-0001') return send(200, { token: AG3.token, agent: { id: AG3.id, name: AG3.name } });
        if (code === 'MUSE-EXPIRED-01') return send(400, { error: 'Pairing code expired', code: 'code_expired' });
        if (code === 'MUSE-FLAKY-001') {
          flaky.calls += 1;
          if (flaky.calls < 3) return send(500, { error: 'CMS overloaded' });
          return send(200, { token: AG2.token, agent: { id: AG2.id, name: AG2.name } });
        }
        return send(400, { error: 'Pairing code not found', code: 'code_not_found' });
      }
      if (req.method === 'POST' && req.url === '/api/muse/agent/heartbeat') {
        const agent = byToken.get(String(req.headers['x-muse-agent-key'] || ''));
        if (!agent) return send(401, { error: 'Unauthorized' });
        return send(200, { mode: 'distributed', active: false, agentId: agent.id, agentName: agent.name });
      }
      return send(404, { error: 'not found' });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      claimCalls,
      flaky
    }));
  });
}

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-pair-onboarding-'));
  // Deliberately NOT created: doctor's inference-bridge check then fails
  // fast ("inbox directory is not writable") and doctor never runs the
  // 120s inbox probe — the pairing proof lines are what these tests assert.
  // The bridge dir is never touched by `pair`.
  const bridge = path.join(dir, 'bridge-missing');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return {
    dir,
    configFile: path.join(dir, '.muse-agent.json'),
    workDir: path.join(dir, 'work'),
    bridge
  };
}

function runCli(args, env) {
  return new Promise((resolve) => {
    execFile('node', ['muse-agent.js', ...args], {
      cwd: REPO_ROOT,
      timeout: 30000,
      env: {
        ...process.env,
        MUSE_CONFIG_FILE: env.configFile,
        MUSE_WORK_DIR: env.workDir,
        MUSE_BRIDGE_ROOT: env.bridge,
        MUSE_PAIR_RETRY_BASE_MS: '10',
        MUSE_PAIR_RETRY_MAX_MS: '50',
        MUSE_PAIR_RETRY_ATTEMPTS: '3'
      }
    }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr });
    });
  });
}

function readConfig(env) {
  try { return JSON.parse(fs.readFileSync(env.configFile, 'utf8')); } catch { return null; }
}

function configHasToken(env) {
  const saved = readConfig(env);
  return Boolean(saved && String(saved.token || '').startsWith('muse_'));
}

test('pair succeeds and saves the pairing without ever printing the token or code', async (t) => {
  const mock = await createMockCms();
  t.after(() => mock.server.close());
  const env = scratch(t);
  const run = await runCli(['pair', '--cms', mock.baseUrl, '--code', 'MUSE-AG02-0001'], env);
  assert.equal(run.code, 0, run.stderr + run.stdout);
  const saved = readConfig(env);
  assert.equal(saved.agentId, AG2.id);
  assert.equal(saved.agentName, AG2.name);
  assert.equal(saved.token, AG2.token);
  assert.equal(saved.cmsUrl, mock.baseUrl);
  assert.ok(String(saved.deviceId || '').startsWith('muse-dev-'), 'deviceId generated');
  assert.equal(fs.statSync(env.configFile).mode & 0o777, 0o600, 'config is 0600');
  const parsed = JSON.parse(run.stdout.slice(run.stdout.indexOf('{')));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.agent.id, AG2.id);
  assert.equal(parsed.agent.name, AG2.name);
  assert.equal(run.stdout.includes(AG2.token), false, 'token must never be printed');
  assert.equal(run.stdout.includes('MUSE-AG02-0001'), false, 'code must never be printed');
  assert.equal(run.stderr.includes(AG2.token), false, 'token must never be printed to stderr');
});

test('pair --expect matches on worker name, id, or the AG<N> short form', async (t) => {
  const mock = await createMockCms();
  t.after(() => mock.server.close());
  const byName = scratch(t);
  const named = await runCli(['pair', '--cms', mock.baseUrl, '--code', 'MUSE-AG02-0001', '--expect', 'Muse Agent 2'], byName);
  assert.equal(named.code, 0, named.stderr + named.stdout);
  const byId = scratch(t);
  const ided = await runCli(['pair', '--cms', mock.baseUrl, '--code', 'MUSE-AG02-0001', '--expect', 'muse_ag2testid'], byId);
  assert.equal(ided.code, 0, ided.stderr + ided.stdout);
  const shortForm = scratch(t);
  const short = await runCli(['pair', '--cms', mock.baseUrl, '--code', 'MUSE-AG02-0001', '--expect', 'AG2'], shortForm);
  assert.equal(short.code, 0, short.stderr + short.stdout);
});

test('pair --expect mismatch fails and saves nothing', async (t) => {
  const mock = await createMockCms();
  t.after(() => mock.server.close());
  const env = scratch(t);
  const run = await runCli(['pair', '--cms', mock.baseUrl, '--code', 'MUSE-AG02-0001', '--expect', 'Muse Agent 3'], env);
  assert.notEqual(run.code, 0);
  const output = run.stdout + run.stderr;
  assert.match(output, /belongs to "Muse Agent 2"/);
  assert.match(output, /not the expected "Muse Agent 3"/);
  assert.match(output, /Nothing was saved/);
  assert.equal(configHasToken(env), false, 'no token may be saved on a wrong-worker pair');
});

test('expired code fails fast with fresh-code guidance and is never retried', async (t) => {
  const mock = await createMockCms();
  t.after(() => mock.server.close());
  const env = scratch(t);
  const run = await runCli(['pair', '--cms', mock.baseUrl, '--code', 'MUSE-EXPIRED-01'], env);
  assert.notEqual(run.code, 0);
  const output = run.stdout + run.stderr;
  assert.match(output, /expired/i);
  assert.match(output, /fresh pairing code/i);
  assert.match(output, /Nothing was saved/);
  assert.equal(mock.claimCalls.get('MUSE-EXPIRED-01'), 1, 'a 4xx code error must not be retried');
  assert.equal(configHasToken(env), false);
});

test('wrong code fails fast and saves nothing', async (t) => {
  const mock = await createMockCms();
  t.after(() => mock.server.close());
  const env = scratch(t);
  const run = await runCli(['pair', '--cms', mock.baseUrl, '--code', 'MUSE-WRONG-000'], env);
  assert.notEqual(run.code, 0);
  const output = run.stdout + run.stderr;
  assert.match(output, /wrong, expired, or already used/);
  assert.match(output, /Nothing was saved/);
  assert.equal(mock.claimCalls.get('MUSE-WRONG-000'), 1);
  assert.equal(configHasToken(env), false);
});

test('malformed code warns but still asks the CMS', async (t) => {
  const mock = await createMockCms();
  t.after(() => mock.server.close());
  const env = scratch(t);
  const run = await runCli(['pair', '--cms', mock.baseUrl, '--code', 'not-a-code'], env);
  assert.notEqual(run.code, 0);
  assert.match(run.stdout + run.stderr, /does not look like MUSE-XXXX-XXXX/);
  assert.equal(configHasToken(env), false);
});

test('unreachable CMS fails loud with retry guidance and saves nothing', async (t) => {
  const env = scratch(t);
  const run = await runCli(['pair', '--cms', 'http://127.0.0.1:1', '--code', 'MUSE-AG02-0001'], env);
  assert.notEqual(run.code, 0);
  const output = run.stdout + run.stderr;
  assert.match(output, /Could not reach the CMS at http:\/\/127\.0\.0\.1:1 after 3 attempt/);
  assert.match(output, /re-run the pair command/);
  assert.match(output, /Nothing was saved/);
  assert.equal(configHasToken(env), false);
});

test('transient CMS 500s are retried and the claim then succeeds', async (t) => {
  const mock = await createMockCms();
  t.after(() => mock.server.close());
  const claimed = await claimPairing({
    baseUrl: mock.baseUrl,
    code: 'MUSE-FLAKY-001',
    name: 'Muse Worker',
    deviceId: 'muse-dev-test',
    platform: 'linux-x64',
    version: '0.0.0-test',
    capabilities: []
  });
  assert.equal(claimed.agent.id, AG2.id);
  assert.equal(mock.flaky.calls, 3, 'two 500s then a success');
});

test('already-paired guard refuses a second pair and keeps the first token', async (t) => {
  const mock = await createMockCms();
  t.after(() => mock.server.close());
  const env = scratch(t);
  const first = await runCli(['pair', '--cms', mock.baseUrl, '--code', 'MUSE-AG02-0001'], env);
  assert.equal(first.code, 0, first.stderr + first.stdout);
  const second = await runCli(['pair', '--cms', mock.baseUrl, '--code', 'MUSE-AG03-0001'], env);
  assert.notEqual(second.code, 0);
  const output = second.stdout + second.stderr;
  assert.match(output, /already paired as "Muse Agent 2"/);
  assert.match(output, /unpair/);
  const saved = readConfig(env);
  assert.equal(saved.token, AG2.token, 'the original token must survive the refused pair');
  assert.equal(saved.agentId, AG2.id);
});

test('pair --force replaces the pairing, and unpair clears the way for a new one', async (t) => {
  const mock = await createMockCms();
  t.after(() => mock.server.close());
  const env = scratch(t);
  const first = await runCli(['pair', '--cms', mock.baseUrl, '--code', 'MUSE-AG02-0001'], env);
  assert.equal(first.code, 0, first.stderr + first.stdout);
  const forced = await runCli(['pair', '--cms', mock.baseUrl, '--code', 'MUSE-AG03-0001', '--force'], env);
  assert.equal(forced.code, 0, forced.stderr + forced.stdout);
  assert.equal(readConfig(env).agentId, AG3.id);
  const unpaired = await runCli(['unpair'], env);
  assert.equal(unpaired.code, 0, unpaired.stderr + unpaired.stdout);
  assert.equal(configHasToken(env), false);
  const repaired = await runCli(['pair', '--cms', mock.baseUrl, '--code', 'MUSE-AG02-0001'], env);
  assert.equal(repaired.code, 0, repaired.stderr + repaired.stdout);
  assert.equal(readConfig(env).agentId, AG2.id);
});

test('each VM gets a distinct deviceId', async (t) => {
  const mock = await createMockCms();
  t.after(() => mock.server.close());
  const first = scratch(t);
  const second = scratch(t);
  const a = await runCli(['pair', '--cms', mock.baseUrl, '--code', 'MUSE-AG02-0001'], first);
  const b = await runCli(['pair', '--cms', mock.baseUrl, '--code', 'MUSE-AG03-0001'], second);
  assert.equal(a.code, 0, a.stderr + a.stdout);
  assert.equal(b.code, 0, b.stderr + b.stdout);
  const idA = readConfig(first).deviceId;
  const idB = readConfig(second).deviceId;
  assert.ok(idA.startsWith('muse-dev-') && idB.startsWith('muse-dev-'));
  assert.notEqual(idA, idB, 'two VMs must never share a deviceId');
});

test('doctor proves the pairing: worker name, CMS confirmation, stored record', async (t) => {
  const mock = await createMockCms();
  t.after(() => mock.server.close());
  const env = scratch(t);
  const paired = await runCli(['pair', '--cms', mock.baseUrl, '--code', 'MUSE-AG02-0001'], env);
  assert.equal(paired.code, 0, paired.stderr + paired.stdout);
  const run = await runCli(['doctor'], env);
  // Doctor's inference check fails in this scratch env by design (no
  // bridge), so the exit code is not the assertion — the pairing proof
  // lines are.
  // The worker id is masked by log.redact in doctor output (muse_* values
  // are redacted by design); the name is shown and the CMS match is proven.
  assert.match(run.stdout, /PASS  Worker credential: Stored in \.muse-agent\.json as "Muse Agent 2" \(muse_\*\*\*\)/);
  assert.match(run.stdout, /PASS  Paired worker: "Muse Agent 2" — CMS confirms this token belongs to the worker recorded locally/);
});

test('doctor fails the pairing proof when the stored record mismatches the CMS', async (t) => {
  const mock = await createMockCms();
  t.after(() => mock.server.close());
  const env = scratch(t);
  const paired = await runCli(['pair', '--cms', mock.baseUrl, '--code', 'MUSE-AG02-0001'], env);
  assert.equal(paired.code, 0, paired.stderr + paired.stdout);
  const saved = readConfig(env);
  saved.agentId = AG3.id;
  saved.agentName = AG3.name;
  fs.writeFileSync(env.configFile, JSON.stringify(saved, null, 2));
  const run = await runCli(['doctor'], env);
  assert.match(run.stdout, /FAIL  Paired worker:/);
  assert.match(run.stdout, /does not match the credential/);
});

test('checkPairedWorker reports a 401 credential as a failed pairing', async (t) => {
  const mock = await createMockCms();
  t.after(() => mock.server.close());
  const proof = await checkPairedWorker({
    baseUrl: mock.baseUrl,
    token: 'muse_revoked_token_000000000000',
    storedAgentId: AG2.id,
    storedAgentName: AG2.name
  });
  assert.equal(proof.level, 'fail');
  assert.match(proof.detail, /HTTP 401/);
});

test('pairing helpers: code format and expected-worker matching', () => {
  assert.equal(codeLooksValid('MUSE-AB12-CD34'), true);
  assert.equal(codeLooksValid('MUSE-AG02-0001'), true);
  assert.equal(codeLooksValid('not-a-code'), false);
  assert.equal(codeLooksValid(''), false);
  assert.equal(matchesExpected({ id: 'muse_ag2testid', name: 'Muse Agent 2' }, ''), true);
  assert.equal(matchesExpected({ id: 'muse_ag2testid', name: 'Muse Agent 2' }, 'AG2'), true);
  assert.equal(matchesExpected({ id: 'muse_ag2testid', name: 'Muse Agent 2' }, 'muse_ag2testid'), true);
  assert.equal(matchesExpected({ id: 'muse_ag2testid', name: 'Muse Agent 2' }, 'Muse Agent 2'), true);
  assert.equal(matchesExpected({ id: 'muse_ag2testid', name: 'Muse Agent 2' }, 'Muse Agent 3'), false);
  assert.equal(matchesExpected({ id: 'muse_ag2testid', name: 'Muse Agent 2' }, 'AG3'), false);
});

test('--worker-dir isolates multiple workers paired from the same checkout directory', async (t) => {
  const mock = await createMockCms();
  t.after(() => mock.server.close());
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-multi-worker-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const worker1Dir = path.join(root, 'worker-1');
  const worker2Dir = path.join(root, 'worker-2');

  const runBare = (args) => new Promise((resolve) => {
    const cleanEnv = { ...process.env };
    delete cleanEnv.MUSE_CONFIG_FILE;
    delete cleanEnv.MUSE_WORK_DIR;
    delete cleanEnv.MUSE_BRIDGE_ROOT;
    delete cleanEnv.VIDZEO_BRIDGE_ROOT;
    delete cleanEnv.MUSE_WORKER_DIR;
    execFile('node', ['muse-agent.js', ...args], {
      cwd: REPO_ROOT,
      timeout: 30000,
      env: {
        ...cleanEnv,
        MUSE_PAIR_RETRY_BASE_MS: '10',
        MUSE_PAIR_RETRY_MAX_MS: '50',
        MUSE_PAIR_RETRY_ATTEMPTS: '3'
      }
    }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr });
    });
  });

  const p1 = await runBare(['pair', '--worker-dir', worker1Dir, '--cms', mock.baseUrl, '--code', 'MUSE-AG02-0001', '--expect', 'Muse Agent 2']);
  assert.equal(p1.code, 0, p1.stderr + p1.stdout);
  const p2 = await runBare(['pair', `--worker-dir=${worker2Dir}`, '--cms', mock.baseUrl, '--code', 'MUSE-AG03-0001', '--expect', 'Muse Agent 3']);
  assert.equal(p2.code, 0, p2.stderr + p2.stdout);

  const cfg1 = JSON.parse(fs.readFileSync(path.join(worker1Dir, '.muse-agent.json'), 'utf8'));
  const cfg2 = JSON.parse(fs.readFileSync(path.join(worker2Dir, '.muse-agent.json'), 'utf8'));
  assert.equal(cfg1.agentId, AG2.id);
  assert.equal(cfg2.agentId, AG3.id);
  assert.notEqual(cfg1.deviceId, cfg2.deviceId, 'each isolated worker directory gets its own deviceId');

  const s1 = await runBare(['--worker-dir', worker1Dir, 'status']);
  const s2 = await runBare(['--worker-dir', worker2Dir, 'status']);
  assert.equal(s1.code, 0, s1.stderr + s1.stdout);
  assert.equal(s2.code, 0, s2.stderr + s2.stdout);
  assert.match(s1.stdout, /Muse Agent 2/);
  assert.match(s2.stdout, /Muse Agent 3/);
});

test('performHeartbeat retries transient network failures once but aborts immediately on 401', async () => {
  const { performHeartbeat, applyEarlyWorkerDir } = require('../muse-agent');
  const tmpEnv = {};
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-worker-env-'));
  try {
    applyEarlyWorkerDir(['--worker-dir', tmpRoot], tmpEnv);
    assert.equal(tmpEnv.MUSE_CONFIG_FILE, path.join(path.resolve(tmpRoot), '.muse-agent.json'));
    assert.equal(tmpEnv.MUSE_WORK_DIR, path.join(path.resolve(tmpRoot), 'work'));
    assert.equal(tmpEnv.MUSE_BRIDGE_ROOT, path.join(path.resolve(tmpRoot), 'muse-inbox'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  let calls = 0;
  const res = await performHeartbeat({
    async heartbeat() {
      calls += 1;
      if (calls === 1) throw new Error('ECONNRESET');
      return { ok: true, active: true, poolMode: true };
    }
  }, { status: 'idle' }, { retryDelayMs: 10 });
  assert.equal(calls, 2);
  assert.equal(res.poolMode, true);

  let authCalls = 0;
  await assert.rejects(
    performHeartbeat({
      async heartbeat() {
        authCalls += 1;
        const err = new Error('Unauthorized');
        err.status = 401;
        throw err;
      }
    }, { status: 'idle' }, { retryDelayMs: 10 }),
    (err) => err.status === 401
  );
  assert.equal(authCalls, 1, '401 must not retry');
});

test('processRemoteUpdateRequest defers while busy and triggers update/restart status when idle', async () => {
  const { processRemoteUpdateRequest } = require('../muse-agent');
  const events = [];
  const fakeClient = {
    async reportUpdateStatus(payload) {
      events.push(payload);
      return { ok: true };
    }
  };
  const cmd = {
    id: 'upd_bridge_1',
    repoUrl: 'https://github.com/armughan-zeb/M2l.git',
    branch: 'main',
    instruction: 'Clone/pull main cleanly.'
  };

  // Busy worker defers without running syncFn
  let syncCalls = 0;
  const deferred = await processRemoteUpdateRequest({
    client: fakeClient,
    request: cmd,
    isBusy: () => true,
    syncFn: async () => { syncCalls += 1; return { updated: false }; }
  });
  assert.equal(deferred.deferred, true);
  assert.equal(syncCalls, 0);
  assert.equal(events.at(-1).status, 'waiting_idle');

  // Idle worker runs sync, notifies restarting, marks handled, and invokes restart callback
  const handled = new Set();
  let restarted = false;
  const done = await processRemoteUpdateRequest({
    client: fakeClient,
    request: cmd,
    repoRoot: REPO_ROOT,
    isBusy: () => false,
    handledIds: handled,
    syncFn: async () => ({
      updated: true,
      status: 'updated',
      branch: 'main',
      commit: 'c17c6f89c2cc27ad8e61862d88f7c2a22a88a376',
      previousCommit: '1111111',
      message: 'Synced main'
    }),
    onRestart: async () => { restarted = true; }
  });
  assert.equal(done.updated, true);
  assert.equal(done.restarting, true);
  assert.equal(restarted, true);
  assert.equal(handled.has('upd_bridge_1'), true);
  assert.deepEqual(events.slice(-2).map(e => e.status), ['updating', 'restarting']);

  // Duplicate ID skips cleanly
  const dup = await processRemoteUpdateRequest({
    client: fakeClient,
    request: cmd,
    handledIds: handled
  });
  assert.equal(dup.duplicate, true);
});
