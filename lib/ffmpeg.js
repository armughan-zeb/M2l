'use strict';

/**
 * FFmpeg/FFprobe discovery and objective local media checks.
 *
 * Muse artifacts are validated by the CMS again before publication. These
 * local checks only avoid uploading an obviously invalid master or thumbnail.
 */

const fs = require('fs');
const { randomUUID } = require('node:crypto');
const path = require('path');
const { spawn } = require('child_process');

const candidates = [];

function addCandidate(binary, values) {
  for (const value of values) {
    if (value) candidates.push({ binary, path: String(value).trim() });
  }
}

addCandidate('ffprobe', [
  process.env.FFPROBE_PATH,
  process.env.MUSE_FFMPEG_DIR && path.join(process.env.MUSE_FFMPEG_DIR, process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'),
  process.env.MUSE_FFMPEG_DIR && path.join(process.env.MUSE_FFMPEG_DIR, 'bin', process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'),
  '/usr/bin/ffprobe',
  '/usr/local/bin/ffprobe',
  '/snap/bin/ffprobe',
  'ffprobe'
]);
addCandidate('ffmpeg', [
  process.env.FFMPEG_PATH,
  process.env.MUSE_FFMPEG_DIR && path.join(process.env.MUSE_FFMPEG_DIR, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'),
  process.env.MUSE_FFMPEG_DIR && path.join(process.env.MUSE_FFMPEG_DIR, 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'),
  '/usr/bin/ffmpeg',
  '/usr/local/bin/ffmpeg',
  '/snap/bin/ffmpeg',
  'ffmpeg'
]);

const resolved = new Map();

function executableExists(binary) {
  if (path.isAbsolute(binary)) {
    if (!fs.existsSync(binary)) return false;
    if (process.platform !== 'win32') {
      try {
        fs.accessSync(binary, fs.constants.X_OK);
      } catch {
        try {
          fs.chmodSync(binary, 0o755);
          return true;
        } catch {
          return false;
        }
      }
    }
    return true;
  }
  return true;
}

function probeBinary(binary) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(binary, ['-version'], { windowsHide: true, stdio: 'ignore' });
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      resolve(false);
    }, 5000);
    child.on('error', () => { clearTimeout(timer); resolve(false); });
    child.on('close', code => { clearTimeout(timer); resolve(code === 0); });
  });
}

async function resolveBinary(name) {
  if (resolved.has(name)) return resolved.get(name);
  let found = '';
  for (const candidate of candidates) {
    if (candidate.binary !== name) continue;
    if (!executableExists(candidate.path)) continue;
    if (await probeBinary(candidate.path)) { found = candidate.path; break; }
  }
  resolved.set(name, found);
  return found;
}

async function availability() {
  const [ffprobe, ffmpeg] = await Promise.all([resolveBinary('ffprobe'), resolveBinary('ffmpeg')]);
  return { ffprobe, ffmpeg, ok: Boolean(ffprobe && ffmpeg) };
}

function run(binary, args, timeoutMs) {
  return new Promise(resolve => {
    let child;
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (status, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, stdout, stderr: stderr || error || '' });
    };
    try {
      child = spawn(binary, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ status: -1, stdout: '', stderr: error.message });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      finish(-1, 'Media command timed out');
    }, Math.max(1000, Number(timeoutMs) || 60000));
    child.stdout.on('data', chunk => { stdout = (stdout + chunk.toString('utf8')).slice(-4 * 1024 * 1024); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-2 * 1024 * 1024); });
    child.on('error', error => finish(-1, error.message));
    child.on('close', code => finish(code));
  });
}

