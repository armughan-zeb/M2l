'use strict';
// PDF media pipeline tests (Dec 1 2026, user order): the media lane is
// ONLY the pipeline in ~/workspace/user/files/media-retrieval-pipeline.pdf
// (one_minute_documentary manual). Beat-first planning; tools are
// browser.search (agent-side) + image-search CLI + yt-dlp direct URLs
// (Commons first, YouTube second — PDF §5) + curl + ffprobe + ffmpeg trim.
// Forbidden: ytsearch, impersonation, curl-cffi, engine walks, egress
// pool, agent-recovery bridge, ledger, fuse, graphics-as-scene.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);

const documentary = require('../adapters/documentary');
const ffmpeg = require('../lib/ffmpeg');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-media-'));
const shot = (i, query, beat = 'hook', dur = 8) => ({ beat, query, dur, index: i });

function makeWork(dir) {
  const projectDir = path.join(dir, 'documentary-project');
  fs.mkdirSync(path.join(projectDir, 'public', 'footage'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'public', 'images'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'footage-raw'), { recursive: true });
  return projectDir;
}

async function makeTestVideo(file, { duration = 12, width = 1280, height = 720 } = {}) {
  await execFileAsync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi',
    '-i', `testsrc=duration=${duration}:size=${width}x${height}:rate=30`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an', file], { timeout: 120000 });
}

async function ffprobeJson(file) {
  const { stdout } = await execFileAsync('ffprobe', ['-v', 'error',
    '-show_entries', 'stream=codec_type,codec_name,width,height,r_frame_rate',
    '-show_entries', 'format=duration', '-of', 'json', file], { timeout: 60000 });
  return JSON.parse(stdout);
}

