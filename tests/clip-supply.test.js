'use strict';

// Clip-supply fix regressions (Dec 31 diagnosis, HEAD 665a116):
// franchise anchor bug, per-rung budget reserves, abort poisoning,
// Commons busy/gateway/deadline, research duration/rotation,
// telemetry single-outcome, .ogv/place-conflict/YT gate.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const documentary = require('../adapters/documentary');
const clipSupply = require('../lib/clipSupply');
const { createSemaphore } = require('../lib/parallel');

test('franchise: repeated planner prefix does not self-validate (Rihanna/Fallout)', () => {
  const queries = [
    'Fallout Rihanna perfume shelf display',
    'Fallout Rihanna concert stage performance',
    'Fallout Rihanna makeup artist brushes',
    'Fallout Rihanna brand empire office',
  ];
  assert.equal(documentary.deriveNicheAnchors({ title: 'Rihanna Brand Empire' }, queries), null);
  // Corroborated common-word franchise still tags.
  assert.equal(documentary.deriveNicheAnchors(
    { title: 'Wasteland Stories' }, 'Fallout changed RPGs. Fallout 4 shipped in 2015.').franchise, 'fallout');
  assert.equal(documentary.deriveNicheAnchors(
    { title: 'Stories' }, ['Fallout vault dweller wasteland gameplay']).franchise, 'fallout');
  // Identity still tags on one mention.
  assert.equal(documentary.deriveNicheAnchors({ title: 'Fallout 4 Retrospective' }, '').franchise, 'fallout');
});

test('franchise: support candidates exempt niche-signal, cross-franchise still rejected', () => {
  const gtaJob = { title: 'GTA VI', niche: documentary.deriveNicheAnchors({ title: 'GTA VI' }) };
  assert.equal(documentary.isRelatedClipCandidate({ title: 'perfume bottles display counter' }, gtaJob), false);
  assert.equal(documentary.isRelatedClipCandidate(
    { title: 'perfume bottles display counter' }, gtaJob, { support: true }), true);
  assert.equal(documentary.isRelatedClipCandidate(
    { title: 'Tomb Raider gameplay walkthrough' }, gtaJob, { support: true }), false);
  assert.equal(documentary.isRelatedImageCandidate(
    { url: 'https://example.com/shelf.jpg', title: 'perfume shelf' }, gtaJob, { role: 'support' }), true);
});

test('budget: Commons capped, YouTube slice guaranteed; vision inside remaining', () => {
  // Measured-cost zone budgets 180/150/110s; Commons absolute
  // caps preserve the 91s YouTube path (35 extraction + 15
  // section + 8 trim/gate + 25 vision + 8 finalize) in intro/mid.
  const intro = clipSupply.rungBudgetPlan({ zone: 'intro', totalMs: 180000, hasResearchedUrls: true });
  assert.equal(intro.commonsMs, 75000);
  assert.ok(intro.youtubeReserveMs >= 91000, 'intro YouTube slice fits measured path');
  const mid = clipSupply.rungBudgetPlan({ zone: 'mid', totalMs: 150000, hasResearchedUrls: true });
  assert.equal(mid.commonsMs, 55000);
  assert.ok(mid.youtubeReserveMs >= 91000, 'mid YouTube slice fits measured path');
  assert.equal(clipSupply.rungBudgetPlan({ zone: 'end', totalMs: 110000, hasResearchedUrls: true }).commonsMs, 30000);
  assert.equal(clipSupply.rungBudgetPlan({ zone: 'intro', totalMs: 180000, hasResearchedUrls: false }).commonsMs, 120000);
  // Operator-shrunk budget scales the cap down proportionally.
  assert.equal(clipSupply.rungBudgetPlan({ zone: 'intro', totalMs: 90000, hasResearchedUrls: true }).commonsMs, 37500);
  assert.equal(clipSupply.visionTimeoutForRemaining(120000), 60000);
  assert.equal(clipSupply.visionTimeoutForRemaining(20000), 18000);
  assert.equal(clipSupply.visionTimeoutForRemaining(6000), 0);
});

