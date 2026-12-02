/**
 * Frame-streaming Remotion renderer (Dec 2, render-speed step 4).
 *
 * Renders a Remotion section with @remotion/renderer `renderFrames` and
 * pipes each captured frame buffer straight into ffmpeg stdin — no
 * per-frame JPEG/PNG files are written to disk at any point.
 *
 * Why this exists: the stock `remotion render` CLI already parallel-encodes
 * (frames piped to a pre-stitcher ffmpeg as JPEG buffers), so this module
 * reproduces that pipeline directly — same JPEG quality (80), same ffmpeg
 * input (`-f image2pipe -vcodec mjpeg`) and same encode args (libx264,
 * crf 18, yuv420p, timescale 90000, no colorspace flags — v4 default
 * colorSpace 'default' emits none, observed live on the CLI path) — while
 * CLI cannot do per section:
 *   1. bundle once per job and reuse it for every Remotion section
 *      (the CLI re-bundles on every invocation);
 *   2. lossless PNG buffers instead of JPEG q80 (leg C in the proof),
 *      which skips the lossy JPEG round-trip entirely.
 * Raw shared-memory frames are NOT available on this VM: stock ffmpeg
 * 8.1.2 has no `remotionshm` demuxer, so Remotion's raw-frame path is
 * closed and encoded-image buffers are the only pipe available.
 *
 * Failure is loud, never a silent short video: the frame count is
 * asserted against the section, a mid-stream ffmpeg death rejects with
 * its stderr tail, and the caller falls back to the CLI path.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// Exact encode args of Remotion 4.0.541's h264 pre-stitcher
// (prespawn-ffmpeg.js + generateFfmpegArgs with CLI defaults: crf 18,
// no x264 preset, pixelFormat yuv420p, colorSpace 'default' = no flags).
// Observed live: `-c:v libx264 -pix_fmt yuv420p -video_track_timescale
// 90000 -crf 18`. (The zscale/color flags only appear with an explicit
// --color-space=bt709, which the adapter does not pass.)

function resolveFromProject(projectDir, name) {
  try {
    return require.resolve(name, { paths: [projectDir] });
  } catch {
    return require.resolve(name);
  }
}

function loadRenderer(projectDir) {
  const rendererPath = resolveFromProject(projectDir, '@remotion/renderer');
  const bundlerPath = resolveFromProject(projectDir, '@remotion/bundler');
  return {
    renderer: require(rendererPath),
    bundler: require(bundlerPath),
  };
}

/**
 * Bundle the Remotion project once. Returns { serveUrl, dispose }.
 * The bundle dir is a temp dir owned by this call — dispose() deletes it.
 * Reuse one bundle for every section of a job; never share across jobs
 * (the Composition is generated per job).
 */
async function createRemotionBundle({ projectDir, entryPoint = 'src/index.ts', onProgress = () => {} }) {
  const { bundler } = loadRenderer(projectDir);
  let bundleDir = null;
  const serveUrl = await bundler.bundle({
    entryPoint: path.join(projectDir, entryPoint),
    onProgress,
    onDirectoryCreated: (dir) => { bundleDir = dir; },
  });
  return {
    serveUrl,
    bundleDir,
    dispose() {
      if (bundleDir) { try { fs.rmSync(bundleDir, { recursive: true, force: true }); } catch { /* ignore */ } }
    },
  };
}

/**
 * The CLI's pre-stitcher runs Remotion's bundled compositor ffmpeg
 * (n7.1), not the system ffmpeg — resolve it from the project's
 * node_modules when present so the streamed encode matches the CLI's
 * exactly (same x264 build). Falls back to the passed ffmpegBin.
 */
function resolveFfmpegBin({ projectDir, ffmpegBin = 'ffmpeg' }) {
  const candidates = [
    path.join(projectDir, 'node_modules', '@remotion', 'compositor-linux-x64-gnu', 'ffmpeg'),
  ];
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch { /* not usable */ }
  }
  return ffmpegBin;
}

function ffmpegArgsForSection({ width, height, fps, imageFormat, outputPath }) {
  return [
    '-r', String(fps),
    '-f', 'image2pipe',
    '-s', `${width}x${height}`,
    '-vcodec', imageFormat === 'jpeg' ? 'mjpeg' : 'png',
    '-i', '-',
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-video_track_timescale', '90000',
    '-crf', '18',
    '-y', outputPath,
  ];
}

