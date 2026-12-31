'use strict';
// Phase 5 (Dec 31 media-speed plan §5.7/§5.12): cross-job Commons
// query/negative cache, vision verdict persistence, verified clip
// library. TTL, negative skip, library hit/miss/tier-preserved,
// corrupt-cache fail-open, LRU eviction, kill-switches, and a
// modelled two-job harness (searches/downloads/vision saved on
// the repeat-subject job).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const documentary = require('../adapters/documentary');
const mediaCache = require('../lib/mediaCache');
const clipVision = require('../lib/clipVision');
const mediaQueryEngine = require('../lib/mediaQueryEngine');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'media-cache-'));
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function fakeClip(dir, name, bytes = 8192) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, Buffer.alloc(bytes, 5));
  return p;
}
const exactVision = {
  decision: 'accept', relevanceTier: 'exact', reason: 'subject on scene',
  tier: 'exact', role: 'anchor', sceneClass: 'person_performance',
  entity: 'Rihanna', disclosed: true, framesChecked: 3, cached: false, ms: 10,
};
const supportVision = {
  decision: 'accept', relevanceTier: 'support', reason: 'honest city aerial',
  tier: 'support', role: 'support', sceneClass: 'city_place',
  entity: 'Karachi', disclosed: true, framesChecked: 3, cached: false, ms: 10,
};

test('commons cache: 24h TTL, empty 6h, normalized key, cross-instance hit, copy isolation', () => {
  const dir = tmp();
  let now = 1_000_000;
  const a = mediaCache.createMediaCache({ dir, env: {}, now: () => now });
  const videos = [{ url: 'https://upload.wikimedia.org/a.webm', source: 'https://commons.wikimedia.org/wiki/File:A.webm', title: 'A', duration: 60, width: 1280, height: 720, sizeBytes: 1000, categories: ['x'] }];
  assert.equal(a.getCommons('rihanna'), null);
  a.putCommons('  Rihanna  ', videos);
  a.putCommons('empty query', []);
  // A new instance (next job) sees the same entries.
  const b = mediaCache.createMediaCache({ dir, env: {}, now: () => now });
  const hit = b.getCommons('RIHANNA');
  assert.equal(hit.length, 1);
  assert.equal(hit[0].title, 'A');
  hit[0].title = 'mutated';
  assert.equal(b.getCommons('rihanna')[0].title, 'A', 'callers cannot mutate the cached list');
  now += 6 * HOUR + 1;
  assert.equal(b.getCommons('empty query'), null, 'empty result expires at 6h, not 24h');
  assert.ok(b.getCommons('rihanna'), 'positive result still fresh at 6h');
  now += 18 * HOUR;
  assert.equal(b.getCommons('rihanna'), null, 'positive result expires at 24h');
});

test('negative cache: 6h TTL, cross-instance', () => {
  const dir = tmp();
  let now = 5_000_000;
  const a = mediaCache.createMediaCache({ dir, env: {}, now: () => now });
  assert.equal(a.isNegative('rihanna'), false);
  a.putNegative('Rihanna');
  const b = mediaCache.createMediaCache({ dir, env: {}, now: () => now });
  assert.equal(b.isNegative('rihanna'), true);
  now += 6 * HOUR + 1;
  assert.equal(b.isNegative('rihanna'), false, 'negative entry expires at 6h');
});

