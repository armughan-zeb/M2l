'use strict';
// Jan 2, 2027 real-footage spec (both messages): target real-clip
// share 60-70%, attempt zones 80/70/50, tags exact/general/
// stock_only, clip_source_order youtube->commons->archive->
// stock_video, stock supply/miss-reason fixes, pool discipline.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const documentary = require('../adapters/documentary');
const mediaSpeed = require('../lib/mediaSpeed');
const mediaQueryEngine = require('../lib/mediaQueryEngine');
const clipSupply = require('../lib/clipSupply');
const clipVision = require('../lib/clipVision');
const mediaCache = require('../lib/mediaCache');
const { ensureStockKeys, resetStockKeysCache } = require('../lib/supabaseJobRunner');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'real-footage-'));

test('attempt policy: 80/70/50 blended ~67%, env override still works, caps raised', () => {
  assert.deepEqual(mediaSpeed.CLIP_ZONE_RATES, { intro: 0.8, mid: 0.7, end: 0.5 });
  assert.deepEqual(mediaSpeed.clipZoneRates({ VIDZEO_CLIP_ZONE_RATES: '80,40,20' }),
    { intro: 0.8, mid: 0.4, end: 0.2 }, 'rollback lever');
  assert.deepEqual(mediaSpeed.ZONE_CANDIDATE_CAPS, { intro: 6, mid: 5, end: 4 });
  assert.deepEqual(mediaSpeed.ZONE_COMMONS_SUBCAPS, { intro: 4, mid: 3, end: 2 });
  assert.equal(mediaSpeed.ROLE_BONUS.support, mediaSpeed.ROLE_BONUS.anchor, 'promotion parity');
  assert.deepEqual(mediaSpeed.CLIP_SOURCE_ORDER, ['youtube', 'commons', 'archive', 'stock_video']);
  assert.deepEqual(mediaSpeed.REAL_CLIP_SHARE_TARGET, { min: 0.6, max: 0.7 });
});

test('tags exact/general/stock_only + query strip + stock eligibility', () => {
  assert.equal(mediaSpeed.deriveClipTag({ role: 'anchor', stockOk: true }), 'exact');
  assert.equal(mediaSpeed.deriveClipTag({ role: 'support', sceneClass: 'city_place' }), 'general');
  assert.equal(mediaSpeed.deriveClipTag({ role: 'support', stockOk: true, sceneClass: 'generic_support' }), 'stock_only');
  assert.equal(mediaSpeed.deriveClipTag({ role: 'evidence', entity: 'Karachi port' }), 'exact');
  assert.equal(mediaSpeed.cleanVisualQuery('Rihanna perfume bottles display photo -haul documentary',
    { entityTokens: ['Rihanna'] }), 'perfume bottles display');
  assert.equal(mediaSpeed.cleanVisualQuery('warehouse workers loading boxes scene'),
    'warehouse workers loading boxes');
  assert.equal(mediaSpeed.isStockEligible({ kind: 'video', role: 'support' }), true);
  assert.equal(mediaSpeed.isStockEligible({ kind: 'video', role: 'anchor', stockOk: true }), false, 'never impersonate anchor');
  assert.equal(mediaSpeed.isStockEligible({ kind: 'video', role: 'support', soundbite: true }), false);
  assert.equal(mediaSpeed.stockQueryFor({
    stockQuery: 'warehouse workers loading', stillQuery: 'warehouse interior',
    commonsQuery: 'warehouse',
  }), 'warehouse workers loading');
  assert.equal(mediaSpeed.stockQueryFor({ stillQuery: 'city traffic aerial', commonsQuery: 'city' }),
    'city traffic aerial', 'stillQuery scene query before 1-2 word commonsQuery');
});

test('smart engine stockQuery: schema, validation, entity strip, applyRow tag', () => {
  const schema = mediaQueryEngine.SMART_QUERY_SCHEMA.json_schema.schema.properties.scenes.items;
  assert.ok(schema.properties.stockQuery && schema.required.includes('stockQuery'));
  const shot = { query: 'Rihanna makeup artist brushes', clipQuery: 'Rihanna concert', stockOk: true, role: 'support' };
  const { row, rejected } = mediaQueryEngine.validateSmartRow({
    entity: 'Rihanna', sceneClass: 'person_event', role: 'support',
    youtubeQuery: 'makeup artist brushes', youtubeQueryAlt: 'perfume bottles display',
    commonsQuery: 'makeup brushes', stillQuery: 'makeup artist brushes',
    stockQuery: 'Rihanna concert stage lights',
  }, shot, { title: 'Rihanna' });
  assert.ok(rejected.some((r) => r.startsWith('stockQuery:')), 'entity name on general stock query rejected');
  assert.ok(!/rihanna/i.test(row.stockQuery));
  const applied = { ...shot };
  mediaQueryEngine.applyRow(applied, row, 'llm');
  assert.equal(applied.stockQuery, row.stockQuery);
  assert.ok(['general', 'stock_only'].includes(applied.clipTag));
});

