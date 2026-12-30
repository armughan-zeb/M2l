'use strict';
// Dec 30 CZ078: restart during rendering re-ran the deferred
// clip-retry pass over 27 stills, re-rejecting the same candidate
// windows, instead of resuming render chunks.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const documentary = require('../adapters/documentary');

const REJECTED_SOURCE = 'https://www.youtube.com/watch?v=london1960xx';

function setup({ renderStarted = false, checkpointShots = [0], commonsImpl } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-retry-resume-'));
  const projectDir = path.join(root, 'project');
  const workDir = path.join(root, 'work');
  fs.mkdirSync(path.join(projectDir, 'public', 'images'), { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  if (renderStarted) {
    fs.writeFileSync(path.join(projectDir, 'render-checkpoint.json'),
      JSON.stringify({ completed: { 'chunk_0000.mp4': { start: 0, end: 100 } } }));
  }
  const shots = documentary.normalizeShots([
    { kind: 'video', beat: 'hook', durationSec: 5, query: 'royal warrant factory packaging line', title: 'A', clipQuery: 'factory packaging' },
    { kind: 'video', beat: 'body', durationSec: 5, query: 'royal warrant workshop craftsman bench', title: 'B', clipQuery: 'workshop craftsman' },
  ], 2 * 5 * 24, { title: 'Royal Warrants' });
  shots.forEach((s) => { s.kind = 'video'; });
  const mediaCheckpoints = {};
  for (const idx of checkpointShots) {
    const rel = `images/shot-${idx + 1}-pass1.jpg`;
    fs.writeFileSync(path.join(projectDir, 'public', rel), Buffer.alloc(4096, 3));
    mediaCheckpoints[String(idx)] = {
      query: shots[idx].query, beat: shots[idx].beat,
      assetType: 'image', assetPath: rel, source: 'https://example.com/still.jpg',
      rejectedClipWindows: [{
        source: REJECTED_SOURCE, windowStartSec: 311, windowEndSec: 316,
        query: shots[idx].query, rung: 'youtube', reason: 'title card, no factory packaging',
      }],
    };
  }
  let commonsCalls = 0;
  const overrides = {
    env: { MUSE_DOCUMENTARY_CLIP_VISION: '1' },
    commonsClipFn: async (...args) => { commonsCalls += 1; return commonsImpl ? commonsImpl(commonsCalls, ...args) : null; },
    youtubeClipFn: async () => null,
    stillFn: async (query, imgStem) => {
      fs.mkdirSync(path.dirname(imgStem), { recursive: true });
      const p = `${imgStem}.jpg`; fs.writeFileSync(p, Buffer.alloc(4096, 2));
      return { assetType: 'image', assetPath: `images/${path.basename(p)}`, source: 'https://example.com/still2.jpg', provider: 'still' };
    },
  };
  return {
    shots, projectDir, workDir, mediaCheckpoints, overrides,
    mediaCheckpointPath: path.join(workDir, 'media-checkpoint.json'),
    commonsCalls: () => commonsCalls,
  };
}

function run(env) {
  return documentary.resolveDocumentaryMedia({
    shots: env.shots, projectDir: env.projectDir, workDir: env.workDir,
    job: { jobId: 'clip-retry-resume-test', title: 'Royal Warrants' },
    topicTag: 'ROYAL', renderWidth: 1920, renderHeight: 1080,
    mediaCheckpoints: env.mediaCheckpoints,
    mediaCheckpointPath: env.mediaCheckpointPath, inputDigest: 'test',
    onProgress: () => {}, overrides: env.overrides,
  });
}

test('shouldSkipClipRetry only when render started AND media complete', () => {
  assert.equal(documentary.shouldSkipClipRetry({ renderStarted: true, mediaCheckpointComplete: true }), true);
  assert.equal(documentary.shouldSkipClipRetry({ renderStarted: true, mediaCheckpointComplete: false }), false);
  assert.equal(documentary.shouldSkipClipRetry({ renderStarted: false, mediaCheckpointComplete: true }), false);
  assert.equal(documentary.shouldSkipClipRetry({}), false);
});

test('rejectedClipWindowKey is source+window+query specific', () => {
  const a = documentary.rejectedClipWindowKey({ source: REJECTED_SOURCE, windowStartSec: 311, windowEndSec: 316, query: 'Factory Packaging' });
  const b = documentary.rejectedClipWindowKey({ source: REJECTED_SOURCE, windowStartSec: 311, windowEndSec: 316, query: 'factory packaging' });
  const c = documentary.rejectedClipWindowKey({ source: REJECTED_SOURCE, windowStartSec: 400, windowEndSec: 405, query: 'factory packaging' });
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test('resume after render start skips clip-retry entirely', async () => {
  const env = setup({ renderStarted: true, checkpointShots: [0, 1] });
  const result = await run(env);
  assert.equal(env.commonsCalls(), 0, 'no clip rung may run on render resume');
  assert.equal(result.imageShotCount, 2);
  assert.equal(result.videoShotCount, 0);
});

test('persisted rejected window is skipped without re-vision on retry pass', async () => {
  // No render checkpoint: retry pass runs, fetcher returns the
  // already-rejected source/window. Vision is ENABLED — if the
  // skip failed, verify would call inference (slow/fail-open) and
  // no 'skipped rejected' attempt would be recorded.
  const env = setup({
    renderStarted: false, checkpointShots: [0, 1],
    commonsImpl: async (call, query, clipFile) => {
      fs.mkdirSync(path.dirname(clipFile), { recursive: true });
      fs.writeFileSync(clipFile, Buffer.alloc(4096, 1));
      return {
        path: clipFile, source: REJECTED_SOURCE, title: 'London in 1960',
        provider: 'youtube', matchTier: 'generic', rawPath: null,
        sourceDurationSec: 600, windowStartSec: 311,
      };
    },
  });
  // Rejected window query must match the resolve query for shot 1.
  env.mediaCheckpoints['0'].rejectedClipWindows[0].query = env.shots[0].query;
  const result = await run(env);
  assert.equal(result.videoShotCount, 0, `rejected window must not land: ${JSON.stringify(result.mediaReport)}`);
  const attempts = result.mediaReport.flatMap((r) => r.clipAttempts || []);
  assert.ok(attempts.some((a) => /skipped rejected window/.test(a.outcome || '')),
    JSON.stringify(attempts));
  const saved = JSON.parse(fs.readFileSync(env.mediaCheckpointPath, 'utf8'));
  assert.ok(saved.shots['0'].rejectedClipWindows?.length >= 1, 'rejection persists in checkpoint');
});

test('media-incomplete resume still runs clip-retry', async () => {
  // Render started but only shot 1 checkpointed: media was
  // incomplete, so the retry pass must still run and can upgrade.
  const env = setup({
    renderStarted: true, checkpointShots: [0],
    commonsImpl: async (call, query, clipFile) => {
      if (call <= 2) return null; // pass 1 (shot 2) + first retry miss
      fs.mkdirSync(path.dirname(clipFile), { recursive: true });
      fs.writeFileSync(clipFile, Buffer.alloc(4096, 1));
      return {
        path: clipFile, source: `https://commons.wikimedia.org/wiki/File:Workshop_${call}.webm`,
        title: 'Workshop craftsman', provider: 'commons', matchTier: 'exact',
        rawPath: null, sourceDurationSec: 60, windowStartSec: 0,
      };
    },
  });
  env.overrides.env = { MUSE_DOCUMENTARY_CLIP_VISION: '0' };
  const result = await run(env);
  assert.ok(env.commonsCalls() > 2, `retry must run, commonsCalls=${env.commonsCalls()}`);
  assert.ok(result.videoShotCount >= 1, `video=${result.videoShotCount}`);
});
