'use strict';
// Phase 4 (Dec 31 media-speed plan §5.1/5.3/5.10): parallel shot
// lanes + speculative still. Concurrency caps, deterministic
// order/results, per-shot checkpoint, zone deadline, speculative
// still use/discard, candidate-claim race dedupe, pool-window
// reservation race, global YouTube pacing, lanes=1 kill-switch.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const documentary = require('../adapters/documentary');
const mediaParallel = require('../lib/mediaParallel');
const { createSemaphore } = require('../lib/parallel');

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function setup({ n = 6, env = {}, commonsImpl, stillImpl, visionImpl, trimImpl } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'media-parallel-'));
  const projectDir = path.join(root, 'project');
  const workDir = path.join(root, 'work');
  fs.mkdirSync(path.join(projectDir, 'public', 'images'), { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const shots = documentary.normalizeShots(
    Array.from({ length: n }, (_, i) => ({
      kind: 'video', beat: i === 0 ? 'hook' : 'body', durationSec: 5,
      query: `honey badger scene ${i} savanna`, title: `S${i}`,
      clipQuery: 'honey badger',
    })),
    n * 5 * 24, { title: 'Honey Badger' },
  );
  shots.forEach((s, i) => {
    s.kind = 'video';
    s.clipZone = i < Math.ceil(n / 3) ? 'intro' : i < Math.ceil((2 * n) / 3) ? 'mid' : 'end';
    s.stockOk = false;
    s.soundbite = false;
  });
  const calls = { commons: [], still: [], vision: 0, visionActive: 0, visionPeak: 0, trimStarts: [] };
  const overrides = {
    env: { MUSE_DOCUMENTARY_MEDIA_LANES: '3', MUSE_DOCUMENTARY_SPEC_STILL_DELAY_MS: '30', ...env },
    commonsClipFn: async (query, destPath, rawStem, clipDur, ctx, opts) => {
      calls.commons.push(query);
      return commonsImpl ? commonsImpl(query, destPath, rawStem, clipDur, ctx, opts) : null;
    },
    youtubeClipFn: async () => null,
    stockVideoFn: async () => null,
    stillFn: async (query, imgStem) => {
      calls.still.push({ query, imgStem, at: Date.now() });
      if (stillImpl) return stillImpl(query, imgStem);
      fs.mkdirSync(path.dirname(imgStem), { recursive: true });
      const p = `${imgStem}.jpg`;
      fs.writeFileSync(p, Buffer.alloc(4096, 7));
      return { assetType: 'image', assetPath: `images/${path.basename(p)}`, source: `https://example.com/${path.basename(p)}`, provider: 'still' };
    },
    visionFn: async (args) => {
      calls.vision += 1;
      calls.visionActive += 1;
      calls.visionPeak = Math.max(calls.visionPeak, calls.visionActive);
      await delay(20);
      calls.visionActive -= 1;
      return visionImpl ? visionImpl(args) : {
        decision: 'accept', relevanceTier: 'exact', sceneMismatch: false,
        reason: 'ok', disclosed: false, framesChecked: 3, cached: false, ms: 1,
      };
    },
    frameGateFn: async () => ({ ok: true }),
    ...(trimImpl ? { trimFn: trimImpl } : {}),
  };
  return {
    shots, projectDir, workDir, overrides, calls,
    mediaCheckpointPath: path.join(workDir, 'media-checkpoint.json'),
  };
}

function run(env) {
  return documentary.resolveDocumentaryMedia({
    shots: env.shots, projectDir: env.projectDir, workDir: env.workDir,
    job: { jobId: 'media-parallel-test', title: 'Honey Badger' },
    topicTag: 'WILDLIFE', renderWidth: 1920, renderHeight: 1080,
    mediaCheckpoints: {}, mediaCheckpointPath: env.mediaCheckpointPath,
    inputDigest: 'test', onProgress: () => {}, overrides: env.overrides,
  });
}

const landedClip = (query) => ({
  source: `https://commons.example/${encodeURIComponent(query)}.webm`,
  title: `honey badger ${query}`, provider: 'commons', matchTier: 'exact',
  rawPath: '/tmp/fake-raw.webm', sourceDurationSec: 300, windowStartSec: 0,
});

// --- unit: lanes, delays, semaphore, ordering, simulation ---

test('mediaLanes: default 3, clamped to 3, kill-switch 1', () => {
  assert.equal(mediaParallel.mediaLanes({}), 3);
  assert.equal(mediaParallel.mediaLanes({ MUSE_DOCUMENTARY_MEDIA_LANES: '9' }), 3);
  assert.equal(mediaParallel.mediaLanes({ MUSE_DOCUMENTARY_MEDIA_LANES: '1' }), 1);
  assert.equal(mediaParallel.mediaLanes({ MUSE_DOCUMENTARY_MEDIA_LANES: 'off' }), 1);
  assert.equal(mediaParallel.mediaLanes({ MUSE_DOCUMENTARY_MEDIA_LANES: '2' }), 2);
});

test('speculative still delays: intro T+90s, mid T+60s, end T+30s, kill-switch', () => {
  assert.equal(mediaParallel.speculativeStillDelayMs('intro', {}), 90000);
  assert.equal(mediaParallel.speculativeStillDelayMs('mid', {}), 60000);
  assert.equal(mediaParallel.speculativeStillDelayMs('end', {}), 30000);
  assert.equal(mediaParallel.speculativeStillDelayMs('mid', { MUSE_DOCUMENTARY_SPECULATIVE_STILL: '0' }), null);
  // Every delay inside its zone deadline (180/150/110s), leaving
  // >=55s overlap for still search+download.
  assert.ok(mediaParallel.speculativeStillDelayMs('intro', {}) <= 180000 - 55000);
  assert.ok(mediaParallel.speculativeStillDelayMs('mid', {}) <= 150000 - 55000);
  assert.ok(mediaParallel.speculativeStillDelayMs('end', {}) <= 110000 - 55000);
});

test('semaphore caps concurrency at 2 and releases on throw', async () => {
  const sem = createSemaphore(2);
  let active = 0; let peak = 0;
  await Promise.all(Array.from({ length: 8 }, (_, i) => sem.run(async () => {
    active += 1; peak = Math.max(peak, active);
    await delay(15);
    active -= 1;
    if (i === 3) throw new Error('boom');
  }).catch(() => {})));
  assert.equal(peak, 2);
  assert.equal(sem.stats().maxInFlight, 2);
  assert.equal(sem.stats().active, 0);
  assert.equal(sem.stats().completed, 8);
});

test('runShotLanes: deterministic result order, bounded in-flight', async () => {
  const indices = [5, 3, 9, 1, 7, 2];
  const { results, stats } = await mediaParallel.runShotLanes(indices, 3, async (i) => {
    await delay((10 - i) * 5); // later inputs finish first
    return i * 10;
  });
  assert.deepEqual(results.map((r) => r.value), indices.map((i) => i * 10));
  assert.ok(stats.maxInFlight <= 3 && stats.maxInFlight >= 2);
});

test('orderIndicesForLanes: intro first, index order inside zone', () => {
  const shots = [
    { clipZone: 'end' }, { clipZone: 'intro' }, { clipZone: 'mid' },
    { clipZone: 'intro' }, { clipZone: 'end' }, { clipZone: 'mid' },
  ];
  assert.deepEqual(mediaParallel.orderIndicesForLanes([0, 1, 2, 3, 4, 5], shots), [1, 3, 2, 5, 0, 4]);
});

test('simulateMediaTiming: modelled floors and speedup are honest bounds', () => {
  const sim = mediaParallel.simulateMediaTiming({
    shotDurationsMs: Array(60).fill(65000), lanes: 3,
    ytExtractions: 31, ytPacingMs: 10000,
    ffmpegWorkMs: 432000, visionWorkMs: 648000, commonsWorkMs: 216000,
  });
  assert.equal(sim.modelled, true);
  assert.equal(sim.sequentialMs, 3900000);
  assert.ok(sim.parallelMs >= sim.floors.ytPacingFloorMs);
  assert.ok(sim.parallelMs >= sim.floors.visionFloorMs);
  assert.ok(sim.speedup > 2 && sim.speedup <= 3);
});

test('claimCandidate: second claim of same candidate fails', () => {
  const claimed = new Set();
  assert.equal(mediaParallel.claimCandidate(claimed, 'https://x/v'), true);
  assert.equal(mediaParallel.claimCandidate(claimed, 'https://x/v'), false);
  assert.equal(mediaParallel.claimCandidate(claimed, ''), false);
});

// --- global YouTube pacing across lanes ---

test('paceYoutubeExtraction: parallel callers get spaced start slots', async () => {
  const ctx = { ytPacingMs: 60, randomFn: () => 0 };
  const starts = [];
  await Promise.all([0, 1, 2].map(async () => {
    await documentary.paceYoutubeExtraction(ctx);
    starts.push(Date.now());
  }));
  starts.sort((a, b) => a - b);
  // Slots are reserved 60ms apart; recorded starts can only be
  // delayed by load, so assert total span + reserved slot.
  assert.ok(starts[2] - starts[0] >= 100, `span ${starts[2] - starts[0]}ms`);
  assert.ok(ctx.ytLastExtractionStartAt - starts[0] >= 110);
});

// --- candidate race dedupe (real fetcher, stubbed download) ---

test('fetchYoutubeDirectClipPdf: same candidate offered to 2 lanes downloads once', async () => {
  let downloads = 0;
  const ctx = {
    usedVideoIds: new Set(), usedMediaUrls: new Set(),
    deadMediaUrls: new Set(), deadVideoIds: new Set(),
    claimedMediaUrls: new Set(), claimedVideoIds: new Set(),
    ytPacingMs: 0, ytClipsAccepted: 0, renderWidth: 1920, renderHeight: 1080,
    job: { title: 'Honey Badger' }, topicTag: '',
    overrides: {
      downloadClipFn: async () => { downloads += 1; await delay(40); return null; },
    },
  };
  const url = 'https://www.youtube.com/watch?v=abcdefghijk';
  const [a, b] = await Promise.all([
    documentary.fetchYoutubeDirectClipPdf([url], '/tmp/x1.mp4', '/tmp/raw1', 5, ctx, { clipQuery: 'honey badger' }),
    documentary.fetchYoutubeDirectClipPdf([url], '/tmp/x2.mp4', '/tmp/raw2', 5, ctx, { clipQuery: 'honey badger' }),
  ]);
  assert.equal(downloads, 1);
  assert.equal(a, null);
  assert.equal(b, null);
});

// --- integration: parallel lanes ---

test('parallel pass 1: overlap, deterministic results, per-shot checkpoint', async () => {
  let active = 0; let peak = 0;
  const env = setup({
    n: 9,
    commonsImpl: async (query) => {
      active += 1; peak = Math.max(peak, active);
      await delay(50);
      active -= 1;
      return landedClip(query);
    },
  });
  const t0 = Date.now();
  const result = await run(env);
  const elapsed = Date.now() - t0;
  assert.ok(peak >= 2 && peak <= 3, `commons peak ${peak}`);
  assert.ok(env.calls.visionPeak <= 2, `vision peak ${env.calls.visionPeak}`);
  assert.equal(result.videoShotCount, 9);
  assert.deepEqual(result.mediaResults.map((r) => r.assetPath),
    Array.from({ length: 9 }, (_, i) => `footage/shot-${i + 1}.mp4`));
  assert.deepEqual(result.clipIndices, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(result.mediaReport.map((r) => r.shot), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const checkpoint = JSON.parse(fs.readFileSync(env.mediaCheckpointPath, 'utf8'));
  assert.equal(Object.keys(checkpoint.shots).length, 9);
  for (let i = 0; i < 9; i += 1) {
    assert.equal(checkpoint.shots[String(i)].assetPath, `footage/shot-${i + 1}.mp4`);
  }
  assert.ok(elapsed > 0); // overlap proven by peak, not wall clock
});

test('kill-switch lanes=1: sequential order, no speculative still', async () => {
  let active = 0; let peak = 0;
  const env = setup({
    n: 6,
    env: { MUSE_DOCUMENTARY_MEDIA_LANES: '1', MUSE_DOCUMENTARY_SPEC_STILL_DELAY_MS: '5' },
    commonsImpl: async (query) => {
      active += 1; peak = Math.max(peak, active);
      await delay(30);
      active -= 1;
      return landedClip(query);
    },
  });
  const result = await run(env);
  assert.equal(peak, 1);
  assert.equal(result.videoShotCount, 6);
  assert.deepEqual(env.calls.commons, env.shots.map((s) => s.query));
  assert.equal(env.calls.still.length, 0);
  assert.equal(result.mediaTelemetry.speculativeStillsStarted, 0);
});

test('speculative still: ready at ladder exhaustion, no serial wait', async () => {
  const env = setup({
    n: 3,
    commonsImpl: async () => { await delay(150); return null; },
  });
  const t0 = Date.now();
  const result = await run(env);
  const elapsed = Date.now() - t0;
  assert.equal(result.imageShotCount, 3);
  assert.ok(result.mediaTelemetry.speculativeStillsUsed >= 3,
    `used ${result.mediaTelemetry.speculativeStillsUsed}`);
  // Still search started during the ladder (spec stem), not after.
  assert.ok(env.calls.still.every((c) => c.imgStem.includes('-spec-')));
  assert.ok(elapsed > 0); // readiness proven by telemetry/spec stem
});

test('speculative still discarded when a clip lands', async () => {
  const env = setup({
    n: 3,
    env: { MUSE_DOCUMENTARY_SPEC_STILL_DELAY_MS: '10' },
    commonsImpl: async (query) => { await delay(90); return landedClip(query); },
  });
  const result = await run(env);
  assert.equal(result.videoShotCount, 3);
  assert.ok(result.mediaTelemetry.speculativeStillsStarted >= 1);
  assert.ok(result.mediaTelemetry.speculativeStillsDiscarded >= 1);
  assert.equal(result.mediaTelemetry.speculativeStillsUsed, 0);
  const imagesDir = path.join(env.projectDir, 'public', 'images');
  const leftovers = fs.readdirSync(imagesDir).filter((f) => f.includes('-spec-'));
  assert.deepEqual(leftovers, []);
});

test('zone deadline enforced: slow ladder expires to speculative still', async () => {
  const prev = process.env.MUSE_DOCUMENTARY_ZONE_BUDGET_MID_MS;
  process.env.MUSE_DOCUMENTARY_ZONE_BUDGET_MID_MS = '200';
  try {
    const env = setup({
      n: 3,
      commonsImpl: async () => { await delay(600); return null; },
    });
    env.shots.forEach((s) => { s.clipZone = 'mid'; });
    const t0 = Date.now();
    const result = await run(env);
    const elapsed = Date.now() - t0;
    assert.equal(result.imageShotCount, 3);
    assert.ok(result.mediaTelemetry.speculativeStillsUsed >= 3);
    // Deadline expiry fell through to the ready still instead
    // of waiting out the 600ms ladder per rung.
    assert.ok(elapsed < 2500, `elapsed ${elapsed}ms`);
  } finally {
    if (prev === undefined) delete process.env.MUSE_DOCUMENTARY_ZONE_BUDGET_MID_MS;
    else process.env.MUSE_DOCUMENTARY_ZONE_BUDGET_MID_MS = prev;
  }
});

test('pool-window reservation race: parallel retry windows never overlap', async () => {
  const trimStarts = [];
  const env = setup({
    n: 6, // pooled reuse <=1/3 planned video (Jan 2): 6 planned allows 2 pool cuts
    commonsImpl: async (query) => {
      // Shot 1 lands a long source that seeds the pool; the
      // others miss Commons and upgrade via pool in clip-retry.
      if (query.includes('scene 0')) { await delay(20); return landedClip(query); }
      await delay(20);
      return null;
    },
    trimImpl: async (rawPath, destPath, clipDur, w, h, opts) => {
      trimStarts.push(opts.startSec);
      await delay(30);
      return true;
    },
  });
  const result = await run(env);
  assert.equal(result.videoShotCount, 3);
  const poolShots = result.mediaReport.filter((r) => r.provider === 'source-pool');
  assert.equal(poolShots.length, 2);
  assert.equal(new Set(trimStarts).size, trimStarts.length,
    `pool windows must be distinct, got ${trimStarts}`);
});