async function probeVideo(filePath) {
  const ffprobe = await resolveBinary('ffprobe');
  if (!ffprobe) throw new Error('FFprobe was not found. Set FFPROBE_PATH or MUSE_FFMPEG_DIR.');
  const result = await run(ffprobe, [
    '-v', 'error', '-show_entries',
    'format=duration,size:stream=index,codec_type,codec_name,duration,channels,sample_rate,width,height,avg_frame_rate',
    '-of', 'json', filePath
  ], 60000);
  if (result.status !== 0) throw new Error('FFprobe could not read the rendered master: ' + String(result.stderr || '').slice(-600));
  let data = {};
  try { data = JSON.parse(result.stdout || '{}'); } catch { throw new Error('FFprobe returned invalid metadata'); }
  const streams = Array.isArray(data.streams) ? data.streams : [];
  const video = streams.find(stream => stream.codec_type === 'video');
  const audio = streams.find(stream => stream.codec_type === 'audio');
  // avg_frame_rate comes back as a fraction ("30/1", "30000/1001").
  let fps = 0;
  const rate = String(video && video.avg_frame_rate || '');
  const parts = rate.split('/').map(Number);
  if (parts.length === 2 && parts[1] > 0) fps = parts[0] / parts[1];
  else if (parts.length === 1 && Number.isFinite(parts[0])) fps = parts[0];
  return {
    duration: Number(data.format && data.format.duration) || Number(video && video.duration) || 0,
    size: Number(data.format && data.format.size) || fs.statSync(filePath).size,
    width: Number(video && video.width) || 0,
    height: Number(video && video.height) || 0,
    hasVideo: Boolean(video),
    hasAudio: Boolean(audio),
    audioDuration: Number(audio && audio.duration) || 0,
    videoCodec: String(video && video.codec_name || ''),
    audioCodec: String(audio && audio.codec_name || ''),
    fps,
  };
}

async function validateVideoMaster(filePath, expectedMinutes) {
  if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return { ok: false, failures: ['Rendered master is missing'] };
  }
  if (fs.statSync(filePath).size < 1024 * 1024) {
    return { ok: false, failures: ['Rendered master is smaller than 1 MB'] };
  }
  const master = await probeVideo(filePath);
  const failures = [];
  // No minimum-duration floor (Nov 29, 2026, user order): a short master is
  // valid — even 6-10s. Duration was failing real 1-min jobs whose narration
  // lands at ~53s against a 60s floor. Only a zero/negative duration (a
  // broken probe) still fails via the decode check below.
  if (!master.hasVideo) failures.push('Rendered master has no video stream');
  const is1080p = (master.width >= 1920 && master.height >= 1080) ||
    (master.width >= 1080 && master.height >= 1920);
  if (!is1080p) {
    failures.push(`Rendered master is ${master.width}x${master.height}; 1080p minimum is required (1920x1080 or 1080x1920)`);
  }
  if (!master.hasAudio) failures.push('Rendered master has no audio stream');

  const ffmpeg = await resolveBinary('ffmpeg');
  if (!ffmpeg) {
    failures.push('FFmpeg was not found for the full-decode check (set FFMPEG_PATH or MUSE_FFMPEG_DIR)');
  } else if (!failures.length) {
    const decode = await run(ffmpeg, ['-v', 'error', '-xerror', '-i', filePath, '-f', 'null', process.platform === 'win32' ? 'NUL' : '/dev/null'], 30 * 60 * 1000);
    if (decode.status !== 0) failures.push('Rendered master could not be fully decoded: ' + String(decode.stderr || '').slice(-500));
  }
  return { ok: failures.length === 0, failures, master };
}

