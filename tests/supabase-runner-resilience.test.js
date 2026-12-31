'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const supabaseJobRunner = require('../lib/supabaseJobRunner');

function makeRemoteJob(id = 'q_res_test') {
  return {
    id,
    taskId: 'T001',
    title: 'Resilience Test',
    channelId: 'c_1',
    channelName: 'Test Channel',
    videoMode: 'long',
    productionEngine: 'vidzeo',
    leaseToken: 'lease-abc',
    attempts: 1,
    payload: {
      taskId: 'T001',
      title: 'Resilience Test',
      targetDurationMinutes: 10,
      drive: { channelFolderId: 'cf1', videosFolderId: 'vf1' }
    }
  };
}

test('completeWithRetry recovers from transient terminated errors (BF009 regression)', async () => {
  let calls = 0;
  const res = await supabaseJobRunner.completeWithRetry(
    {
      async complete() {
        calls += 1;
        if (calls < 3) throw new Error('terminated');
        return { ok: true, status: 'ready_to_upload', fileId: 'drv-1' };
      }
    },
    { jobId: 'q_bf009', leaseToken: 'lt', result: { fileId: 'drv-1' } },
    { delaysMs: [1, 1, 1], sleepFn: async () => {} }
  );
  assert.equal(calls, 3);
  assert.equal(res.ok, true);
  assert.equal(res.fileId, 'drv-1');
});

test('completeWithRetry does not retry 409 not_owner', async () => {
  let calls = 0;
  await assert.rejects(
    () => supabaseJobRunner.completeWithRetry(
      {
        async complete() {
          calls += 1;
          const err = new Error('not owner');
          err.status = 409;
          err.reason = 'not_owner';
          throw err;
        }
      },
      { jobId: 'q_cr079', leaseToken: 'lt', result: { fileId: 'drv-1' } },
      { delaysMs: [1, 1], sleepFn: async () => {} }
    ),
    /not owner/
  );
  assert.equal(calls, 1);
});

test('executeSupabaseJob writes drive-delivered.json BEFORE complete even if complete returns not_owner', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-res-'));
  try {
    const sbClient = {
      async heartbeat() { return { ok: true }; },
      async complete() { return { ok: false, reason: 'not_owner', status: 'failed' }; },
      async fail() { throw new Error('must not call fail on not_owner'); }
    };
    const res = await supabaseJobRunner.executeSupabaseJob({
      sbClient,
      drive: {},
      remoteJob: makeRemoteJob('q_cr079_test'),
      workDirOverride: workDir,
      completeRetryDelaysMs: [1, 1],
      executePipeline: async () => ({
        uploaded: { id: 'drive-file-99', name: 'Test - T001.mp4', size: 123456 }
      })
    });
    assert.equal(res.leaseLost, true);
    const receiptPath = path.join(workDir, 'drive-delivered.json');
    assert.ok(fs.existsSync(receiptPath), 'drive-delivered.json must persist even if complete rejects');
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    assert.equal(receipt.payload.driveDelivery.fileId, 'drive-file-99');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('isTransientJobError classifies Hatch WebGL, terminated, and JOB_PROGRESS_STALLED as transient', () => {
  assert.equal(supabaseJobRunner.isTransientJobError(new Error('Hatch WebGL domain policy is required for browser startup')), true);
  assert.equal(supabaseJobRunner.isTransientJobError(new Error('terminated')), true);
  const stalled = Object.assign(new Error('stalled'), { code: 'JOB_PROGRESS_STALLED' });
  assert.equal(supabaseJobRunner.isTransientJobError(stalled), true);
});