test('stock search: parallel providers, per_page=10, Pixabay reachable, interleave, portrait', async () => {
  const urls = [];
  const fetchFn = async (url) => {
    urls.push(url);
    if (url.includes('pexels.com')) {
      return { ok: true, json: async () => ({ videos: [1, 2, 3].map((id) => ({
        id, url: `https://www.pexels.com/video/${id}/`, duration: 20,
        video_files: [{ link: `https://videos.pexels.com/p${id}.mp4`, width: 720, height: 1280 }],
      })) }) };
    }
    return { ok: true, json: async () => ({ hits: [1, 2].map((id) => ({
      id, pageURL: `https://pixabay.com/videos/${id}/`, tags: 'city traffic', duration: 20,
      videos: { medium: { url: `https://cdn.pixabay.com/x${id}.mp4`, width: 720, height: 1280, size: 1000 } },
    })) }) };
  };
  const out = await documentary.searchStockVideosPdf('city traffic', {
    env: { PEXELS_API_KEY: 'k1', PIXABAY_API_KEY: 'k2' }, fetchFn, orientation: 'portrait',
  });
  assert.equal(out.length, 5, 'Pixabay queried even though Pexels returned 3');
  assert.deepEqual(out.map((c) => c.provider), ['pexels', 'pixabay', 'pexels', 'pixabay', 'pexels']);
  assert.ok(urls.every((u) => u.includes('per_page=10')), urls.join(' '));
  assert.ok(urls.some((u) => u.includes('orientation=portrait')));
  assert.deepEqual(out.providerStatus, { pexels: 'ok:3', pixabay: 'ok:2' });
});

test('stock miss reasons: auth / rate-limit stop / zero', async () => {
  const providerState = { stopped: {} };
  const auth = await documentary.searchStockVideosPdf('city', {
    env: { PEXELS_API_KEY: 'bad', PIXABAY_API_KEY: 'bad' }, providerState,
    fetchFn: async () => ({ ok: false, status: 401, body: { cancel: async () => {} } }),
  });
  assert.equal(auth.missReason, 'auth');
  const limited = await documentary.searchStockVideosPdf('city', {
    env: { PEXELS_API_KEY: 'k', PIXABAY_API_KEY: 'k' }, providerState,
    fetchFn: async (url) => (url.includes('pexels')
      ? { ok: false, status: 429, body: { cancel: async () => {} } }
      : { ok: true, json: async () => ({ hits: [] }) }),
  });
  assert.equal(limited.missReason, 'rate-limit');
  assert.equal(providerState.stopped.pexels, true, '429 stops provider for build');
  let pexelsHits = 0;
  const after = await documentary.searchStockVideosPdf('city', {
    env: { PEXELS_API_KEY: 'k', PIXABAY_API_KEY: 'k' }, providerState,
    fetchFn: async (url) => {
      if (url.includes('pexels')) pexelsHits += 1;
      return { ok: true, json: async () => ({ hits: [], videos: [] }) };
    },
  });
  assert.equal(pexelsHits, 0, 'stopped provider not re-hit');
  assert.equal(after.providerStatus.pexels, 'stopped');
});