test('abort: classification separates budget-cancel from candidate failure', () => {
  const budget = new Error('rung exceeded'); budget.pdfShotBudgetExceeded = 'commons';
  assert.equal(clipSupply.isAbortClassError(budget), true);
  assert.equal(clipSupply.isAbortClassError(new Error('HTTP 403')), false);
  const ac = new AbortController();
  ac.abort(budget);
  assert.equal(clipSupply.isBudgetAbortSignal(ac.signal), true);
});

test('semaphore: expired waiter drops out, never seizes slot', async () => {
  const sem = createSemaphore(1);
  let release;
  const first = sem.run(() => new Promise((r) => { release = r; }));
  const ac = new AbortController();
  const zombie = sem.run(async () => 'zombie', { signal: ac.signal })
    .then(() => 'ran', (e) => e.name);
  await new Promise((r) => setTimeout(r, 10));
  ac.abort();
  assert.equal(await zombie, 'AbortError');
  assert.equal(sem.stats().queued, 0);
  release();
  await first;
  assert.equal(await sem.run(async () => 'ok'), 'ok');
});

test('pacing: aborted wait does not burn the extraction slot', async () => {
  const ctx = { ytPacingMs: 10000, ytLastExtractionStartAt: Date.now(), sleepFn: () => new Promise(() => {}) };
  const before = ctx.ytLastExtractionStartAt;
  const ac = new AbortController();
  const waiting = documentary.paceYoutubeExtraction(ctx, ac.signal)
    .then(() => 'ran', (e) => e.name);
  await new Promise((r) => setTimeout(r, 10));
  ac.abort();
  assert.equal(await waiting, 'AbortError');
  assert.equal(ctx.ytLastExtractionStartAt, before, 'slot not burned by aborted waiter');
});

test('commons: error classification by code — only busy codes are busy', async () => {
  assert.equal(clipSupply.classifyCommonsApiError('cirrussearch-too-busy-error'), 'busy');
  assert.equal(clipSupply.classifyCommonsApiError('maxlag'), 'busy');
  assert.equal(clipSupply.classifyCommonsApiError('badvalue'), 'failed');
  const fetchFn = async () => ({
    ok: true,
    json: async () => ({ error: { code: 'badvalue', info: 'bad param' } }),
  });
  await assert.rejects(
    () => documentary.searchCommonsVideos('elephant', { fetchFn, timeoutMs: 5000 }),
    (e) => e.commonsSearchFailed === true && !e.commonsSearchBusy);
});

test('commons: busy exhaustion falls back to gateway inside deadline', async () => {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(String(url));
    if (String(url).includes('commons.wikimedia.org/w/api.php')) {
      return { ok: true, json: async () => ({ error: { code: 'cirrussearch-too-busy-error', info: 'busy' } }) };
    }
    if (String(url).includes('/search/page')) {
      return { ok: true, json: async () => ({ pages: [{ key: 'File:Elephant herd.webm' }] }) };
    }
    return {
      ok: true,
      json: async () => ({
        original: { mediatype: 'VIDEO', url: 'https://upload.wikimedia.org/elephant.webm', duration: 30, width: 1280, height: 720 },
      }),
    };
  };
  const videos = await documentary.searchCommonsVideos('elephant herd', {
    fetchFn, timeoutMs: 20000, sleepFn: async () => {},
  });
  assert.equal(videos.length, 1);
  assert.equal(videos[0].viaGateway, true);
  assert.ok(calls.some((u) => u.includes('api.wikimedia.org')), 'gateway tried on busy');
});

test('commons: busy videoinfo retries only videoinfo, not the search', async () => {
  let searches = 0;
  let infos = 0;
  const fetchFn = async (url) => {
    if (String(url).includes('list=search')) {
      searches += 1;
      return { ok: true, json: async () => ({ query: { search: [{ title: 'File:Elephant.webm' }] } }) };
    }
    infos += 1;
    if (infos === 1) {
      return { ok: true, json: async () => ({ error: { code: 'cirrussearch-too-busy-error', info: 'busy' } }) };
    }
    return {
      ok: true,
      json: async () => ({
        query: {
          pages: {
            1: {
              title: 'File:Elephant.webm', categories: [],
              videoinfo: [{
                url: 'https://upload.wikimedia.org/e.webm', width: 1280, height: 720,
                duration: 30, mime: 'video/webm',
                descriptionurl: 'https://commons.wikimedia.org/wiki/File:Elephant.webm', derivatives: [],
              }],
            },
          },
        },
      }),
    };
  };
  const videos = await documentary.searchCommonsVideos('elephant', {
    fetchFn, timeoutMs: 20000, sleepFn: async () => {},
  });
  assert.equal(videos.length, 1);
  assert.equal(searches, 1, 'search not re-run for videoinfo busy');
  assert.equal(infos, 2);
});