test('vision cache: only real verdicts persist, 30d TTL, role in key', () => {
  const dir = tmp();
  let now = 9_000_000;
  const a = mediaCache.createMediaCache({ dir, env: {}, now: () => now });
  const key = clipVision.visionCacheKeyFor({
    source: 'https://youtube.com/watch?v=x', windowStartSec: 12, tier: 'exact',
    role: 'anchor', sceneClass: 'person_performance', entity: 'Rihanna',
    clipQuery: 'rihanna concert',
  });
  assert.equal(a.putVision(key, { decision: 'unverified', framesChecked: 0 }), false,
    'unverified (transient failure) never persists');
  assert.equal(a.putVision(key, { decision: 'accept', framesChecked: 0 }), false,
    'frame-less verdict never persists');
  assert.equal(a.putVision(key, exactVision), true);
  const b = mediaCache.createMediaCache({ dir, env: {}, now: () => now });
  const hit = b.getVision(key);
  assert.equal(hit.decision, 'accept');
  assert.equal(hit.relevanceTier, 'exact');
  assert.equal(hit.ms, undefined, 'timing stripped from persisted verdict');
  const supportKey = clipVision.visionCacheKeyFor({
    source: 'https://youtube.com/watch?v=x', windowStartSec: 12, tier: 'support',
    role: 'support', sceneClass: 'city_place', entity: 'Karachi', clipQuery: 'karachi streets',
  });
  assert.equal(b.getVision(supportKey), null, 'verdict never bleeds across role/sceneClass');
  now += 30 * DAY + 1;
  assert.equal(b.getVision(key), null, 'vision verdict expires at 30d');
});

test('corrupt cache files fail open everywhere', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'clip-library'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'commons-cache.json'), '{not json');
  fs.writeFileSync(path.join(dir, 'vision-cache.json'), 'garbage');
  fs.writeFileSync(path.join(dir, 'clip-library', 'index.json'), '[broken');
  const cache = mediaCache.createMediaCache({ dir, env: {} });
  assert.equal(cache.getCommons('rihanna'), null);
  assert.equal(cache.isNegative('rihanna'), false);
  assert.equal(cache.getVision('k'), null);
  assert.deepEqual(cache.findLibraryClips({ entity: 'Rihanna', role: 'anchor' }), []);
  // And writes recover over the corruption.
  cache.putCommons('rihanna', [{ url: 'https://u/a.webm', title: 'A' }]);
  assert.equal(cache.getCommons('rihanna').length, 1);
});

test('kill-switches: MEDIA_CACHE=0 all off, CLIP_LIBRARY=0 library only', () => {
  const dir = tmp();
  const off = mediaCache.createMediaCache({ dir, env: { MUSE_DOCUMENTARY_MEDIA_CACHE: '0' } });
  assert.equal(off.enabled, false);
  off.putCommons('x', [{ url: 'https://u/a.webm' }]);
  assert.equal(off.getCommons('x'), null);
  assert.equal(fs.existsSync(path.join(dir, 'commons-cache.json')), false, 'nothing written when off');
  const noLib = mediaCache.createMediaCache({ dir, env: { MUSE_DOCUMENTARY_CLIP_LIBRARY: '0' } });
  assert.equal(noLib.enabled, true);
  assert.equal(noLib.libraryEnabled, false);
  const clip = fakeClip(dir, 'c.mp4');
  assert.equal(noLib.storeLibraryClip({
    clipFile: clip, source: 'https://s/1', matchTier: 'exact', vision: exactVision, durationSec: 8,
  }), null);
  noLib.putCommons('x', [{ url: 'https://u/a.webm' }]);
  assert.equal(noLib.getCommons('x').length, 1, 'query cache still works without library');
});

