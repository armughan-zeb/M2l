'use strict';
// Media-gate fixes (5-min GTA VI PDF-pipeline test, job
// local_gta6_5min_pdf, Dec 2 2026): three defects, three fixes.
//   1. A Tomb Raider art print + a personal-growth blog image slipped
//      past the stills gate (it only knew the GTA family).
//   2. One 429 at shot 4 stopped YouTube for the remaining 42 shots;
//      the global fallback list was sliced off; Commons downloaded
//      two 69-minute speeches for a 7s cut and failed the probe.
//   3. The closing shot was planned as a clip with static motion, fell
//      back to a still, and held frozen for 7.3s to the end.
// Forbidden, as ever: ytsearch, impersonation, curl-cffi, engine
// walks, egress pool, agent-recovery bridge, ledger, graphics.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);

const documentary = require('../adapters/documentary');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'media-gate-'));
const gtaJob = { title: 'GTA VI: Inside Leonida', topicTag: 'gta-vi' };
const shot = (i, query, beat = 'hook', dur = 8, extra = {}) => ({ beat, query, dur, index: i, kind: 'image', motion: 'static', animated: false, ...extra });

function makeWork(dir) {
  const projectDir = path.join(dir, 'documentary-project');
  fs.mkdirSync(path.join(projectDir, 'public', 'footage'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'public', 'images'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'footage-raw'), { recursive: true });
  return projectDir;
}

async function makeTestVideo(file, { duration = 12, width = 1280, height = 720, rate = 30 } = {}) {
  await execFileAsync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi',
    '-i', `testsrc=duration=${duration}:size=${width}x${height}:rate=${rate}`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an', file], { timeout: 120000 });
}

// --- Defect 1: cross-franchise stills gate ---------------------------

test('gate: the 5-min job Tomb Raider print is rejected (exact URL from the job)', () => {
  const url = 'http://thenerdybasement.com/wp-content/uploads/2022/02/TOMB_RAIDER_Girls_Make_Games_Charity_Art_Print_16.jpg';
  assert.equal(documentary.isRelatedImageCandidate({ url, title: '' }, gtaJob), false);
  assert.equal(documentary.isRelatedImageCandidate({ url, title: 'Tomb Raider charity art print' }, gtaJob), false);
  // The same URL in a Tomb Raider job passes — the gate measures
  // against the job's franchise, it is not a blocklist of the file.
  assert.equal(documentary.isRelatedImageCandidate({ url, title: '' }, { title: 'Tomb Raider: Lara Croft', topicTag: 'tomb-raider' }), true);
});

test('gate: other franchises are rejected for a GTA job, by URL, title and alt', () => {
  const cases = [
    ['https://example.com/call-of-duty-modern-warfare-3.jpg', ''],
    ['https://example.com/fortnite-chapter-5.jpg', ''],
    ['https://example.com/minecraft-castle.png', ''],
    ['https://example.com/zelda-tears-kingdom.jpg', ''],
    ['https://example.com/super-mario-odyssey.jpg', ''],
    ['https://example.com/cyberpunk-2077-night-city.jpg', ''],
    ['https://example.com/halo-infinite.jpg', ''],
    ['https://example.com/star-wars-jedi.jpg', ''],
    ['https://example.com/elden-ring.jpg', ''],
    ['https://example.com/assassins-creed-valhalla.jpg', ''],
    ['https://example.com/god-of-war-ragnarok.jpg', ''],
    ['https://example.com/last-of-us-2.jpg', ''],
    ['https://example.com/spider-man-2.jpg', ''],
    ['https://example.com/batman-arkham.jpg', ''],
    ['https://example.com/lara-croft-portrait.jpg', ''],
  ];
  for (const [url, title] of cases) {
    assert.equal(documentary.isRelatedImageCandidate({ url, title }, gtaJob), false, `${url} must be rejected`);
  }
  // Title / alt signals count too, not just the URL.
  assert.equal(documentary.isRelatedImageCandidate({ url: 'https://example.com/photo123.jpg', title: 'Call of Duty gameplay' }, gtaJob), false);
  assert.equal(documentary.isRelatedImageCandidate({ url: 'https://example.com/photo123.jpg', alt: 'Fortnite battle royale' }, gtaJob), false);
  // A comparison naming the job's game passes (same rule as "GTA 6 vs GTA 5").
  assert.equal(documentary.isRelatedImageCandidate({ url: 'https://example.com/vs.jpg', title: 'GTA 6 vs Tomb Raider graphics' }, gtaJob), true);
});