test('commons: HTTP 500 is flagged failed, never a completed empty', async () => {
  const fetchFn = async () => ({ ok: false, status: 500, body: { cancel: async () => {} } });
  const videos = await documentary.searchCommonsVideos('elephant', { fetchFn, timeoutMs: 5000 });
  assert.equal(videos.length, 0);
  assert.equal(videos.commonsFailed, true);
});

test('research: duration drop/prefer + per-shot rotation', () => {
  const entries = [
    { url: 'a', durationSec: 1200 },
    { url: 'b', durationSec: 0 },
    { url: 'c', durationSec: 300 },
    { url: 'd', durationSec: 800 },
  ];
  assert.deepEqual(clipSupply.orderResearchUrls(entries).map((e) => e.url), ['c', 'd', 'b']);
  assert.deepEqual(clipSupply.rotateForShot([1, 2, 3], 1), [2, 3, 1]);
  assert.deepEqual(clipSupply.rotateForShot([1, 2, 3], 4), [2, 3, 1]);
  const plan = documentary.normalizeMediaPlan({
    youtube: { 0: entries }, youtubeUrls: entries,
  });
  assert.deepEqual(plan.youtubeUrls.map((e) => e.url), ['c', 'd', 'b']);
  assert.equal(documentary.researchUrlsWanted({ shotIndices: new Array(24), zones: ['intro'] }), 8, '3-8 URLs per cluster, intro top');
});

test('telemetry: single outcome per rung with budget/skipped classes', () => {
  const counts = clipSupply.summarizeRungAttempts([
    {
      clipAttempts: [
        { rung: 'commons', outcome: 'miss' },
        { rung: 'commons', outcome: 'budget: rung budget exceeded' },
        { rung: 'youtube', outcome: 'skipped: clip budget reached' },
        { rung: 'source-pool', outcome: 'landed exact window@10s' },
        { rung: 'source-pool', outcome: 'vision-rejected window@0s: wrong' },
      ],
    },
    { clipAttempts: [{ rung: 'commons', outcome: 'landed' }] },
  ]);
  assert.deepEqual(counts, {
    'commons:budget': 1, 'youtube:skipped': 1, 'source-pool:landed': 1, 'commons:landed': 1,
  });
});

test('place conflict: assam defeats savanna tiers, named place passes', () => {
  assert.equal(documentary.placeConflictInTitle('Elephants in Assam.webm', 'elephant savanna'), 'assam');
  assert.equal(documentary.placeConflictInTitle('Elephants in Assam.webm', 'elephant assam india'), '');
  assert.equal(documentary.placeConflictInTitle('Elephants in Assam.webm', 'elephant india'), '');
  assert.equal(documentary.commonsGateTier(
    { title: 'Elephant herd Assam.webm', categories: ['Elephants', 'India'] },
    { clipQuery: 'elephant savanna', query: 'elephant herd savanna grassland' }), '');
});