test('library: store exact/support only, tier preserved, provenance carried, match rules', () => {
  const dir = tmp();
  const cache = mediaCache.createMediaCache({ dir, env: {} });
  const clip = fakeClip(dir, 'landed.mp4');
  // Refused tiers/verdicts.
  for (const [matchTier, vision] of [
    ['subject-only', { ...exactVision, decision: 'subject-only', relevanceTier: 'subject-only' }],
    ['uncertain', { ...exactVision, decision: 'uncertain', relevanceTier: 'uncertain' }],
    ['unverified', { decision: 'unverified', relevanceTier: 'unverified', framesChecked: 0 }],
    ['exact', { ...exactVision, decision: 'reject', relevanceTier: 'reject' }],
    ['support', exactVision], // tier/vision mismatch
  ]) {
    assert.equal(cache.storeLibraryClip({
      clipFile: clip, source: `https://s/${matchTier}`, matchTier, vision, durationSec: 8,
    }), null, `${matchTier}/${vision.decision} refused`);
  }
  const stored = cache.storeLibraryClip({
    clipFile: clip, source: 'https://commons.wikimedia.org/wiki/File:Rihanna.webm',
    videoId: 'abc', title: 'Rihanna live', provider: 'wikimedia',
    licence: 'CC BY 4.0', matchTier: 'exact', vision: exactVision,
    entity: 'Rihanna', sceneClass: 'person_performance', role: 'anchor',
    clipQuery: 'rihanna concert', query: 'Rihanna concert stage',
    windowStartSec: 5, durationSec: 8,
  });
  assert.ok(stored.id);
  const support = cache.storeLibraryClip({
    clipFile: clip, source: 'https://commons.wikimedia.org/wiki/File:Karachi.webm',
    title: 'Karachi aerial', provider: 'wikimedia', licence: 'CC BY-SA 4.0',
    matchTier: 'support', vision: supportVision,
    entity: 'Karachi', sceneClass: 'city_place', role: 'support',
    clipQuery: 'karachi streets', durationSec: 8,
  });
  assert.ok(support.id);

  // Cross-instance (next job) matching.
  const next = mediaCache.createMediaCache({ dir, env: {} });
  const anchorHit = next.findLibraryClips({
    entity: 'rihanna', sceneClass: 'person_performance', role: 'anchor',
    clipQuery: 'rihanna concert', minDurationSec: 6,
  });
  assert.equal(anchorHit.length, 1);
  assert.equal(anchorHit[0].matchTier, 'exact');
  assert.equal(anchorHit[0].licence, 'CC BY 4.0', 'licence carried unchanged');
  assert.equal(anchorHit[0].provider, 'wikimedia');
  assert.equal(anchorHit[0].source, 'https://commons.wikimedia.org/wiki/File:Rihanna.webm');
  assert.ok(fs.existsSync(anchorHit[0].filePath));

  // Support serves support, tier stays support — never exact.
  const supportHit = next.findLibraryClips({
    entity: 'Karachi', sceneClass: 'city_place', role: 'support',
    clipQuery: 'karachi aerial', minDurationSec: 6,
  });
  assert.equal(supportHit.length, 1);
  assert.equal(supportHit[0].matchTier, 'support', 'support tier preserved, never upgraded');

  // Support never serves an anchor beat; exact of another entity
  // never serves a support beat (impersonation guard); wrong
  // entity anchor misses; too-short clip misses.
  assert.deepEqual(next.findLibraryClips({
    entity: 'Karachi', sceneClass: 'city_place', role: 'anchor', clipQuery: 'karachi streets',
  }), [], 'support clip never fills an anchor beat');
  assert.deepEqual(next.findLibraryClips({
    entity: 'Beyonce', sceneClass: 'person_performance', role: 'support', clipQuery: 'beyonce concert',
  }), [], 'exact clip of a different entity never fills a support beat');
  assert.deepEqual(next.findLibraryClips({
    entity: 'Beyonce', sceneClass: 'person_performance', role: 'anchor', clipQuery: 'beyonce concert',
  }), [], 'wrong-entity anchor miss');
  assert.deepEqual(next.findLibraryClips({
    entity: 'Rihanna', sceneClass: 'person_performance', role: 'anchor',
    clipQuery: 'rihanna concert', minDurationSec: 12,
  }), [], 'library clip shorter than the needed cut misses');

  // Missing file = miss, not error; invalidate removes entry+file.
  fs.rmSync(anchorHit[0].filePath);
  assert.deepEqual(next.findLibraryClips({
    entity: 'Rihanna', role: 'anchor', clipQuery: 'rihanna concert',
  }), [], 'missing library file is a clean miss');
  next.invalidateLibraryClip(support.id);
  assert.deepEqual(next.findLibraryClips({
    entity: 'Karachi', sceneClass: 'city_place', role: 'support', clipQuery: 'karachi streets',
  }), []);
});

