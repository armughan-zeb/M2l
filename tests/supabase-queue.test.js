'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm2l-supa-queue-test-'));
process.env.MUSE_WORK_DIR = workRoot;

const config = require('../lib/config');
const sbClientLib = require('../lib/supabaseQueueClient');
const sbRunner = require('../lib/supabaseJobRunner');

function makeMemConfig(initial = {}) {
  let state = { ...initial };
  return {
    loadConfig: () => state,
    saveConfig: (patch) => { state = { ...state, ...patch }; return state; }
  };
}

test('syncFromHeartbeat stores public Supabase queue config and detects changes', () => {
  const mem = makeMemConfig();
  assert.equal(sbClientLib.isConfigured(mem), false);
  const first = sbClientLib.syncFromHeartbeat(mem, {
    enabled: true,
    url: 'https://example.supabase.co/',
    functionUrl: 'https://example.supabase.co/functions/v1/muse-queue',
    publishableKey: 'sb_pub_123'
  });
  assert.equal(first.changed, true);
  assert.equal(sbClientLib.isConfigured(mem), true);
  assert.equal(mem.loadConfig().supabaseQueue.url, 'https://example.supabase.co');

  const second = sbClientLib.syncFromHeartbeat(mem, {
    enabled: true,
    url: 'https://example.supabase.co',
    functionUrl: 'https://example.supabase.co/functions/v1/muse-queue',
    publishableKey: 'sb_pub_123'
  });
  assert.equal(second.changed, false);
});

test('createSupabaseQueueClient sends X-Muse-Token and apikey without leaking token on error', async () => {
  const seen = [];
  const token = 'muse_super_secret_worker_token_abcdef';
  const client = sbClientLib.createSupabaseQueueClient({
    functionUrl: 'https://example.supabase.co/functions/v1/muse-queue',
    publishableKey: 'sb_pub_test',
    token,
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return { ok: true, status: 200, json: async () => ({ ok: true, job: null, retryAfterMs: 20000 }) };
    }
  });
  const res = await client.claimNext({ leaseSeconds: 300 });
  assert.equal(res.job, null);
  assert.equal(seen[0].headers['X-Muse-Token'], token);
  assert.equal(seen[0].headers.apikey, 'sb_pub_test');
  assert.equal(seen[0].body.op, 'claim');

  const errClient = sbClientLib.createSupabaseQueueClient({
    functionUrl: 'https://example.supabase.co/functions/v1/muse-queue',
    publishableKey: 'sb_pub_test',
    token,
    fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({ ok: false, error: `bad ${token}` }) })
  });
  await assert.rejects(() => errClient.claimNext(), err => !err.message.includes(token) && err.status === 401);
});

test('executeSupabaseJob completes directly with zero Sheets calls and writes durable receipts', async () => {
  const calls = [];
  const sbClient = {
    async heartbeat(payload) { calls.push({ op: 'heartbeat', ...payload }); return { ok: true, status: 'running' }; },
    async complete(payload) { calls.push({ op: 'complete', ...payload }); return { ok: true, status: 'ready_to_upload' }; },
    async fail(payload) { calls.push({ op: 'fail', ...payload }); return { ok: true }; }
  };
  const jobDir = path.join(workRoot, 'q_sb_1');
  const res = await sbRunner.executeSupabaseJob({
    sbClient,
    drive: {},
    remoteJob: {
      id: 'q_sb_1',
      taskId: 'TC901',
      title: 'Test Direct Supabase Render',
      channelId: 'c_1',
      channelName: 'Train Crew',
      videoMode: 'long',
      productionEngine: 'vidzeo',
      attempts: 1,
      leaseToken: 'lease-abc',
      payload: {
        targetDurationMinutes: 8,
        voice: 'en-US-AndrewNeural',
        drive: { rootFolderId: 'root_1', channelFolderId: 'ch_1', videosFolderId: 'vid_1' }
      }
    },
    workDirOverride: jobDir,
    executePipeline: async ({ reportProgress }) => {
      await reportProgress('script', 15, 'Writing narration', true);
      await reportProgress('video', 60, 'Rendering scenes', true);
      return {
        uploaded: { id: 'drv_file_901', name: 'Test - TC901.mp4', webViewLink: 'https://drive.google.com/file/d/drv_file_901/view', size: 12345 },
        manifest: { durationSeconds: 480 }
      };
    }
  });
  assert.equal(res.ok, true);
  assert.equal(res.completed.fileId, 'drv_file_901');
  assert.equal(calls.some(c => c.op === 'complete'), true);
  assert.equal(calls.some(c => c.op === 'fail'), false);
  assert.equal(fs.existsSync(path.join(jobDir, 'drive-delivered.json')), true);
  assert.equal(config.readActiveJob(), null);
});

test('executeSupabaseJob aborts safely when lease is lost (not_owner) without failing another worker job', async () => {
  const calls = [];
  const sbClient = {
    async heartbeat() {
      calls.push('heartbeat');
      const e = new Error('not owner'); e.status = 409; e.reason = 'not_owner'; throw e;
    },
    async complete() { calls.push('complete'); return { ok: true }; },
    async fail() { calls.push('fail'); return { ok: true }; }
  };
  const jobDir = path.join(workRoot, 'q_sb_lost');
  const res = await sbRunner.executeSupabaseJob({
    sbClient,
    drive: {},
    remoteJob: {
      id: 'q_sb_lost',
      taskId: 'TC902',
      title: 'Stolen Lease Test',
      channelId: 'c_1',
      channelName: 'Train Crew',
      videoMode: 'long',
      productionEngine: 'vidzeo',
      attempts: 1,
      leaseToken: 'stale-lease',
      payload: { targetDurationMinutes: 8, voice: 'en-US-AndrewNeural', drive: { rootFolderId: 'r', channelFolderId: 'c', videosFolderId: 'v' } }
    },
    workDirOverride: jobDir,
    executePipeline: async ({ reportProgress, signal }) => {
      await reportProgress('script', 15, 'Start', true);
      assert.equal(signal.aborted, true, 'lease loss must abort render signal');
      throw new Error('aborted by lease loss');
    }
  });
  assert.equal(res.leaseLost, true);
  assert.equal(calls.includes('complete'), false);
  assert.equal(calls.includes('fail'), false);
});

test('createSupabaseQueueClient falls back to CMS relay on direct timeout and respects cooldown', async () => {
  const hitUrls = [];
  const cooldownMap = new Map();
  const token = 'muse_relay_fallback_test_token_123456';
  const client = sbClientLib.createSupabaseQueueClient({
    functionUrl: 'https://blocked.supabase.co/functions/v1/muse-queue',
    relayUrl: 'https://cms.vidnets.com/api/muse/agent/supabase-queue',
    publishableKey: 'sb_pub_test',
    token,
    cooldownMap,
    directCooldownMs: 60_000,
    fetchImpl: async (url) => {
      hitUrls.push(url);
      if (String(url).includes('blocked.supabase.co')) {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, job: null, retryAfterMs: 20000 }) };
    }
  });
  const r1 = await client.claimNext();
  assert.equal(r1.ok, true);
  assert.equal(client.getLastTransport(), 'relay');
  assert.deepEqual(hitUrls, [
    'https://blocked.supabase.co/functions/v1/muse-queue',
    'https://cms.vidnets.com/api/muse/agent/supabase-queue'
  ]);

  // Second call skips blocked direct URL during cooldown.
  hitUrls.length = 0;
  await client.claimNext();
  assert.deepEqual(hitUrls, ['https://cms.vidnets.com/api/muse/agent/supabase-queue']);
});