// A fake yt-dlp: records its argv as JSON lines, writes <stem>.mp4
// for the -o value, exits 0. Used as `pythonBin`. When
// FAKE_YTDLP_FIXTURE is set, the "download" is a copy of that file
// (a real video, or the Leonida audio-only fixture) — downloadClipDirect
// now probes the landed file for a video stream at download time, so
// a zero-filled stub no longer counts as a landed clip.
function writeFakeYtdlp(dir, { failWith429 = false } = {}) {
  const script = path.join(dir, 'fake-ytdlp.cjs');
  fs.writeFileSync(script, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_YTDLP_LOG, JSON.stringify(args) + '\\n');
if (process.env.FAKE_YTDLP_STDERR) process.stderr.write(process.env.FAKE_YTDLP_STDERR);
if (${failWith429 ? 'true' : 'false'}) process.exit(1);
const oIdx = args.indexOf('-o');
if (oIdx >= 0) {
  const out = args[oIdx + 1].replace('%(ext)s', 'mp4');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  if (process.env.FAKE_YTDLP_FIXTURE) {
    fs.copyFileSync(process.env.FAKE_YTDLP_FIXTURE, out);
  } else {
    fs.writeFileSync(out, Buffer.alloc(20000, 0));
  }
}
`);
  fs.chmodSync(script, 0o755);
  return {
    pythonBin: process.execPath,
    runProcessFn: (binary, args, options) => require('../lib/museBridgeInfer').runProcess(binary, [script, ...args], options)
  };
}

function readFakeLog(logPath) {
  return fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('PDF pipeline: deleted media-lane exports are gone, new PDF exports exist', () => {
  const gone = [
    'fetchYoutubeClip', 'searchYoutubeCandidates', 'fetchAgentMediaCandidates',
    'fetchImageAsset', 'fetchWikimediaClip', 'fetchPexelsClip', 'makeGraphicFallback',
    'selectHeroShots', 'clipAttemptShare', 'createMediaSemaphore', 'resetStallRecoveryState',
    'mediaCacheLedger', 'searchBingImages', 'searchYandexImages', 'searchOpenverseImages',
    'searchDuckDuckGoImages', 'MEDIA_AGENT_SCHEMA', 'CLIP_ATTEMPT_SHARE',
    'GAMING_CLIP_ATTEMPT_SHARE', 'mediaPoolLiveness', 'waitForMediaPoolClaim',
    'sliceExtensionFits', 'heroVerdictWaitMs', 'pickWikimediaVideo', 'searchWikimediaVideos',
    'downloadAndTrimClipFile', 'downloadImageUrl', 'relaxedImageQueries',
  ];
  for (const name of gone) assert.equal(documentary[name], undefined, `${name} must be deleted`);
  const present = [
    'searchCommonsVideos', 'pickCommonsVideo', 'downloadClipDirect', 'verifyClipFile',
    'fetchCommonsClipPdf', 'fetchYoutubeDirectClipPdf', 'searchStillsPdf', 'fetchStillPdf',
    'loadMediaPlan', 'normalizeMediaPlan', 'simplifyQuery', 'resolveDocumentaryMedia',
    'trimDownloadedClip', 'probeClipFrames', 'isRelatedClipCandidate',
    'isRelatedImageCandidate', 'createImageRegistry', 'registerImageAsset',
    'detectFranchise', 'franchiseInSignal', 'isPdfSourcePaused',
    'pdfIsRateLimitText', 'pdfIsCandidate403Text', 'pdfClassifyDownloadError', 'notePdfCandidateFailure', 'notePdfClipSuccess', 'paceYoutubeExtraction',
    'deriveNicheAnchors', 'hasNicheSignal', 'anchorQuery',
    'ensureVideoPlannedStillsMove',
  ];
  for (const name of present) assert.equal(typeof documentary[name], 'function', `${name} must exist`);
  assert.equal(documentary.PDF_CANDIDATE_FAILURE_LIMIT, 8, 'source stops after 8 consecutive candidate failures');
});

test('PDF pipeline: source forbids impersonation, ytsearch, engine walks, egress pool', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'adapters', 'documentary.js'), 'utf8');
  assert.doesNotMatch(src, /ytsearch\d*:/, 'no yt-dlp search invocation');
  assert.doesNotMatch(src, /['"]--impersonate['"]/, 'no --impersonate flag');
  assert.doesNotMatch(src, /'youtube:[^']*(player_client|po_token|visitor_data)/, 'no forced client/token/visitor extractor-args');
  assert.match(src, /youtube:skip=translated_subs;lang=en/, 'only legitimate extractor-args');
  assert.doesNotMatch(src, /MUSE_EGRESS_SEARCH_SLOTS/, 'no egress pool machinery');
  assert.doesNotMatch(src, /fetchAgentMediaCandidates|mediaPoolLiveness|makeGraphicFallback|mediaCacheLedger|stallRecovery|stallWatchdog/, 'no agent-recovery / ledger / stall machinery');
  assert.doesNotMatch(src, /require\(['"]\.\.\/lib\/mediaCacheLedger['"]\)/, 'no ledger require');
});

test('mediaBudgets: PDF timeouts only — no egress slots, no clip share', () => {
  const b = documentary.mediaBudgets();
  assert.equal(b.ytDownloadTimeoutMs, 300000); // Dec 29 landfix: extraction sleeps + 100MiB at ~2.3MiB/s blew 150s
  assert.equal(b.ytSocketTimeoutSec, 15);
  assert.ok(b.stillSearchTimeoutMs > 0);
  assert.ok(b.commonsSearchTimeoutMs > 0);
  assert.equal(b.sourceCooldownMs, undefined, 'no cool-down: a 429 stops the source for the build (PDF §6), it does not pause-and-retry');
  assert.equal(b.egressSearchSlots, undefined);
  assert.equal(b.clipAttemptShare, undefined);
  assert.equal(b.clipShare, undefined);
});

test('pickCommonsVideo: prefers smallest sufficient HD derivative, rejects short clips', () => {
  const page = {
    title: 'File:Test.webm',
    videoinfo: [{
      url: 'https://upload.wikimedia.org/test.webm',
      width: 1920, height: 1080, duration: 30, mime: 'video/webm',
      descriptionurl: 'https://commons.wikimedia.org/wiki/File:Test.webm',
      derivatives: [
        { src: 'https://upload.wikimedia.org/test-640.webm', width: 640 },
        { src: 'https://upload.wikimedia.org/test-1280.webm', width: 1280 },
        { src: 'https://upload.wikimedia.org/test-1920.webm', width: 1920 },
      ],
    }],
  };
  const picked = documentary.pickCommonsVideo(page);
  assert.equal(picked.url, 'https://upload.wikimedia.org/test-1280.webm', 'smallest >=1280w derivative, not widest');
  assert.equal(picked.source, 'https://commons.wikimedia.org/wiki/File:Test.webm');
  assert.equal(documentary.pickCommonsVideo({ videoinfo: [{ url: 'https://x/y.webm', duration: 2 }] }), null);
  assert.equal(documentary.pickCommonsVideo({ videoinfo: [] }), null);
  const noDeriv = { title: 'File:Solo.mp4', videoinfo: [{ url: 'https://upload.wikimedia.org/solo.mp4', width: 640, height: 360, duration: 10, derivatives: [] }] };
  assert.equal(documentary.pickCommonsVideo(noDeriv).url, 'https://upload.wikimedia.org/solo.mp4');
});

test('searchCommonsVideos: 429 stops the source, 500 is a miss, success picks videos', async () => {
  const seen = [];
  const fetch429 = async (url) => { seen.push(url); return { ok: false, status: 429 }; };
  await assert.rejects(
    () => documentary.searchCommonsVideos('gta vi map', { fetchFn: fetch429 }),
    (err) => err.pdfSourceStopped === 'wikimedia',
  );
  assert.match(seen[0], /commons\.wikimedia\.org\/w\/api\.php/);
  assert.match(seen[0], /filetype/);
  assert.doesNotMatch(seen[0], /ytsearch/);

  const fetch500 = async () => ({ ok: false, status: 500 });
  assert.deepEqual(await documentary.searchCommonsVideos('gta vi map', { fetchFn: fetch500 }), []);

  // An API-level 403 stops the source too (PDF §6/§10) — this is
  // the Commons API itself, not one candidate file, so the
  // candidate-403 ladder does not apply here.
  const fetch403 = async () => ({ ok: false, status: 403 });
  await assert.rejects(
    () => documentary.searchCommonsVideos('gta vi map', { fetchFn: fetch403 }),
    (err) => err.pdfSourceStopped === 'wikimedia',
  );

  const fetchOk = async (url) => String(url).includes('list=search')
    ? { ok: true, json: async () => ({ query: { search: [{ title: 'File:Test.webm' }] } }) }
    : ({
    ok: true,
    json: async () => ({
      query: { pages: { 1: {
        title: 'File:Test.webm',
        videoinfo: [{
          url: 'https://upload.wikimedia.org/test.webm', width: 1920, height: 1080,
          duration: 30, mime: 'video/webm',
          descriptionurl: 'https://commons.wikimedia.org/wiki/File:Test.webm',
          derivatives: [{ src: 'https://upload.wikimedia.org/test-1280.webm', width: 1280 }],
        }],
      } } },
    }),
  });
  const videos = await documentary.searchCommonsVideos('gta vi map', { fetchFn: fetchOk });
  assert.equal(videos.length, 1);
  assert.equal(videos[0].url, 'https://upload.wikimedia.org/test-1280.webm');
});

test('downloadClipDirect: YouTube muted H264 <=720p, JS runtime node, 32MB cap', async () => {
  const dir = tmp();
  const prevLog = process.env.FAKE_YTDLP_LOG;
  const prevFixture = process.env.FAKE_YTDLP_FIXTURE;
  try {
    const fixture = path.join(dir, 'real-12s.mp4');
    await makeTestVideo(fixture, { duration: 12, width: 1280, height: 720 });
    const logPath = path.join(dir, 'argv.log');
    fs.writeFileSync(logPath, '');
    process.env.FAKE_YTDLP_LOG = logPath;
    process.env.FAKE_YTDLP_FIXTURE = fixture;
    const fake = writeFakeYtdlp(dir);
    const rawStem = path.join(dir, 'shot-1');
    const out = await documentary.downloadClipDirect(
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ', rawStem,
      { ...fake, timeoutMs: 30000 },
    );
    assert.ok(out && out.endsWith('.mp4'), 'produces a raw file');
    assert.ok(fs.statSync(out).size >= 16384);
    const probe = await ffprobeJson(out);
    assert.ok(probe.streams.some((s) => s.codec_type === 'video'), 'landed file has a video stream');
    const calls = readFakeLog(logPath);
    assert.equal(calls.length, 1);
    const args = calls[0];
    assert.deepEqual(args.slice(0, 2), ['-m', 'yt_dlp']);
    assert.ok(args.includes('--no-cookies'));
    assert.ok(args.includes('--no-playlist'));
    assert.deepEqual(args.slice(args.indexOf('--retries'), args.indexOf('--retries') + 2), ['--retries', '1'], 'modest retries');
    assert.deepEqual(args.slice(args.indexOf('--fragment-retries'), args.indexOf('--fragment-retries') + 2), ['--fragment-retries', '2']);
    assert.deepEqual(args.slice(args.indexOf('--concurrent-fragments'), args.indexOf('--concurrent-fragments') + 2), ['--concurrent-fragments', '1']);
    assert.ok(!args.includes('--limit-rate'), 'no limit-rate folklore');
    assert.ok(args[args.indexOf('--js-runtimes') + 1].startsWith('node:'), 'Node JS runtime for EJS');
    assert.equal(args[args.indexOf('--extractor-args') + 1], 'youtube:skip=translated_subs;lang=en');
    assert.deepEqual(args.slice(args.indexOf('--sleep-requests'), args.indexOf('--sleep-requests') + 2), ['--sleep-requests', '0.5']);
    // Duration pre-check: a long YouTube video is skipped from its
    // metadata, never fully downloaded for an 8s cut (TC039 paid
    // for three 30-43 min downloads, then rejected each).
    assert.deepEqual(args.slice(args.indexOf('--match-filter'), args.indexOf('--match-filter') + 2), ['--match-filter', 'duration <= 900']);
    // PDF §6 (minus the excluded impersonation flags): full download,
    // one attempt, ≤720p, no --download-sections. YouTube serves no
    // combined formats any more (verified live Dec 5 2026:
    // `best[height<=720]` matches nothing for the GTA VI trailer),
    // so the format is best ≤720p video + best audio merged to one
    // mp4 — with NO `/b` fallback, which is what could resolve to
    // an audio-only format when the video list was throttled.
    assert.equal(args[args.indexOf('-f') + 1], 'bv[vcodec^=avc][height<=720]/bv[height<=720]/b[height<=720]/bv/b', 'muted H.264 <=720p, video-only');
    assert.deepEqual(args.slice(args.indexOf('--max-filesize'), args.indexOf('--max-filesize') + 2), ['--max-filesize', '33554432'], '32MB cap');
    assert.equal(args[args.indexOf('-S') + 1], 'res:720,proto,vcodec:h264');
    assert.ok(!args.includes('--merge-output-format'), 'muted needs no merge');
    assert.ok(!args.includes('--download-sections'), 'no section without a section plan');
    assert.equal(args[args.length - 1], 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    // Soundbite: audio merged back in.
    await documentary.downloadClipDirect(
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ', path.join(dir, 'shot-2'),
      { ...fake, timeoutMs: 30000, soundbite: true },
    );
    const biteArgs = readFakeLog(logPath)[1];
    assert.equal(biteArgs[biteArgs.indexOf('-f') + 1], 'bv[vcodec^=avc][height<=720]+ba/bv[height<=720]+ba/b[height<=720]/b');
    assert.ok(biteArgs.includes('--merge-output-format'), 'soundbite merges audio');
    assert.ok(!args.some((a) => /impersonate|ytsearch|player_client|po_token|--cookies/.test(a)), 'no impersonation/search/cookies flags');
  } finally {
    if (prevLog === undefined) delete process.env.FAKE_YTDLP_LOG; else process.env.FAKE_YTDLP_LOG = prevLog;
    if (prevFixture === undefined) delete process.env.FAKE_YTDLP_FIXTURE; else process.env.FAKE_YTDLP_FIXTURE = prevFixture;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadClipDirect: audio-only download is REJECTED at download time (Leonida fixture)', async () => {
  const dir = tmp();
  const prevLog = process.env.FAKE_YTDLP_LOG;
  const prevFixture = process.env.FAKE_YTDLP_FIXTURE;
  try {
    // Leonida job r_mxa61kgmc82sx2: the clip lane downloaded 25 files
    // into footage-raw, but EVERY one is audio-only Opus — no video
    // stream. The old code counted them as landed (size >16KB) and
    // verifyClipFile silently discarded each one, so the manifest
    // read 0 clips / 128 images with no alarm. The fixture below is
    // one of those real files — do not re-download it.
    const leonidaAudioOnly = path.join(__dirname, '..', 'work', 'r_mxa61kgmc82sx2', 'documentary-project', 'footage-raw', 'shot-3-pass1-0.mp4');
    const fixtureCopy = path.join(dir, 'leonida-audio-only.mp4');
    if (fs.existsSync(leonidaAudioOnly)) fs.copyFileSync(leonidaAudioOnly, fixtureCopy);
    else await execFileAsync('ffmpeg', ['-v', 'error', '-f', 'lavfi',
      '-i', 'sine=frequency=440:duration=8', '-vn', '-c:a', 'libopus', fixtureCopy]);
    assert.ok(fs.statSync(fixtureCopy).size > 16384);
    const fixtureProbe = await ffprobeJson(fixtureCopy);
    assert.ok(!fixtureProbe.streams.some((s) => s.codec_type === 'video'), 'fixture must have no video stream');
    assert.ok(fixtureProbe.streams.some((s) => s.codec_type === 'audio'), 'fixture must have an audio stream');
    const logPath = path.join(dir, 'argv.log');
    fs.writeFileSync(logPath, '');
    process.env.FAKE_YTDLP_LOG = logPath;
    process.env.FAKE_YTDLP_FIXTURE = fixtureCopy;
    const fake = writeFakeYtdlp(dir);
    const rawStem = path.join(dir, 'shot-3');
    const out = await documentary.downloadClipDirect(
      'https://www.youtube.com/watch?v=QdBZY2fkU-0', rawStem,
      { ...fake, timeoutMs: 30000 },
    );
    assert.equal(out, null, 'audio-only file is a failed download, not a landed clip');
    assert.ok(!fs.existsSync(`${rawStem}.mp4`), 'the rejected file is deleted, not left behind');
    assert.ok(fs.existsSync(fixtureCopy), 'the fixture itself is untouched');
  } finally {
    if (prevLog === undefined) delete process.env.FAKE_YTDLP_LOG; else process.env.FAKE_YTDLP_LOG = prevLog;
    if (prevFixture === undefined) delete process.env.FAKE_YTDLP_FIXTURE; else process.env.FAKE_YTDLP_FIXTURE = prevFixture;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadClipDirect: Commons smallest >=720p capped 1080p full download; a 429 stops the source', async () => {
  const dir = tmp();
  const prevLog = process.env.FAKE_YTDLP_LOG;
  const prevErr = process.env.FAKE_YTDLP_STDERR;
  const prevFixture = process.env.FAKE_YTDLP_FIXTURE;
  try {
    const fixture = path.join(dir, 'real-12s.mp4');
    await makeTestVideo(fixture, { duration: 12, width: 1280, height: 720 });
    const logPath = path.join(dir, 'argv.log');
    fs.writeFileSync(logPath, '');
    process.env.FAKE_YTDLP_LOG = logPath;
    process.env.FAKE_YTDLP_FIXTURE = fixture;
    const fake = writeFakeYtdlp(dir);
    const out = await documentary.downloadClipDirect(
      'https://upload.wikimedia.org/test.webm', path.join(dir, 'commons-1'),
      { ...fake, timeoutMs: 30000 },
    );
    assert.ok(out && out.endsWith('.mp4'));
    const args = readFakeLog(logPath)[0];
    // /best fallback: .ogv/no-height formats match nothing under
    // best[height<=720] alone (clip-supply format-miss fix).
    assert.equal(args[args.indexOf('-f') + 1], 'best[height>=720][height<=1080]/best[height<=1080]/best');
    // Wikimedia 403s yt-dlp's default Chrome UA on upload.wikimedia.org;
    // automated clients must identify themselves (Dec 11 2026 proof:
    // descriptive UA 206, browser UA 403 on the same URL).
    assert.equal(args[args.indexOf('--user-agent') + 1], 'VidzeoMuseDocumentary/1.0');
    assert.ok(!args.includes('--download-sections'), 'Commons has no section download');
    assert.ok(!args.includes('--match-filter'), 'Commons has no duration filter (a direct file URL carries no duration metadata for it to read)');

    // 429 path: fake exits 1 printing a 429 to stderr.
    const dir2 = tmp();
    const log2 = path.join(dir2, 'argv.log');
    fs.writeFileSync(log2, '');
    process.env.FAKE_YTDLP_LOG = log2;
    process.env.FAKE_YTDLP_STDERR = 'ERROR: HTTP Error 429: Too Many Requests';
    const fake429 = writeFakeYtdlp(dir2, { failWith429: true });
    try {
      await assert.rejects(
        () => documentary.downloadClipDirect(
          'https://www.youtube.com/watch?v=dQw4w9WgXcQ', path.join(dir2, 's'),
          { ...fake429, timeoutMs: 30000 },
        ),
        (err) => err.pdfSourceStopped === 'youtube',
      );
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }

    // 403 path: a Commons candidate download 403 is candidate-
    // specific, NOT a source stop (Dec 27 clip-yield fix) — the
    // ladder marks this candidate dead and tries the next one,
    // stopping Wikimedia only after 3 distinct candidate 403s.
    const dir3 = tmp();
    const log3 = path.join(dir3, 'argv.log');
    fs.writeFileSync(log3, '');
    process.env.FAKE_YTDLP_LOG = log3;
    process.env.FAKE_YTDLP_STDERR = 'ERROR: [generic] test.webm.480p.vp9: Unable to download webpage: HTTP Error 403: Forbidden';
    const fake403 = writeFakeYtdlp(dir3, { failWith429: true });
    try {
      await assert.rejects(
        () => documentary.downloadClipDirect(
          'https://upload.wikimedia.org/test.webm', path.join(dir3, 's'),
          { ...fake403, timeoutMs: 30000 },
        ),
        (err) => err.pdfCandidate403 === 'wikimedia' && err.pdfSourceStopped === undefined,
      );
    } finally {
      fs.rmSync(dir3, { recursive: true, force: true });
    }
  } finally {
    if (prevLog === undefined) delete process.env.FAKE_YTDLP_LOG; else process.env.FAKE_YTDLP_LOG = prevLog;
    if (prevErr === undefined) delete process.env.FAKE_YTDLP_STDERR; else process.env.FAKE_YTDLP_STDERR = prevErr;
    if (prevFixture === undefined) delete process.env.FAKE_YTDLP_FIXTURE; else process.env.FAKE_YTDLP_FIXTURE = prevFixture;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyClipFile + trimDownloadedClip: ffprobe verify, ffmpeg trim spec 8-12s 1080p 24fps muted', async () => {
  const dir = tmp();
  try {
    const raw = path.join(dir, 'raw.mp4');
    await makeTestVideo(raw, { duration: 20, width: 1280, height: 720 });
    const good = await documentary.verifyClipFile(raw, 7);
    assert.equal(good.ok, true);
    assert.ok(good.duration >= 19 && good.duration <= 21, `duration ~20s, got ${good.duration}`);
    assert.ok(good.frames >= 500, `frames ~600, got ${good.frames}`);
    const text = path.join(dir, 'not-video.txt');
    fs.writeFileSync(text, Buffer.alloc(20000, 65));
    assert.equal((await documentary.verifyClipFile(text, 7)).ok, false);
    assert.equal((await documentary.verifyClipFile(path.join(dir, 'missing.mp4'), 7)).ok, false);

    const dest = path.join(dir, 'cut.mp4');
    assert.equal(await documentary.trimDownloadedClip(raw, dest, 8, 1920, 1080, {}), true);
    const probe = await ffprobeJson(dest);
    const video = probe.streams.find((s) => s.codec_type === 'video');
    assert.equal(video.width, 1920);
    assert.equal(video.height, 1080);
    assert.ok(Math.abs(Number(probe.format.duration) - 8) < 0.6, `trim ~8s, got ${probe.format.duration}`);
    assert.ok(!probe.streams.some((s) => s.codec_type === 'audio'), 'trim is muted');
    const [num, den] = video.r_frame_rate.split('/').map(Number);
    assert.ok(Math.abs(num / den - 24) < 1, `24fps standard, got ${video.r_frame_rate}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('searchStillsPdf: parses image-search JSON, drops entries without media_url', async () => {
  const payload = JSON.stringify({ results: [
    { media_url: 'https://example.com/a.jpg', page_url: 'https://example.com/p1', description: 'A', title: 'A pic' },
    { page_url: 'https://example.com/p2', description: 'no media url' },
    { media_url: 'https://example.com/b.png', page_url: '', description: '', title: '' },
  ] });
  const runFn = async () => ({ stdout: payload, stderr: '' });
  const out = await documentary.searchStillsPdf('gta vi map', { runFn });
  assert.equal(out.length, 2);
  assert.equal(out[0].url, 'https://example.com/a.jpg');
  assert.equal(out[0].pageUrl, 'https://example.com/p1');
  assert.equal(out[0].description, 'A');
  assert.equal(out[1].url, 'https://example.com/b.png');
  assert.deepEqual(await documentary.searchStillsPdf('x', { runFn: async () => ({ stdout: 'not json', stderr: '' }) }), []);
  assert.deepEqual(await documentary.searchStillsPdf('x', { runFn: async () => { throw new Error('boom'); } }), []);
});

test('fetchStillPdf: curl downloads a real JPEG from a local server; zero-repeat holds', async () => {
  const jpegA = Buffer.alloc(9000, 0);
  jpegA[0] = 0xff; jpegA[1] = 0xd8; jpegA[2] = 0xff;
  const jpegB = Buffer.from(jpegA); jpegB[100] = 7;
  const server = http.createServer((req, res) => {
    if (req.url === '/a.jpg') { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); res.end(jpegA); }
    else if (req.url === '/b.jpg') { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); res.end(jpegB); }
    else if (req.url === '/c.jpg') { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); res.end(jpegA); }
    else if (req.url === '/bad.txt') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('hello, not an image'); }
    else { res.writeHead(404); res.end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = tmp();
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const projectDir = makeWork(dir);
    const registry = documentary.createImageRegistry();
    const budgets = documentary.mediaBudgets();
    const ctx = (searchStillsFn) => ({
      job: { title: 'Panama Canal', topicTag: 'panama' },
      imageRegistry: registry, projectDir, budgets,
      overrides: { searchStillsFn },
    });
    const first = await documentary.fetchStillPdf(
      'panama canal locks',
      path.join(projectDir, 'public', 'images', 'shot-1-pass1'),
      ctx(async () => [{ url: `${base}/a.jpg`, title: 'Panama Canal' }]),
    );
    assert.ok(first, 'first still lands');
    assert.equal(first.assetType, 'image');
    assert.equal(first.assetPath, 'images/shot-1-pass1.jpg');
    assert.ok(fs.statSync(path.join(projectDir, 'public', first.assetPath)).size >= 8192);

    // Same URL again is skipped (URL claimed); the next distinct still wins.
    const second = await documentary.fetchStillPdf(
      'panama canal locks',
      path.join(projectDir, 'public', 'images', 'shot-2-pass1'),
      ctx(async () => [{ url: `${base}/a.jpg`, title: 'Panama Canal' }, { url: `${base}/b.jpg`, title: 'Panama Canal' }]),
    );
    assert.ok(second, 'second still lands from the next candidate');
    assert.equal(second.source, `${base}/b.jpg`);

    // Same BYTES at a different URL is rejected by the md5 registry.
    const dup = await documentary.fetchStillPdf(
      'panama canal locks',
      path.join(projectDir, 'public', 'images', 'shot-3-pass1'),
      ctx(async () => [{ url: `${base}/c.jpg`, title: 'Panama Canal' }]),
    );
    assert.equal(dup, null, 'byte-identical still is a repeat, not a new asset');

    // A non-image body is rejected.
    const bad = await documentary.fetchStillPdf(
      'panama canal locks',
      path.join(projectDir, 'public', 'images', 'shot-4-pass1'),
      ctx(async () => [{ url: `${base}/bad.txt`, title: 'Panama Canal' }]),
    );
    assert.equal(bad, null, 'text body is not a still');
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadMediaPlan / normalizeMediaPlan / simplifyQuery', () => {
  const dir = tmp();
  try {
    const plan = {
      youtube: { 0: ['https://www.youtube.com/watch?v=AAA11111111'], 2: 'https://www.youtube.com/watch?v=BBB22222222' },
      youtubeUrls: ['https://www.youtube.com/watch?v=CCC33333333'],
      commons: { 1: ['https://commons.wikimedia.org/wiki/File:X.webm'] },
    };
    fs.writeFileSync(path.join(dir, 'media-plan.json'), JSON.stringify(plan));
    const loaded = documentary.loadMediaPlan(dir, {});
    assert.deepEqual(loaded.youtubeByShot.get('0'), ['https://www.youtube.com/watch?v=AAA11111111']);
    assert.deepEqual(loaded.youtubeByShot.get('2'), ['https://www.youtube.com/watch?v=BBB22222222']);
    assert.deepEqual(loaded.youtubeUrls, ['https://www.youtube.com/watch?v=CCC33333333']);
    assert.deepEqual(loaded.commonsByShot.get('1'), ['https://commons.wikimedia.org/wiki/File:X.webm']);
    const fromOverrides = documentary.loadMediaPlan(dir, { mediaPlan: { youtubeUrls: ['https://www.youtube.com/watch?v=DDD44444444'] } });
    assert.deepEqual(fromOverrides.youtubeUrls, ['https://www.youtube.com/watch?v=DDD44444444']);
    const empty = documentary.loadMediaPlan(path.join(dir, 'no-such-dir'), {});
    assert.equal(empty.youtubeUrls.length, 0);
    assert.equal(empty.youtubeByShot.size, 0);
    assert.equal(documentary.simplifyQuery('The GTA VI map of Leonida in 2026'), 'gta vi map leonida 2026');
    assert.equal(documentary.simplifyQuery(''), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchYoutubeDirectClipPdf: plan URLs only, wrong-game title rejected, IDs deduped', async () => {
  const dir = tmp();
  try {
    const projectDir = makeWork(dir);
    const raw = path.join(dir, 'real-12s.mp4');
    await makeTestVideo(raw, { duration: 12, width: 1280, height: 720 });
    const downloads = [];
    const ctx = {
      job: { title: 'GTA VI: Inside Leonida', topicTag: 'gta-vi' },
      topicTag: 'gta-vi',
      usedVideoIds: new Set(), usedMediaUrls: new Set(),
      pythonBin: 'python3', renderWidth: 1920, renderHeight: 1080,
      budgets: documentary.mediaBudgets(),
      overrides: { downloadClipFn: async (url) => { downloads.push(url); return raw; } },
    };
    const dest = path.join(projectDir, 'public', 'footage', 'shot-1.mp4');
    const got = await documentary.fetchYoutubeDirectClipPdf([
      { url: 'https://www.youtube.com/watch?v=VICE2002AAA', title: 'GTA Vice City 2002 full walkthrough' },
      { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'GTA VI official trailer' },
    ], dest, path.join(projectDir, 'footage-raw', 'shot-1'), 8, ctx);
    assert.ok(got, 'a related plan URL lands');
    assert.equal(got.source, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    assert.equal(got.videoId, 'dQw4w9WgXcQ');
    assert.deepEqual(downloads, ['https://www.youtube.com/watch?v=dQw4w9WgXcQ'], 'wrong-game title never downloaded');
    assert.ok(fs.existsSync(dest), 'trimmed cut written');
    const probe = await ffprobeJson(dest);
    // Candidate trim is ultrafast/native (<=1280 wide); the ladder
    // finalizes accepted clips from raw at full 1920 (clip-supply).
    assert.equal(got.candidateTrim, true);
    assert.ok(probe.streams.find((s) => s.codec_type === 'video').width <= 1280);

    // Second call with the same ctx: the ID is already used, nothing re-downloads.
    const again = await documentary.fetchYoutubeDirectClipPdf([
      { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'GTA VI official trailer' },
    ], dest, path.join(projectDir, 'footage-raw', 'shot-1b'), 8, ctx);
    assert.equal(again, null);
    assert.equal(downloads.length, 1, 'no re-download of a used video ID');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function resolveWithStubs(dir, shots, { job, stubs, mediaPlan, extraOverrides } = {}) {
  const projectDir = makeWork(dir);
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const checkpointPath = path.join(dir, 'media-checkpoint.json');
  const calls = { commons: 0, youtube: 0, still: 0, stock: 0, youtubeUrls: [] };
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
      calls.youtubeUrls.push(...planUrls);
      if (stubs?.youtube) {
        const res = await stubs.youtube(planUrls, clipFile);
        if (res) writeClip(clipFile);
        return res;
      }
      return null;
    },
    stockVideoFn: async (query, clipFile) => {
      calls.stock += 1;
      if (stubs?.stock) {
        const res = await stubs.stock(query, clipFile);
        if (res) writeClip(clipFile);
        return res;
      }
      return null;
    },
    ...(extraOverrides || {}),
    stillFn: async (query, imgStem) => {
      calls.still += 1;
      if (stubs?.still) return stubs.still(query, imgStem);
      return null;
    },
  };
  const result = await documentary.resolveDocumentaryMedia({
    shots, projectDir, workDir,
    job: job || { jobId: 'test-pdf', title: 'GTA VI: Inside Leonida' },
    topicTag: 'gta-vi', pythonBin: 'python3',
    renderWidth: 1920, renderHeight: 1080,
    onProgress: () => {}, mediaCheckpointPath: checkpointPath,
    inputDigest: 'test-digest', overrides,
  });
  return { result, calls, projectDir, checkpointPath };
}

test('resolveDocumentaryMedia: clip_source_order youtube -> commons -> archive -> stock -> still, provenance per shot', async () => {
  const dir = tmp();
  try {
    const { result, calls, checkpointPath } = await resolveWithStubs(dir, [
      shot(0, 'gta vi leonida map aerial', 'hook'),
      shot(1, 'gta vi vice city streets', 'context'),
      shot(2, 'gta vi jason lucia', 'beat'),
    ], {
      mediaPlan: { youtubeUrls: ['https://www.youtube.com/watch?v=dQw4w9WgXcQ'] },
      stubs: {
        commons: async (query) => (query.includes('leonida') ? { source: 'https://commons.wikimedia.org/wiki/File:Leonida.webm', videoId: 'commons-leonida' } : null),
        youtube: async (planUrls, clipFile) => (clipFile.includes('shot-2') ? { source: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', videoId: 'dQw4w9WgXcQ' } : null),
        still: async (query, imgStem) => {
          const dest = `${imgStem}.jpg`;
          fs.writeFileSync(dest, Buffer.alloc(2048, 2));
          return { assetType: 'image', assetPath: `images/${path.basename(dest)}`, source: 'https://example.com/still3.jpg' };
        },
      },
    });
    assert.equal(result.videoShotCount, 2);
    assert.equal(result.imageShotCount, 1);
    assert.equal(result.graphicShotCount, 0, 'no graphics, ever');
    assert.equal(result.mediaSources.length, 3);
    assert.deepEqual(result.clipIndices, [0, 1]);
    assert.deepEqual(result.heroIndices, [0, 1]);
    // clip_source_order: YouTube first (all 3 shots, lands shot 2),
    // Commons second (shots 1+3, lands shot 1), archive/stock
    // exhausted before the still on shot 3.
    assert.deepEqual(calls, { commons: 3, youtube: 6, still: 1, stock: 0, youtubeUrls: Array(6).fill('https://www.youtube.com/watch?v=dQw4w9WgXcQ') }, 'pass1 youtube x3 + re-source x1, commons x2; clip-retry of still shot youtube+re-source+commons');
    assert.equal(result.mediaReport.length, 3);
    assert.equal(result.mediaReport[0].source, 'https://commons.wikimedia.org/wiki/File:Leonida.webm');
    assert.equal(result.mediaReport[0].assetType, 'video');
    assert.equal(result.mediaReport[1].source, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    assert.equal(result.mediaReport[2].assetType, 'image');
    // Provenance (PDF §8): the clip attempts behind each shot are recorded.
    assert.ok(Array.isArray(result.mediaReport[0].clipAttempts), 'clip attempts recorded');
    assert.equal(result.mediaReport[0].clipAttempts[0].rung, 'youtube');
    assert.ok(result.mediaReport[0].clipAttempts.some((a) => a.rung === 'commons' && a.outcome.startsWith('landed')));
    assert.ok(result.mediaReport.every((r) => r.missed === false));
    assert.deepEqual(result.mediaMisses, []);
    const saved = JSON.parse(fs.readFileSync(checkpointPath, 'utf8'));
    assert.equal(Object.keys(saved.shots).length, 3);
    assert.equal(saved.shots['0'].assetPath, 'footage/shot-1.mp4');
    assert.match(saved.shots['2'].assetPath, /^images\/shot-3-(spec-)?pass1\.jpg$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveDocumentaryMedia: one 429 stops Commons for the build (PDF §6), YouTube/still continue', async () => {
  const dir = tmp();
  try {
    let commonsCalls = 0;
    const { result } = await resolveWithStubs(dir, [
      shot(0, 'gta vi leonida map', 'hook'),
      shot(1, 'gta vi streets', 'context'),
    ], {
      mediaPlan: { youtubeUrls: ['https://www.youtube.com/watch?v=dQw4w9WgXcQ'] },
      stubs: {
        commons: async () => {
          commonsCalls += 1;
          const err = new Error('PDF media: source wikimedia stopped for this build (HTTP 429)');
          err.pdfSourceStopped = 'wikimedia';
          throw err;
        },
        // Commons is rung 1 (PDF §5): it is tried for shot 1 first —
        // where the 429 pauses it — then YouTube lands shot 2.
        youtube: async (planUrls, clipFile) => (clipFile.includes('shot-2') ? { source: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', videoId: 'dQw4w9WgXcQ' } : null),
      },
    });
    assert.ok(commonsCalls >= 1 && commonsCalls <= 2, `Commons in-flight bounded by lanes, never re-opened in pass 2, got ${commonsCalls}`);
    assert.equal(result.videoShotCount, 2);
    assert.equal(result.graphicShotCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('block classification: 429 is a source stop, one 403 is candidate-specific', () => {
  const rate = documentary.pdfIsRateLimitText;
  const candidate = documentary.pdfIsCandidate403Text;
  assert.equal(rate('ERROR: HTTP Error 429: Too Many Requests'), true);
  assert.equal(rate('429 Too Many Requests'), true);
  assert.equal(rate('ERROR: [generic] x.webm: Unable to download webpage: HTTP Error 403: Forbidden'), false);
  assert.equal(candidate('ERROR: [generic] x.webm: Unable to download webpage: HTTP Error 403: Forbidden'), true);
  assert.equal(candidate('HTTP 403'), true);
  assert.equal(candidate('ERROR: HTTP Error 429: Too Many Requests'), false);
  // Both codes in one output: throttling wins, never candidate.
  assert.equal(candidate('HTTP Error 403 after HTTP Error 429'), false);
  assert.equal(rate('ERROR: Video unavailable'), false);
  assert.equal(candidate('ERROR: HTTP Error 404: Not Found'), false);
  assert.equal(candidate(''), false);
  assert.equal(candidate(null), false);
  // Taxonomy (evidence review section 3).
  const classify = documentary.pdfClassifyDownloadError;
  assert.equal(classify("ERROR: Sign in to confirm you're not a bot"), 'stop');
  assert.equal(classify("ERROR: This content isn't available, try again later"), 'stop');
  assert.equal(classify('ERROR: HTTP Error 429: Too Many Requests'), 'stop');
  assert.equal(classify('ERROR: Private video'), 'permanent');
  assert.equal(classify('ERROR: Join this channel to get access to members-only content'), 'permanent');
  assert.equal(classify('ERROR: Sign in to confirm your age'), 'permanent');
  assert.equal(classify('ERROR: The uploader has not made this video available in your country'), 'permanent');
  assert.equal(classify('ERROR: Requested format is not available'), 'candidate');
  assert.equal(classify('WARNING: client https formats require a GVS PO Token which was not provided'), 'candidate');
  assert.equal(classify('ERROR: unable to download video data: HTTP Error 403: Forbidden'), 'candidate');
  assert.equal(classify('ERROR: Video unavailable'), 'candidate');
  assert.equal(classify('ERROR: No supported JavaScript runtime could be found'), 'config');
  assert.equal(classify('ERROR: HTTP Error 404: Not Found'), null);
  assert.equal(documentary.pdfIsJsSolverWarningText('WARNING: Signature solving failed: Some formats may be missing'), true);
  assert.equal(documentary.pdfIsJsSolverWarningText('ERROR: Video unavailable'), false);
  // Streak: consecutive failures, success resets; lazy ctx.
  const ctx = {};
  assert.equal(documentary.notePdfCandidateFailure(ctx, 'youtube'), 1);
  assert.equal(documentary.notePdfCandidateFailure(ctx, 'youtube'), 2);
  documentary.notePdfClipSuccess(ctx, 'youtube');
  assert.equal(documentary.notePdfCandidateFailure(ctx, 'youtube'), 1, 'landed clip resets streak');
  assert.equal(documentary.notePdfCandidateFailure(ctx, 'wikimedia'), 1);
});

function candidate403Ctx(dir, raw, downloads, failIds) {
  return {
    job: { title: 'GTA VI: Inside Leonida', topicTag: 'gta-vi' },
    topicTag: 'gta-vi',
    usedVideoIds: new Set(), usedMediaUrls: new Set(),
    deadMediaUrls: new Set(), deadVideoIds: new Set(),
    pythonBin: 'python3', renderWidth: 1920, renderHeight: 1080,
    budgets: documentary.mediaBudgets(),
    ytPacingMs: 0,
    // No pdfFailureStreak on purpose: the ladder must lazy-init it.
    overrides: {
      downloadClipFn: async (url) => {
        downloads.push(url);
        const id = documentary.normalizeYoutubeVideoId(url);
        if (failIds.has(id)) {
          const err = new Error('ERROR: HTTP Error 403: Forbidden');
          err.pdfCandidateError = 'youtube';
          err.pdfErrorClass = failIds.get ? (failIds.get(id) || 'candidate') : 'candidate';
          throw err;
        }
        return raw;
      },
    },
  };
}

test('fetchYoutubeDirectClipPdf: two candidate 403s do not stop YouTube — the third candidate lands', async () => {
  const dir = tmp();
  try {
    const projectDir = makeWork(dir);
    const raw = path.join(dir, 'real-12s.mp4');
    await makeTestVideo(raw, { duration: 12, width: 1280, height: 720 });
    const urls = ['AAAAAAAAAAA', 'BBBBBBBBBBB', 'dQw4w9WgXcQ'].map((id) => ({
      url: `https://www.youtube.com/watch?v=${id}`, title: 'GTA VI official trailer',
    }));
    const downloads = [];
    const ctx = candidate403Ctx(dir, raw, downloads, new Set(['AAAAAAAAAAA', 'BBBBBBBBBBB']));
    const dest = path.join(projectDir, 'public', 'footage', 'shot-1.mp4');
    const rawStem = path.join(projectDir, 'footage-raw', 'shot-1');
    const got = await documentary.fetchYoutubeDirectClipPdf(urls, dest, rawStem, 8, ctx);
    assert.ok(got, 'the third candidate lands after two candidate 403s');
    assert.equal(got.videoId, 'dQw4w9WgXcQ');
    assert.deepEqual(downloads, urls.map((u) => u.url), 'each candidate tried once, in order, no same-URL retry');
    assert.ok(ctx.deadVideoIds.has('AAAAAAAAAAA') && ctx.deadVideoIds.has('BBBBBBBBBBB'), '403 candidates are dead for the build');
    assert.equal(ctx.pdfFailureStreak.get('youtube'), 0, 'landed clip reset the streak');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchYoutubeDirectClipPdf: 7 consecutive candidate failures do not stop YouTube, the 8th does', async () => {
  const dir = tmp();
  try {
    const projectDir = makeWork(dir);
    const raw = path.join(dir, 'real-12s.mp4');
    await makeTestVideo(raw, { duration: 12, width: 1280, height: 720 });
    const ids = ['AAAAAAAAAAA','BBBBBBBBBBB','CCCCCCCCCCC','DDDDDDDDDDD','EEEEEEEEEEE','FFFFFFFFFFF','GGGGGGGGGGG','HHHHHHHHHHH','IIIIIIIIIII'];
    const mk = (list) => list.map((id) => ({ url: `https://www.youtube.com/watch?v=${id}`, title: 'GTA VI official trailer' }));
    const downloads = [];
    const ctx = candidate403Ctx(dir, raw, downloads, new Set(ids));
    const dest = path.join(projectDir, 'public', 'footage', 'shot-1.mp4');
    const rawStem = path.join(projectDir, 'footage-raw', 'shot-1');
    // Pool cap 5 per call (Dec 29): first call tries 5, returns null, no stop.
    assert.equal(await documentary.fetchYoutubeDirectClipPdf(mk(ids.slice(0, 6)), dest, rawStem, 8, ctx), null);
    assert.equal(downloads.length, 5, 'pool attempt cap is 5 per call');
    assert.equal(ctx.pdfFailureStreak.get('youtube'), 5);
    // Second call: failures 6-7 do not stop, 8th circuit-breaks;
    // the 9th candidate is never attempted.
    await assert.rejects(
      () => documentary.fetchYoutubeDirectClipPdf(mk(ids.slice(5)), dest, rawStem, 8, ctx),
      (err) => err.pdfSourceStopped === 'youtube',
    );
    assert.equal(downloads.length, 8);
    assert.equal(ctx.pdfFailureStreak.get('youtube'), 8);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchYoutubeDirectClipPdf: permanent errors blacklist the ID but never count toward the streak', async () => {
  const dir = tmp();
  try {
    const projectDir = makeWork(dir);
    const raw = path.join(dir, 'real-12s.mp4');
    await makeTestVideo(raw, { duration: 12, width: 1280, height: 720 });
    const fail = new Map([['AAAAAAAAAAA', 'permanent'], ['BBBBBBBBBBB', 'permanent'], ['CCCCCCCCCCC', 'candidate']]);
    const urls = [...fail.keys(), 'dQw4w9WgXcQ'].map((id) => ({ url: `https://www.youtube.com/watch?v=${id}`, title: 'GTA VI official trailer' }));
    const downloads = [];
    const ctx = candidate403Ctx(dir, raw, downloads, fail);
    const got = await documentary.fetchYoutubeDirectClipPdf(urls, path.join(projectDir, 'public', 'footage', 'shot-1.mp4'), path.join(projectDir, 'footage-raw', 'shot-1'), 8, ctx);
    assert.ok(got, 'good candidate lands after permanent + candidate failures');
    assert.ok(ctx.deadVideoIds.has('AAAAAAAAAAA') && ctx.deadVideoIds.has('BBBBBBBBBBB'));
    assert.equal(ctx.pdfFailureStreak.get('youtube'), 0, 'success reset; permanent never counted');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('paceYoutubeExtraction: min interval with jitter, zero disables', async () => {
  let now = 100000;
  const sleeps = [];
  const ctx = { ytPacingMs: 10000, nowFn: () => now, randomFn: () => 0, sleepFn: async (ms) => { sleeps.push(ms); now += ms; } };
  assert.equal(await documentary.paceYoutubeExtraction(ctx), 0, 'first extraction never waits');
  now += 3000;
  assert.equal(await documentary.paceYoutubeExtraction(ctx), 7000, 'waits out the 10s interval');
  assert.deepEqual(sleeps, [7000]);
  const off = { ytPacingMs: 0, nowFn: () => now, sleepFn: async () => { throw new Error('must not sleep'); } };
  assert.equal(await documentary.paceYoutubeExtraction(off), 0);
});

test('fetchYoutubeDirectClipPdf: a failed URL is dead for the build — the re-source round never re-downloads it', async () => {
  const dir = tmp();
  try {
    const projectDir = makeWork(dir);
    const raw = path.join(dir, 'real-12s.mp4');
    await makeTestVideo(raw, { duration: 12, width: 1280, height: 720 });
    const badUrl = 'https://www.youtube.com/watch?v=AAAAAAAAAAA';
    const goodUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    const downloads = [];
    const ctx = {
      job: { title: 'GTA VI: Inside Leonida', topicTag: 'gta-vi' },
      topicTag: 'gta-vi',
      usedVideoIds: new Set(), usedMediaUrls: new Set(),
      deadMediaUrls: new Set(), deadVideoIds: new Set(),
      pythonBin: 'python3', renderWidth: 1920, renderHeight: 1080,
      budgets: documentary.mediaBudgets(),
      overrides: {
        downloadClipFn: async (url) => {
          downloads.push(url);
          // The bad URL fails (null); the good one lands.
          return url === badUrl ? null : raw;
        },
      },
    };
    const dest = path.join(projectDir, 'public', 'footage', 'shot-1.mp4');
    const rawStem = path.join(projectDir, 'footage-raw', 'shot-1');
    const urls = [
      { url: badUrl, title: 'GTA VI official trailer' },
      { url: goodUrl, title: 'GTA VI official trailer 2' },
    ];
    // Rung 2: bad fails (dead), good lands.
    const got = await documentary.fetchYoutubeDirectClipPdf(urls, dest, rawStem, 8, ctx);
    assert.ok(got, 'the good URL lands');
    assert.equal(got.source, goodUrl);
    assert.deepEqual(downloads, [badUrl, goodUrl]);
    // Re-source round (same list, same ctx): the failed URL is
    // dead and the good ID is used — nothing re-downloads.
    const again = await documentary.fetchYoutubeDirectClipPdf(urls, dest, rawStem, 8, ctx);
    assert.equal(again, null, 'nothing left to try');
    assert.deepEqual(downloads, [badUrl, goodUrl], 'the failed URL is never re-downloaded');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchCommonsClipPdf: a failed candidate is never re-extracted for the next shot', async () => {
  const dir = tmp();
  try {
    const projectDir = makeWork(dir);
    const candidate = {
      url: 'https://upload.wikimedia.org/commons-test.webm',
      title: 'Panama Canal locks',
      duration: 30, width: 1280, height: 720, mime: 'video/webm',
      source: 'https://commons.wikimedia.org/wiki/File:Panama.webm',
    };
    let downloadCalls = 0;
    const ctx = {
      job: { title: 'Panama Canal', topicTag: 'panama' },
      topicTag: 'panama',
      usedMediaUrls: new Set(), deadMediaUrls: new Set(), deadVideoIds: new Set(),
      pythonBin: 'python3', renderWidth: 1920, renderHeight: 1080,
      budgets: documentary.mediaBudgets(),
      overrides: {
        // The Commons search keeps returning the same top file for
        // similar queries (TC039: one title, 41 attempts).
        searchCommonsFn: async () => [candidate],
        downloadClipFn: async () => { downloadCalls += 1; return null; },
      },
    };
    const dest = path.join(projectDir, 'public', 'footage', 'shot-1.mp4');
    const rawStem = path.join(projectDir, 'footage-raw', 'shot-1');
    assert.equal(await documentary.fetchCommonsClipPdf('panama canal locks', dest, rawStem, 8, ctx), null);
    assert.equal(downloadCalls, 1, 'first shot downloads the candidate once');
    // Next shot, same search result: the dead URL is skipped, not
    // re-extracted.
    assert.equal(await documentary.fetchCommonsClipPdf('panama canal ships', dest, rawStem, 8, ctx), null);
    assert.equal(downloadCalls, 1, 'the failed candidate is never attempted again in this build');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyClipFile: a long clip passes without a full frame decode (CZ012)', async () => {
  const dir = tmp();
  try {
    // A 130s clip: the old code decoded the whole file to count
    // frames (30s probe cap) and rejected valid mid-length clips
    // with frames=0 after paying the full download. The PDF's
    // check is a video stream + a sensible duration + a real size.
    const raw = path.join(dir, 'raw-130s.mp4');
    await makeTestVideo(raw, { duration: 130, width: 640, height: 360 });
    const good = await documentary.verifyClipFile(raw, 7);
    assert.equal(good.ok, true, 'a valid 130s clip verifies');
    assert.ok(good.duration >= 129 && good.duration <= 131, `duration ~130s, got ${good.duration}`);
    assert.ok(good.frames > 0, `frames reported, got ${good.frames}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveDocumentaryMedia: no media plan means the YouTube rung is skipped', async () => {
  const dir = tmp();
  try {
    const { result, calls } = await resolveWithStubs(dir, [
      shot(0, 'panama canal locks', 'hook'),
      shot(1, 'panama canal ships', 'context'),
    ], {
      job: { jobId: 'test-pdf-panama', title: 'Panama Canal' },
      stubs: {
        youtube: async () => { throw new Error('YouTube rung must not run without a plan'); },
        still: async (query, imgStem) => {
          const dest = `${imgStem}.jpg`;
          fs.writeFileSync(dest, Buffer.alloc(2048, 3));
          return { assetType: 'image', assetPath: `images/${path.basename(dest)}`, source: 'https://example.com/panama.jpg' };
        },
      },
    });
    assert.equal(calls.youtube, 0);
    assert.equal(result.imageShotCount, 2);
    assert.equal(result.videoShotCount, 0);
    assert.equal(result.graphicShotCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveDocumentaryMedia: last-resort reuse is disclosed, never a graphic', async () => {
  const dir = tmp();
  try {
    const { result } = await resolveWithStubs(dir, [
      shot(0, 'panama canal locks', 'hook'),
      shot(1, 'panama canal ships', 'context'),
    ], {
      job: { jobId: 'test-pdf-panama', title: 'Panama Canal' },
      stubs: {
        still: async (query, imgStem) => {
          if (!query.includes('locks')) return null;
          const dest = `${imgStem}.jpg`;
          fs.writeFileSync(dest, Buffer.alloc(2048, 4));
          return { assetType: 'image', assetPath: `images/${path.basename(dest)}`, source: 'https://example.com/locks.jpg' };
        },
      },
    });
    assert.equal(result.imageShotCount, 2);
    assert.equal(result.graphicShotCount, 0);
    assert.equal(result.mediaReport[1].reused, true, 'shot 2 discloses reuse');
    assert.equal(result.mediaReport[1].reusedFromShot, 1);
    assert.equal(result.mediaReport[1].assetPath, result.mediaReport[0].assetPath);
    assert.deepEqual(result.mediaMisses, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveDocumentaryMedia: zero verified assets fails loudly', async () => {
  const dir = tmp();
  try {
    await assert.rejects(
      () => resolveWithStubs(dir, [shot(0, 'nothing anywhere', 'hook'), shot(1, 'nothing anywhere else', 'context')], {
        job: { jobId: 'test-pdf-empty', title: 'Nothing Anywhere' },
      }),
      /zero verified media assets/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveDocumentaryMedia: checkpoint reuse skips the ladder on rerun', async () => {
  const dir = tmp();
  try {
    const projectDir = makeWork(dir);
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const checkpointPath = path.join(dir, 'media-checkpoint.json');
    const shots = [{ ...shot(0, 'panama canal locks', 'hook'), kind: 'image' }]; // image-planned: pure checkpoint reuse, no clip-retry
    const job = { jobId: 'test-pdf-panama', title: 'Panama Canal' };
    const first = await documentary.resolveDocumentaryMedia({
      shots, projectDir, workDir, job, topicTag: 'panama', pythonBin: 'python3',
      renderWidth: 1920, renderHeight: 1080, onProgress: () => {},
      mediaCheckpointPath: checkpointPath, inputDigest: 'test-digest',
      overrides: {
        commonsClipFn: async () => null,
        youtubeClipFn: async () => null,
        stillFn: async (query, imgStem) => {
          const dest = `${imgStem}.jpg`;
          fs.writeFileSync(dest, Buffer.alloc(2048, 5));
          return { assetType: 'image', assetPath: `images/${path.basename(dest)}`, source: 'https://example.com/locks.jpg' };
        },
      },
    });
    assert.equal(first.imageShotCount, 1);

    let ladderCalls = 0;
    const boom = async () => { ladderCalls += 1; throw new Error('ladder must not run on checkpoint reuse'); };
    const second = await documentary.resolveDocumentaryMedia({
      shots, projectDir, workDir, job, topicTag: 'panama', pythonBin: 'python3',
      renderWidth: 1920, renderHeight: 1080, onProgress: () => {},
      mediaCheckpoints: first.mediaCheckpoints,
      mediaCheckpointPath: checkpointPath, inputDigest: 'test-digest',
      overrides: { commonsClipFn: boom, youtubeClipFn: boom, stillFn: boom },
    });
    assert.equal(ladderCalls, 0);
    assert.equal(second.imageShotCount, 1);
    assert.equal(second.resolvedShots[0].assetPath, first.resolvedShots[0].assetPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveDocumentaryMedia: resume starts from the highest contiguous verified shot', async () => {
  const dir = tmp();
  try {
    const projectDir = makeWork(dir);
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const checkpointPath = path.join(dir, 'media-checkpoint.json');
    const shots = [
      shot(0, 'gta vi leonida map', 'hook'),
      shot(1, 'gta vi vice city streets', 'context'),
      shot(2, 'gta vi jason lucia', 'beat'),
      shot(3, 'gta vi malibu club', 'beat'),
    ].map((sh) => ({ ...sh, kind: 'image' })); // image-planned: resume prefix, no clip-retry
    const job = { jobId: 'test-pdf', title: 'GTA VI: Inside Leonida' };
    const stillStub = async (query, imgStem) => {
      const dest = `${imgStem}.jpg`;
      // Distinct bytes per shot: the image registry dedups by file md5,
      // so identical fills would read as the same image on reuse.
      const fill = Number(String(imgStem).match(/shot-(\d+)/)?.[1] || '1') % 250 + 1;
      fs.writeFileSync(dest, Buffer.alloc(2048, fill));
      // The URL must carry the niche signal (gta-vi): the checkpoint
      // reuse branch rejects stills whose source URL has no niche.
      return { assetType: 'image', assetPath: `images/${path.basename(dest)}`, source: `https://example.com/gta-vi-${path.basename(dest)}` };
    };
    const first = await documentary.resolveDocumentaryMedia({
      shots, projectDir, workDir, job, topicTag: 'gta-vi', pythonBin: 'python3',
      renderWidth: 1920, renderHeight: 1080, onProgress: () => {},
      mediaCheckpointPath: checkpointPath, inputDigest: 'test-digest',
      overrides: { commonsClipFn: async () => null, youtubeClipFn: async () => null, stillFn: stillStub },
    });
    assert.equal(first.imageShotCount, 4);

    // Break the checkpoint at shot 4 (delete its asset): the resume
    // prefix must stop at 3, not re-walk from shot 1.
    fs.unlinkSync(path.join(projectDir, 'public', first.resolvedShots[3].assetPath));

    const progressDetails = [];
    const ladderShots = [];
    const second = await documentary.resolveDocumentaryMedia({
      shots, projectDir, workDir, job, topicTag: 'gta-vi', pythonBin: 'python3',
      renderWidth: 1920, renderHeight: 1080,
      onProgress: (pct, detail) => { progressDetails.push(detail); },
      mediaCheckpoints: first.mediaCheckpoints,
      mediaCheckpointPath: checkpointPath, inputDigest: 'test-digest',
      overrides: {
        commonsClipFn: async (query, clipFile) => { ladderShots.push(clipFile); return null; },
        youtubeClipFn: async (planUrls, clipFile) => { ladderShots.push(clipFile); return null; },
        stillFn: async (query, imgStem) => { ladderShots.push(imgStem); return stillStub(query, imgStem); },
      },
    });
    assert.equal(second.imageShotCount, 4);
    assert.deepEqual(second.mediaMisses, []);
    // Progress is reported from the checkpoint count, not from 0: the
    // first report names 3/4 verified, and the ladder only runs for
    // shot 4.
    assert.ok(progressDetails.length > 0, 'progress must be reported on resume');
    assert.match(progressDetails[0], /Resuming media from checkpoint: 3\/4 shots verified/);
    assert.ok(!progressDetails.some((d) => /Fetching media for shot [123]\/4/.test(d)), 'shots 1-3 must not be re-fetched');
    assert.ok(ladderShots.every((s) => String(s).includes('shot-4')), 'the ladder must only run for shot 4');
    assert.equal(second.resolvedShots[0].assetPath, first.resolvedShots[0].assetPath);
    assert.equal(second.resolvedShots[1].assetPath, first.resolvedShots[1].assetPath);
    assert.equal(second.resolvedShots[2].assetPath, first.resolvedShots[2].assetPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveDocumentaryMedia: clip_source_order youtube BEFORE commons for every shot (Jan 2 spec)', async () => {
  const dir = tmp();
  try {
    const order = [];
    const { result } = await resolveWithStubs(dir, [
      shot(0, 'gta vi leonida map', 'hook'),
      shot(1, 'gta vi streets', 'context'),
    ], {
      mediaPlan: { youtubeUrls: ['https://www.youtube.com/watch?v=dQw4w9WgXcQ'] },
      stubs: {
        commons: async (query) => {
          order.push(`commons:${query}`);
          // Lands shot 2 only; shot 1 misses so the YouTube rung runs.
          return query.includes('streets') ? { source: 'https://commons.wikimedia.org/wiki/File:Miami.webm', videoId: 'commons-miami' } : null;
        },
        youtube: async (planUrls, clipFile) => { order.push(clipFile.includes('shot-1') ? 'youtube:gta vi leonida map' : 'youtube:gta vi streets'); return null; },
        still: async (query, imgStem) => {
          const dest = `${imgStem}.jpg`;
          fs.writeFileSync(dest, Buffer.alloc(2048, 7));
          return { assetType: 'image', assetPath: `images/${path.basename(dest)}`, source: 'https://example.com/still.jpg' };
        },
      },
    });
    // Phase 4 parallel lanes interleave shots; the
    // clip_source_order guarantee is per shot: youtube precedes
    // commons precedes archive/stock precedes still.
    assert.ok(order.indexOf('youtube:gta vi leonida map') < order.indexOf('commons:gta vi leonida map'),
      `youtube runs before commons per shot, got ${order}`);
    assert.equal(order.filter((o) => o.startsWith('commons:')).length, 3, '2 pass-1 + 1 clip-retry of the still shot');
    assert.equal(result.videoShotCount, 1);
    assert.equal(result.imageShotCount, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveDocumentaryMedia: a video-planned shot re-sources before any still fallback (PDF §7)', async () => {
  const dir = tmp();
  try {
    let youtubeCalls = 0;
    let stillCalls = 0;
    const { result } = await resolveWithStubs(dir, [
      { beat: 'hook', query: 'gta vi leonida map trailer', dur: 8, index: 0, kind: 'video', sourceUrl: 'https://www.youtube.com/watch?v=QdBZY2fkU-0' },
    ], {
      mediaPlan: { youtubeUrls: ['https://www.youtube.com/watch?v=VQRLujxTm3c'] },
      stubs: {
        commons: async () => null,
        youtube: async (planUrls, clipFile) => {
          youtubeCalls += 1;
          // Rung 2 (shot sourceUrl + plan) misses; the re-source
          // round (plan URLs only) lands the fallback trailer.
          if (youtubeCalls === 1) return null;
          return { source: 'https://www.youtube.com/watch?v=VQRLujxTm3c', videoId: 'VQRLujxTm3c' };
        },
        still: async () => { stillCalls += 1; throw new Error('still rung must not run before re-source lands a clip'); },
      },
    });
    assert.equal(youtubeCalls, 2, 'YouTube tried once as rung 2, once as re-source');
    assert.equal(stillCalls, 0, 'no still fallback once re-source lands a clip');
    assert.equal(result.videoShotCount, 1);
    assert.equal(result.imageShotCount, 0);
    assert.equal(result.mediaReport[0].assetType, 'video');
    assert.equal(result.mediaReport[0].source, 'https://www.youtube.com/watch?v=VQRLujxTm3c');
    const attempts = result.mediaReport[0].clipAttempts;
    assert.ok(attempts.some((a) => a.rung === 'youtube-resource' && a.outcome === 'landed'), 're-source attempt is on the record');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveDocumentaryMedia: video-planned shot with an exhausted ladder falls back to a still — DISCLOSED, never silent', async () => {
  const dir = tmp();
  try {
    const { result } = await resolveWithStubs(dir, [
      { beat: 'hook', query: 'gta vi leonida map trailer', dur: 8, index: 0, kind: 'video', sourceUrl: 'https://www.youtube.com/watch?v=QdBZY2fkU-0' },
    ], {
      mediaPlan: { youtubeUrls: ['https://www.youtube.com/watch?v=VQRLujxTm3c'] },
      stubs: {
        commons: async () => null,
        youtube: async () => null,
        still: async (query, imgStem) => {
          const dest = `${imgStem}.jpg`;
          fs.writeFileSync(dest, Buffer.alloc(2048, 8));
          return { assetType: 'image', assetPath: `images/${path.basename(dest)}`, source: 'https://example.com/still.jpg' };
        },
      },
    });
    assert.equal(result.videoShotCount, 0);
    assert.equal(result.imageShotCount, 1);
    assert.match(result.mediaReport[0].cause, /DISCLOSED/, 'the still fallback is disclosed in the manifest');
    assert.ok(result.mediaReport[0].clipAttempts.length >= 2, 'the failed clip attempts are on the record');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveDocumentaryMedia: a shot sourceUrl feeds the YouTube rung with no media plan', async () => {
  const dir = tmp();
  try {
    const seen = [];
    const { result } = await resolveWithStubs(dir, [
      { beat: 'hook', query: 'gta vi trailer leonida', dur: 8, index: 0, sourceUrl: 'https://www.youtube.com/watch?v=QdBZY2fkU-0' },
      shot(1, 'gta vi streets', 'context'),
    ], {
      stubs: {
        youtube: async (planUrls, clipFile) => {
          seen.push([...planUrls]);
          return clipFile.includes('shot-1') ? { source: 'https://www.youtube.com/watch?v=QdBZY2fkU-0', videoId: 'QdBZY2fkU-0' } : null;
        },
        still: async (query, imgStem) => {
          const dest = `${imgStem}.jpg`;
          fs.writeFileSync(dest, Buffer.alloc(2048, 6));
          return { assetType: 'image', assetPath: `images/${path.basename(dest)}`, source: 'https://example.com/still.jpg' };
        },
      },
    });
    assert.equal(seen.length, 1, 'only shot 1 has a YouTube URL to try');
    assert.equal(seen[0][0], 'https://www.youtube.com/watch?v=QdBZY2fkU-0', 'the shot sourceUrl is tried first, before any plan list');
    assert.equal(result.mediaReport[0].assetType, 'video');
    assert.equal(result.mediaReport[0].source, 'https://www.youtube.com/watch?v=QdBZY2fkU-0');
    assert.equal(result.videoShotCount, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deriveNicheAnchors + anchorQuery: niche from title, topicTag, queries and narration', () => {
  // A GTA VI video whose title never says "GTA" (VE023) is still
  // tagged by its own queries.
  const ve023 = documentary.deriveNicheAnchors(
    { title: 'Can You Rob a Bank Without Getting Caught?', topicTag: 'BANK HEIST' },
    'GTA 6 Vice City bank vault door closing empty quiet street night neon sign glow',
  );
  assert.equal(ve023.franchise, 'gta');
  assert.equal(ve023.label, 'GTA VI');
  assert.equal(documentary.anchorQuery('empty quiet street night neon sign glow', ve023), 'GTA VI empty quiet street night neon sign glow');
  assert.equal(documentary.anchorQuery('GTA 6 Vice City bank vault door closing', ve023), 'GTA 6 Vice City bank vault door closing', 'already-anchored query untouched');
  assert.equal(documentary.anchorQuery('Jason Lucia GTA 6 standing wreckage', ve023), 'Jason Lucia GTA 6 standing wreckage');
  // Setting/character words count as niche signal, so a Leonida query is anchored already.
  assert.equal(documentary.anchorQuery('Leonida open highway dusk wide aerial view', ve023), 'Leonida open highway dusk wide aerial view');
  // No franchise anywhere: null niche, queries untouched.
  assert.equal(documentary.deriveNicheAnchors({ title: 'The Panama Canal: The Shortcut That Changed the World', topicTag: 'panama' }, 'panama canal locks ships'), null);
  assert.equal(documentary.anchorQuery('panama canal locks', null), 'panama canal locks');
  // A Tomb Raider job derives its own label, not GTA's.
  const tr = documentary.deriveNicheAnchors({ title: 'Tomb Raider: Lara Croft', topicTag: 'tomb-raider' }, '');
  assert.equal(tr.franchise, 'tomb-raider');
  assert.equal(tr.label, 'Tomb Raider');
  assert.equal(documentary.anchorQuery('jungle temple ruins', tr), 'Tomb Raider jungle temple ruins');
  // hasNicheSignal: franchise name, setting token, and the negative.
  assert.equal(documentary.hasNicheSignal('GTA VI official trailer 2', ve023), true);
  assert.equal(documentary.hasNicheSignal('Miami beach aerial 4K', ve023), true, 'Miami is Leonida');
  assert.equal(documentary.hasNicheSignal('Airboating in the Everglades', ve023), true, 'the Everglades are the Grassrivers');
  assert.equal(documentary.hasNicheSignal('bank robbers walking calmly', ve023), false);
  assert.equal(documentary.hasNicheSignal('', ve023), false);
});

test('normalizeShots anchors scene-only queries to the niche (VE023 case)', () => {
  const shots = documentary.normalizeShots([
    { beat: 'hook', kind: 'video', durationSec: 6, query: 'empty quiet street night neon sign glow', title: 'THE WAIT', sub: 'x', zoomIn: true, center: false },
    { beat: 'background', kind: 'video', durationSec: 6, query: 'GTA 6 Vice City bank vault door closing', title: 'THE VAULT', sub: 'x', zoomIn: true, center: false },
    { beat: 'development', kind: 'image', durationSec: 6, query: 'bank teller glancing up from computer screen', title: 'THE TELLER', sub: 'x', zoomIn: true, center: false },
  ], 540, { title: 'Can You Rob a Bank Without Getting Caught?', topicTag: 'BANK HEIST' });
  assert.equal(shots[0].query, 'GTA VI empty quiet street night neon sign glow');
  assert.equal(shots[1].query, 'GTA 6 Vice City bank vault door closing');
  assert.equal(shots[2].query, 'GTA VI bank teller glancing up from computer screen');
});

test('buildShotsPlanMessages: every query must name the niche, video shots carry clipQuery not invented URLs', () => {
  const msgs = documentary.buildShotsPlanMessages({
    title: 'GTA VI: Inside Leonida',
    scriptText: 'Lucia and Jason drive through Leonida as the sun sets over Vice City.',
    voiceDurationSec: 60,
    targetDurationMinutes: 1,
    channel: { name: 'VI Explainers' },
  }).map((m) => m.content).join('\n');
  assert.match(msgs, /NICHE ANCHOR IN EVERY QUERY/);
  assert.match(msgs, /niche anchor for this video is "GTA VI"/);
  assert.match(msgs, /NEVER write a scene-only query/);
  assert.match(msgs, /EVERY SHOT CARRIES A SHORT CLIP QUERY \(`clipQuery`\)/);
  assert.match(msgs, /Do NOT invent YouTube URLs/);
  // A non-niche video gets the generic rule, not a GTA anchor.
  const panama = documentary.buildShotsPlanMessages({
    title: 'The Panama Canal',
    scriptText: 'Ships pass through the locks.',
    voiceDurationSec: 60,
    targetDurationMinutes: 1,
    channel: {},
  }).map((m) => m.content).join('\n');
  assert.match(panama, /NICHE ANCHOR IN EVERY QUERY/);
  assert.doesNotMatch(panama, /niche anchor for this video is/);
});

// --- Phase 2 (Dec 27): timestamp intel, frame gate, stock video,
// pool ranking, per-shot budget, fleet doctor -------------------

test('chooseClipStartSec: chapters + heatmap tie-break, subtitles, fallback', () => {
  const info = {
    duration: 600,
    chapters: [
      { title: 'Intro', start_time: 0, end_time: 60 },
      { title: 'Panama Canal locks transit', start_time: 120, end_time: 240 },
    ],
    heatmap: [{ start_time: 150, value: 0.9 }, { start_time: 130, value: 0.2 }],
  };
  const chapter = documentary.chooseClipStartSec({ info, query: 'panama canal locks', clipDur: 8, duration: 600 });
  assert.equal(chapter.startSec, 150, 'heatmap peak inside the matched chapter');
  assert.match(chapter.reason, /chapter match/);
  // Heatmap alone never selects: no chapter/subtitle match -> fallback.
  const heatOnly = documentary.chooseClipStartSec({ info, query: 'volcano eruption lava', clipDur: 8, duration: 600 });
  assert.equal(heatOnly.startSec, 10);
  assert.match(heatOnly.reason, /fallback/);
  const subs = documentary.chooseClipStartSec({
    subtitles: 'WEBVTT\n\n00:01:10.000 --> 00:01:14.000\nthe canal locks open slowly\n',
    query: 'canal locks', clipDur: 8, duration: 600,
  });
  assert.equal(subs.startSec, 70);
  assert.match(subs.reason, /subtitle/);
  // One generic token never moves the cut.
  const weak = documentary.chooseClipStartSec({
    subtitles: 'WEBVTT\n\n00:01:10.000 --> 00:01:14.000\nthe canal is wide\n',
    query: 'canal locks transit', clipDur: 8, duration: 600,
  });
  assert.equal(weak.startSec, 10);
  // Soundbite with no metadata keeps the verified line time.
  const bite = documentary.chooseClipStartSec({ query: 'speech', clipDur: 4, duration: 600, soundbite: true, sourceStartSec: 42 });
  assert.equal(bite.startSec, 42);
  assert.deepEqual(documentary.parseVttCues('WEBVTT\n\n00:00:01.500 --> 00:00:03.000\nhello <b>world</b>\n'),
    [{ start: 1.5, end: 3, text: 'hello world' }]);
});

test('rankYoutubeCandidates: ID dedupe, near-duplicate titles, official first, channel diversity', () => {
  const ranked = documentary.rankYoutubeCandidates([
    { url: 'https://youtu.be/AAAAAAAAAAA', title: 'GTA VI reaction compilation', channel: 'reacts', duration: 1200 },
    { url: 'https://www.youtube.com/watch?v=BBBBBBBBBBB', title: 'GTA VI official trailer', channel: 'Rockstar Games', duration: 91 },
    { url: 'https://www.youtube.com/shorts/BBBBBBBBBBB', title: 'same video other URL', channel: 'copy' },
    { url: 'https://www.youtube.com/watch?v=CCCCCCCCCCC', title: 'GTA VI official trailer reupload', channel: 'mirror', duration: 91 },
    { url: 'https://www.youtube.com/watch?v=DDDDDDDDDDD', title: 'Leonida streets gameplay', channel: 'Rockstar Games', duration: 300 },
    { url: 'https://www.youtube.com/watch?v=EEEEEEEEEEE', title: 'Vice City news report', channel: 'Local News', duration: 240 },
  ]);
  const urls = ranked.map((e) => e.url);
  assert.equal(urls[0], 'https://www.youtube.com/watch?v=BBBBBBBBBBB', 'official trailer first');
  assert.ok(!urls.some((u) => u.includes('shorts')), 'same video ID under another URL deduped');
  assert.ok(!urls.some((u) => u.includes('CCCCCCCCCCC')), 'near-duplicate title deduped');
  assert.ok(urls.indexOf('https://www.youtube.com/watch?v=EEEEEEEEEEE')
    < urls.indexOf('https://www.youtube.com/watch?v=DDDDDDDDDDD'),
  'channel diversity: second Rockstar entry penalised behind another channel');
  assert.ok(ranked.length <= 8);
});

test('probeClipFrameSignals: black and frozen rejected, moving accepted', async () => {
  const dir = tmp();
  try {
    const black = path.join(dir, 'black.mp4');
    const frozen = path.join(dir, 'frozen.mp4');
    const moving = path.join(dir, 'moving.mp4');
    await execFileAsync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=640x360:r=24:d=8',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', black], { timeout: 60000 });
    await execFileAsync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=640x360:r=24:d=8',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', frozen], { timeout: 60000 });
    await makeTestVideo(moving, { duration: 8, width: 640, height: 360 });
    assert.equal((await documentary.probeClipFrameSignals(black)).ok, false);
    assert.equal((await documentary.probeClipFrameSignals(frozen)).ok, false);
    assert.equal((await documentary.probeClipFrameSignals(moving)).ok, true);
    // Missing file fails open, never blocks the ladder.
    assert.equal((await documentary.probeClipFrameSignals(path.join(dir, 'nope.mp4'))).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('searchStockVideosPdf: no keys = miss:no-keys; fake Pexels key parses licence + smallest adequate file', async () => {
  const noKeys = await documentary.searchStockVideosPdf('train', { env: {} });
  assert.equal(noKeys.length, 0);
  assert.equal(noKeys.missReason, 'no-keys');
  assert.deepEqual(noKeys.providerStatus, { pexels: 'no-key', pixabay: 'no-key' });
  let fetched = null;
  const fetchFn = async (url, opts) => {
    fetched = { url, opts };
    return {
      ok: true,
      json: async () => ({
        videos: [{
          id: 42, url: 'https://www.pexels.com/video/42/', duration: 30,
          video_files: [
            { link: 'https://videos.pexels.com/a-3840.mp4', width: 3840 },
            { link: 'https://videos.pexels.com/a-1280.mp4', width: 1280 },
            { link: 'https://videos.pexels.com/a-960.mp4', width: 960 },
            { link: 'https://videos.pexels.com/a-640.mp4', width: 640 },
          ],
        }],
      }),
    };
  };
  const out = await documentary.searchStockVideosPdf('freight train', { env: { PEXELS_API_KEY: 'test-key' }, fetchFn });
  assert.equal(out.length, 1);
  assert.equal(out[0].url, 'https://videos.pexels.com/a-960.mp4', 'smallest adequate width>=960, never 4K');
  assert.match(out[0].licence, /Pexels License/);
  assert.equal(fetched.opts.headers.Authorization, 'test-key');
  assert.ok(!JSON.stringify(out).includes('test-key'), 'key never rides provenance');
});

test('fetchStockVideoPdf: fake-key success lands trimmed clip with licence', async () => {
  const dir = tmp();
  try {
    const projectDir = makeWork(dir);
    const raw = path.join(dir, 'stock-raw.mp4');
    await makeTestVideo(raw, { duration: 20, width: 1280, height: 720 });
    const ctx = {
      signal: undefined, job: { title: 'Trains' }, topicTag: '',
      usedMediaUrls: new Set(), deadMediaUrls: new Set(),
      renderWidth: 1920, renderHeight: 1080, budgets: documentary.mediaBudgets(),
      env: { PEXELS_API_KEY: 'test-key' },
      overrides: {
        searchStockVideosFn: async () => [{
          url: 'https://videos.pexels.com/train.mp4', source: 'https://www.pexels.com/video/1/',
          title: 'Pexels stock video 1', duration: 20,
          licence: 'Pexels License (free commercial use, no attribution required)', provider: 'pexels',
        }],
        stockDownloadFn: async (url, dest) => { fs.copyFileSync(raw, dest); },
      },
    };
    const dest = path.join(projectDir, 'public', 'footage', 'shot-1.mp4');
    const got = await documentary.fetchStockVideoPdf('freight train', dest, path.join(projectDir, 'footage-raw', 'shot-1'), 8, ctx);
    assert.ok(got, 'stock clip lands');
    assert.match(got.licence, /Pexels/);
    assert.ok(fs.existsSync(dest));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveDocumentaryMedia: general shot exhausts youtube/commons/archive before stock_video, still last', async () => {
  const dir = tmp();
  try {
    const { result, calls } = await resolveWithStubs(dir, [
      { ...shot(0, 'freight train crossing', 'hook', 192), kind: 'video', stockOk: true, role: 'support', sceneClass: 'engineering_machine' },
    ], {
      mediaPlan: { youtubeUrls: ['https://www.youtube.com/watch?v=dQw4w9WgXcQ'] },
      stubs: {
        commons: async () => null,
        stock: async () => ({ source: 'https://www.pexels.com/video/1/', videoId: 'free-stock', licence: 'Pexels License', provider: 'pexels' }),
        youtube: async () => null,
      },
    });
    assert.equal(calls.youtube, 1, 'youtube exhausted before stock');
    assert.ok(calls.commons >= 1, 'commons exhausted');
    assert.equal(calls.stock, 1, 'stock_video lands after youtube/commons/archive miss');
    assert.equal(calls.still, 0, 'no still while a video lane lands');
    assert.equal(result.videoShotCount, 1);
    assert.equal(result.mediaReport[0].licence, 'Pexels License', 'licence in provenance');
    assert.equal(result.mediaReport[0].clipTag, 'general');
    const rungs = result.mediaReport[0].clipAttempts.map((a) => a.rung);
    assert.ok(rungs.indexOf('youtube') < rungs.indexOf('commons'), 'youtube before commons');
    assert.ok(rungs.indexOf('commons') < rungs.indexOf('stock-video'), 'commons before stock');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveDocumentaryMedia: hanging rung falls through within per-shot budget, job completes', async () => {
  const dir = tmp();
  const prev = process.env.MUSE_DOCUMENTARY_SHOT_MEDIA_BUDGET_MS;
  process.env.MUSE_DOCUMENTARY_SHOT_MEDIA_BUDGET_MS = '300';
  try {
    const started = Date.now();
    const { result } = await resolveWithStubs(dir, [
      { ...shot(0, 'gta vi leonida map', 'hook', 192), kind: 'video' },
    ], {
      stubs: {
        commons: async () => new Promise((resolve) => setTimeout(() => resolve(null), 10000)),
        still: async (query, imgStem) => {
          const dest = `${imgStem}.jpg`;
          fs.writeFileSync(dest, Buffer.alloc(2048, 3));
          return { assetType: 'image', assetPath: `images/${path.basename(dest)}`, source: 'https://example.com/still.jpg' };
        },
      },
    });
    assert.ok(Date.now() - started < 5000, 'hanging Commons rung did not stall the shot');
    assert.equal(result.imageShotCount, 1, 'disclosed still fallback landed');
    assert.ok(result.mediaReport[0].clipAttempts.some((a) => /budget/.test(a.outcome)),
      'budget fallthrough disclosed in attempts');
  } finally {
    if (prev === undefined) delete process.env.MUSE_DOCUMENTARY_SHOT_MEDIA_BUDGET_MS;
    else process.env.MUSE_DOCUMENTARY_SHOT_MEDIA_BUDGET_MS = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveDocumentaryMedia: legacy checkpoint (no niche meta) resumes without re-fetch', async () => {
  const dir = tmp();
  try {
    const projectDir = makeWork(dir);
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'public', 'footage', 'shot-1.mp4'), Buffer.alloc(4096, 1));
    let rungCalls = 0;
    const result = await documentary.resolveDocumentaryMedia({
      shots: [{ beat: 'hook', kind: 'video', dur: 192, query: 'gta vi leonida map', index: 0 }],
      projectDir, workDir,
      job: { jobId: 'legacy', title: 'GTA VI: Inside Leonida' },
      topicTag: 'gta-vi', pythonBin: 'python3',
      renderWidth: 1920, renderHeight: 1080,
      onProgress: () => {},
      mediaCheckpointPath: path.join(dir, 'media-checkpoint.json'),
      inputDigest: 'legacy-digest',
      mediaCheckpoints: {
        0: {
          query: 'gta vi leonida map', beat: 'hook', assetType: 'video',
          assetPath: 'footage/shot-1.mp4', source: 'https://commons.wikimedia.org/wiki/File:X.webm',
          videoId: 'commons-x', hasAudio: false,
        },
      },
      savedCheckpointMeta: null,
      overrides: {
        commonsClipFn: async () => { rungCalls += 1; return null; },
        youtubeClipFn: async () => { rungCalls += 1; return null; },
        stillFn: async () => { rungCalls += 1; return null; },
      },
    });
    assert.equal(rungCalls, 0, 'verified checkpoint shot never re-fetched');
    assert.equal(result.videoShotCount, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ytDlpRuntimeStatus: matched pair passes, missing EJS warns with exact fix', async () => {
  const good = await documentary.ytDlpRuntimeStatus({
    pythonBin: 'python3',
    runFn: async () => ({ stdout: JSON.stringify({ ytDlp: '2026.12.12', ejs: '0.9.0' }) }),
  });
  assert.equal(good.ok, true);
  const bad = await documentary.ytDlpRuntimeStatus({
    pythonBin: 'python3',
    runFn: async () => ({ stdout: JSON.stringify({ ytDlp: '2026.10.26', ejs: null }) }),
  });
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /CONFIG WARNING/);
  assert.match(bad.detail, /yt-dlp\[default\]/);
  const boom = await documentary.ytDlpRuntimeStatus({
    pythonBin: 'python3',
    runFn: async () => { throw new Error('no python'); },
  });
  assert.equal(boom.ok, false, 'check failure warns, never throws');
});

test('clipRelevanceStatus: default off, opt-in without model fails open with reason', () => {
  assert.equal(documentary.clipRelevanceStatus({}).enabled, false);
  const optIn = documentary.clipRelevanceStatus({ MUSE_CLIP_RELEVANCE: '1' });
  assert.equal(optIn.enabled, false);
  assert.match(optIn.reason, /failing open/);
});

test('downloadClipDirect: info-json always for YouTube, subtitles only for soundbites', async () => {
  const dir = tmp();
  const prevLog = process.env.FAKE_YTDLP_LOG;
  const prevFixture = process.env.FAKE_YTDLP_FIXTURE;
  try {
    const fixture = path.join(dir, 'real-12s.mp4');
    await makeTestVideo(fixture, { duration: 12, width: 1280, height: 720 });
    const logPath = path.join(dir, 'argv.log');
    fs.writeFileSync(logPath, '');
    process.env.FAKE_YTDLP_LOG = logPath;
    process.env.FAKE_YTDLP_FIXTURE = fixture;
    const fake = writeFakeYtdlp(dir);
    await documentary.downloadClipDirect(
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ', path.join(dir, 'muted'),
      { ...fake, timeoutMs: 30000 },
    );
    await documentary.downloadClipDirect(
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ', path.join(dir, 'bite'),
      { ...fake, timeoutMs: 30000, soundbite: true },
    );
    const [mutedArgs, biteArgs] = readFakeLog(logPath);
    assert.ok(mutedArgs.includes('--write-info-json'), 'muted: info-json for chapters/heatmap');
    assert.ok(!mutedArgs.includes('--write-subs'), 'muted: no subtitle spend');
    assert.ok(biteArgs.includes('--write-info-json'));
    assert.ok(biteArgs.includes('--write-subs') && biteArgs.includes('--write-auto-subs'));
    assert.equal(biteArgs[biteArgs.indexOf('--sub-langs') + 1], 'en');
    assert.equal(biteArgs[biteArgs.indexOf('--sleep-subtitles') + 1], '5');
  } finally {
    if (prevLog === undefined) delete process.env.FAKE_YTDLP_LOG; else process.env.FAKE_YTDLP_LOG = prevLog;
    if (prevFixture === undefined) delete process.env.FAKE_YTDLP_FIXTURE; else process.env.FAKE_YTDLP_FIXTURE = prevFixture;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