test('library eviction: size-capped LRU, newest protected, only library files touched', () => {
  const dir = tmp();
  let now = 1000;
  const maxBytes = 20000;
  const cache = mediaCache.createMediaCache({
    dir, env: { MUSE_DOCUMENTARY_CLIP_LIBRARY_MAX_BYTES: String(maxBytes) }, now: () => now,
  });
  const master = fakeClip(dir, 'master.mp4', 50000); // outside library
  const ids = [];
  for (let n = 0; n < 4; n += 1) {
    now += 1000;
    const clip = fakeClip(dir, `c${n}.mp4`, 8000);
    const stored = cache.storeLibraryClip({
      clipFile: clip, source: `https://s/${n}`, title: `clip ${n}`,
      matchTier: 'exact', vision: exactVision, entity: 'Rihanna',
      sceneClass: 'person_performance', role: 'anchor',
      clipQuery: 'rihanna concert', durationSec: 8,
    });
    assert.ok(stored, `store ${n}`);
    ids.push(stored.id);
    const summary = cache.librarySummary();
    assert.ok(summary.bytes <= maxBytes, `library bounded: ${summary.bytes} <= ${maxBytes}`);
  }
  assert.ok(cache.stats.libraryEvicted >= 2, 'oldest evicted under cap');
  assert.ok(fs.existsSync(master), 'masters outside the library are never touched');
  const remaining = cache.findLibraryClips({
    entity: 'Rihanna', role: 'anchor', clipQuery: 'rihanna concert',
  });
  assert.ok(remaining.some((e) => e.id === ids[3]), 'newest entry survives eviction');
  assert.ok(!remaining.some((e) => e.id === ids[0]), 'oldest entry evicted');
  // A single clip larger than the whole cap is refused, not stored-then-evicted.
  const huge = fakeClip(dir, 'huge.mp4', maxBytes + 1);
  assert.equal(cache.storeLibraryClip({
    clipFile: huge, source: 'https://s/huge', matchTier: 'exact',
    vision: exactVision, entity: 'Rihanna', durationSec: 8,
  }), null);
});

test('negative fast-skip integration: second job probe costs zero Commons searches', async () => {
  const dir = tmp();
  const cacheDir = path.join(dir, 'cache');
  const mkCtx = (searched) => ({
    job: { title: 'Rihanna' }, topicTag: '',
    usedMediaUrls: new Set(), deadMediaUrls: new Set(),
    budgets: documentary.mediaBudgets({}), env: {},
    mediaCache: mediaCache.createMediaCache({ dir: cacheDir, env: {} }),
    overrides: { searchCommonsFn: async (q) => { searched.push(q); return []; } },
  });
  const searched1 = [];
  const got1 = await documentary.fetchCommonsClipPdf(
    'Rihanna concert stage', path.join(dir, 'a.mp4'), path.join(dir, 'a'), 7,
    mkCtx(searched1),
    { clipQuery: 'Rihanna concert', commonsQuery: 'Rihanna', commonsMaxSearches: 1 },
  );
  assert.equal(got1, null);
  assert.equal(searched1.length, 1, 'first job probes Commons once');
  const searched2 = [];
  const got2 = await documentary.fetchCommonsClipPdf(
    'Rihanna concert stage', path.join(dir, 'b.mp4'), path.join(dir, 'b'), 7,
    mkCtx(searched2),
    { clipQuery: 'Rihanna concert', commonsQuery: 'Rihanna', commonsMaxSearches: 1 },
  );
  assert.equal(got2, null);
  assert.equal(searched2.length, 0, 'second job: negative cache skips Commons entirely');
});

