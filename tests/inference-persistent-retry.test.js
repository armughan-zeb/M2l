'use strict';

// Dec 28, 2026 — zero terminal inference failures. Agents returned
// syntax errors, script requests timed out/expired, and inference
// answers were malformed/empty, and jobs were directly FAILED.
// These tests pin: JSON repair, correction re-ask, validation
// re-ask, pool-recovery retries, persistent retry state across a
// restart, typed exhaustion (park, never terminal), lane
// classification, and the Supabase resume route (no CMS probe).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'inference-retry-work-'));
process.env.MUSE_WORK_DIR = workRoot;
delete process.env.OPENROUTER_API_KEY;

const { parseJsonAnswer, repairJsonText, inferWithMuse, inferenceRetryKey } = require('../lib/museBridgeInfer');
const { isInferenceClassError } = require('../lib/failureClass');
const { isTransientJobError } = require('../lib/supabaseJobRunner');
const config = require('../lib/config');
const jobRunner = require('../lib/jobRunner');

function tmpWorkDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'infer-retry-'));
}

test('JSON repair: fences, prose, trailing commas, truncation salvage', () => {
  assert.deepEqual(parseJsonAnswer('```json\n{"a":1}\n```', 'op'), { a: 1 });
  assert.deepEqual(parseJsonAnswer('Here is the plan: {"a":[1,2,]} hope that helps', 'op'), { a: [1, 2] });
  assert.deepEqual(parseJsonAnswer('{"shots":[{"q":"palace"},{"q":"crow', 'op'),
    { shots: [{ q: 'palace' }, { q: 'crow' }] });
  assert.deepEqual(parseJsonAnswer('[{"x":1},{"x":2}', 'op'), [{ x: 1 }, { x: 2 }]);
  assert.equal(repairJsonText('no json here'), '');
  assert.throws(() => parseJsonAnswer('not json at all', 'op'),
    (e) => e.code === 'INFERENCE_INVALID_JSON' && e.retryable === true && e.inferenceClass === true);
  assert.throws(() => parseJsonAnswer('   ', 'op'), (e) => e.code === 'INFERENCE_EMPTY');
});

test('syntax-error answers re-ask with correction, then succeed', async () => {
  const workDir = tmpWorkDir();
  const seen = [];
  let calls = 0;
  const reply = await inferWithMuse({
    operation: 'documentary_shots_plan', jobId: 't1', workDir, retryBaseMs: 1,
    messages: [{ role: 'user', content: 'plan' }],
    inferFn: async (request) => {
      calls += 1;
      seen.push(JSON.stringify(request.messages));
      if (calls < 3) return { content: '{"shots": [broken syntax' };
      return { content: '{"shots":[{"q":"a"}]}' };
    },
  });
  assert.equal(calls, 3);
  assert.deepEqual(reply.data, { shots: [{ q: 'a' }] });
  assert.match(seen[1], /previous response.*unusable/i);
  assert.match(seen[1], /ONLY one complete/);
  // Retry state cleared on success.
  const state = JSON.parse(fs.readFileSync(path.join(workDir, 'inference-retries.json'), 'utf8'));
  assert.deepEqual(state, {});
});

test('script validation failure re-asks instead of failing the job', async () => {
  let calls = 0;
  const reply = await inferWithMuse({
    operation: 'documentary_script', jobId: 't2', workDir: tmpWorkDir(), retryBaseMs: 1, json: false,
    messages: [{ role: 'user', content: 'write' }],
    validate: (data) => (String(data).split(/\s+/).length >= 5 ? true : 'Script too short. Muse returned unusable narration.'),
    inferFn: async () => {
      calls += 1;
      return { content: calls === 1 ? 'too short' : 'one two three four five six' };
    },
  });
  assert.equal(calls, 2);
  assert.match(reply.data, /one two/);
});

test('script request timeout / expired / pool-empty recover on retry', async () => {
  const failures = [
    new Error('Muse documentary_script request abc123 timed out after 900s'),
    new Error('Muse inbox request def456 expired'),
    new Error('MUSE_TRANSPORT_UNAVAILABLE: no worker claimed'),
  ];
  let calls = 0;
  const reply = await inferWithMuse({
    operation: 'documentary_script', jobId: 't3', workDir: tmpWorkDir(), retryBaseMs: 1, json: false,
    messages: [{ role: 'user', content: 'write' }],
    inferFn: async () => {
      calls += 1;
      if (failures.length) throw failures.shift();
      return { content: 'recovered narration text here' };
    },
  });
  assert.equal(calls, 4);
  assert.match(reply.data, /recovered/);
});