test('youtube abort: candidate not dead-marked, claim released, loop stops', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-supply-'));
  try {
    const ac = new AbortController();
    const ctx = {
      job: { title: 'Elephants' }, topicTag: '',
      usedVideoIds: new Set(), usedMediaUrls: new Set(),
      deadMediaUrls: new Set(), deadVideoIds: new Set(),
      claimedMediaUrls: new Set(), claimedVideoIds: new Set(),
      stoppedUntil: new Map(), renderWidth: 1920, renderHeight: 1080,
      signal: ac.signal, ytPacingMs: 0,
      overrides: {
        downloadClipFn: async () => {
          ac.abort(Object.assign(new Error('budget'), { pdfShotBudgetExceeded: 'youtube' }));
          const e = new Error('aborted'); e.name = 'AbortError'; throw e;
        },
      },
    };
    const got = await documentary.fetchYoutubeDirectClipPdf(
      [{ url: 'https://www.youtube.com/watch?v=AAAAAAAAAAA', title: 'Elephant herd savanna' },
        { url: 'https://www.youtube.com/watch?v=BBBBBBBBBBB', title: 'Elephant herd savanna' }],
      path.join(dir, 'shot.mp4'), path.join(dir, 'raw'), 7, ctx,
      { clipQuery: 'elephant herd' });
    assert.equal(got, null);
    assert.equal(ctx.deadMediaUrls.size, 0, 'abort must not dead-mark');
    assert.equal(ctx.deadVideoIds.size, 0);
    assert.equal(ctx.claimedMediaUrls.size, 0, 'claim released');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('commons early exact: downloads after search 1 without searching all angles', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-supply-'));
  try {
    // Real tiny video fixture via ffmpeg if available; else skip body.
    const { execFileSync } = require('node:child_process');
    const raw = path.join(dir, 'raw.mp4');
    try {
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i',
        'testsrc=duration=12:size=1280x720:rate=24', '-pix_fmt', 'yuv420p', raw]);
    } catch { return; }
    const searched = [];
    const ctx = {
      job: { title: 'Elephants' }, topicTag: '',
      usedVideoIds: new Set(), usedMediaUrls: new Set(),
      deadMediaUrls: new Set(), claimedMediaUrls: new Set(),
      stoppedUntil: new Map(), renderWidth: 1920, renderHeight: 1080,
      budgets: documentary.mediaBudgets(),
      overrides: {
        searchCommonsFn: async (q) => {
          searched.push(q);
          return [{
            url: 'https://upload.wikimedia.org/elephant.webm',
            title: 'Elephant herd savanna.webm', duration: 30,
            source: 'https://commons.wikimedia.org/wiki/File:Elephant.webm',
            categories: ['Elephants', 'Savanna'],
          }];
        },
        downloadClipFn: async () => raw,
      },
    };
    const got = await documentary.fetchCommonsClipPdf(
      'elephant herd savanna grassland', path.join(dir, 'shot.mp4'),
      path.join(dir, 'rawstem'), 7, ctx, { clipQuery: 'elephant herd', commonsMaxSearches: 3 });
    assert.ok(got, 'exact candidate lands');
    assert.equal(searched.length, 1, `only search 1 paid, got ${searched}`);
    assert.equal(got.candidateTrim, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('harness iteration: pacing wait extends rung deadline, not charged', async () => {
  let extend = null;
  const started = Date.now();
  const got = await documentary.withPdfDeadline(async () => {
    extend(600);
    await new Promise((r) => setTimeout(r, 350));
    return 'landed';
  }, 200, 'youtube', null, (fn) => { extend = fn; });
  assert.equal(got, 'landed');
  assert.ok(Date.now() - started >= 300);
});

test('harness iteration: electrocuting title is negative-gated', () => {
  assert.equal(
    documentary.clipTitleHasNegativeSignal(
      'Edison - Electrocuting an Elephant.ogv', 'elephant calf'),
    'electrocuting');
});

test('section plan: candidate window + alternate, short/unknown safe, soundbite full', () => {
  assert.deepEqual(clipSupply.youtubeSectionPlan({ durationSec: 240, clipDur: 8 }),
    { startSec: 10, endSec: 45, spanSec: 35 }, '35-60s ranged section (Jan 2 spec)');
  assert.deepEqual(clipSupply.youtubeSectionPlan({ durationSec: 0, clipDur: 8 }),
    { startSec: 0, endSec: 35, spanSec: 35 }, 'unknown duration starts at 0, never past the end');
  assert.equal(clipSupply.youtubeSectionPlan({ durationSec: 20, clipDur: 8 }).startSec, 0);
  assert.equal(clipSupply.youtubeSectionPlan({ durationSec: 45, clipDur: 8 }).startSec, 5);
  assert.equal(clipSupply.youtubeSectionPlan({ durationSec: 240, clipDur: 8, chosenStartSec: 90 }).startSec, 90);
  assert.equal(clipSupply.youtubeSectionPlan({ durationSec: 240, clipDur: 8, soundbite: true }), null);
  assert.ok(clipSupply.youtubeSectionPlan({ durationSec: 900, clipDur: 30 }).spanSec <= 60, 'span capped 60');
});

test('research: mid/end short-first, intro more URLs, rotation survives ordering', () => {
  const entries = [
    { url: 'long', durationSec: 800 },
    { url: 'pref', durationSec: 500 },
    { url: 'short', durationSec: 200 },
    { url: 'unknown', durationSec: 0 },
    { url: 'drop', durationSec: 1200 },
  ];
  assert.deepEqual(clipSupply.orderResearchUrls(entries, { zone: 'mid' }).map((e) => e.url),
    ['short', 'pref', 'long', 'unknown']);
  assert.deepEqual(clipSupply.orderResearchUrls(entries, { zone: 'end' }).map((e) => e.url),
    ['short', 'pref', 'long', 'unknown']);
  // Intro: short+preferred interleave by rotated input order.
  const rotated = clipSupply.rotateForShot(entries.slice(0, 3), 1);
  assert.deepEqual(clipSupply.orderResearchUrls(rotated, { zone: 'intro' }).map((e) => e.url),
    ['pref', 'short', 'long']);
  assert.equal(documentary.researchUrlsWanted({ shotIndices: new Array(24), zones: ['intro'] }), 8, '3-8 URLs per cluster');
  assert.equal(documentary.researchUrlsWanted({ shotIndices: new Array(24), zones: ['mid'] }), 6);
  assert.equal(documentary.researchUrlsWanted({ shotIndices: new Array(24), zones: ['end'] }), 3);
  assert.ok(documentary.researchUrlsWanted({ shotIndices: new Array(6), zones: ['intro'] })
    > documentary.researchUrlsWanted({ shotIndices: new Array(6), zones: ['mid'] }));
});

test('budget model: total media bounded and documented', () => {
  const model = documentary.mediaSpeed.mediaBudgetModel({ totalShots: 240, lanes: 3 });
  assert.equal(model.attempted, 160, '80/70/50 attempted of 240');
  assert.equal(model.byZone.intro.budgetMs, 180000);
  assert.ok(model.worstWallMs > 0 && model.worstWallMs < 150 * 60000,
    `worst wall bounded ~${Math.round(model.worstWallMs / 60000)}min`);
  // Serial path fits every zone: Commons probe + YT path.
  const c = documentary.mediaSpeed.ZONE_COST_MODEL_SEC;
  const ytPath = c.ytExtraction + c.ytSectionDownload + c.probeTrimGate + c.vision + c.finalize;
  assert.ok(c.commonsSearch * 2 + ytPath <= 150, 'mid serial path fits');
  assert.ok(c.commonsSearch + ytPath <= 110, 'end serial path fits');
  assert.ok(c.commonsSearch + c.rejectedCandidate + ytPath <= 180, 'intro absorbs one reject');
});

test('youtube fetcher: section download, offset window, meta cache write', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-supply-'));
  try {
    const { execFileSync } = require('node:child_process');
    const raw = path.join(dir, 'raw.mp4');
    try {
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i',
        'testsrc=duration=30:size=1280x720:rate=24', '-pix_fmt', 'yuv420p', raw]);
    } catch { return; }
    const seen = [];
    const put = [];
    const ctx = {
      job: { title: 'Elephants' }, topicTag: '',
      usedVideoIds: new Set(), usedMediaUrls: new Set(),
      deadMediaUrls: new Set(), deadVideoIds: new Set(),
      claimedMediaUrls: new Set(), claimedVideoIds: new Set(),
      stoppedUntil: new Map(), renderWidth: 1920, renderHeight: 1080,
      ytPacingMs: 0,
      mediaCache: { getYtMeta: () => null, putYtMeta: (id, meta) => put.push([id, meta]) },
      overrides: {
        downloadClipFn: async (url, stem, opts) => {
          seen.push(opts);
          opts.onInfo({ info: { title: 'Elephant herd savanna', duration: 240, chapters: [] } });
          return raw;
        },
      },
    };
    const got = await documentary.fetchYoutubeDirectClipPdf(
      [{ url: 'https://www.youtube.com/watch?v=AAAAAAAAAAA', title: 'Elephant herd savanna', durationSec: 240 }],
      path.join(dir, 'shot.mp4'), path.join(dir, 'rawstem'), 8, ctx,
      { clipQuery: 'elephant herd', zone: 'intro' });
    assert.ok(got, 'section candidate lands');
    assert.deepEqual(seen[0].section, { startSec: 10, endSec: 45, spanSec: 35 });
    assert.equal(got.windowStartSec, 10, 'absolute provenance window');
    assert.equal(got.rawOffsetSec, 10);
    assert.equal(got.sourceDurationSec, 240);
    assert.equal(put.length, 1, 'slim meta cached cross-job');
    assert.equal(put[0][1].durationSec, 240);
    assert.ok(ctx.ytMetaCache.has('AAAAAAAAAAA'), 'in-job meta cache populated');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('youtube fetcher: cached chapters plan section; stale load-info falls back fresh', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-supply-'));
  try {
    const { execFileSync } = require('node:child_process');
    const raw = path.join(dir, 'raw.mp4');
    try {
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i',
        'testsrc=duration=30:size=1280x720:rate=24', '-pix_fmt', 'yuv420p', raw]);
    } catch { return; }
    const infoPath = path.join(dir, 'yt-info-BBBBBBBBBBB.info.json');
    fs.writeFileSync(infoPath, JSON.stringify({ title: 'Elephant herd savanna', duration: 300 }));
    const seen = [];
    const ctx = {
      job: { title: 'Elephants' }, topicTag: '',
      usedVideoIds: new Set(), usedMediaUrls: new Set(),
      deadMediaUrls: new Set(), deadVideoIds: new Set(),
      claimedMediaUrls: new Set(), claimedVideoIds: new Set(),
      stoppedUntil: new Map(), renderWidth: 1920, renderHeight: 1080,
      ytPacingMs: 0,
      ytMetaCache: new Map([['BBBBBBBBBBB', {
        meta: {
          title: 'Elephant herd savanna', durationSec: 300,
          chapters: [{ title: 'Elephant herd crossing', start_time: 90, end_time: 140 }],
        },
        infoJsonPath: infoPath, ts: Date.now(),
      }]]),
      overrides: {
        downloadClipFn: async (url, stem, opts) => {
          seen.push({ section: opts.section, loadInfoJsonPath: opts.loadInfoJsonPath });
          if (opts.loadInfoJsonPath) {
            const e = new Error('HTTP 403 expired'); e.pdfCandidateError = 'youtube'; throw e;
          }
          opts.onInfo({ info: { title: 'Elephant herd savanna', duration: 300, chapters: [] } });
          return raw;
        },
      },
    };
    const got = await documentary.fetchYoutubeDirectClipPdf(
      [{ url: 'https://www.youtube.com/watch?v=BBBBBBBBBBB' }],
      path.join(dir, 'shot.mp4'), path.join(dir, 'rawstem'), 8, ctx,
      { clipQuery: 'elephant herd', query: 'elephant herd crossing', zone: 'mid' });
    assert.ok(got, 'fresh-extraction fallback lands after stale cache');
    assert.equal(seen.length, 2);
    assert.equal(seen[0].section.startSec, 91, 'cached chapter window planned pre-download');
    assert.equal(seen[0].loadInfoJsonPath, infoPath);
    assert.equal(seen[1].loadInfoJsonPath, '', 'retry is fresh extraction');
    assert.equal(ctx.deadVideoIds.size, 0, 'stale cache never dead-marks');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadClipDirect: section args + load-info-json, soundbite never sections', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-supply-'));
  try {
    const { execFileSync } = require('node:child_process');
    const fixture = path.join(dir, 'fixture.mp4');
    try {
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i',
        'testsrc=duration=12:size=1280x720:rate=24', '-pix_fmt', 'yuv420p', fixture]);
    } catch { return; }
    const infoPath = path.join(dir, 'info.json');
    fs.writeFileSync(infoPath, JSON.stringify({ title: 'Elephant', duration: 240 }));
    const calls = [];
    const runProcessFn = async (py, args) => {
      calls.push(args);
      const out = args[args.indexOf('-o') + 1].replace('.%(ext)s', '.mp4');
      fs.copyFileSync(fixture, out);
      return { stdout: '', stderr: '' };
    };
    const out = await documentary.downloadClipDirect(
      'https://www.youtube.com/watch?v=AAAAAAAAAAA', path.join(dir, 's1'),
      { runProcessFn, pythonBin: 'python3', section: { startSec: 10, endSec: 36 }, loadInfoJsonPath: infoPath });
    assert.ok(out);
    assert.equal(calls[0][calls[0].indexOf('--download-sections') + 1], '*10.0-36.0');
    assert.equal(calls[0][calls[0].indexOf('--load-info-json') + 1], infoPath);
    assert.ok(!calls[0].includes('https://www.youtube.com/watch?v=AAAAAAAAAAA'),
      'load-info replaces URL extraction');
    assert.ok(!calls[0].some((a) => /impersonate|ytsearch|player_client/.test(a)));
    await documentary.downloadClipDirect(
      'https://www.youtube.com/watch?v=AAAAAAAAAAA', path.join(dir, 's2'),
      { runProcessFn, pythonBin: 'python3', soundbite: true, section: { startSec: 10, endSec: 36 } });
    assert.ok(!calls[1].includes('--download-sections'), 'soundbite full download');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('commons: generic-acceptable pool stops after single search', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-supply-'));
  try {
    const { execFileSync } = require('node:child_process');
    const raw = path.join(dir, 'raw.mp4');
    try {
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i',
        'testsrc=duration=12:size=1280x720:rate=24', '-pix_fmt', 'yuv420p', raw]);
    } catch { return; }
    const searched = [];
    const ctx = {
      job: { title: 'Elephants' }, topicTag: '',
      usedVideoIds: new Set(), usedMediaUrls: new Set(),
      deadMediaUrls: new Set(), claimedMediaUrls: new Set(),
      stoppedUntil: new Map(), renderWidth: 1920, renderHeight: 1080,
      budgets: documentary.mediaBudgets(),
      overrides: {
        searchCommonsFn: async (q) => {
          searched.push(q);
          return [1, 2].map((n) => ({
            url: `https://upload.wikimedia.org/savanna-${n}.webm`,
            title: `Savanna grassland wildlife ${n}.webm`, duration: 30,
            source: `https://commons.wikimedia.org/wiki/File:Savanna_${n}.webm`,
            categories: ['Savanna', 'Grassland'],
          }));
        },
        downloadClipFn: async () => raw,
      },
    };
    const got = await documentary.fetchCommonsClipPdf(
      'elephant savanna grassland', path.join(dir, 'shot.mp4'),
      path.join(dir, 'rawstem'), 7, ctx,
      { clipQuery: 'elephant savanna', commonsMaxSearches: 3, allowGeneric: true, stockOk: true });
    assert.ok(got, 'generic candidate lands');
    assert.equal(searched.length, 1, `single search paid, got ${searched}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('yt meta cache: slim round-trip, no signed urls, TTL shape', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-supply-'));
  try {
    const cache = documentary.mediaCache.createMediaCache({ dir });
    assert.equal(cache.putYtMeta('AAAAAAAAAAA', {
      title: 'Elephant herd', duration: 240, channel: 'Archive',
      chapters: [{ title: 'Herd', start_time: 90, end_time: 140 }],
      formats: [{ url: 'https://signed.example/secret' }],
    }), true);
    const meta = cache.getYtMeta('AAAAAAAAAAA');
    assert.equal(meta.durationSec, 240);
    assert.equal(meta.chapters[0].start_time, 90);
    assert.ok(!JSON.stringify(meta).includes('signed.example'), 'signed format URLs never persist');
    const onDisk = fs.readFileSync(path.join(dir, 'yt-meta-cache.json'), 'utf8');
    assert.ok(!onDisk.includes('signed.example'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