function writeWithBackpressure(stream, chunk) {
  // NOTE: the caller must attach a permanent 'error' sink to the stream
  // (see renderRemotionSectionStreamed): a Socket emits 'error' on EPIPE
  // even when the write callback also reports it, and an 'error' with no
  // listener is an uncaught exception. The callback below is the only
  // error channel here.
  return new Promise((resolve, reject) => {
    if (stream.destroyed || stream.writableEnded) {
      reject(new Error('ffmpeg stdin is closed'));
      return;
    }
    let done = false;
    const settle = (e) => {
      if (done) return;
      done = true;
      if (e) reject(e);
      else resolve();
    };
    const ok = stream.write(chunk, settle);
    if (!ok) stream.once('drain', () => settle());
  });
}

/**
 * Ordered frame writer: frames render concurrently and may arrive out of
 * order; ffmpeg stdin needs them strictly in order. Holds a small reorder
 * window keyed by frame number and drains consecutive frames as they
 * complete. finish() asserts every expected frame arrived — a short
 * stream is a loud error, never a silent short video.
 */
function createFramePipeWriter(stdin, { start, end }) {
  const frameCount = end - start + 1;
  let nextFrame = start;
  let received = 0;
  const pending = new Map();
  const seen = new Set();
  let writeChain = Promise.resolve();
  let failed = null;
  const drainInOrder = () => {
    while (pending.has(nextFrame)) {
      const buf = pending.get(nextFrame);
      pending.delete(nextFrame);
      nextFrame += 1;
      writeChain = writeChain.then(() => writeWithBackpressure(stdin, buf));
    }
    return writeChain;
  };
  return {
    async onFrame(buffer, frame) {
      if (failed) throw failed;
      if (!Number.isInteger(frame) || frame < start || frame > end) {
        throw new Error(`frame ${frame} outside range ${start}-${end}`);
      }
      if (seen.has(frame)) throw new Error(`duplicate frame ${frame}`);
      seen.add(frame);
      received += 1;
      pending.set(frame, buffer);
      try {
        await drainInOrder();
      } catch (e) {
        failed = e;
        throw e;
      }
    },
    async finish() {
      await writeChain;
      if (received !== frameCount) {
        throw new Error(`streamed render short: received ${received}/${frameCount} frames for ${start}-${end}; refusing a short video`);
      }
      if (nextFrame - 1 !== end) {
        throw new Error(`streamed render incomplete: last frame written ${nextFrame - 1}, expected ${end}`);
      }
      return { framesWritten: received, framesExpected: frameCount };
    },
  };
}

/**
 * Render one Remotion section by streaming frame buffers into ffmpeg.
 * Returns { framesWritten, framesExpected, ms, serveUrl }.
 * Throws loudly on: ffmpeg death, short frame count, renderFrames error.
 */
