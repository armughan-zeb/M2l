'use strict';
// Dec 14, 2026 remaining fixes: watchdog wake-first, Commons
// collision-proofing, delivered-job pruning.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { decideWatchdogAction } = require('../lib/watchdogIdle');
const documentary = require('../adapters/documentary');
const { pruneDeliveredJob, deliveryVerified } = require('../lib/pruneDelivered');

test('watchdog: idle loop in backoff gets a wake, never an immediate restart', () => {
  const now = 1_000_000_000;
  const base = { isIdle: true, probeOk: true, stallMs: 120_000, nowMs: now, lastPollAttemptAt: now - 300_000 };
  assert.strictEqual(decideWatchdogAction({ ...base, pollAgeMs: 300_000 }), 'wake');
  // Wake attempted, grace not yet passed: wait.
  assert.strictEqual(decideWatchdogAction({
    ...base, pollAgeMs: 330_000, lastWakeAt: now - 30_000, wakePollAttemptAt: now - 300_000,
  }), 'none');
  // Wake attempted, grace passed, poll still has not advanced: wedged.
  assert.strictEqual(decideWatchdogAction({
    ...base, pollAgeMs: 420_000, lastWakeAt: now - 120_000, wakePollAttemptAt: now - 300_000,
  }), 'restart');
  // Wake worked (poll attempted since): fresh wake cycle, no restart.
  assert.strictEqual(decideWatchdogAction({
    ...base, pollAgeMs: 200_000, lastPollAttemptAt: now - 200_000,
    lastWakeAt: now - 250_000, wakePollAttemptAt: now - 300_000,
  }), 'wake');
  // Busy / CMS unreachable / fresh poll: never restart.
  assert.strictEqual(decideWatchdogAction({ ...base, isIdle: false, pollAgeMs: 999_000 }), 'none');
  assert.strictEqual(decideWatchdogAction({ ...base, probeOk: false, pollAgeMs: 999_000 }), 'none');
  assert.strictEqual(decideWatchdogAction({ ...base, pollAgeMs: 10_000 }), 'none');
  assert.strictEqual(decideWatchdogAction({ ...base, cmsWasOffline: true, pollAgeMs: 999_000 }), 'online');
});

test('commons gate: CZ025 collisions rejected, relevant clips kept', () => {
  const gate = documentary.commonsTitleMatchesQuery;
  assert.strictEqual(gate('20240525 Willow Flycatcher, Major Donnelly Park, South Windsor, CT USA',
    'Royal Lodge Windsor Great Park aerial oaks'), false);
  assert.strictEqual(gate('Elizabeth Warren - A minimum wage job saved my family',
    'King George VI Queen Elizabeth Windsor family'), false);
  assert.strictEqual(gate('USA tomb of the unknown soldier honor guards changing of the guard',
    'Buckingham Palace changing guard ceremony precision'), false);
  assert.strictEqual(gate('President Reagan horseback riding with Queen Elizabeth II at Windsor castle',
    'Windsor Castle aerial royal estate panorama'), true);
  assert.strictEqual(gate('Charles III Accession Proclamation (Hendon)',
    'King Charles accession throne 2022'), true);
  assert.strictEqual(gate('Traitors-gate', 'Tower of London Traitors Gate river entrance'), true);
  assert.strictEqual(gate('Westminster-abbey', 'Richard III coronation Westminster Abbey 1483'), true);
  // Query naming the country itself still passes.
  assert.strictEqual(gate('President Donald Trump Greets the Prime Minister of the Commonwealth of Australia',
    'British royal line of succession Commonwealth realms Canada Australia New Zealand flags'), true);
});

function makeJob({ delivered }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-test-'));
  fs.writeFileSync(path.join(dir, 'video.mp4'), Buffer.alloc(2 * 1024 * 1024));
  fs.writeFileSync(path.join(dir, 'video.documentary-manifest.json'), '{}');
  fs.writeFileSync(path.join(dir, 'script.txt'), 'script');
  for (const rel of ['documentary-project/footage-raw', 'documentary-project/render-chunks',
    'documentary-project/public/footage', 'concat-normalize-abc']) {
    fs.mkdirSync(path.join(dir, rel), { recursive: true });
    fs.writeFileSync(path.join(dir, rel, 'big.bin'), Buffer.alloc(4096));
  }
  fs.writeFileSync(path.join(dir, 'video.mp4.deadbeef.part.mp4'), Buffer.alloc(4096));
  fs.mkdirSync(path.join(dir, 'documentary-project'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'documentary-project/media-checkpoint.json'), '{}');
  if (delivered) {
    fs.writeFileSync(path.join(dir, 'drive-delivered.json'), JSON.stringify({
      jobId: 'x', payload: { driveDelivery: { fileId: 'drive123' } },
    }));
  }
  return dir;
}

test('prune: verified-delivered job loses intermediates, keeps master/manifest/script/checkpoint', () => {
  const dir = makeJob({ delivered: true });
  try {
    assert.strictEqual(deliveryVerified(dir), true);
    const res = pruneDeliveredJob(dir, { env: {} });
    assert.strictEqual(res.pruned, true);
    assert.ok(res.bytesFreed > 0);
    for (const gone of ['documentary-project/footage-raw', 'documentary-project/render-chunks',
      'documentary-project/public/footage', 'concat-normalize-abc', 'video.mp4.deadbeef.part.mp4']) {
      assert.strictEqual(fs.existsSync(path.join(dir, gone)), false, gone + ' pruned');
    }
    for (const kept of ['video.mp4', 'video.documentary-manifest.json', 'script.txt',
      'documentary-project/media-checkpoint.json', 'drive-delivered.json']) {
      assert.strictEqual(fs.existsSync(path.join(dir, kept)), true, kept + ' kept');
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('prune: undelivered job untouched; kill-switch honored', () => {
  const dir = makeJob({ delivered: false });
  try {
    assert.strictEqual(deliveryVerified(dir), false);
    assert.strictEqual(pruneDeliveredJob(dir, { env: {} }).pruned, false);
    assert.strictEqual(fs.existsSync(path.join(dir, 'documentary-project/footage-raw/big.bin')), true);
    fs.writeFileSync(path.join(dir, 'drive-delivered.json'),
      JSON.stringify({ payload: { driveDelivery: { fileId: 'x' } } }));
    assert.strictEqual(pruneDeliveredJob(dir, { env: { VIDZEO_PRUNE_DELIVERED: 'off' } }).pruned, false);
    assert.strictEqual(fs.existsSync(path.join(dir, 'documentary-project/footage-raw/big.bin')), true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