test('commons cross-job cache integration: repeat query costs zero searches', async () => {
  const dir = tmp();
  const cacheDir = path.join(dir, 'cache');
  const videos = [{
    url: 'https://upload.wikimedia.org/honey.webm',
    source: 'https://commons.wikimedia.org/wiki/File:Honey.webm',
    title: 'Honey badger hunting savanna', duration: 90, width: 1280, height: 720,
    sizeBytes: 1000, categories: [],
  }];
  const mkCtx = (searched) => ({
    job: { title: 'Honey Badger' }, topicTag: '',
    usedMediaUrls: new Set(), deadMediaUrls: new Set(),
    budgets: documentary.mediaBudgets({}), env: {},
    mediaCache: mediaCache.createMediaCache({ dir: cacheDir, env: {} }),
    overrides: {
      searchCommonsFn: async (q) => { searched.push(q); return videos; },
      downloadClipFn: async () => null, // candidate fails; search behaviour is the subject
    },
  });
  const opts = { clipQuery: 'honey badger', commonsQuery: 'honey badger', commonsMaxSearches: 1 };
  const s1 = [];
  await documentary.fetchCommonsClipPdf('honey badger hunting', path.join(dir, 'a.mp4'), path.join(dir, 'a'), 7, mkCtx(s1), opts);
  assert.equal(s1.length, 1);
  const s2 = [];
  await documentary.fetchCommonsClipPdf('honey badger hunting', path.join(dir, 'b.mp4'), path.join(dir, 'b'), 7, mkCtx(s2), opts);
  assert.equal(s2.length, 0, 'second job served from cross-job Commons cache');
});

test('vision persistence integration: second job verdict costs zero vision inference', async () => {
  const dir = tmp();
  const cacheDir = path.join(dir, 'cache');
  let inferCalls = 0;
  const mkCtx = () => ({
    env: {}, workDir: dir, visionVerdictCache: new Map(),
    mediaCache: mediaCache.createMediaCache({ dir: cacheDir, env: {} }),
    overrides: {
      visionContactFn: async () => fakeClip(dir, `contact-${inferCalls}.jpg`, 2048),
      keepVisionFrames: true,
      visionInferFn: async () => {
        inferCalls += 1;
        return { content: JSON.stringify({
          verdict: 'accept', subjectVisible: true, entityVisible: true,
          sceneClassVisible: true, wrongEntity: false, sceneMatches: true,
          settingMatches: true, actionMatches: true, badContent: false,
          impersonationRisk: false, relevanceTier: 'exact',
          confidence: 0.9, reason: 'on scene',
        }) };
      },
    },
  });
  const args = {
    clipFile: fakeClip(dir, 'clip.mp4'), clipQuery: 'rihanna concert',
    query: 'Rihanna concert', title: 'Rihanna live',
    source: 'https://youtube.com/watch?v=xyz', windowStartSec: 10,
    role: 'anchor', sceneClass: 'person_performance', entity: 'Rihanna',
  };
  const first = await clipVision.verifyLandedClipVision({ ...args, ctx: mkCtx() });
  assert.equal(first.decision, 'accept');
  assert.equal(inferCalls, 1);
  const second = await clipVision.verifyLandedClipVision({ ...args, ctx: mkCtx() });
  assert.equal(second.decision, 'accept');
  assert.equal(second.cached, true);
  assert.equal(second.crossJobCache, true);
  assert.equal(inferCalls, 1, 'cross-job verdict cache: zero repeat vision inference');
});

