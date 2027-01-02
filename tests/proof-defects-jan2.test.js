'use strict';
// Jan 2, 2027 real-footage proof defects (REPORT.md in
// ~/workspace/real-footage-proof-20270102): regression tests for
//  1. budget-exhausted fail-open landing a vision-rejected
//     candidate unverified (wildlife shot 8 archive temple carving)
//  2. telemetry buckets not summing to landed (20 vs 21)
//  3. archive rung dead: title gate attempts=0 + 2s budget slice
//  4. stock_only tag never emitted (0/39)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const documentary = require('../adapters/documentary');
const mediaSpeed = require('../lib/mediaSpeed');
const mediaQueryEngine = require('../lib/mediaQueryEngine');
const clipSupply = require('../lib/clipSupply');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'proof-defects-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeRaw(dir, seconds = 60) {
  const raw = path.join(dir, 'raw.mp4');
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi',
    '-i', `testsrc=duration=${seconds}:size=640x360:rate=24`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an', raw]);
  return raw;
}

async function resolveOne(dir, { overrides, shot = {} }) {
  const projectDir = path.join(dir, 'project');
  fs.mkdirSync(path.join(projectDir, 'public', 'footage'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'public', 'images'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'footage-raw'), { recursive: true });
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  return documentary.resolveDocumentaryMedia({
    shots: [{
      beat: 'background', kind: 'video', dur: 240, index: 0,
      query: 'African elephant calf trunk touching mother savanna',
      clipQuery: 'elephant calf trunk',
      entity: 'African elephant', sceneClass: 'wildlife', role: 'evidence',
      clipTag: 'exact',
      ...shot,
    }],
    projectDir, workDir,
    job: { jobId: 'proof-defect', title: 'Elephants' },
    topicTag: 'wildlife', pythonBin: 'python3',
    renderWidth: 640, renderHeight: 360,
    onProgress: () => {},
    mediaCheckpointPath: path.join(dir, 'media-checkpoint.json'),
    inputDigest: 'proof-defect',
    overrides: {
      mediaPlan: { youtubeUrls: [] },
      youtubeClipFn: async () => null,
      commonsClipFn: async () => null,
      stockVideoFn: async () => null,
      stillFn: async (query, imgStem) => {
        const dest = `${imgStem}.jpg`;
        fs.writeFileSync(dest, Buffer.alloc(2048, 3));
        return { assetType: 'image', assetPath: `images/${path.basename(dest)}`, source: 'https://example.com/still.jpg' };
      },
      ...overrides,
    },
  });
}

function withEnv(vars, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(vars)) { prev[k] = process.env[k]; process.env[k] = v; }
  return Promise.resolve().then(fn).finally(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
}

test('defect1 unit: rejected candidate identity is source/id, not window', () => {
  const set = new Set();
  clipSupply.markVisionRejectedCandidate(set, {
    source: 'https://archive.org/details/temple-carving/', identifier: 'temple-carving',
  });
  // Alternate window of the same source: same candidate.
  assert.equal(clipSupply.isVisionRejectedCandidate(set, {
    source: 'https://archive.org/details/temple-carving', windowStartSec: 70,
  }), true);
  assert.equal(clipSupply.isVisionRejectedCandidate(set, { identifier: 'temple-carving' }), true);
  assert.equal(clipSupply.isVisionRejectedCandidate(set, {
    source: 'https://archive.org/details/real-elephants',
  }), false, 'never-judged candidate may still land unverified');
});

