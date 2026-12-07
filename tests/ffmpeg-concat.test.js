'use strict';

/**
 * Regression tests for the VE017 frozen-stretch defect (Nov 30, 2026):
 * ffmpeg sections emit pix_fmt=yuv420p + time_base 1/15360 while Remotion
 * sections emit pix_fmt=yuvj420p + time_base 1/90000. Stream-copying that
 * mix through the concat demuxer produced a master that decoded as ONE
 * FROZEN FRAME for the whole mixed stretch (VE017: ~90-389s of 439.7s,
 * sequential 1fps decode, 300s at exactly mean brightness 98.7) with a
 * bogus duration (2378s for a 439s video) — and re-encoding the
 * concatenated stream did NOT fix it. The fix normalizes mixed chunks to
 * one canonical format BEFORE the concat. These tests prove the concat of
 * a mixed pair is no longer frozen/black, and that a uniform pair still
 * takes the fast path.
 */

const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  resolveBinary,
  probeVideo,
  probeChunkVideoParams,
  normalizeMixedChunks,
  concatVideoChunksWithAudio,
  verifyRenderChunk,
} = require('../lib/ffmpeg');

function runFfmpeg(ffmpeg, args) {
  const res = spawnSync(ffmpeg, args, { encoding: 'utf8', timeout: 120000 });
  assert.equal(res.status, 0, `ffmpeg ${args.slice(0, 4).join(' ')} failed: ${(res.stderr || '').slice(-400)}`);
  return res;
}

