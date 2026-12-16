/**
 * Tests for lib/remotionStream.js — frame-streaming Remotion renders.
 * Real renders are proven in proof/streaming-ab.js; these tests cover the
 * plumbing without a browser: exact ffmpeg args, the ordered pipe writer,
 * and loud failure modes via a stubbed renderer.
 */
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const test = require('node:test');

const {
  renderRemotionSectionStreamed,
  createFramePipeWriter,
  ffmpegArgsForSection,
  resolveFfmpegBin,
} = require('../lib/remotionStream');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'remotion-stream-test-'));

function makeJpeg(file, size = 64) {
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=c=0x336699:s=${size}x${size}`,
    '-frames:v', '1', '-q:v', '5', '-y', file], { timeout: 30000 });
}

// Fixture up front: the stubbed-render tests below read it.
makeJpeg(path.join(TMP, 'frame.jpg'));

function ffprobeCount(file) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0',
    '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', file], { encoding: 'utf8' });
  return Number(out.trim());
}

test('ffmpeg args mirror the CLI pre-stitcher (jpeg)', () => {
  const args = ffmpegArgsForSection({ width: 1920, height: 1080, fps: 30, imageFormat: 'jpeg', outputPath: '/tmp/o.mp4' });
  const flat = args.join(' ');
  assert.ok(args.includes('-f') && args.includes('image2pipe'), 'image2pipe input');
  assert.ok(args.includes('-vcodec') && args.includes('mjpeg'), 'mjpeg input codec');
  assert.ok(args.includes('-i') && args.includes('-'), 'stdin input');
  assert.ok(flat.includes('-c:v libx264'), 'libx264');
  assert.ok(flat.includes('-crf 18'), 'crf 18 (CLI default)');
  assert.ok(flat.includes('-pix_fmt yuv420p'), 'yuv420p');
  assert.ok(flat.includes('-video_track_timescale 90000'), 'timescale 90000');
  assert.ok(!flat.includes('colorspace') && !flat.includes('zscale'), 'no colorspace flags (v4 default colorSpace emits none — observed live)');
  assert.ok(args[args.length - 1] === '/tmp/o.mp4', 'output last');
  assert.ok(!flat.includes('-preset'), 'no x264 preset (CLI default)');
});

test('resolveFfmpegBin prefers the bundled compositor ffmpeg, else falls back', () => {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'remotion-ffprobe-'));
  const bundled = path.join(proj, 'node_modules', '@remotion', 'compositor-linux-x64-gnu');
  fs.mkdirSync(bundled, { recursive: true });
  const fake = path.join(bundled, 'ffmpeg');
  fs.writeFileSync(fake, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(fake, 0o755);
  assert.equal(resolveFfmpegBin({ projectDir: proj, ffmpegBin: 'ffmpeg' }), fake);
  assert.equal(resolveFfmpegBin({ projectDir: TMP, ffmpegBin: 'ffmpeg' }), 'ffmpeg');
});

test('ffmpeg args use png codec for png imageFormat', () => {
  const args = ffmpegArgsForSection({ width: 1920, height: 1080, fps: 30, imageFormat: 'png', outputPath: '/tmp/o.mp4' });
  assert.ok(args.includes('png'), 'png input codec');
  assert.ok(!args.includes('mjpeg'), 'no mjpeg for png');
});

test('bad frame range and imageFormat throw before any render', async () => {
  await assert.rejects(() => renderRemotionSectionStreamed({
    projectDir: TMP, start: 10, end: 9, outputPath: path.join(TMP, 'x.mp4'),
  }), /bad frame range/);
  await assert.rejects(() => renderRemotionSectionStreamed({
    projectDir: TMP, start: 0, end: 2, imageFormat: 'webp', outputPath: path.join(TMP, 'x.mp4'),
  }), /unsupported imageFormat/);
});

test('ordered writer drains out-of-order frames in order', async () => {
  const chunks = [];
  const fakeStdin = new (require('stream').Writable)({
    write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); },
  });
  const w = createFramePipeWriter(fakeStdin, { start: 10, end: 12 });
  await w.onFrame(Buffer.from('f12'), 12);
  await w.onFrame(Buffer.from('f10'), 10);
  await w.onFrame(Buffer.from('f11'), 11);
  const r = await w.finish();
  assert.deepEqual(chunks.map((c) => c.toString()), ['f10', 'f11', 'f12']);
  assert.deepEqual(r, { framesWritten: 3, framesExpected: 3 });
});

test('ordered writer rejects a short stream loudly', async () => {
  const fakeStdin = new (require('stream').Writable)({ write(_c, _e, cb) { cb(); } });
  const w = createFramePipeWriter(fakeStdin, { start: 0, end: 2 });
  await w.onFrame(Buffer.from('f0'), 0);
  await w.onFrame(Buffer.from('f1'), 1);
  await assert.rejects(() => w.finish(), /short: received 2\/3/);
});

test('ordered writer rejects duplicate and out-of-range frames', async () => {
  const fakeStdin = new (require('stream').Writable)({ write(_c, _e, cb) { cb(); } });
  const w = createFramePipeWriter(fakeStdin, { start: 5, end: 6 });
  await w.onFrame(Buffer.from('a'), 5);
  await assert.rejects(() => w.onFrame(Buffer.from('b'), 5), /duplicate frame 5/);
  await assert.rejects(() => w.onFrame(Buffer.from('c'), 7), /outside range/);
});

function stubRenderer(jpeg, framesToEmit, { throwInRender = null } = {}) {
  return {
    selectComposition: async () => ({ width: 64, height: 64, fps: 30, durationInFrames: 100, id: 'Documentary' }),
    renderFrames: async ({ frameRange, onFrameBuffer, onFrameUpdate }) => {
      if (throwInRender) throw new Error(throwInRender);
      const [start, end] = frameRange;
      // Emit out of order on purpose (reversed) to exercise the reorder window.
      const frames = [];
      for (let f = start; f <= end; f += 1) frames.push(f);
      for (const f of framesToEmit ?? frames.reverse()) {
        await onFrameBuffer(jpeg, f);
        onFrameUpdate?.(f - start + 1, f, 1);
      }
      return { assetsInfo: { chunkLengthInSeconds: 0 } };
    },
  };
}

test('streamed render with stubbed renderer: exact frame count, no per-frame files', async () => {
  const jpeg = fs.readFileSync(path.join(TMP, 'frame.jpg'));
  const out = path.join(TMP, 'streamed.mp4');
  const before = fs.readdirSync(TMP);
  const info = await renderRemotionSectionStreamed({
    projectDir: TMP,
    serveUrl: 'http://localhost:1/bundle',
    start: 0, end: 4, outputPath: out, ffmpegBin: 'ffmpeg',
    renderer: stubRenderer(jpeg),
  });
  assert.equal(info.framesWritten, 5);
  assert.equal(info.framesExpected, 5);
  assert.equal(ffprobeCount(out), 5);
  const after = fs.readdirSync(TMP).filter((f) => !before.includes(f));
  assert.deepEqual(after, ['streamed.mp4'], 'only the mp4 appears — no per-frame files');
});

test('streamed render fails loudly on a short stream (missing frame)', async () => {
  const jpeg = fs.readFileSync(path.join(TMP, 'frame.jpg'));
  const out = path.join(TMP, 'short.mp4');
  await assert.rejects(() => renderRemotionSectionStreamed({
    projectDir: TMP,
    serveUrl: 'http://localhost:1/bundle',
    start: 0, end: 4, outputPath: out, ffmpegBin: 'ffmpeg',
    renderer: stubRenderer(jpeg, [0, 1, 3, 4]), // frame 2 never arrives
  }), /short: received 4\/5/);
});

test('streamed render propagates a renderFrames failure', async () => {
  const jpeg = fs.readFileSync(path.join(TMP, 'frame.jpg'));
  await assert.rejects(() => renderRemotionSectionStreamed({
    projectDir: TMP,
    serveUrl: 'http://localhost:1/bundle',
    start: 0, end: 2, outputPath: path.join(TMP, 'x.mp4'), ffmpegBin: 'ffmpeg',
    renderer: stubRenderer(jpeg, null, { throwInRender: 'browser died' }),
  }), /browser died/);
});

test('streamed render fails loudly when ffmpeg dies mid-stream', async () => {
  const jpeg = fs.readFileSync(path.join(TMP, 'frame.jpg'));
  // A ffmpeg that exits immediately with an error.
  const killer = path.join(TMP, 'fake-ffmpeg.sh');
  fs.writeFileSync(killer, '#!/bin/sh\necho "fake ffmpeg boom" >&2\nexit 3\n');
  fs.chmodSync(killer, 0o755);
  await assert.rejects(() => renderRemotionSectionStreamed({
    projectDir: TMP,
    serveUrl: 'http://localhost:1/bundle',
    start: 0, end: 2, outputPath: path.join(TMP, 'y.mp4'), // Windows cannot execute a shebang. Node exits immediately on the
    // FFmpeg-only arguments, exercising the same broken encoder path.
    ffmpegBin: process.platform === 'win32' ? process.execPath : killer,
    renderer: stubRenderer(jpeg),
  }), /ffmpeg|stdin is closed/);
});

test('tiny jpeg fixture exists', () => {
  assert.ok(fs.statSync(path.join(TMP, 'frame.jpg')).size > 100);
});

// --- Adapter wiring: renderDocumentaryWithCheckpoints streams Remotion
// sections on attempt 0, falls back to the CLI on streamed failure, and
// MUSE_REMOTION_STREAM=0 restores pure CLI renders. Uses the same stub
// style as tests/render-resilience-and-editor.test.js.
const documentary = require('../adapters/documentary');

function streamTestProject() {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-stream-adapter-'));
  const rawVideo = path.join(projectDir, 'video.mp4');
  const voicePath = path.join(projectDir, 'voiceover.mp3');
  fs.writeFileSync(voicePath, Buffer.alloc(4096));
  return { projectDir, rawVideo, voicePath };
}

function fakeVerify(file) {
  if (!fs.existsSync(file)) return { ok: false, reason: 'missing' };
  return fs.readFileSync(file, 'utf8').startsWith('VALID_CHUNK:') ? { ok: true } : { ok: false, reason: 'bad' };
}

async function fakeConcat({ chunkPaths, outputPath }) {
  fs.writeFileSync(outputPath, 'MERGED:' + chunkPaths.map((p) => path.basename(p)).join(','));
  return outputPath;
}

function cliStub(calls, failFrames = null) {
  return async (_bin, args) => {
    const outArg = args.find((a) => a.startsWith('--output='));
    const framesArg = args.find((a) => a.startsWith('--frames='));
    calls.push(framesArg);
    if (failFrames && framesArg === failFrames) throw Object.assign(new Error('cli boom'), { retryable: true });
    fs.writeFileSync(outArg.slice('--output='.length), `VALID_CHUNK:${framesArg}`);
    return { code: 0 };
  };
}

function streamStub(calls, { fail = false } = {}) {
  return {
    createRemotionBundle: async () => {
      calls.push('bundle');
      return { serveUrl: 'http://stub/bundle', dispose: () => { calls.push('dispose'); } };
    },
    renderRemotionSectionStreamed: async ({ start, end, outputPath }) => {
      calls.push(`stream:${start}-${end}`);
      if (fail) throw new Error('stream boom');
      fs.writeFileSync(outputPath, `VALID_CHUNK:${start}-${end}`);
      return { framesWritten: end - start + 1, framesExpected: end - start + 1, ms: 5, serveUrl: 'http://stub/bundle' };
    },
  };
}

function withStreamEnv(value, fn) {
  const prev = process.env.MUSE_REMOTION_STREAM;
  if (value === undefined) delete process.env.MUSE_REMOTION_STREAM;
  else process.env.MUSE_REMOTION_STREAM = value;
  return fn().finally(() => {
    if (prev === undefined) delete process.env.MUSE_REMOTION_STREAM;
    else process.env.MUSE_REMOTION_STREAM = prev;
  });
}

test('adapter streams Remotion sections on attempt 0 and skips the CLI', async () => {
  const { projectDir, rawVideo, voicePath } = streamTestProject();
  try {
    const cliCalls = [];
    const streamCalls = [];
    const summary = await withStreamEnv(undefined, () => documentary.renderDocumentaryWithCheckpoints({
      jobId: 'j_stream_ok', projectDir, rawVideo, voicePath,
      totalFrames: 1800, compositionDigest: 'd1',
      options: {
        chunkFrames: 900, maxRenderRetries: 2, retryDelayFn: () => 5,
        verifyChunkFn: fakeVerify, concatChunksFn: fakeConcat,
        runProcessFn: cliStub(cliCalls),
        remotionStream: streamStub(streamCalls),
      },
    }));
    assert.equal(summary.mode, 'chunked');
    assert.equal(summary.chunks, 2);
    assert.deepEqual(cliCalls, [], 'CLI must not run when streaming succeeds');
    assert.deepEqual(streamCalls, ['bundle', 'stream:0-899', 'stream:900-1799', 'dispose'],
      'one shared bundle for the job, streamed per section, disposed after');
    assert.equal(fs.readFileSync(rawVideo, 'utf8'), 'MERGED:chunk_0000.mp4,chunk_0001.mp4');
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test('adapter falls back to the CLI when streaming fails', async () => {
  const { projectDir, rawVideo, voicePath } = streamTestProject();
  try {
    const cliCalls = [];
    const streamCalls = [];
    const summary = await withStreamEnv(undefined, () => documentary.renderDocumentaryWithCheckpoints({
      jobId: 'j_stream_fb', projectDir, rawVideo, voicePath,
      totalFrames: 1800, compositionDigest: 'd1',
      options: {
        chunkFrames: 900, maxRenderRetries: 2, retryDelayFn: () => 5,
        verifyChunkFn: fakeVerify, concatChunksFn: fakeConcat,
        runProcessFn: cliStub(cliCalls),
        remotionStream: streamStub(streamCalls, { fail: true }),
      },
    }));
    assert.equal(summary.mode, 'chunked');
    assert.deepEqual(streamCalls, ['bundle', 'stream:0-899', 'stream:900-1799', 'dispose'],
      'stream attempted per section (bundle created once), then CLI fallback');
    assert.deepEqual(cliCalls, ['--frames=0-899', '--frames=900-1799']);
    assert.equal(fs.readFileSync(rawVideo, 'utf8'), 'MERGED:chunk_0000.mp4,chunk_0001.mp4');
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test('MUSE_REMOTION_STREAM=0 restores pure CLI renders (kill-switch)', async () => {
  const { projectDir, rawVideo, voicePath } = streamTestProject();
  try {
    const cliCalls = [];
    const streamCalls = [];
    const summary = await withStreamEnv('0', () => documentary.renderDocumentaryWithCheckpoints({
      jobId: 'j_stream_off', projectDir, rawVideo, voicePath,
      totalFrames: 1800, compositionDigest: 'd1',
      options: {
        chunkFrames: 900, maxRenderRetries: 2, retryDelayFn: () => 5,
        verifyChunkFn: fakeVerify, concatChunksFn: fakeConcat,
        runProcessFn: cliStub(cliCalls),
        remotionStream: streamStub(streamCalls),
      },
    }));
    assert.equal(summary.mode, 'chunked');
    assert.deepEqual(streamCalls, [], 'streaming must not even bundle when killed');
    assert.deepEqual(cliCalls, ['--frames=0-899', '--frames=900-1799']);
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});