test('gate: legitimate GTA VI stills still pass; a still with no niche signal is rejected for a niche job', () => {
  const passing = [
    'https://example.com/gta-vi-lucia-jason-poster.jpg',
    'https://example.com/GTA_VI_key_art.png',
    'https://example.com/vice-city-neon-skyline-aerial-night.jpg',
    'https://example.com/Leonida_infrastructure.jpg',
    'https://example.com/miami-beach-sunrise.jpg',
    'https://example.com/florida-everglades-aerial.jpg',
  ];
  for (const url of passing) {
    assert.equal(documentary.isRelatedImageCandidate({ url, title: '' }, gtaJob), true, `${url} must pass`);
  }
  assert.equal(documentary.isRelatedImageCandidate({ url: '', title: '', alt: '' }, gtaJob), true, 'empty signal passes');
  // Dec 3 strict rule: a non-empty signal with no niche token is
  // generic stock, not this video's media — even when it names no
  // wrong game. An untitled hash file is not verifiable as GTA VI.
  assert.equal(documentary.isRelatedImageCandidate({ url: 'https://example.com/untitled-48291.jpg', title: '' }, gtaJob), false);
  assert.equal(documentary.isRelatedImageCandidate({ url: 'https://example.com/photo.jpg' }, gtaJob), false);
  // The same no-signal still passes for a job with no niche.
  const panama = { title: 'The Panama Canal: The Shortcut That Changed the World', topicTag: 'panama' };
  assert.equal(documentary.isRelatedImageCandidate({ url: 'https://example.com/untitled-48291.jpg', title: '' }, panama), true);
});

test('gate: the VE023 generic stills are rejected (exact offender URLs from the delivered job)', () => {
  const offenders = [
    // TMDB movie still ("bank robbers walking calmly inside bank lobby")
    'https://image.tmdb.org/t/p/w780/n2bwgzPiPD834xqmN1PaD2RGQis.jpg',
    // Stock-photo agency ("bank teller glancing up from computer screen")
    'https://vcg02.cfp.cn/creative/vcg/800/new/VCG41114854641.jpg',
    // Generic urban-night stock ("empty quiet street night neon sign glow")
    'https://www.getpromptatlas.com/_next/image?url=%2Fimages%2Fkeywords%2Furban-nighttime-mood.png&w=828&q=75',
    // Press-agency car photo ("car engine idling night street getaway car")
    'https://berliner-zeitung.imgix.net/2023/03/17/3ff3b34a-b825-44e7-b0cf-3a722f975de6.jpeg?auto=format&fit=max&w=640&auto=compress&rect=18,0,3380,2253',
    // Security-company website photo ("CCTV security camera sweeping bank lobby")
    'https://apbsecurity.com/images/industries/banks.jpg',
  ];
  for (const url of offenders) {
    assert.equal(documentary.isRelatedImageCandidate({ url, title: '' }, gtaJob), false, `${url} must be rejected`);
  }
  // The one genuinely GTA-sourced VE023 still passes.
  assert.equal(documentary.isRelatedImageCandidate({ url: 'https://www.rockstarmag.fr/wp-content/uploads/2026/10/gta-6-trailer-de-lancement-analyse-ultra-detaillee-031-768x432.jpg', title: '' }, gtaJob), true);
  // A VE023-style job whose title never says "GTA" is still tagged
  // by the plan's queries, so the same offenders fail there too.
  const ve023job = {
    title: 'Can You Rob a Bank Without Getting Caught?',
    topicTag: 'BANK HEIST',
    niche: documentary.deriveNicheAnchors(
      { title: 'Can You Rob a Bank Without Getting Caught?', topicTag: 'BANK HEIST' },
      'GTA 6 Vice City bank vault door closing',
    ),
  };
  for (const url of offenders) {
    assert.equal(documentary.isRelatedImageCandidate({ url, title: '' }, ve023job), false, `${url} must be rejected for the VE023 job too`);
  }
});

test('gate: a job with no known franchise passes everything (no false rejects for documentaries)', () => {
  const panama = { title: 'The Panama Canal: The Shortcut That Changed the World', topicTag: 'panama' };
  assert.equal(documentary.isRelatedImageCandidate({ url: 'http://thenerdybasement.com/wp-content/uploads/2022/02/TOMB_RAIDER_Girls_Make_Games_Charity_Art_Print_16.jpg' }, panama), true);
  assert.equal(documentary.isRelatedImageCandidate({ url: 'https://example.com/gta-v-box-art.jpg' }, panama), true);
});