// Modelled harness: repeat-subject job 2 vs job 1 searches /
// downloads / vision calls saved by cache + library.
test('harness: repeat-subject job lands from library with zero searches/downloads/vision', async () => {
  const dir = tmp();
  const cacheDir = path.join(dir, 'cache');
  const runJob = async (label, counters) => {
    const projectDir = path.join(dir, label, 'project');
    const workDir = path.join(dir, label, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const shots = [{
      index: 0, beat: 'hook', kind: 'video', from: 0, dur: 144,
      query: 'Rihanna concert stage', clipQuery: 'rihanna concert',
      clipZone: 'intro', clipRole: 'anchor', role: 'anchor', entity: 'Rihanna',
      sceneClass: 'person_performance', commonsQuery: 'Rihanna',
      stillQuery: 'Rihanna concert stage',
    }];
    return documentary.resolveDocumentaryMedia({
      shots, projectDir, workDir,
      job: { jobId: label, title: 'Rihanna' }, topicTag: 'RIHANNA',
      pythonBin: 'python3', renderWidth: 1920, renderHeight: 1080,
      onProgress: () => {},
      mediaCheckpointPath: path.join(workDir, 'media-checkpoint.json'),
      inputDigest: label, genreId: 'celebrity_culture',
      overrides: {
        env: { MUSE_DOCUMENTARY_MEDIA_CACHE_DIR: cacheDir, MUSE_DOCUMENTARY_MEDIA_LANES: '1' },
        mediaPlan: { youtubeUrls: [] },
        commonsClipFn: async (query, clipFile) => {
          counters.commons += 1;
          fs.mkdirSync(path.dirname(clipFile), { recursive: true });
          fs.writeFileSync(clipFile, Buffer.alloc(8192, 3));
          return {
            path: clipFile, source: 'https://commons.wikimedia.org/wiki/File:Rihanna.webm',
            videoId: 'rih1', title: 'Rihanna live', provider: 'wikimedia',
            licence: 'CC BY 4.0', matchTier: 'exact', windowStartSec: 5,
            sourceDurationSec: 90,
          };
        },
        youtubeClipFn: async () => null,
        stockVideoFn: async () => null,
        visionFn: async () => { counters.vision += 1; return { ...exactVision }; },
        frameGateFn: async () => ({ ok: true }),
        trimFn: async (src, dest) => {
          counters.trims += 1;
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.copyFileSync(src, dest);
          return true;
        },
        verifyClipFn: async () => ({ ok: true, duration: 6, width: 1920, height: 1080 }),
        stillFn: async () => null,
      },
    });
  };
  const c1 = { commons: 0, vision: 0, trims: 0 };
  const job1 = await runJob('job1', c1);
  assert.equal(job1.videoShotCount, 1);
  assert.equal(c1.commons, 1, 'job1 pays the Commons rung');
  assert.equal(c1.vision, 1, 'job1 pays vision');
  assert.equal(job1.mediaTelemetry.clipLibraryStored, 1, 'verified clip stored cross-job');
  assert.equal(job1.mediaResults[0].matchTier, 'exact');

  const c2 = { commons: 0, vision: 0, trims: 0 };
  const job2 = await runJob('job2', c2);
  assert.equal(job2.videoShotCount, 1);
  assert.equal(c2.commons, 0, 'job2: zero Commons searches/downloads (library hit)');
  assert.equal(c2.vision, 0, 'job2: zero vision calls (already verified)');
  assert.equal(job2.mediaTelemetry.clipLibraryHits, 1);
  assert.equal(job2.mediaResults[0].matchTier, 'exact', 'tier preserved on reuse');
  assert.equal(job2.mediaResults[0].licence, 'CC BY 4.0', 'provenance/licence unchanged');
  assert.equal(job2.mediaResults[0].provider, 'wikimedia');
  assert.equal(job2.mediaResults[0].source, 'https://commons.wikimedia.org/wiki/File:Rihanna.webm');
  const attempt = job2.mediaReport[0].clipAttempts.find((a) => a.rung === 'clip-library');
  assert.ok(attempt && /landed exact/.test(attempt.outcome), 'library reuse disclosed in attempts');
});

test('smart-query cache (Phase 2, verified Phase 5): 30d TTL, corrupt fail-open, 2000-entry eviction', () => {
  const dir = tmp();
  const cachePath = path.join(dir, 'media-query-cache.json');
  const now = Date.now();
  const entries = {};
  for (let n = 0; n < mediaQueryEngine.CACHE_MAX_ENTRIES + 50; n += 1) {
    entries[`k${n}`] = { row: { entity: `E${n}` }, ts: now - n * 1000 };
  }
  entries.stale = { row: { entity: 'Stale' }, ts: now - mediaQueryEngine.CACHE_TTL_MS - 1 };
  mediaQueryEngine.saveCache(cachePath, entries);
  const loaded = mediaQueryEngine.loadCache(cachePath, now);
  assert.equal(Object.keys(loaded).length, mediaQueryEngine.CACHE_MAX_ENTRIES,
    'eviction caps entries at 2000');
  assert.ok(loaded.k0, 'newest entry kept');
  assert.equal(loaded.stale, undefined, 'entry past 30d TTL dropped on load');
  fs.writeFileSync(cachePath, '{corrupt');
  assert.deepEqual(mediaQueryEngine.loadCache(cachePath, now), {},
    'corrupt smart-query cache = miss, fail-open');
});