async function renderRemotionSectionStreamed({
  projectDir,
  serveUrl = null,
  compositionId = 'Documentary',
  start,
  end,
  outputPath,
  ffmpegBin = 'ffmpeg',
  browserExec = '',
  concurrency = 1,
  imageFormat = 'jpeg',
  jpegQuality = 80,
  timeoutMs = 120000,
  onProgress = () => {},
  signal,
  // Test-only injection: a stubbed renderer/bundler (production passes none).
  renderer: injectedRenderer = null,
  bundler: injectedBundler = null,
}) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || end < start) {
    throw new Error(`renderRemotionSectionStreamed: bad frame range ${start}-${end}`);
  }
  if (imageFormat !== 'jpeg' && imageFormat !== 'png') {
    throw new Error(`renderRemotionSectionStreamed: unsupported imageFormat ${imageFormat}`);
  }
  const frameCount = end - start + 1;
  const renderer = injectedRenderer || loadRenderer(projectDir).renderer;
  let bundle = null;
  if (!serveUrl) {
    if (injectedBundler) {
      serveUrl = await injectedBundler.bundle({ entryPoint: path.join(projectDir, 'src/index.ts') });
    } else {
      bundle = await createRemotionBundle({ projectDir });
      serveUrl = bundle.serveUrl;
    }
  }
  try {
    const composition = await renderer.selectComposition({
      serveUrl,
      id: compositionId,
      browserExecutable: browserExec || undefined,
    });
    const { width, height, fps } = composition;
    const ffmpegBinUsed = resolveFfmpegBin({ projectDir, ffmpegBin });
    const ffmpeg = spawn(ffmpegBinUsed, ffmpegArgsForSection({ width, height, fps, imageFormat, outputPath }), {
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    // Permanent sink: stdin emits 'error' (EPIPE) on its own in addition
    // to failing the write callback — without a listener that is an
    // uncaught exception that kills the process. Errors surface through
    // the write callbacks / ffmpegDone instead.
    ffmpeg.stdin.on('error', () => {});
    let stderrTail = '';
    ffmpeg.stderr.on('data', (d) => {
      stderrTail = (stderrTail + d.toString('utf8')).slice(-4000);
    });
    const ffmpegDone = new Promise((resolve, reject) => {
      ffmpeg.on('error', (e) => reject(new Error(`ffmpeg spawn failed: ${e.message}`)));
      ffmpeg.on('close', (code, sig) => {
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg exited code=${code} signal=${sig || ''} stderr=${stderrTail.slice(-800)}`));
      });
    });
    // Capture an ffmpeg death without an unhandled rejection: if the
    // encoder dies mid-stream the frame writes fail too, and this error
    // (with ffmpeg's stderr) is the one worth reporting.
    let ffmpegError = null;
    ffmpegDone.catch((e) => { ffmpegError = e; });
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      try { ffmpeg.kill('SIGKILL'); } catch { /* ignore */ }
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    // Frames render concurrently and may arrive out of order; the pipe
    // writer holds a small reorder window and drains them in order.
    const writer = createFramePipeWriter(ffmpeg.stdin, { start, end });

    const started = Date.now();
    try {
      await renderer.renderFrames({
        composition,
        serveUrl,
        frameRange: [start, end],
        outputDir: null,
        onFrameBuffer: async (buffer, frame) => {
          if (aborted) throw new Error('render aborted');
          await writer.onFrame(buffer, frame);
        },
        onFrameUpdate: (framesRendered) => {
          onProgress(Math.min(frameCount, framesRendered), frameCount);
        },
        imageFormat,
        // jpegQuality is only valid for jpeg; passing it with png throws.
        jpegQuality: imageFormat === 'jpeg' ? jpegQuality : undefined,
        concurrency,
        browserExecutable: browserExec || undefined,
        muted: true,
        timeoutInMilliseconds: timeoutMs,
      });
    } catch (e) {
      // A render failure must never leave a live ffmpeg behind. If ffmpeg
      // died on its own, its error (with stderr) explains the failure
      // better than the write error it caused — but the close event may
      // lag the EPIPE by a tick, so wait briefly for it to land. Which
      // error to report: an EPIPE means the pipe broke, and only
      // ffmpeg's exit breaks it, so an ffmpeg error wins then even if
      // the SIGKILL below landed mid-exit; a render error (browser
      // died, short stream) is the cause when ffmpeg was killed alive.
      try { ffmpeg.kill('SIGKILL'); } catch { /* ignore */ }
      await Promise.race([
        ffmpegDone.then(() => null, () => null),
        new Promise((r) => setTimeout(r, 500)),
      ]);
      const isPipeError = /EPIPE|stdin is closed/i.test(String(e && e.message));
      if (ffmpegError && (ffmpeg.signalCode !== 'SIGKILL' || isPipeError)) throw ffmpegError;
      throw e;
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
    }
    // All frames rendered: flush the reorder window, then close stdin.
    const { framesWritten } = await writer.finish().catch((e) => {
      try { ffmpeg.kill('SIGKILL'); } catch { /* ignore */ }
      throw e;
    });
    ffmpeg.stdin.end();
    await ffmpegDone;
    return { framesWritten, framesExpected: frameCount, ms: Date.now() - started, serveUrl, ffmpegBin: ffmpegBinUsed };
  } finally {
    if (bundle) bundle.dispose();
  }
}

module.exports = {
  createRemotionBundle,
  renderRemotionSectionStreamed,
  createFramePipeWriter,
  ffmpegArgsForSection,
  resolveFfmpegBin,
};
