'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ensureStockKeys, resetStockKeysCache } = require('../lib/supabaseJobRunner');

test('ensureStockKeys populates missing keys in memory without overwriting local env overrides', async () => {
  resetStockKeysCache();
  let calls = 0;
  const client = {
    async fetchStockKeys() {
      calls += 1;
      return { ok: true, pexelsApiKey: 'px-remote-key', pixabayApiKey: 'pb-remote-key' };
    }
  };
  const env = { PEXELS_API_KEY: 'px-local-override' };
  const first = await ensureStockKeys(client, env, { now: 1000, ttlMs: 60000 });
  assert.equal(calls, 1);
  assert.equal(env.PEXELS_API_KEY, 'px-local-override');
  assert.equal(env.PIXABAY_API_KEY, 'pb-remote-key');
  assert.equal(first.pexels, 'local');
  assert.equal(first.pixabay, 'remote');

  // Within TTL, cached value is reused without another network call.
  const env2 = {};
  const second = await ensureStockKeys(client, env2, { now: 2000, ttlMs: 60000 });
  assert.equal(calls, 1);
  assert.equal(env2.PEXELS_API_KEY, 'px-remote-key');
  assert.equal(env2.PIXABAY_API_KEY, 'pb-remote-key');
  assert.equal(second.pexels, 'cached');
  assert.equal(second.pixabay, 'cached');
});

test('ensureStockKeys skips fetch when both local keys are already set', async () => {
  resetStockKeysCache();
  let calls = 0;
  const client = { async fetchStockKeys() { calls += 1; return {}; } };
  const env = { PEXELS_API_KEY: 'local-px', PIXABAY_API_KEY: 'local-pb' };
  const res = await ensureStockKeys(client, env);
  assert.equal(calls, 0);
  assert.equal(res.pexels, 'local');
  assert.equal(res.pixabay, 'local');
});

test('ensureStockKeys degrades safely on fetch error and respects retry cooldown', async () => {
  resetStockKeysCache();
  let calls = 0;
  const client = {
    async fetchStockKeys() {
      calls += 1;
      throw new Error('network down');
    }
  };
  const env = {};
  const res1 = await ensureStockKeys(client, env, { now: 5000, retryMs: 30000 });
  assert.equal(calls, 1);
  assert.equal(res1.error, true);
  assert.equal(env.PEXELS_API_KEY, undefined);
  assert.equal(env.PIXABAY_API_KEY, undefined);

  const res2 = await ensureStockKeys(client, env, { now: 6000, retryMs: 30000 });
  assert.equal(calls, 1);
  assert.equal(res2.deferred, true);
});