async function validateThumbnail(filePath, aspect = '16:9') {
  if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return { ok: false, error: 'Thumbnail file is missing' };
  }
  if (fs.statSync(filePath).size < 1024) return { ok: false, error: 'Thumbnail is smaller than 1 KB' };
  const ffprobe = await resolveBinary('ffprobe');
  if (!ffprobe) return { ok: false, error: 'FFprobe was not found to validate the thumbnail' };
  const result = await run(ffprobe, ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'json', filePath], 20000);
  let stream;
  try { stream = JSON.parse(result.stdout).streams[0]; } catch { /* handled below */ }
  if (result.status !== 0 || !stream) return { ok: false, error: 'Thumbnail cannot be decoded as an image' };
  const width = Number(stream.width);
  const height = Number(stream.height);
  if (Math.min(width, height) < 360 || Math.max(width, height) < 640) {
    return { ok: false, error: `Thumbnail resolution is too small (${width}x${height})` };
  }
  const [a, b] = String(aspect || '16:9').split(':').map(Number);
  if (a && b && Math.abs(width / height - a / b) > 0.1) {
    return { ok: false, error: `Thumbnail aspect ${width}x${height} does not match ${aspect}` };
  }
  return { ok: true, width, height, size: fs.statSync(filePath).size };
}

async function extractFrame(videoPath, destination, { atSeconds } = {}) {
  const ffmpeg = await resolveBinary('ffmpeg');
  if (!ffmpeg) throw new Error('FFmpeg was not found to extract a thumbnail frame. Set FFMPEG_PATH or MUSE_FFMPEG_DIR, or configure MUSE_THUMBNAIL_COMMAND.');
  let position = Number(atSeconds);
  if (!Number.isFinite(position) || position <= 0) {
    const master = await probeVideo(videoPath);
    position = Math.max(1, Math.min(master.duration * 0.08, 45));
  }
  const result = await run(ffmpeg, [
    '-v', 'error', '-ss', position.toFixed(2), '-i', videoPath,
    '-frames:v', '1', '-q:v', '2', '-y', destination
  ], 120000);
  if (result.status !== 0 || !fs.existsSync(destination) || fs.statSync(destination).size < 1024) {
    throw new Error('Could not extract a thumbnail frame from the master: ' + String(result.stderr || '').slice(-500));
  }
  return destination;
}

// --- CMS / share-link upload caps (Nov 10 + Nov 28, 2026) -----------------
// Both the remote-storage share link and the CMS upload through the
// Cloudflare Tunnel reject files over ~100 MB (HTTP 413 — seen on the
// 277 MB BNSF master, Nov 10 15:05 PKT). Masters over the limit are
// transcoded to fit ~95 MB before upload instead of failing delivery.
//
// Cloudflare window cap (Nov 28, 2026): the tunnel PUT must also finish
// inside Cloudflare's 100s response window. The GTA job's 49 MB master
// took ~127s per upload attempt over the slow tunnel (~0.39 MB/s), so
// Cloudflare 524'd all 3 attempts. Masters that can fit 30 MB at the
// 700 kbps video floor are transcoded to 30 MB instead (~77s at the
// measured speed, inside the window); longer videos keep the 95 MB cap
// and rely on the transient retry — a 524 never fails the job anymore
// (see lib/cmsRetry.js), so the daemon keeps retrying the upload on
// later resume cycles instead of abandoning a finished video.
const UPLOAD_SIZE_LIMIT_BYTES = 95_000_000;
const UPLOAD_WINDOW_LIMIT_BYTES = 30_000_000;
const UPLOAD_AUDIO_KBPS = 128;
// Window floor: a long video that cannot hold 1080p at 700 kbps inside
// the 30 MB window still ships — at a lower bitrate — instead of
// 524-looping forever on a 95 MB file the tunnel can never deliver in
// one window. Below 150 kbps video the picture is not worth shipping.
const UPLOAD_WINDOW_MIN_VIDEO_KBPS = 150;