test('defect1 ladder: budget-exhausted alt window of vision-rejected archive clip never lands unverified', async (t) => {
  const dir = tmp();
  try {
    let raw;
    try { raw = makeRaw(dir, 60); } catch { t.skip('ffmpeg unavailable'); return; }
    let archiveCalls = 0;
    let visionCalls = 0;
    const result = await withEnv({
      MUSE_DOCUMENTARY_SHOT_MEDIA_BUDGET_MS: '9000',
      MUSE_DOCUMENTARY_ARCHIVE_MIN_SLICE_MS: '9000',
      MUSE_DOCUMENTARY_CLIP_RETRY_TOTAL_BUDGET_MS: '1',
      MUSE_DOCUMENTARY_MEDIA_LANES: '1',
    }, () => resolveOne(dir, {
      overrides: {
        archiveClipFn: async (query, clipFile) => {
          archiveCalls += 1;
          if (archiveCalls > 1) return null;
          fs.copyFileSync(raw, clipFile);
          return {
            source: 'https://archive.org/details/temple-carving',
            identifier: 'temple-carving',
            title: 'A Strange 8 Legged Animal Found in India? Optical Illusion at Darasuram',
            matchTier: 'exact', provider: 'archive',
            rawPath: raw, sourceDurationSec: 60, windowStartSec: 5,
          };
        },
        visionFn: async () => {
          visionCalls += 1;
          // Burn the shot budget during the first vision call so
          // the alternate window reaches vision with <5s usable:
          // the exact proof sequence (reject -> alt -> budget out).
          await sleep(4500);
          return { decision: 'reject', relevanceTier: 'reject', reason: 'stone temple carving, not a real African elephant' };
        },
      },
    }));
    assert.equal(visionCalls, 1, 'alt window never re-visioned and never landed');
    assert.equal(result.videoShotCount, 0, 'rejected candidate did not land as video');
    assert.equal(result.imageShotCount, 1, 'disclosed still fallback instead (zero terminal failure)');
    const report = result.mediaReport[0];
    assert.notEqual(report.source, 'https://archive.org/details/temple-carving');
    assert.ok(report.clipAttempts.some((a) => a.outcome.includes('blocked: budget-exhausted unverified accept of vision-rejected candidate')),
      `fail-open guard on the record: ${JSON.stringify(report.clipAttempts)}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('defect2 telemetry: landing-lane buckets sum to landed (wildlife 21)', () => {
  const v = (provider, extra = {}) => ({ assetType: 'video', provider, ...extra });
  const report = [
    // Wildlife proof: fresh youtube 5, commons 4 + 1 library,
    // archive 1, fresh stock 3 + 2 library stock, source-pool 5
    // (incl. deferred subject-only pool landing) = 21 landed.
    ...Array.from({ length: 5 }, () => v('youtube')),
    ...Array.from({ length: 4 }, () => v('commons')),
    v('commons', { vision: { library: true } }),
    v('archive'),
    ...Array.from({ length: 3 }, () => v('pexels')),
    ...Array.from({ length: 2 }, () => v('pexels', { vision: { library: true } })),
    ...Array.from({ length: 5 }, () => v('source-pool')),
    { assetType: 'image', provider: '' },
  ];
  const b = mediaSpeed.summarizeRealClipLanded(report);
  assert.equal(b.landed, 21);
  assert.equal(b.youtube + b.commons + b.archive + b.stock + b.poolReused, b.landed,
    'five buckets sum to landed by construction');
  assert.equal(b.stock, 3, 'stock = fresh stock downloads only');
  assert.equal(b.stockLibraryReused, 2, 'library stock disclosed as subset of pool_reused');
  assert.equal(b.libraryReused, 3);
  assert.equal(b.poolReused, 8, 'source-pool 5 + library 3');
  // Unclassified / reused providers cannot break the sum.
  const odd = mediaSpeed.summarizeRealClipLanded([
    v('youtube', { reused: true }), v(''), v('wikimedia'), v('pixabay'),
  ]);
  assert.equal(odd.youtube + odd.commons + odd.archive + odd.stock + odd.poolReused, odd.landed);
  assert.equal(odd.poolReused, 2);
});

test('defect3 archive: general gate relaxed (vision decides), exact gate kept, honest miss reason', async (t) => {
  const dir = tmp();
  try {
    let raw;
    try { raw = makeRaw(dir, 20); } catch { t.skip('ffmpeg unavailable'); return; }
    const mkCtx = () => ({
      usedMediaUrls: new Set(), deadMediaUrls: new Set(), claimedMediaUrls: new Set(),
      stoppedUntil: new Map(), renderWidth: 640, renderHeight: 360,
      budgets: documentary.mediaBudgets(), job: { title: 'Elephants' }, topicTag: '',
      overrides: {
        archiveFetchFn: async (url) => {
          if (url.includes('advancedsearch')) {
            return { ok: true, json: async () => ({ response: { docs: [
              { identifier: 'opaque-1', title: 'IMG 4471 final cut', description: '' },
              { identifier: 'opaque-2', title: 'reel_09_b', description: '' },
            ] } }) };
          }
          return { ok: true, json: async () => ({
            metadata: { licenseurl: 'https://creativecommons.org/publicdomain/mark/1.0/' },
            files: [{ name: 'clip.mp4', size: 5000000, length: 60 }],
          }) };
        },
        archiveDownloadFn: async (url, dest) => { fs.copyFileSync(raw, dest); },
      },
    });
    fs.mkdirSync(path.join(dir, 'footage'), { recursive: true });
    // General beat: opaque Archive titles carry zero subject
    // tokens — old gate attempts=0; relaxed gate attempts and
    // vision (downstream) decides.
    const generalOutcome = {};
    const got = await documentary.fetchArchiveClipPdf('elephants sunset silhouette',
      path.join(dir, 'footage', 'shot-g.mp4'), path.join(dir, 'shot-g'), 8, mkCtx(),
      { clipQuery: 'elephants sunset silhouette', clipTag: 'general', role: 'support', archiveOutcome: generalOutcome });
    assert.ok(got, 'general archive candidate attempted and landed for vision');
    assert.equal(generalOutcome.attempts, 1);
    // Exact beat: strict title gate unchanged, miss reason 'gate'
    // (candidates existed), never 'zero'.
    const exactOutcome = {};
    const missed = await documentary.fetchArchiveClipPdf('elephant mother calf',
      path.join(dir, 'footage', 'shot-e.mp4'), path.join(dir, 'shot-e'), 8, mkCtx(),
      { clipQuery: 'elephant mother calf', clipTag: 'exact', role: 'evidence', entity: 'African elephant', archiveOutcome: exactOutcome });
    assert.equal(missed, null);
    assert.equal(exactOutcome.attempts, 0);
    assert.equal(exactOutcome.candidates, 2);
    assert.equal(exactOutcome.missReason, 'gate');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('defect3 archive minimum slice: plan + deadline extension so attempts happen', async (t) => {
  assert.deepEqual(clipSupply.archiveMinSlicePlan({ remainingMs: 2000, minSliceMs: 30000 }),
    { extensionMs: 28000, sliceMs: 30000 }, '2s left extends to the 30s slice');
  assert.deepEqual(clipSupply.archiveMinSlicePlan({ remainingMs: 45000, minSliceMs: 30000 }),
    { extensionMs: 0, sliceMs: 45000 });
  assert.equal(clipSupply.archiveMinSlicePlan({ remainingMs: Infinity, minSliceMs: 30000 }).extensionMs, 0);
  const dir = tmp();
  try {
    let raw;
    try { raw = makeRaw(dir, 20); } catch { t.skip('ffmpeg unavailable'); return; }
    const result = await withEnv({
      MUSE_DOCUMENTARY_SHOT_MEDIA_BUDGET_MS: '3000',
      MUSE_DOCUMENTARY_ARCHIVE_MIN_SLICE_MS: '8000',
      MUSE_DOCUMENTARY_CLIP_RETRY_TOTAL_BUDGET_MS: '1',
      MUSE_DOCUMENTARY_MEDIA_LANES: '1',
    }, () => resolveOne(dir, {
      overrides: {
        archiveClipFn: async (query, clipFile) => {
          fs.copyFileSync(raw, clipFile);
          return {
            source: 'https://archive.org/details/elephants-film', identifier: 'elephants-film',
            title: 'Elephants film', matchTier: 'exact', provider: 'archive',
            rawPath: raw, sourceDurationSec: 20, windowStartSec: 0,
          };
        },
        visionFn: async () => ({ decision: 'accept', relevanceTier: 'exact', reason: 'elephants visible' }),
      },
    }));
    assert.equal(result.videoShotCount, 1, 'archive candidate landed inside its minimum slice');
    assert.ok(result.mediaReport[0].clipAttempts.some((a) => a.outcome.includes('archive minimum slice')),
      `extension disclosed: ${JSON.stringify(result.mediaReport[0].clipAttempts)}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('defect4 stock_only: normalizer emits it for pure atmosphere, eligibility ensured', () => {
  // Planner said general (or nothing): deterministic upgrade.
  assert.equal(mediaSpeed.deriveClipTag({
    clipTag: 'general', role: 'support', sceneClass: 'generic_support', entity: '',
  }), 'stock_only');
  assert.equal(mediaSpeed.deriveClipTag({
    role: 'support', sceneClass: 'abstract_concept', entity: '',
  }), 'stock_only');
  assert.equal(mediaSpeed.deriveClipTag({
    clipTag: 'general', role: 'support', sceneClass: 'nature_landscape', stockOk: true, entity: '',
  }), 'stock_only', 'birds circling / cracked riverbed atmosphere');
  // Named subject/place/species stays general: real footage first.
  assert.equal(mediaSpeed.deriveClipTag({
    clipTag: 'general', role: 'support', sceneClass: 'city_place', stockOk: true, entity: 'Karachi',
  }), 'general');
  assert.equal(mediaSpeed.deriveClipTag({
    role: 'support', sceneClass: 'wildlife', stockOk: true, entity: 'African elephant',
  }), 'general');
  assert.equal(mediaSpeed.deriveClipTag({ role: 'support', sceneClass: 'city_place' }), 'general',
    'no stockOk + city_place stays general (prior spec)');
  assert.equal(mediaSpeed.deriveClipTag({ role: 'anchor', stockOk: true }), 'exact');
  // Eligibility: tag alone suffices, no stockOk/support needed.
  assert.equal(mediaSpeed.isStockEligible({ kind: 'video', clipTag: 'stock_only', role: 'support' }), true);
  assert.equal(mediaSpeed.isStockEligible({ kind: 'video', clipTag: 'stock_only', role: 'evidence' }), true);
  assert.equal(mediaSpeed.isStockEligible({ kind: 'video', clipTag: 'exact', role: 'support' }), false);
  // normalizeShots: stock_only emitted + stockOk forced.
  const shots = documentary.normalizeShots([
    { beat: 'hook', kind: 'video', durationSec: 6, query: 'birds circling sky savanna', clipQuery: 'birds circling sky', role: 'support', sceneClass: 'nature_landscape', stockOk: true, entity: '', clipTag: 'general' },
    { beat: 'background', kind: 'video', durationSec: 6, query: 'Karachi traffic rush hour', clipQuery: 'Karachi traffic', role: 'support', sceneClass: 'city_place', stockOk: true, entity: 'Karachi', clipTag: 'general' },
    { beat: 'development', kind: 'video', durationSec: 6, query: 'elephant herd walking', clipQuery: 'elephant herd', role: 'evidence', sceneClass: 'wildlife', entity: 'African elephant', clipTag: 'exact' },
    { beat: 'closing', kind: 'image', durationSec: 6, query: 'city lights night aerial', clipQuery: 'city lights night', role: 'support', sceneClass: 'generic_support', entity: '' },
  ], 24 * 24, { title: 'Elephants' });
  assert.equal(shots[0].clipTag, 'stock_only');
  assert.equal(shots[0].stockOk, true);
  assert.equal(shots[1].clipTag, 'general');
  assert.equal(shots[2].clipTag, 'exact');
  assert.equal(shots[3].clipTag, 'stock_only');
  assert.equal(shots[3].stockOk, true, 'stockOk forced by normalizer');
  assert.equal(shots[3].kind, 'video', 'stock_only beats are always clip attempts');
  // Smart-engine applyRow: atmosphere row becomes stock_only +
  // stock-eligible even when the planner never set stockOk.
  const shot = { query: 'rain clouds gathering', clipQuery: 'rain clouds', clipTag: 'general', stockOk: false };
  mediaQueryEngine.applyRow(shot, {
    entity: '', sceneClass: 'nature_landscape', role: 'support',
    youtubeQuery: 'rain clouds gathering', youtubeQueryAlt: 'storm clouds sky',
    commonsQuery: 'rain clouds', stillQuery: 'rain clouds sky', stockQuery: 'rain clouds timelapse',
  }, 'llm');
  // nature_landscape without stockOk stays general by design;
  // generic_support atmosphere upgrades and forces eligibility.
  const shot2 = { query: 'crowd crossing street', clipQuery: 'crowd street', clipTag: 'general', stockOk: false };
  mediaQueryEngine.applyRow(shot2, {
    entity: '', sceneClass: 'generic_support', role: 'support',
    youtubeQuery: 'crowd crossing street', youtubeQueryAlt: 'people walking city',
    commonsQuery: 'crowd street', stillQuery: 'crowd crossing street', stockQuery: 'crowd crossing street',
  }, 'llm');
  assert.equal(shot2.clipTag, 'stock_only');
  assert.equal(shot2.stockOk, true);
  assert.equal(mediaSpeed.isStockEligible({ kind: 'video', ...shot2 }), true);
});
