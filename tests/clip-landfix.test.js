'use strict';
// Dec 29 landfix: cheetah retry attempted 65%, landed 19%.
// Supply exhausted by shot 5; pool gate structurally dead on
// entity-anchored films; Commons busy pause -> permanent still.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const documentary = require('../adapters/documentary');

test('poolWindowTier: cheetah source exact for cheetah shot (anchor entity counts)', () => {
  const entry = {
    title: 'The Fastest Hunter on Earth | Cheetah Documentary | Wild Earth Stories',
    categories: [], verifiedSubject: 'cheetah sprinting savanna',
  };
  assert.equal(documentary.poolWindowTier(entry, 'cheetah running grassland', 'cheetah running through grass'), 'exact');
  assert.equal(documentary.poolWindowTier(entry, 'cheetah golden sprint', 'cheetah sprinting golden light'), 'exact');
});

test('poolWindowTier: wrong entity never exact, generic only with class corroboration', () => {
  const entry = { title: 'Honey Badger vs Snakes', categories: ['Savanna wildlife'], verifiedSubject: 'honey badger grassland' };
  assert.equal(documentary.poolWindowTier(entry, 'lion savanna earth', 'lion walking savanna'), '');
  assert.equal(documentary.poolWindowTier(entry, 'lion savanna earth', 'lion walking savanna', { generic: true }), 'generic');
  const movie = { title: 'Cheetah Movie Trailer', categories: [], verifiedSubject: 'cheetah sprinting' };
  assert.equal(documentary.poolWindowTier(movie, 'cheetah sprinting savanna', 'cheetah sprinting', { generic: true }), '');
});

test('researchUrlsWanted scales with cluster size', () => {
  assert.equal(documentary.researchUrlsWanted({ shotIndices: [0] }), 4);
  assert.equal(documentary.researchUrlsWanted({ shotIndices: new Array(14) }), 6, 'capped 3-8 per cluster');
  assert.equal(documentary.researchUrlsWanted({ shotIndices: new Array(24) }), 6);
});

test('deferred clip-retry pass upgrades video-still when clip lands on retry', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'landfix-'));
  const projectDir = path.join(root, 'project'); const workDir = path.join(root, 'work');
  fs.mkdirSync(projectDir, { recursive: true }); fs.mkdirSync(workDir, { recursive: true });
  let commonsCalls = 0;
  const shots = documentary.normalizeShots([
    { kind: 'video', beat: 'hook', durationSec: 5, query: 'cheetah sprinting savanna dust', title: 'A', clipQuery: 'cheetah sprinting savanna' },
    { kind: 'video', beat: 'body', durationSec: 5, query: 'cheetah running grassland', title: 'B', clipQuery: 'cheetah running grassland' },
  ], 2 * 5 * 24, { title: 'Cheetah' });
  shots.forEach((s) => { s.kind = 'video'; });
  const result = await documentary.resolveDocumentaryMedia({
    shots, projectDir, workDir,
    job: { jobId: 'landfix-test', title: 'Cheetah Hunt' },
    topicTag: 'WILDLIFE', renderWidth: 1920, renderHeight: 1080,
    mediaCheckpointPath: path.join(workDir, 'media-checkpoint.json'), inputDigest: 'landfix',
    onProgress: () => {},
    overrides: {
      env: { MUSE_DOCUMENTARY_CLIP_VISION: '0' },
      commonsClipFn: async (query, clipFile, rawStem) => {
        commonsCalls += 1;
        // Pass 1 misses both shots (parallel lanes interleave
        // rung calls, so key on the pass, not a call count);
        // the deferred clip-retry pass (pass 3) lands.
        if (String(rawStem).includes('pass1')) return null;
        fs.mkdirSync(path.dirname(clipFile), { recursive: true });
        fs.writeFileSync(clipFile, Buffer.alloc(4096, 1));
        return { path: clipFile, source: `https://commons.wikimedia.org/wiki/File:Cheetah_${commonsCalls}.webm`, title: 'Cheetah sprinting', provider: 'commons', matchTier: 'exact', rawPath: null, sourceDurationSec: 60, windowStartSec: 0 };
      },
      youtubeClipFn: async () => null,
      stillFn: async (query, imgStem) => {
        fs.mkdirSync(path.dirname(imgStem), { recursive: true });
        const p = `${imgStem}.jpg`; fs.writeFileSync(p, Buffer.alloc(4096, 2));
        return { assetType: 'image', assetPath: `images/${path.basename(p)}`, source: 'https://example.com/cheetah.jpg', provider: 'still' };
      },
    },
  });
  assert.ok(result.videoShotCount >= 1, `video=${result.videoShotCount} image=${result.imageShotCount}`);
  assert.ok(result.mediaReport.some((r) => /deferred retry/.test(r.cause || '')), JSON.stringify(result.mediaReport.map((r) => r.cause)));
});

test('searchCommonsVideos sticks to api.wikimedia.org gateway after primary DNS failure', async () => {
  const calls = [];
  const ctx = {};
  const fetchFn = async (url) => {
    calls.push(String(url));
    if (String(url).includes('commons.wikimedia.org/w/api.php')) {
      throw new Error('getaddrinfo ENOTFOUND commons.wikimedia.org');
    }
    if (String(url).includes('api.wikimedia.org/core/v1/commons/search/page')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ pages: [{ key: 'File:Cheetah_running.webm', title: 'File:Cheetah running.webm' }] }),
      };
    }
    if (String(url).includes('api.wikimedia.org/core/v1/commons/file/')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          original: { mediatype: 'VIDEO', url: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Cheetah_running.webm', duration: 18, width: 1280, height: 720 },
        }),
      };
    }
    throw new Error(`unexpected url: ${url}`);
  };
  const v1 = await documentary.searchCommonsVideos('cheetah running', { fetchFn, timeoutMs: 5000, ctx });
  assert.equal(v1.length, 1);
  assert.equal(v1[0].viaGateway, true);
  assert.equal(ctx.commonsPrimaryFailed, true);
  const primaryCallsBefore = calls.filter((u) => u.includes('commons.wikimedia.org/w/api.php')).length;
  const v2 = await documentary.searchCommonsVideos('lion walking', { fetchFn, timeoutMs: 5000, ctx });
  assert.equal(v2.length, 1);
  const primaryCallsAfter = calls.filter((u) => u.includes('commons.wikimedia.org/w/api.php')).length;
  assert.equal(primaryCallsAfter, primaryCallsBefore, 'subsequent searches must skip broken primary DNS');
});

test('parseVisionVerdict keeps low-confidence badContent on accept verdict as uncertain', () => {
  const clipVision = require('../lib/clipVision');
  const low = clipVision.parseVisionVerdict({
    verdict: 'accept', subjectVisible: true, wrongEntity: false,
    sceneMatches: true, badContent: true, confidence: 0.4, reason: 'possible title card edge',
  }, 'exact');
  assert.equal(low.decision, 'uncertain');
  const corner = clipVision.parseVisionVerdict({
    verdict: 'accept', subjectVisible: true, wrongEntity: false,
    sceneMatches: true, badContent: true, confidence: 0.9, reason: 'minor corner watermark',
  }, 'exact');
  assert.equal(corner.decision, 'accept');
  const high = clipVision.parseVisionVerdict({
    verdict: 'accept', subjectVisible: true, wrongEntity: false,
    sceneMatches: true, badContent: true, confidence: 0.9, reason: 'presenter talking to camera',
  }, 'exact');
  assert.equal(high.decision, 'reject');
});