// Video bitrate (kbps) that fits `durationSeconds` under `limitBytes`:
// total budget minus audio, capped at 7 Mbps (the BNSF 1080p recipe),
// floored at `minVideoKbps` (700 by default; 150 for the window cap).
// Returns 0 when even the floor cannot fit the duration.
function uploadBitrateForDuration(durationSeconds, limitBytes = UPLOAD_SIZE_LIMIT_BYTES, minVideoKbps = 700) {
  const duration = Number(durationSeconds) || 0;
  if (duration <= 0) return 0;
  const limit = Math.max(1, Number(limitBytes) || UPLOAD_SIZE_LIMIT_BYTES);
  const totalKbps = (limit * 8 * 0.92) / duration / 1000;
  const videoKbps = Math.floor(totalKbps - UPLOAD_AUDIO_KBPS);
  const floor = Math.max(1, Number(minVideoKbps) || 700);
  if (videoKbps < floor) return 0;
  return Math.min(7000, videoKbps);
}

// Return the file to upload: the master itself when it fits the cap,
// otherwise a re-encode beside it (video-upload.mp4) sized to fit.
// Reuses a previous re-encode when it is newer than the master and fits.
// Throws (fail closed) when the master cannot be made to fit — never
// upload an oversize file and eat a 413 after a full render.
async function ensureUploadableMaster(filePath) {
  const originalBytes = fs.statSync(filePath).size;
  // Effective limit: the Cloudflare window cap (30 MB) whenever the video
  // fits it — at the 700 kbps floor for short videos, at the 150 kbps
  // window floor for long ones — else the 95 MB CMS cap, which relies on
  // the transient retry (lib/cmsRetry.js) when the tunnel is slow.
  // The probe is best-effort: a file that is not a video keeps the old
  // 95 MB behavior instead of failing the passthrough.
  let limitBytes = UPLOAD_SIZE_LIMIT_BYTES;
  let minVideoKbps = 700;
  try {
    const probe = await probeVideo(filePath);
    if (uploadBitrateForDuration(probe.duration, UPLOAD_WINDOW_LIMIT_BYTES, UPLOAD_WINDOW_MIN_VIDEO_KBPS) > 0) {
      limitBytes = UPLOAD_WINDOW_LIMIT_BYTES;
      minVideoKbps = UPLOAD_WINDOW_MIN_VIDEO_KBPS;
    }
  } catch { /* keep the 95 MB cap */ }
  if (originalBytes <= limitBytes) {
    return { path: filePath, transcoded: false, originalBytes, bytes: originalBytes };
  }
  const directory = path.dirname(filePath);
  const destination = path.join(directory, 'video-upload.mp4');
  const master = await probeVideo(filePath);
  const matchesMaster = async candidate => {
    try {
      const video = await probeVideo(candidate);
      return video.hasVideo && video.hasAudio && video.width >= 1920 && video.height >= 1080 &&
        Math.abs(video.duration - master.duration) <= 0.5;
    } catch {
      return false;
    }
  };
  if (fs.existsSync(destination)) {
    const destStat = fs.statSync(destination);
    if (destStat.size <= limitBytes && destStat.mtimeMs >= fs.statSync(filePath).mtimeMs &&
        await matchesMaster(destination)) {
      return { path: destination, transcoded: true, originalBytes, bytes: destStat.size };
    }
  }
  const limitMB = Math.round(limitBytes / 1e6);
  const ffmpeg = await resolveBinary('ffmpeg');
  if (!ffmpeg) throw new Error(`Rendered master is ${Math.round(originalBytes / 1e6)} MB, over the ~${limitMB} MB upload cap, and FFmpeg was not found to transcode it. Set FFMPEG_PATH or MUSE_FFMPEG_DIR.`);
  const videoKbps = uploadBitrateForDuration(master.duration, limitBytes, minVideoKbps);
  if (!videoKbps) {
    throw new Error(`Rendered master is ${Math.round(originalBytes / 1e6)} MB / ${Math.round(master.duration)}s; a 1080p re-encode at the bitrate floor cannot fit the ~${limitMB} MB upload cap. Split the video or deliver it outside the CMS.`);
  }
  // CMS requires 1080p. Publish the compressed copy only after it is complete.
  const temporary = path.join(directory, `video-upload-${randomUUID()}.part.mp4`);
  try {
    const result = await run(ffmpeg, [
      '-v', 'error', '-i', filePath,
      '-vf', 'scale=1920:1080',
      '-c:v', 'libx264', '-preset', 'veryfast',
      '-b:v', `${videoKbps}k`, '-maxrate', `${videoKbps}k`, '-bufsize', `${videoKbps * 2}k`,
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', `${UPLOAD_AUDIO_KBPS}k`,
      '-movflags', '+faststart', '-y', temporary
    ], 30 * 60 * 1000);
    if (result.status !== 0 || !fs.existsSync(temporary)) {
      throw new Error('Could not transcode the oversize master for upload: ' + String(result.stderr || '').slice(-500));
    }
    const bytes = fs.statSync(temporary).size;
    if (bytes > limitBytes) {
      throw new Error(`Transcoded master is still ${Math.round(bytes / 1e6)} MB, over the ~${limitMB} MB upload cap. Deliver it outside the CMS.`);
    }
    if (!await matchesMaster(temporary)) throw new Error('Upload copy must preserve 1080p video, audio and master duration');
    fs.renameSync(temporary, destination);
    return { path: destination, transcoded: true, originalBytes, bytes };
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch { /* keep the primary encode error */ }
  }
}