test('exhaustion is typed park-and-retry, state persisted on disk', async () => {
  const workDir = tmpWorkDir();
  const messages = [{ role: 'user', content: 'plan' }];
  await assert.rejects(
    inferWithMuse({
      operation: 'documentary_shots_plan', jobId: 't4', workDir, retryBaseMs: 1, maxAttempts: 3,
      messages,
      inferFn: async () => { throw new Error('Muse documentary_shots_plan request abc123 failed: gateway 429'); },
    }),
    (e) => e.code === 'INFERENCE_EXHAUSTED' && e.retryable === true && e.inferenceClass === true
      && /park and retry/.test(e.message)
  );
  const state = JSON.parse(fs.readFileSync(path.join(workDir, 'inference-retries.json'), 'utf8'));
  const entry = state[inferenceRetryKey('documentary_shots_plan', messages)];
  assert.equal(entry.attempts, 3);
  assert.match(entry.lastError, /429/);
});

test('restart mid-retry resumes escalation from persisted state', async () => {
  const workDir = tmpWorkDir();
  const messages = [{ role: 'user', content: 'plan' }];
  const key = inferenceRetryKey('documentary_shots_plan', messages);
  fs.writeFileSync(path.join(workDir, 'inference-retries.json'), JSON.stringify({
    [key]: { operation: 'documentary_shots_plan', attempts: 3, lastError: 'invalid JSON', updatedAt: new Date().toISOString() },
  }));
  const seen = [];
  const reply = await inferWithMuse({
    operation: 'documentary_shots_plan', jobId: 't5', workDir, retryBaseMs: 1,
    messages,
    inferFn: async (request) => {
      seen.push(JSON.stringify(request.messages));
      return { content: '{"shots":[]}' };
    },
  });
  // First call in the new process already carries the correction
  // prompt (escalation resumed, not restarted from zero).
  assert.match(seen[0], /previous response.*unusable/i);
  assert.ok(reply.attempts >= 4);
});

test('every lane classifies inference/script/syntax as transient', () => {
  const cases = [
    new Error('Muse documentary_shots_plan returned invalid JSON: Unexpected token }'),
    new SyntaxError('Unexpected token } in JSON'),
    new Error('Muse documentary_script request abc123 timed out after 900s'),
    new Error('Script too short. Muse returned unusable narration.'),
    new Error('Narration sections failed: hook, middle'),
    new Error('Muse stickman_shots_plan returned empty shotsJs'),
    Object.assign(new Error('exhausted'), { code: 'INFERENCE_EXHAUSTED', inferenceClass: true }),
  ];
  for (const err of cases) {
    assert.equal(isInferenceClassError(err), true, err.message);
    assert.equal(isTransientJobError(err), true, `supabase: ${err.message}`);
    assert.equal(jobRunner.isRetryableExecutionError(err), true, `cms: ${err.message}`);
  }
  // Terminal conditions stay terminal.
  assert.equal(isInferenceClassError(new Error('OpenRouter key set')), false);
  assert.equal(isInferenceClassError(new Error('Style isolation violation')), false);
  assert.equal(isTransientJobError(Object.assign(new Error('quota'), { code: 'PRESENTER_QUOTA' })), false);
});

test('Supabase-sourced saved job never probes the CMS on resume', async () => {
  const jobId = 'sb_resume_test';
  fs.mkdirSync(path.join(workRoot, jobId), { recursive: true });
  config.writeActiveJob({
    jobId,
    payload: { jobId, title: 'Photo Mysteries' },
    attempt: 1,
    digest: 'x',
    startedAt: new Date().toISOString(),
    supabaseClaim: { jobId, leaseToken: 'lease-1', worker: 'ag 1' },
  });
  let probes = 0;
  const client = {
    async progress() {
      probes += 1;
      throw Object.assign(new Error('Muse job not found'), { status: 404 });
    },
  };
  const result = await jobRunner.resumeActiveJob({ client, maxAttempts: 2 });
  assert.equal(result.supabaseResume, true);
  assert.equal(result.jobId, jobId);
  assert.equal(probes, 0);
  // Marker retained so the poll loop can reclaim via Supabase.
  assert.equal(config.readActiveJob()?.supabaseClaim?.jobId, jobId);
  config.clearActiveJob();
});
