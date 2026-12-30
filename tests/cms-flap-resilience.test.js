'use strict';

// CMS flapping resilience (Dec 30, 2026): one tunnel outage produced
// ~341 circuit-breaker trips, a breaker-bypassing health probe every
// 10s, and 307k heartbeat-failure log lines. These tests pin the fix:
// probeHealth respects the breaker (no network while open, trial
// settled either way), trip escalation resets on recovery, backoff
// jitter bounds, the Supabase direct leg notes exactly one failure per
// call, and the CMS relay leg has its own breaker that fails fast
// naming the queue invisible (not empty).

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { createCircuitBreaker } = require('../lib/circuitBreaker');
const { retryDelayMs } = require('../lib/cmsRetry');
const { createClient } = require('../lib/cms');
const { createSupabaseQueueClient } = require('../lib/supabaseQueueClient');

test('breaker: success resets trip escalation (per-outage, not lifetime)', () => {
  let now = 0;
  const b = createCircuitBreaker({ failureThreshold: 2, openMs: 10000, maxOpenMs: 60000, now: () => now });
  b.noteFailure('cms', 'HTTP 530'); b.noteFailure('cms', 'HTTP 530');
  assert.equal(b.state('cms').state, 'open');
  assert.equal(b.state('cms').openMs, 10000);
  now += 10000;
  assert.equal(b.allow('cms'), true, 'half-open trial allowed');
  b.noteFailure('cms', 'HTTP 530');
  assert.equal(b.state('cms').openMs, 20000, 'second trip doubles');
  now += 20000;
  assert.equal(b.allow('cms'), true);
  b.noteSuccess('cms');
  assert.equal(b.state('cms').trips, 0, 'recovery resets trips');
  b.noteFailure('cms', 'HTTP 502'); b.noteFailure('cms', 'HTTP 502');
  assert.equal(b.state('cms').openMs, 10000, 'next outage starts at base window, not the cap');
});

test('retryDelayMs: exact without random, jittered within [half, full] with random', () => {
  assert.equal(retryDelayMs(2, { baseMs: 2000, maxMs: 60000 }), 8000);
  assert.equal(retryDelayMs(2, { baseMs: 2000, maxMs: 60000, random: () => 0 }), 4000);
  assert.equal(retryDelayMs(2, { baseMs: 2000, maxMs: 60000, random: () => 1 }), 8000);
  for (let i = 0; i < 50; i += 1) {
    const d = retryDelayMs(10, { baseMs: 5000, maxMs: 60000, random: Math.random });
    assert.ok(d >= 30000 && d <= 60000, `jittered cap delay ${d} in bounds`);
  }
});

test('probeHealth: no network call while breaker open; trial failure re-opens', async () => {
  let now = 0;
  const breaker = createCircuitBreaker({ failureThreshold: 1, openMs: 10000, maxOpenMs: 60000, now: () => now });
  const client = createClient({ baseUrl: 'http://127.0.0.1:9', token: 't', breaker });
  breaker.noteFailure('127.0.0.1', 'HTTP 530');
  const skipped = await client.probeHealth();
  assert.equal(skipped.ok, false);
  assert.equal(skipped.skipped, 'circuit-open', 'open breaker = zero network probes');
  assert.ok(skipped.remainingMs > 0);
  now += 10000; // window expires: probe is the half-open trial
  const trial = await client.probeHealth();
  assert.equal(trial.ok, false);
  assert.equal(breaker.state('127.0.0.1').state, 'open', 'failed trial re-opens (failure recorded)');
  assert.equal(breaker.state('127.0.0.1').openMs, 20000, 'and escalates');
});

function fakeResponse(status, data = {}) {
  return { status, ok: status >= 200 && status < 300, json: async () => data };
}

test('supabase direct 5xx notes exactly one breaker failure per call', async () => {
  const breaker = createCircuitBreaker({ failureThreshold: 3, openMs: 10000, maxOpenMs: 60000 });
  const client = createSupabaseQueueClient({
    functionUrl: 'https://example.supabase.co/functions/v1/muse-queue',
    publishableKey: 'k', token: 't', relayUrl: '', breaker,
    fetchImpl: async () => fakeResponse(530, { error: 'tunnel down' })
  });
  await assert.rejects(() => client.claimNext({}));
  assert.equal(breaker.state('example.supabase.co').failures, 1, 'one call = one failure, not two');
  assert.equal(breaker.state('example.supabase.co').state, 'closed');
});

test('supabase relay leg: own breaker fails fast, queue invisible not empty', async () => {
  const breaker = createCircuitBreaker({ failureThreshold: 1, openMs: 60000, maxOpenMs: 60000 });
  const relayBrk = createCircuitBreaker({ failureThreshold: 2, openMs: 60000, maxOpenMs: 60000 });
  let relayCalls = 0;
  const client = createSupabaseQueueClient({
    functionUrl: 'https://example.supabase.co/functions/v1/muse-queue',
    publishableKey: 'k', token: 't',
    relayUrl: 'https://cms.example/api/muse/agent/supabase-queue',
    breaker, relayBreaker: relayBrk,
    fetchImpl: async (url) => {
      if (String(url).includes('cms.example')) { relayCalls += 1; return fakeResponse(530, { error: 'tunnel down' }); }
      throw new Error('fetch failed');
    }
  });
  await assert.rejects(() => client.claimNext({})); // direct fails -> relay 530 (1)
  await assert.rejects(() => client.claimNext({})); // relay 530 (2) -> relay breaker opens
  assert.equal(relayCalls, 2);
  await assert.rejects(() => client.claimNext({}), /queue is invisible \(not empty\)/);
  assert.equal(relayCalls, 2, 'open relay breaker = no further network calls');
});