async function verifyRenderChunk(filePath, expectedFrames, fps = 30) {
  if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return { ok: false, reason: 'chunk file missing' };
  }
  const size = fs.statSync(filePath).size;
  if (size < 2048) return { ok: false, reason: `chunk too small (${size} bytes)` };
  try {
    const info = await probeVideo(filePath);
    if (!info.hasVideo) return { ok: false, reason: 'chunk has no video stream' };
    const expectedSec = Math.max(0.2, (Number(expectedFrames) || 30) / (Number(fps) || 30));
    // Nov 30, 2026 (VE017): the old 0.75 tolerance let sections 0 and 20
    // ship at 631/840 (75.1%) and 615/794 (77.5%) of their expected frames
    // — ~13s of voiceover with no matching video. A correctly rendered
    // section lands within a few frames of its expected duration, so 0.95
    // (plus the 0.35s container-rounding grace) catches any real shortfall
    // while legitimate chunks still pass with a wide margin.
    if (info.duration + 0.35 < expectedSec * 0.95) {
      return { ok: false, reason: `chunk truncated (${info.duration.toFixed(2)}s vs expected ${expectedSec.toFixed(2)}s)` };
    }
    return { ok: true, size, info };
  } catch (error) {
    return { ok: false, reason: `ffprobe failed: ${error.message}` };
  }
}

