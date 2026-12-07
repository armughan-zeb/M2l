'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('a resuming daemon reconnects and claims CMS work while Drive discovery is pending', { timeout: 30000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-bridge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  Object.assign(process.env, {
    MUSE_WORKER_DIR: dir, MUSE_CMS_URL: 'http://bridge.invalid', MUSE_TOKEN: 'muse_isolated_test_credential',
    MUSE_POLL_MS: '1000', MUSE_HEARTBEAT_MS: '10000', MUSE_CMS_OFFLINE_PROBE_MS: '1000'
  });
  // Configure the paths before loading any worker module.
  process.env.MUSE_WORK_DIR = path.join(dir, 'work');
  process.env.MUSE_CONFIG_FILE = path.join(dir, 'config.json');
  process.env.MUSE_BRIDGE_ROOT = path.join(dir, 'inbox');
  const cms = require('../lib/cms');
  const runner = require('../lib/jobRunner');
  const drive = require('../lib/driveClient');
  const updater = require('../lib/selfUpdate');
  let heartbeats = 0;
  let finishResume;
  let driveScanStarted = false;
  let claims = 0;
  const completed = [];
  const client = {
    async heartbeat() {
      heartbeats++;
      if (heartbeats === 2) throw new Error('The CMS did not answer in time');
      if (heartbeats === 3) finishResume();
      return { active: true };
    },
    async nextJob() {
      claims++;
      if (claims === 1) return { reason: 'idle', driveQueuePending: true };
      if (claims === 2) return { job: { jobId: 'queued-test', title: 'Test job' } };
      throw Object.assign(new Error('test shutdown'), { status: 401 });
    },
    async driveCredentials() { return {}; }
  };
  t.mock.method(require('../lib/memoryJanitor'), 'runMemoryJanitor', () => {});
  t.mock.method(cms, 'createClient', () => client);
  t.mock.method(require('../lib/runtimePolicy'), 'automatedRuntimeBlockers', () => []);
  t.mock.method(require('../lib/museInference'), 'inferenceTransport', () => null);
  t.mock.method(require('../lib/museInbox'), 'createInboxReadiness', () => async () => true);
  t.mock.method(updater, 'selfUpdateRepo', async () => ({ skipped: 'disabled' }));
  t.mock.method(runner, 'resumeActiveJob', () => new Promise(resolve => { finishResume = () => resolve({ ok: true }); }));
  t.mock.method(runner, 'resolveClaim', async ({ job }) => { completed.push(job.jobId); return { decision: 'executed' }; });
  t.mock.method(drive, 'loadSavedDriveConfig', () => ({
    clientId: 'test', clientSecret: 'test', refreshToken: 'test', rootFolderId: 'test-folder-1234'
  }));
  t.mock.method(require('../lib/driveQueue'), 'selectNextRootChannelCandidate', () => {
    driveScanStarted = true;
    return new Promise(() => {});
  });
  const { startCommand } = require('../muse-agent');
  await assert.rejects(startCommand({}), /credential was revoked/);
  assert.ok(heartbeats >= 3);
  assert.equal(driveScanStarted, true);
  assert.deepEqual(completed, ['queued-test']);
});

test('foreground launcher carries worker arguments through consecutive update restarts', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-relaunch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entry = path.join(dir, 'worker.cjs');
  const receipt = path.join(dir, 'starts');
  fs.writeFileSync(entry, [
    "const fs = require('node:fs');",
    "const receipt = process.argv[2];",
    "if (process.env.MUSE_UPDATE_SUPERVISED !== '1') process.exit(1);",
    "const restarting = !fs.existsSync(receipt);",
    "fs.appendFileSync(receipt, process.argv[3] + String.fromCharCode(10));",
    "process.exitCode = restarting ? 75 : 0;"
  ].join('\n'));
  const { restartUpdatedDaemon } = require('../muse-agent');
  // Discard an outer service manager environment when running this foreground case.
  const invocation = process.env.INVOCATION_ID;
  const supervised = process.env.MUSE_UPDATE_SUPERVISED;
  delete process.env.INVOCATION_ID;
  delete process.env.MUSE_UPDATE_SUPERVISED;
  try {
    await restartUpdatedDaemon([entry, receipt, 'worker-two']);
    assert.deepEqual(fs.readFileSync(receipt, 'utf8').trim().split('\n'), ['worker-two', 'worker-two']);
  } finally {
    if (invocation !== undefined) process.env.INVOCATION_ID = invocation;
    if (supervised !== undefined) process.env.MUSE_UPDATE_SUPERVISED = supervised;
  }
});