test('fetchStockVideoPdf: iterates to 5 usable attempts, variants continue, own budget', async () => {
  const dir = tmp();
  try {
    const raw = path.join(dir, 'raw.mp4');
    const { execFileSync } = require('node:child_process');
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i',
      'testsrc=duration=20:size=1280x720:rate=24', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an', raw]);
    const searches = [];
    const outcome = {};
    const stockBudget = { cap: 5, used: 0 };
    const ctx = {
      usedMediaUrls: new Set(['https://used.example/a.mp4']),
      deadMediaUrls: new Set(), claimedMediaUrls: new Set(),
      renderWidth: 1920, renderHeight: 1080, budgets: documentary.mediaBudgets(),
      env: {}, mediaTelemetry: {},
      overrides: {
        searchStockVideosFn: async (q) => {
          searches.push(q);
          if (searches.length === 1) {
            const list = [
              { url: 'https://used.example/a.mp4', source: 's1', title: 'used', duration: 20, provider: 'pexels', licence: 'L' },
              { url: 'https://x.example/short.mp4', source: 's2', title: 'short', duration: 2, provider: 'pexels', licence: 'L' },
            ];
            list.providerStatus = { pexels: 'ok:2', pixabay: 'zero' };
            return list;
          }
          const list = [{ url: 'https://x.example/good.mp4', source: 'https://www.pexels.com/video/9/', title: 'good', duration: 20, provider: 'pexels', licence: 'Pexels License' }];
          list.providerStatus = { pexels: 'ok:1', pixabay: 'zero' };
          return list;
        },
        stockDownloadFn: async (url, dest) => { fs.copyFileSync(raw, dest); },
      },
    };
    fs.mkdirSync(path.join(dir, 'footage'), { recursive: true });
    const got = await documentary.fetchStockVideoPdf('warehouse workers loading boxes',
      path.join(dir, 'footage', 'shot-1.mp4'), path.join(dir, 'shot-1'), 8, ctx,
      { candidateBudget: stockBudget, stockOutcome: outcome });
    assert.ok(got, 'lands after variant continuation');
    assert.ok(searches.length >= 2, `variants continued: ${searches}`);
    assert.equal(outcome.attempts, 1, 'used/short prefiltered, not attempts');
    assert.equal(stockBudget.used, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('archive lane: search + metadata + direct file, 429 hard-stop', async () => {
  const dir = tmp();
  try {
    const raw = path.join(dir, 'raw.mp4');
    const { execFileSync } = require('node:child_process');
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i',
      'testsrc=duration=20:size=1280x720:rate=24', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an', raw]);
    const ctx = {
      usedMediaUrls: new Set(), deadMediaUrls: new Set(), claimedMediaUrls: new Set(),
      stoppedUntil: new Map(), renderWidth: 1920, renderHeight: 1080,
      budgets: documentary.mediaBudgets(), job: { title: 'Trains' }, topicTag: '',
      overrides: {
        archiveFetchFn: async (url) => {
          if (url.includes('advancedsearch')) {
            return { ok: true, json: async () => ({ response: { docs: [{ identifier: 'train-film', title: 'Freight train crossing', description: 'steam locomotive' }] } }) };
          }
          return { ok: true, json: async () => ({
            metadata: { licenseurl: 'https://creativecommons.org/publicdomain/mark/1.0/' },
            files: [{ name: 'train.mp4', size: 5000000, length: 60 }],
          }) };
        },
        archiveDownloadFn: async (url, dest) => { fs.copyFileSync(raw, dest); },
      },
    };
    fs.mkdirSync(path.join(dir, 'footage'), { recursive: true });
    const got = await documentary.fetchArchiveClipPdf('freight train',
      path.join(dir, 'footage', 'shot-1.mp4'), path.join(dir, 'shot-1'), 8, ctx,
      { clipQuery: 'freight train', clipTag: 'general', role: 'support' });
    assert.ok(got, 'archive clip lands');
    assert.equal(got.provider, 'archive');
    assert.match(got.source, /archive\.org\/details\/train-film/);
    assert.match(got.licence, /creativecommons/);
    // 429 stops the lane.
    const ctx2 = { ...ctx, archiveStopped: false, overrides: {
      archiveFetchFn: async () => ({ ok: false, status: 429, body: { cancel: async () => {} } }),
    } };
    const missed = await documentary.searchArchiveVideos('train', { ctx: ctx2, fetchFn: ctx2.overrides.archiveFetchFn });
    assert.equal(missed.missReason, 'rate-limit');
    assert.equal(ctx2.archiveStopped, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('pool discipline: 3 cuts, skip 8%, gap, reuse cap 1/3', () => {
  assert.equal(clipSupply.POOL_MAX_CUTS_PER_SOURCE, 3);
  assert.equal(clipSupply.poolGapSec(8), 12);
  assert.equal(clipSupply.poolGapSec(4), 10);
  assert.equal(clipSupply.poolFirstStartSec({ durationSec: 200, clipDur: 8, originStartSec: 5 }), 25);
  assert.equal(clipSupply.poolWindowFits({ durationSec: 200, clipDur: 8, startSec: 10 }), false, 'first 8% skipped');
  assert.equal(clipSupply.poolWindowFits({ durationSec: 200, clipDur: 8, startSec: 180 }), false, 'last 8% skipped');
  assert.equal(clipSupply.poolReuseCap(60), 20);
  assert.equal(clipSupply.poolReuseCap(2), 0);
});

test('library: licensed stock support stores, top-8 lookup', () => {
  const dir = tmp();
  try {
    const cache = mediaCache.createMediaCache({ dir, env: {} });
    const clip = path.join(dir, 'c.mp4');
    fs.writeFileSync(clip, Buffer.alloc(4096, 1));
    for (let n = 0; n < 10; n += 1) {
      const stored = cache.storeLibraryClip({
        clipFile: clip, source: `https://www.pexels.com/video/${n}/`,
        title: `City traffic ${n}`, provider: 'pexels',
        licence: 'Pexels License (free commercial use, no attribution required)',
        matchTier: 'support',
        vision: { decision: 'unverified', relevanceTier: 'support', reason: 'stock support', framesChecked: 0 },
        sceneClass: 'city_place', role: 'support', clipQuery: 'city traffic', durationSec: 8,
      });
      assert.ok(stored, `stock support ${n} stored`);
    }
    const hits = cache.findLibraryClips({
      sceneClass: 'city_place', role: 'support', clipQuery: 'city traffic', minDurationSec: 6,
    });
    assert.ok(hits.length >= 8, 'lookup returns at least top-8 candidates');
    assert.equal(hits[0].matchTier, 'support', 'tier preserved, never exact');
    assert.match(hits[0].licence, /Pexels License/);
    // Unlicensed stock still refused.
    assert.equal(cache.storeLibraryClip({
      clipFile: clip, source: 'https://www.pexels.com/video/x/', provider: 'pexels',
      licence: '', matchTier: 'support',
      vision: { decision: 'unverified', relevanceTier: 'support' }, durationSec: 8,
    }), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('ensureStockKeys: empty response not cached for TTL', async () => {
  resetStockKeysCache();
  let calls = 0;
  const client = { async fetchStockKeys() { calls += 1; return calls === 1 ? {} : { pexelsApiKey: 'px', pixabayApiKey: 'pb' }; } };
  const env = {};
  const first = await ensureStockKeys(client, env, { now: 1000, ttlMs: 60000, retryMs: 5000 });
  assert.equal(first.pexels, 'missing');
  const deferred = await ensureStockKeys(client, env, { now: 2000, ttlMs: 60000, retryMs: 5000 });
  assert.equal(deferred.deferred, true, 'short retry cooldown, not 6h cache');
  const second = await ensureStockKeys(client, env, { now: 7000, ttlMs: 60000, retryMs: 5000 });
  assert.equal(calls, 2, 'refetched after cooldown');
  assert.equal(second.pexels, 'remote');
  assert.equal(env.PEXELS_API_KEY, 'px');
});

test('youtube download spec: js-runtimes node, H264 <=720 muted, sections 35-60, 32MB cap, oEmbed 401 fallback', async () => {
  const plan = clipSupply.youtubeSectionPlan({ durationSec: 300, clipDur: 8 });
  assert.ok(plan.spanSec >= 35 && plan.spanSec <= 60, `span ${plan.spanSec}`);
  const probe = await documentary.fetchYoutubeOEmbedTitle('https://www.youtube.com/watch?v=x', {
    fetchFn: async () => ({ ok: false, status: 401, body: { cancel: async () => {} } }),
  });
  assert.deepEqual(probe, { title: '', status: 401, fallback: true });
  let captured = null;
  await assert.rejects(documentary.downloadClipDirect(
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ', path.join(tmp(), 'raw'),
    {
      pythonBin: 'python3', section: plan,
      runProcessFn: async (bin, args) => { captured = args; throw new Error('HTTP Error 403: Forbidden'); },
    }));
  const joined = captured.join(' ');
  assert.match(joined, /--js-runtimes node:/);
  assert.match(joined, /bv\[vcodec\^=avc\]\[height<=720\]/);
  assert.match(joined, /--download-sections \*\d+\.\d+-\d+\.\d+/);
  assert.match(joined, /--max-filesize 33554432/);
});

test('vision prompt: watermark/news/subtitles kept, reject only completely wrong', () => {
  const messages = clipVision.buildVisionMessages({
    tier: 'support', role: 'support', sceneClass: 'city_place',
    clipQuery: 'city traffic', query: 'city traffic aerial', title: 'News clip',
    contactPath: '/tmp/contact.jpg',
  });
  const text = JSON.stringify(messages);
  assert.match(text, /horizontal 3-frame contact strip/);
  assert.match(text, /Watermarks, news-channel banners\/bugs, subtitles, and minor corner logos are KEPT \(no_blur\)/);
  assert.match(text, /do not reject watermarked or news-channel clips/);
  assert.match(text, /Reject only completely wrong/);
});

test('research supply 3-8 per cluster, intro first clusters max 24 shots', () => {
  for (const zones of [['intro'], ['mid'], ['end'], []]) {
    const want = documentary.researchUrlsWanted({ shotIndices: new Array(24), zones });
    assert.ok(want >= 3 && want <= 8, `${zones} want ${want}`);
  }
  const shots = Array.from({ length: 30 }, (_, i) => ({
    kind: 'video', clipQuery: 'city traffic', query: `city traffic ${i}`,
    clipZone: i < 8 ? 'intro' : 'mid',
  }));
  const clusters = documentary.clusterVideoShots(shots);
  assert.ok(clusters.every((c) => c.shotIndices.length <= 24));
  assert.equal(clusters[0].firstShot, 0, 'intro first');
});