test('gate: the clip gate rejects cross-franchise titles too (Commons rung)', () => {
  assert.equal(documentary.isRelatedClipCandidate({ title: 'Tomb Raider gameplay walkthrough' }, gtaJob), false);
  assert.equal(documentary.isRelatedClipCandidate({ title: 'GTA VI official trailer 2' }, gtaJob), true);
  assert.equal(documentary.isRelatedClipCandidate({ title: 'Miami beach aerial 4K' }, gtaJob), true, 'a non-game B-roll title passes');
  // Dec 3 strict rule: a generic title with no niche signal is
  // rejected, even though it names no wrong game.
  assert.equal(documentary.isRelatedClipCandidate({ title: 'Bank heist scene' }, gtaJob), false);
  assert.equal(documentary.isRelatedClipCandidate({ title: 'empty quiet street night neon sign' }, gtaJob), false);
  // A bare plan URL (no title) still passes — it cannot be judged.
  assert.equal(documentary.isRelatedClipCandidate({ title: '' }, gtaJob), true);
  assert.equal(documentary.detectFranchise('GTA VI: Inside Leonida'), 'gta');
  assert.equal(documentary.detectFranchise('Tomb Raider: Lara Croft'), 'tomb-raider');
  assert.equal(documentary.detectFranchise('The Panama Canal'), '');
  assert.equal(documentary.franchiseInSignal('TOMB_RAIDER_Girls_Make_Games'), 'tomb-raider');
  assert.equal(documentary.franchiseInSignal('supersonic-jet.jpg'), '', 'supersonic is not Sonic');
});

// --- Defect 2: clip lane ---------------------------------------------

test('isPdfSourcePaused: paused inside the cool-down, open after it', () => {
  const m = new Map([['youtube', 1000]]);
  assert.equal(documentary.isPdfSourcePaused(m, 'youtube', 999), true);
  assert.equal(documentary.isPdfSourcePaused(m, 'youtube', 1000), false, 'expiry is inclusive');
  assert.equal(documentary.isPdfSourcePaused(m, 'youtube', 1001), false);
  assert.equal(documentary.isPdfSourcePaused(m, 'wikimedia', 999), false, 'unknown source is not paused');
  assert.equal(documentary.isPdfSourcePaused(new Map(), 'youtube', 999), false);
});

test('pickCommonsVideo: hour-long files are rejected before any download', () => {
  const longPage = {
    title: 'File:State of the Union Address (January 27, 2010) Barack Obama (WhiteHouse.gov).ogv',
    videoinfo: [{
      url: 'https://upload.wikimedia.org/sotu.ogv', width: 640, height: 360, duration: 4184, mime: 'video/ogg',
      descriptionurl: 'https://commons.wikimedia.org/wiki/File:State_of_the_Union.ogv',
      derivatives: [{ src: 'https://upload.wikimedia.org/sotu.240p.vp9.webm', width: 320 }],
    }],
  };
  assert.equal(documentary.pickCommonsVideo(longPage), null, 'a 69-minute file is never a 7s cut');
  assert.equal(documentary.MAX_COMMONS_CLIP_DURATION_SEC, 600);
  const shortPage = {
    title: 'File:Miami beach.webm',
    videoinfo: [{
      url: 'https://upload.wikimedia.org/miami.webm', width: 1280, height: 720, duration: 30, mime: 'video/webm',
      descriptionurl: 'https://commons.wikimedia.org/wiki/File:Miami_beach.webm',
      derivatives: [{ src: 'https://upload.wikimedia.org/miami-1280.webm', width: 1280 }],
    }],
  };
  assert.equal(documentary.pickCommonsVideo(shortPage).url, 'https://upload.wikimedia.org/miami-1280.webm');
});