// Bright, unmistakably non-black test pattern chunk. `pixFmt`/`timeBase`
// pick which renderer's parameters the chunk mimics.
function makeChunk(ffmpeg, outPath, { pixFmt, timeBase, hue }) {
  runFfmpeg(ffmpeg, [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc=duration=2:size=1280x720:rate=30`,
    '-vf', `hue=h=${hue}`,
    '-map', '0:v:0', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
    '-pix_fmt', pixFmt, '-video_track_timescale', String(timeBase),
    '-an', outPath,
  ]);
  assert.ok(fs.existsSync(outPath), `chunk not written: ${outPath}`);
}

function frameMean(ffmpeg, videoPath, seconds) {
  const res = spawnSync(ffmpeg, [
    '-v', 'error', '-ss', String(seconds), '-i', videoPath,
    '-frames:v', '1', '-vf', 'scale=16:9,format=gray', '-f', 'rawvideo', '-',
  ], { timeout: 60000 });
  assert.equal(res.status, 0, `frame extract at ${seconds}s failed`);
  const buf = res.stdout;
  assert.ok(buf.length >= 144, `frame at ${seconds}s too short (${buf.length} bytes)`);
  let sum = 0;
  for (let i = 0; i < 144; i += 1) sum += buf[i];
  return sum / 144;
}

test('concat of mixed-parameter chunks (ffmpeg yuv420p/1-15360 + Remotion yuvj420p/1-90000) is not black', async () => {
  const ffmpeg = await resolveBinary('ffmpeg');
  const ffprobe = await resolveBinary('ffprobe');
  assert.ok(ffmpeg, 'ffmpeg required');
  assert.ok(ffprobe, 'ffprobe required');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffmpeg-concat-mixed-'));
  try {
    const chunkA = path.join(dir, 'chunkA.mp4');
    const chunkB = path.join(dir, 'chunkB.mp4');
    makeChunk(ffmpeg, chunkA, { pixFmt: 'yuv420p', timeBase: 15360, hue: 0 });
    makeChunk(ffmpeg, chunkB, { pixFmt: 'yuvj420p', timeBase: 90000, hue: 120 });
    const paramsA = await probeChunkVideoParams(ffprobe, chunkA);
    const paramsB = await probeChunkVideoParams(ffprobe, chunkB);
    assert.equal(paramsA.pixFmt, 'yuv420p');
    assert.equal(paramsA.timeBase, '1/15360');
    assert.equal(paramsB.pixFmt, 'yuvj420p');
    assert.equal(paramsB.timeBase, '1/90000');

    const out = path.join(dir, 'joined.mp4');
    await concatVideoChunksWithAudio({ chunkPaths: [chunkA, chunkB], outputPath: out, targetDurationSec: 0 });
    assert.ok(fs.existsSync(out), 'joined output missing');
    // The mixed time_bases corrupt the concat's timestamps even at 2s
    // scale: an un-normalized join of this pair reports 23.1s for 4s of
    // video (VE017's real join reported 2378s for 439s). The fix must
    // restore the true duration — this is the reproducible signature.
    const joined = await probeVideo(out);
    assert.ok(Math.abs(joined.duration - 4) < 0.6, `joined duration ${joined.duration}s, expected ~4s (timestamp corruption not fixed)`);
    // VE017's master was frozen on one frame for the whole mixed stretch;
    // the second chunk's range must still show its (bright) content after
    // the fix.
    const meanA = frameMean(ffmpeg, out, 1);
    const meanB = frameMean(ffmpeg, out, 3);
    assert.ok(meanA > 20, `first chunk range black (mean ${meanA.toFixed(1)})`);
    assert.ok(meanB > 20, `second chunk range black after mixed concat (mean ${meanB.toFixed(1)}) — VE017 regression`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizeMixedChunks: mixed params are normalized, uniform params are left alone', async () => {
  const ffmpeg = await resolveBinary('ffmpeg');
  const ffprobe = await resolveBinary('ffprobe');
  assert.ok(ffmpeg, 'ffmpeg required');
  assert.ok(ffprobe, 'ffprobe required');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffmpeg-concat-norm-'));
  try {
    const chunkA = path.join(dir, 'chunkA.mp4');
    const chunkB = path.join(dir, 'chunkB.mp4');
    const chunkC = path.join(dir, 'chunkC.mp4');
    makeChunk(ffmpeg, chunkA, { pixFmt: 'yuv420p', timeBase: 15360, hue: 0 });
    makeChunk(ffmpeg, chunkB, { pixFmt: 'yuvj420p', timeBase: 90000, hue: 120 });
    makeChunk(ffmpeg, chunkC, { pixFmt: 'yuv420p', timeBase: 15360, hue: 240 });

    const mixed = await normalizeMixedChunks({ chunkPaths: [chunkA, chunkB], ffmpegBin: ffmpeg, ffprobeBin: ffprobe, workDir: dir });
    assert.equal(mixed.normalized, true, 'mixed chunks must be normalized');
    assert.equal(mixed.paths.length, 2);
    const normParams = await Promise.all(mixed.paths.map((p) => probeChunkVideoParams(ffprobe, p)));
    assert.equal(normParams[0].pixFmt, normParams[1].pixFmt);
    assert.equal(normParams[0].timeBase, normParams[1].timeBase);
    assert.equal(normParams[0].pixFmt, 'yuv420p');
    if (mixed.tmpDir) fs.rmSync(mixed.tmpDir, { recursive: true, force: true });

    const uniform = await normalizeMixedChunks({ chunkPaths: [chunkA, chunkC], ffmpegBin: ffmpeg, ffprobeBin: ffprobe, workDir: dir });
    assert.equal(uniform.normalized, false, 'uniform chunks must keep the fast stream-copy path');
    assert.deepEqual(uniform.paths, [chunkA, chunkC]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('concat of uniform chunks still works (fast stream-copy path)', async () => {
  const ffmpeg = await resolveBinary('ffmpeg');
  assert.ok(ffmpeg, 'ffmpeg required');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffmpeg-concat-uniform-'));
  try {
    const chunkA = path.join(dir, 'chunkA.mp4');
    const chunkB = path.join(dir, 'chunkB.mp4');
    makeChunk(ffmpeg, chunkA, { pixFmt: 'yuv420p', timeBase: 15360, hue: 0 });
    makeChunk(ffmpeg, chunkB, { pixFmt: 'yuv420p', timeBase: 15360, hue: 200 });
    const out = path.join(dir, 'joined.mp4');
    await concatVideoChunksWithAudio({ chunkPaths: [chunkA, chunkB], outputPath: out, targetDurationSec: 0 });
    assert.ok(fs.existsSync(out), 'joined output missing');
    assert.ok(frameMean(ffmpeg, out, 1) > 20, 'first chunk range black');
    assert.ok(frameMean(ffmpeg, out, 3) > 20, 'second chunk range black');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyRenderChunk rejects a chunk at ~75% of its expected duration (VE017 sections 0/20)', async () => {
  const ffmpeg = await resolveBinary('ffmpeg');
  const ffprobe = await resolveBinary('ffprobe');
  assert.ok(ffmpeg, 'ffmpeg required');
  assert.ok(ffprobe, 'ffprobe required');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffmpeg-verify-threshold-'));
  try {
    const chunk = path.join(dir, 'short.mp4');
    makeChunk(ffmpeg, chunk, { pixFmt: 'yuv420p', timeBase: 15360, hue: 0 });
    // The chunk is 2s of video. VE017 sections 0 and 20 shipped at
    // 631/840 (75.1%) and 615/794 (77.5%) of their expected frames and
    // passed the old 75% tolerance. At 80 expected frames (2.67s) this
    // 2s chunk is exactly that 75% case — it must now fail.
    const short = await verifyRenderChunk(chunk, 80, 30);
    assert.equal(short.ok, false, 'a chunk at 75% of expected duration must fail verification');
    assert.match(short.reason, /truncated/, `unexpected reason: ${short.reason}`);
    // And a full-length chunk still passes.
    const full = await verifyRenderChunk(chunk, 60, 30);
    assert.equal(full.ok, true, `a full-length chunk must pass: ${full.reason || ''}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