function escapeConcatPath(p) {
  return path.resolve(p).replace(/\\/g, '/').replace(/'/g, "'\\''");
}

// Nov 30, 2026 (VE017): the two renderers emit chunks with DIFFERENT video
// parameters — ffmpeg sections come out pix_fmt=yuv420p with
// time_base 1/15360, Remotion sections come out pix_fmt=yuvj420p (full
// range) with time_base 1/90000. Stream-copying that mix through the concat
// demuxer produces a master that decodes as ONE FROZEN FRAME for the whole
// mixed stretch (VE017: ~90-389s of 439.7s frozen on a single mid-bright
// frame — sequential 1fps decode, 300s at exactly mean brightness 98.7;
// the earlier `-ss` frame reads were misleading, seek-based extraction
// returns wrong frames on these files — real content only in the first
// ~90s and last ~50s) and reports a bogus duration (2378s for a 439s video).
// Re-encoding the concatenated stream does NOT fix it — the corruption is
// in the demuxed stream itself, so the re-encode faithfully re-encodes
// the frozen frame. The fix is to normalize the chunks to ONE canonical format
// BEFORE the concat, so the demuxer only ever sees a uniform stream.
// A uniform set of chunks keeps the fast stream-copy path (no re-encode).
async function probeChunkVideoParams(ffprobeBin, filePath) {
  const result = await run(ffprobeBin, [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=codec_name,pix_fmt,time_base,r_frame_rate,width,height',
    '-of', 'json', filePath,
  ], 60000);
  if (result.status !== 0) return null;
  let stream = null;
  try { stream = JSON.parse(result.stdout || '{}').streams?.[0] || null; } catch { return null; }
  if (!stream) return null;
  const rate = String(stream.r_frame_rate || '');
  const parts = rate.split('/').map(Number);
  const fps = parts.length === 2 && parts[1] > 0 ? parts[0] / parts[1] : Number(parts[0]) || 0;
  return {
    codec: String(stream.codec_name || ''),
    pixFmt: String(stream.pix_fmt || ''),
    timeBase: String(stream.time_base || ''),
    fps,
    width: Number(stream.width) || 0,
    height: Number(stream.height) || 0,
  };
}

function chunkParamsKey(params) {
  return [params.codec, params.pixFmt, params.timeBase, params.fps, params.width, params.height].join('|');
}

// When the chunks' video parameters differ, re-encode each one to a single
// canonical format (h264 / yuv420p / 30fps / first chunk's size / timebase
// 1/15360) in a temp dir and return those paths. When they already agree
// (or cannot be probed), returns the original paths untouched so the fast
// stream-copy path is preserved. Never throws — on any failure the caller
// falls back to concatenating the original chunks.
async function normalizeMixedChunks({ chunkPaths, ffmpegBin, ffprobeBin, workDir }) {
  if (!Array.isArray(chunkPaths) || chunkPaths.length < 2) return { paths: chunkPaths, normalized: false, tmpDir: null };
  let params = null;
  try {
    params = await Promise.all(chunkPaths.map((p) => probeChunkVideoParams(ffprobeBin, p)));
  } catch { return { paths: chunkPaths, normalized: false, tmpDir: null }; }
  if (params.some((p) => !p)) return { paths: chunkPaths, normalized: false, tmpDir: null };
  const firstKey = chunkParamsKey(params[0]);
  if (params.every((p) => chunkParamsKey(p) === firstKey)) return { paths: chunkPaths, normalized: false, tmpDir: null };
  const canonical = params[0];
  const tmpDir = path.join(workDir, `concat-normalize-${randomUUID()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  const normalized = [];
  try {
    for (let i = 0; i < chunkPaths.length; i += 1) {
      const out = path.join(tmpDir, `${String(i).padStart(4, '0')}.mp4`);
      // Full-range ('yuvj*') inputs must be range-converted, not just
      // relabelled: a bare -pix_fmt yuv420p leaves a yuvj420p input as
      // yuvj420p (x264 re-derives the format from the frame's range flag),
      // and a bare scale=out_range=tv is optimised away as a no-op. An
      // explicit size + in_range/out_range forces the conversion.
      const inRange = String(params[i].pixFmt || '').startsWith('yuvj') ? 'pc' : 'tv';
      const vf = `scale=${canonical.width}:${canonical.height}:in_range=${inRange}:out_range=tv,format=yuv420p`;
      const res = await run(ffmpegBin, [
        '-v', 'error', '-y', '-i', path.resolve(chunkPaths[i]),
        '-map', '0:v:0', '-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
        '-r', String(canonical.fps || 30),
        '-video_track_timescale', '15360', '-an', out,
      ], 10 * 60 * 1000);
      if (res.status !== 0 || !fs.existsSync(out)) {
        throw new Error(`chunk normalize failed for ${path.basename(chunkPaths[i])}: ${String(res.stderr || '').slice(-300)}`);
      }
      normalized.push(out);
    }
  } catch {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    return { paths: chunkPaths, normalized: false, tmpDir: null };
  }
  return { paths: normalized, normalized: true, tmpDir };
}

/**
 * Joins H.264 rendered section chunks and muxes the single continuous
 * voiceover track once, avoiding AAC priming clicks at chunk boundaries.
 */
async function concatVideoChunksWithAudio({ chunkPaths = [], audioPath = '', outputPath, targetDurationSec = 0 }) {
  if (!Array.isArray(chunkPaths) || !chunkPaths.length) {
    throw new Error('concatVideoChunksWithAudio requires at least one chunk file');
  }
  const ffmpeg = await resolveBinary('ffmpeg');
  if (!ffmpeg) throw new Error('FFmpeg was not found to join Remotion render chunks');
  const dir = path.dirname(outputPath);
  fs.mkdirSync(dir, { recursive: true });
  // VE017: chunks from the two renderers have different video parameters
  // (yuv420p/1-15360 vs yuvj420p/1-90000) and stream-copying that mix
  // decodes black for the whole mixed stretch. Normalize first when mixed.
  const ffprobe = await resolveBinary('ffprobe');
  let concatPaths = chunkPaths;
  let normalizeTmpDir = null;
  if (ffprobe) {
    const norm = await normalizeMixedChunks({ chunkPaths, ffmpegBin: ffmpeg, ffprobeBin: ffprobe, workDir: dir });
    if (norm.normalized) {
      concatPaths = norm.paths;
      normalizeTmpDir = norm.tmpDir;
    }
  }
  const listPath = path.join(dir, `concat-${randomUUID()}.txt`);
  const tmpOut = path.join(dir, `${path.basename(outputPath)}.${randomUUID()}.part.mp4`);
  const lines = concatPaths.map((p) => `file '${escapeConcatPath(p)}'`).join('\n') + '\n';
  fs.writeFileSync(listPath, lines, 'utf8');
  try {
    const hasAudio = Boolean(audioPath && fs.existsSync(audioPath));
    const buildArgs = (reencodeVideo) => {
      const args = ['-v', 'error', '-f', 'concat', '-safe', '0', '-i', listPath];
      if (hasAudio) args.push('-i', path.resolve(audioPath));
      if (hasAudio) args.push('-map', '0:v:0', '-map', '1:a:0');
      else args.push('-map', '0:v:0');
      if (reencodeVideo) {
        args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p');
      } else {
        args.push('-c:v', 'copy');
      }
      if (hasAudio) {
        args.push('-c:a', 'aac', '-b:a', '192k');
        if (targetDurationSec > 0) args.push('-t', Number(targetDurationSec).toFixed(3));
      } else {
        args.push('-an');
      }
      args.push('-movflags', '+faststart', '-y', tmpOut);
      return args;
    };

    let res = await run(ffmpeg, buildArgs(false), 30 * 60 * 1000);
    if (res.status !== 0 || !fs.existsSync(tmpOut)) {
      try { fs.rmSync(tmpOut, { force: true }); } catch { /* ignore */ }
      res = await run(ffmpeg, buildArgs(true), 60 * 60 * 1000);
    }
    if (res.status !== 0 || !fs.existsSync(tmpOut)) {
      throw new Error(`FFmpeg chunk concat failed: ${String(res.stderr || '').slice(-600)}`);
    }
    fs.renameSync(tmpOut, outputPath);
    return outputPath;
  } finally {
    try { fs.rmSync(listPath, { force: true }); } catch { /* ignore */ }
    try { fs.rmSync(tmpOut, { force: true }); } catch { /* ignore */ }
    if (normalizeTmpDir) {
      try { fs.rmSync(normalizeTmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

module.exports = {
  availability,
  resolveBinary,
  probeVideo,
  probeChunkVideoParams,
  normalizeMixedChunks,
  validateVideoMaster,
  validateThumbnail,
  extractFrame,
  ensureUploadableMaster,
  uploadBitrateForDuration,
  UPLOAD_SIZE_LIMIT_BYTES,
  UPLOAD_WINDOW_LIMIT_BYTES,
  UPLOAD_WINDOW_MIN_VIDEO_KBPS,
  concatVideoChunksWithAudio,
  verifyRenderChunk
};