test('verifyClipFile: an over-long file fails fast without counting frames', async () => {
  const dir = tmp();
  try {
    // 950s at 1fps = 950 frames: quick to encode, long in duration.
    const longFile = path.join(dir, 'long.mp4');
    await makeTestVideo(longFile, { duration: 950, width: 320, height: 240, rate: 1 });
    const t0 = Date.now();
    const check = await documentary.verifyClipFile(longFile, 6);
    const elapsed = Date.now() - t0;
    assert.equal(check.ok, false, 'a 950s file can never be a cut');
    assert.ok(check.duration > 900, `duration is ${check.duration}`);
    assert.ok(elapsed < 10000, `fast-fail took ${elapsed}ms (the old code spent the 30s frame-count timeout here)`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchYoutubeDirectClipPdf: the global fallback list is tried after the per-shot URLs', async () => {
  const dir = tmp();
  try {
    const projectDir = makeWork(dir);
    const raw = path.join(dir, 'real-12s.mp4');
    await makeTestVideo(raw, { duration: 12, width: 1280, height: 720 });
    const downloads = [];
    const ctx = {
      job: gtaJob, topicTag: 'gta-vi',
      usedVideoIds: new Set(), usedMediaUrls: new Set(),
      pythonBin: 'python3', renderWidth: 1920, renderHeight: 1080,
      budgets: documentary.mediaBudgets(),
      overrides: {
        downloadClipFn: async (url) => {
          downloads.push(url);
          if (url.includes('FAIL1') || url.includes('FAIL2') || url.includes('FAIL3')) throw new Error('boom');
          return raw;
        },
      },
    };
    const dest = path.join(projectDir, 'public', 'footage', 'shot-1.mp4');
    // Per-shot URLs all fail; the 4th URL is the first global one.
    const got = await documentary.fetchYoutubeDirectClipPdf([
      'https://www.youtube.com/watch?v=FAIL1AAAAAAA',
      'https://www.youtube.com/watch?v=FAIL2AAAAAAA',
      'https://www.youtube.com/watch?v=FAIL3AAAAAAA',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ], dest, path.join(projectDir, 'footage-raw', 'shot-1'), 8, ctx);
    assert.ok(got, 'the global fallback URL lands');
    assert.equal(got.videoId, 'dQw4w9WgXcQ');
    assert.deepEqual(downloads, [
      'https://www.youtube.com/watch?v=FAIL1AAAAAAA',
      'https://www.youtube.com/watch?v=FAIL2AAAAAAA',
      'https://www.youtube.com/watch?v=FAIL3AAAAAAA',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ], 'global list reached, duplicate deduped');
    assert.ok(fs.existsSync(dest), 'trimmed cut written');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchCommonsClipPdf: closest duration first, short ladder retried when the first finds nothing', async () => {
  const dir = tmp();
  try {
    const projectDir = makeWork(dir);
    const raw = path.join(dir, 'real-12s.mp4');
    await makeTestVideo(raw, { duration: 12, width: 1280, height: 720 });
    const searched = [];
    const downloaded = [];
    const ctx = {
      job: gtaJob, topicTag: 'gta-vi',
      usedVideoIds: new Set(), usedMediaUrls: new Set(),
      pythonBin: 'python3', renderWidth: 1920, renderHeight: 1080,
      budgets: documentary.mediaBudgets(),
      overrides: {
        searchCommonsFn: async (q) => {
          searched.push(q);
          if (searched.length === 1) return [];
          return [
            { url: 'https://upload.wikimedia.org/long.webm', title: 'Long Miami street arguing clip', duration: 120, source: 'https://commons.wikimedia.org/wiki/File:Long.webm' },
            { url: 'https://upload.wikimedia.org/short.webm', title: 'Short Miami street arguing clip', duration: 8, source: 'https://commons.wikimedia.org/wiki/File:Short.webm' },
          ];
        },
        downloadClipFn: async (url) => { downloaded.push(url); return raw; },
      },
    };
    const dest = path.join(projectDir, 'public', 'footage', 'shot-1.mp4');
    const got = await documentary.fetchCommonsClipPdf('two people arguing street night city', dest, path.join(projectDir, 'footage-raw', 'shot-1'), 7, ctx);
    assert.ok(got, 'a clip lands');
    assert.ok(searched.length >= 2, 'short ladder retried after the first found nothing');
    assert.ok(searched.every((q) => q.replace(/intitle:/g, '').split(/\s+/).length <= 2), `only short general queries sent: ${searched}`);
    // The FILE PAGE is downloaded, not the transcoded derivative URL:
    // the generic extractor reports unknown height for a derivative,
    // so best[height<=720] matches nothing (Dec 11 2026 proof).
    assert.deepEqual(downloaded, ['https://commons.wikimedia.org/wiki/File:Short.webm'], 'the 8s clip is tried before the 120s one, via its file page');
    assert.ok(fs.existsSync(dest), 'trimmed cut written');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- Defect 2 (continued): a 429/403 stops the source for the build -----------

async function resolveWithStubs(dir, shots, { stubs, mediaPlan } = {}) {
  const projectDir = makeWork(dir);
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const checkpointPath = path.join(dir, 'media-checkpoint.json');
  const calls = { commons: 0, youtube: 0, still: 0 };
  const writeClip = (destPath) => fs.writeFileSync(destPath, Buffer.alloc(2048, 1));
  const overrides = {
      ...(mediaPlan ? { mediaPlan } : {}),
      commonsClipFn: async (query, clipFile) => {
        calls.commons += 1;
        if (stubs?.commons) {
          const res = await stubs.commons(query, clipFile);
          if (res) writeClip(clipFile);
          return res;
        }
        return null;
      },
      youtubeClipFn: async (planUrls, clipFile) => {
        calls.youtube += 1;
        if (stubs?.youtube) {
          const res = await stubs.youtube(planUrls, clipFile);
          if (res) writeClip(clipFile);
          return res;
        }
        return null;
      },
      stillFn: async (query, imgStem) => {
        calls.still += 1;
        if (stubs?.still) return stubs.still(query, imgStem);
        return null;
      },
    };
    const result = await documentary.resolveDocumentaryMedia({
      shots, projectDir, workDir,
      job: { jobId: 'test-gate', title: 'GTA VI: Inside Leonida' },
      topicTag: 'gta-vi', pythonBin: 'python3',
      renderWidth: 1920, renderHeight: 1080,
      onProgress: () => {}, mediaCheckpointPath: checkpointPath,
      inputDigest: 'test-digest', overrides,
    });
    return { result, calls, projectDir, checkpointPath };
}

test('stop-on-429: one 429 stops Commons for the build (PDF §6) — no re-open in pass 1 or pass 2', async () => {
  const dir = tmp();
  try {
    let commonsCalls = 0;
    const { result, calls } = await resolveWithStubs(dir, [
      shot(0, 'gta vi leonida map', 'hook', 8, { kind: 'video', motion: 'static', animated: false }),
      shot(1, 'gta vi streets', 'context', 8, { kind: 'video', motion: 'static', animated: false }),
      shot(2, 'gta vi jason lucia', 'beat', 8, { kind: 'video', motion: 'static', animated: false }),
    ], {
      mediaPlan: { youtubeUrls: ['https://www.youtube.com/watch?v=dQw4w9WgXcQ'] },
      stubs: {
        commons: async () => {
          commonsCalls += 1;
          const err = new Error('PDF media: source wikimedia stopped for this build (HTTP 429)');
          err.pdfSourceStopped = 'wikimedia';
          throw err;
        },
        youtube: async (planUrls, clipFile) => (clipFile.includes('shot-3') ? { source: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', videoId: 'dQw4w9WgXcQ' } : null),
        still: async (query, imgStem) => {
          const dest = `${imgStem}.jpg`;
          fs.writeFileSync(dest, Buffer.alloc(2048, 9));
          return { assetType: 'image', assetPath: `images/${path.basename(dest)}`, source: `https://example.com/still-${path.basename(imgStem)}.jpg` };
        },
      },
    });
    // Call 1 throws (429) on shot 1 — Commons is then stopped for
    // the build: never retried for shots 2-3, never in the re-source
    // round, never in pass 2. The old 30ms cool-down re-opened it
    // mid-pass-1 and burned the same doomed attempts again
    // (TC039: 415 Commons 403s in 88 min). The film still
    // completes: shot 3 lands its YouTube clip, shots 1-2 fall back
    // to disclosed stills.
    // Phase 4 parallel lanes: attempts already in flight when
    // the 429 lands are bounded by the lane cap (3); no lane
    // re-opens Commons afterwards (retry/pass 2 add zero calls,
    // proven by the total staying at the in-flight count).
    assert.ok(calls.commons >= 1 && calls.commons <= 3, `Commons in-flight bounded, got ${calls.commons}`);
    assert.equal(commonsCalls, calls.commons);
    assert.equal(calls.youtube, 9, 'YouTube rung+re-source shots 1-2, shot 3 lands, deferred clip-retry pass re-tries shots 1-2 (Commons stays stopped)');
    assert.equal(calls.still, 2, 'stills only for the two shots whose clip ladder missed');
    assert.equal(result.videoShotCount, 1, 'shot 3 lands a clip');
    assert.equal(result.imageShotCount, 2, 'shots 1-2 fall back to stills');
    assert.equal(result.graphicShotCount, 0);
    assert.equal(result.mediaReport[2].source, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    assert.equal(result.mediaReport[0].assetType, 'image');
    assert.equal(result.mediaReport[1].assetType, 'image');
    assert.deepEqual(result.mediaMisses, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stop-on-429: the source stays stopped for the rest of the job', async () => {
  const dir = tmp();
  try {
    let commonsCalls = 0;
    const { calls } = await resolveWithStubs(dir, [
      shot(0, 'gta vi leonida map', 'hook', 8, { kind: 'video' }),
      shot(1, 'gta vi streets', 'context', 8, { kind: 'video' }),
    ], {
      mediaPlan: { youtubeUrls: ['https://www.youtube.com/watch?v=dQw4w9WgXcQ'] },
      stubs: {
        commons: async () => {
          commonsCalls += 1;
          const err = new Error('PDF media: source wikimedia stopped for this build (HTTP 429)');
          err.pdfSourceStopped = 'wikimedia';
          throw err;
        },
        // YouTube is rung 1 now: it lands shot 2, so Commons is only
        // reached for shot 1 — where the 429 stops it for the build.
        // Shot 1 then resolves via disclosed reuse.
        youtube: async (planUrls, clipFile) => (clipFile.includes('shot-2') ? { source: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', videoId: 'dQw4w9WgXcQ' } : null),
      },
    });
    assert.ok(commonsCalls >= 1 && commonsCalls <= 2, `Commons in-flight bounded, got ${commonsCalls}`);
    assert.equal(calls.commons, commonsCalls);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- Defect 3: closing shot must move -------------------------------

test('closing motion: video-planned stills get motion, deliberate calm stills do not', () => {
  const shots = [
    { kind: 'video', motion: 'static', animated: false },
    { kind: 'image', motion: 'static', animated: false },
    { kind: 'video', motion: 'ken_burns_push', animated: true },
    { kind: 'image', motion: 'static', animated: false },
  ];
  const results = [
    { assetType: 'image' },
    { assetType: 'image' },
    { assetType: 'image' },
    { assetType: 'image' },
  ];
  const out = documentary.ensureVideoPlannedStillsMove(shots, results);
  assert.deepEqual(out[0], { animated: true, motion: 'diagonal_drift' }, 'video-planned still moves');
  assert.equal(out[1], undefined, 'deliberate calm still untouched');
  assert.equal(out[2], undefined, 'already-animated still untouched');
  assert.deepEqual(out[3], { animated: true, motion: 'diagonal_drift' }, 'closing still moves even when planned as image');
  assert.equal(documentary.CLOSING_STILL_MOTION, 'diagonal_drift');

  // Clips never get the treatment, and a closing clip is untouched.
  const out2 = documentary.ensureVideoPlannedStillsMove(
    [{ kind: 'video', motion: 'static', animated: false }],
    [{ assetType: 'video' }],
  );
  assert.deepEqual(out2, {}, 'a landed clip needs no motion treatment');
});

test('closing motion: resolveDocumentaryMedia upgrades the closing still in the merged shots', async () => {
  const dir = tmp();
  try {
    const { result } = await resolveWithStubs(dir, [
      shot(0, 'gta vi leonida map', 'hook', 8, { kind: 'video', motion: 'static', animated: false }),
      shot(1, 'vice city neon skyline aerial night slow', 'closing', 8, { kind: 'video', motion: 'static', animated: false }),
    ], {
      stubs: {
        still: async (query, imgStem) => {
          const dest = `${imgStem}.jpg`;
          fs.writeFileSync(dest, Buffer.alloc(2048, 2));
          return { assetType: 'image', assetPath: `images/${path.basename(dest)}`, source: 'https://example.com/still.jpg' };
        },
      },
    });
    assert.equal(result.resolvedShots[1].motion, 'diagonal_drift', 'closing still moves');
    assert.equal(result.resolvedShots[1].animated, true);
    assert.equal(result.resolvedShots[0].motion, 'diagonal_drift', 'video-planned still moves too');
    assert.equal(result.imageShotCount, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchYoutubeDirectClipPdf: already-used IDs are dropped before the cap, so a late shot still gets real attempts', async () => {
  const dir = tmp();
  try {
    const projectDir = makeWork(dir);
    const raw = path.join(dir, 'real-12s.mp4');
    await makeTestVideo(raw, { duration: 12, width: 1280, height: 720 });
    const downloads = [];
    const ctx = {
      job: gtaJob, topicTag: 'gta-vi',
      // A late shot in a real job: the first 5 global IDs are already
      // used by earlier shots (the 3 trailers + 2 more).
      usedVideoIds: new Set(['QdBZY2fkU-0', 'VQRLujxTm3c', 'rz1B4B2yBZY', 'ihgofRDQWq4', 'EiQEBYDox_k']),
      usedMediaUrls: new Set(),
      pythonBin: 'python3', renderWidth: 1920, renderHeight: 1080,
      budgets: documentary.mediaBudgets(),
      overrides: { downloadClipFn: async (url) => { downloads.push(url); return raw; } },
    };
    const dest = path.join(projectDir, 'public', 'footage', 'shot-46.mp4');
    const got = await documentary.fetchYoutubeDirectClipPdf([
      'https://www.youtube.com/watch?v=QdBZY2fkU-0',
      'https://www.youtube.com/watch?v=VQRLujxTm3c',
      'https://www.youtube.com/watch?v=rz1B4B2yBZY',
      'https://www.youtube.com/watch?v=tJbzMqJGH4k',
      'https://www.youtube.com/watch?v=ihgofRDQWq4',
      'https://www.youtube.com/watch?v=EiQEBYDox_k',
      'https://www.youtube.com/watch?v=mRmW-5sgQcw',
      'https://www.youtube.com/watch?v=dlp0GIWR7mQ',
    ], dest, path.join(projectDir, 'footage-raw', 'shot-46'), 8, ctx);
    assert.ok(got, 'a fresh global URL lands');
    assert.equal(got.videoId, 'tJbzMqJGH4k', 'the first unused URL is tried, not the used ones past the cap');
    assert.deepEqual(downloads, ['https://www.youtube.com/watch?v=tJbzMqJGH4k'], 'used IDs never re-downloaded');
    assert.ok(fs.existsSync(dest), 'trimmed cut written');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchCommonsClipPdf: single most-distinctive word tried when short phrases find nothing', async () => {
  const dir = tmp();
  try {
    const projectDir = makeWork(dir);
    const raw = path.join(dir, 'real-12s.mp4');
    await makeTestVideo(raw, { duration: 12, width: 1280, height: 720 });
    const searched = [];
    const downloaded = [];
    const ctx = {
      job: gtaJob, topicTag: 'gta-vi',
      usedVideoIds: new Set(), usedMediaUrls: new Set(),
      pythonBin: 'python3', renderWidth: 1920, renderHeight: 1080,
      budgets: documentary.mediaBudgets(),
      overrides: {
        searchCommonsFn: async (q) => {
          searched.push(q);
          if (q.toLowerCase() === 'everglades') {
            return [
              { url: 'https://upload.wikimedia.org/airboat.webm', title: 'Airboating in the Everglades', duration: 6, source: 'https://commons.wikimedia.org/wiki/File:Airboating.webm' },
              { url: 'https://upload.wikimedia.org/alligator.ogv', title: 'Alligator in the Florida Everglades', duration: 11, source: 'https://commons.wikimedia.org/wiki/File:Alligator.webm' },
            ];
          }
          return [];
        },
        downloadClipFn: async (url) => { downloaded.push(url); return raw; },
      },
    };
    const dest = path.join(projectDir, 'public', 'footage', 'shot-1.mp4');
    const got = await documentary.fetchCommonsClipPdf('Florida Everglades wetlands', dest, path.join(projectDir, 'footage-raw', 'shot-1'), 7, ctx);
    assert.ok(got, 'the single-word retry lands a clip');
    assert.ok(searched.every((q) => q.replace(/intitle:/g, '').split(/\s+/).length <= 2), `only short general queries sent: ${searched}`);
    assert.ok(searched.some((q) => q.toLowerCase() === 'everglades'), 'distinctive single word tried');
    assert.deepEqual(downloaded, ['https://commons.wikimedia.org/wiki/File:Alligator.webm'], 'the 6s clip is too short for a 7s shot, so the 11s one is tried via its file page');
    assert.ok(fs.existsSync(dest), 'trimmed cut written');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('commonsTitleMatchesQuery: retry-word matches never land unrelated clips', () => {
  const m = documentary.commonsTitleMatchesQuery;
  // Dec 11 2026 Hitler test offenders.
  assert.equal(m('Ivy Mike test.ogv', 'Adolf Hitler speaking podium microphones rally'), false);
  assert.equal(m("Ta'ang National Liberation Army Dance Performace.webm", 'Holocaust Auschwitz liberation survivors 1945 photograph'), false);
  assert.equal(m('Springbrunnen Unfallkrankenhaus Berlin Berlin-Biesdorf 02.webm', 'Berlin ruins 1945 World War II destruction Reichstag'), false);
  // Real matches: two corroborating subject tokens in the title.
  assert.equal(m('Adolf Hitler at the Nazi Congress in Nuremberg (1936) - British Pathé.webm', 'Adolf Hitler Nuremberg rally crowd archival photograph'), true);
  // Same clip without Hitler in the title shares only "Nuremberg" —
  // rejected under the two-token rule; the shot falls back instead.
  assert.equal(m('Nazi Congress in Nuremberg, Germany (1936) - British Pathé.webm', 'Adolf Hitler Nuremberg rally crowd archival photograph'), false);
  // Dec 12 2026: one shared token never suffices, however long or
  // name-like — it cannot tell the right bearer from the wrong one.
  // These all landed in delivered videos under the old rule.
  assert.equal(m('Nederlandsche SS-mannen leggen de eed af op Adolf Hitler.webm', 'Nazi Germany Hitler Chancellor 1933 Berlin crowd'), false);
  assert.equal(m('Alligator in the Everglades', 'Florida Everglades wetlands'), false);
  assert.equal(m('Staircase Falls top cascades Yosemite CA 2023-07-13.webm', 'Tower of London White Tower staircase stone steps'), false);
  assert.equal(m('District line - Westminster 02.ogv', 'Princes in the Tower skeletons Westminster Abbey urn'), false);
  assert.equal(m('Elizabeth Warren visits Dyersville.webm', 'Elizabeth Woodville queen portrait'), false);
  assert.equal(m('Buckingham Palace 1 2013-07-02.ogv', 'Duke of Buckingham rebellion 1483'), false);
  assert.equal(m('Petra fortress july2026.webm', 'Tower of London moat fortress walls'), false);
  assert.equal(m('Obama Jokes About Killing Jonas Brothers With Predator Drones.webm', 'Princes in the Tower brothers painting Millais'), false);
  assert.equal(m('North London CC v Wembley CC at Crouch End, London.webm', 'Tower of London barred window stone'), false);
  // Genuinely relevant clips from the same audited manifests pass.
  assert.equal(m('Traitors-gate.ogv', 'Tower of London Traitors Gate river entrance'), true);
  assert.equal(m('Westminster-abbey.ogv', 'Richard III coronation Westminster Abbey 1483'), true);
  assert.equal(m('Armistice Day 1918 - No sound.webm', 'House of Windsor Armistice Day London crowds 1918'), true);
  assert.equal(m('Meghan and Harry- Day Before Wedding.webm', 'House of Windsor Harry Meghan wedding Windsor Castle 2018'), true);
});

test('commonsTitleMatchesQuery: role words alone never match a person shot', () => {
  const m = documentary.commonsTitleMatchesQuery;
  assert.equal(m("German Chancellor Merz presents POTUS with the birth certificate of President Trump's Grandfather.webm", 'Nazi Germany Hitler Chancellor 1933 Berlin crowd'), false);
});

test('probeAudioMeanDb: silent title-card bite measures below the soundbite floor', async () => {
  const dir = tmp();
  try {
    const silent = path.join(dir, 'silent.mp4');
    const loud = path.join(dir, 'loud.mp4');
    const { execFileSync } = require('node:child_process');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=black:s=320x240:d=2', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '2', '-c:v', 'libx264', '-c:a', 'aac', silent]);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=black:s=320x240:d=2', '-f', 'lavfi', '-i', 'sine=frequency=440:r=48000', '-t', '2', '-c:v', 'libx264', '-c:a', 'aac', loud]);
    const silentDb = await documentary.probeAudioMeanDb(silent);
    const loudDb = await documentary.probeAudioMeanDb(loud);
    assert.ok(silentDb === null || silentDb < documentary.SOUNDBITE_MIN_MEAN_DB, `silent bite rejected (mean ${silentDb})`);
    assert.ok(loudDb !== null && loudDb >= documentary.SOUNDBITE_MIN_MEAN_DB, `audible bite passes (mean ${loudDb})`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('findSpeechPhraseStart: bite window edges land in phrase gaps, not mid-sentence', async () => {
  const dir = tmp();
  try {
    const speech = path.join(dir, 'speech.mp4');
    const { execFileSync } = require('node:child_process');
    // 20s of "speech": loud tone bursts with 0.6s gaps at 4.7-5.3s
    // and 8.7-9.3s, so the only clean 4s window starts ~5.0s.
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=black:s=320x240:d=20',
      '-f', 'lavfi', '-i', "sine=frequency=440:r=48000,volume='if(between(t,4.7,5.3)+between(t,8.7,9.3),0,1)':eval=frame",
      '-t', '20', '-c:v', 'libx264', '-c:a', 'aac', speech]);
    const start = await documentary.findSpeechPhraseStart(speech, 4, 0);
    assert.ok(start !== null, 'found a phrase-aligned window');
    assert.ok(start >= 4.6 && start <= 5.4, `start ${start} lands in the first gap`);
    assert.ok(start + 4 >= 8.6 && start + 4 <= 9.4, `end ${start + 4} lands in the second gap`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('speakerNamedInTitle: soundbite title must name the speaker, not just the topic', () => {
  const f = documentary.speakerNamedInTitle;
  assert.equal(f('Kamala Harris speaks about racial bias in artificial intelligence - 2020-04-23.ogv', 'Elon Musk'), false);
  assert.equal(f('Conversation with Elon Musk - World Economic Forum Annual Meeting 2026.webm', 'Elon Musk'), true);
  assert.equal(f('Nederlandsche SS-mannen leggen de eed af op Adolf Hitler.webm', 'Adolf Hitler'), true);
});
