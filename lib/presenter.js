'use strict';

/**
 * Shared Vidnets SaaS presenter helpers.
 *
 * Presenter clips are generated per job by the agent (see
 * skills/vidnets-saas/SKILL.md) and placed in
 * <workDir>/presenter-clips/. This module discovers them, builds the
 * one continuous presenter-clip voiceover at natural speed (silence
 * removal only — never atempo), reads/estimates sentence timings, and
 * guards Shorts framing. Documentary and stickman do not use it.
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const ffmpeg = require('./ffmpeg');

const PRESENTER_ROLES = Object.freeze(['hook', 'mid', 'cta']);

function saasSkillRoot(env = process.env) {
  const explicit = String(env.MUSE_SAAS_SKILL_ROOT || '').trim();
  if (explicit) return explicit;
  return path.join(__dirname, '..', 'skills', 'vidnets-saas');
}

function presenterRuntimeStatus(env = process.env) {
  const root = saasSkillRoot(env);
  const required = [
    path.join(root, 'SKILL.md'),
    path.join(root, 'JobPresenter.tsx'),
    path.join(root, 'skill.yaml'),
    path.join(root, 'INTEGRATION.md'),
    path.join(root, 'presenter', 'vidnets-presenter.png'),
    path.join(root, 'brand', 'vidnets-logo.png'),
    path.join(root, 'vidnets-explainer', 'package.json'),
    path.join(root, 'vidnets-explainer', 'src', 'Root.tsx'),
    path.join(root, 'vidnets-explainer-portrait', 'package.json'),
    path.join(root, 'vidnets-explainer-portrait', 'src', 'Root.tsx'),
    path.join(root, 'vidnets-saas-ui-kit', 'src', 'index.ts'),
  ];
  const missing = required.filter((file) => !fs.existsSync(file));
  return { available: missing.length === 0, root, missing };
}

function presenterClipsDir(workDir) {
  return path.join(String(workDir || ''), 'presenter-clips');
}

function nonEmptyFile(file) {
  try {
    return fs.statSync(file).isFile() && fs.statSync(file).size > 0;
  } catch {
    return false;
  }
}

/**
 * Discover per-job presenter clips. Two layouts are accepted:
 * named hook/mid/cta.mp4, or ordered chunk-NN.mp4 files. A partial
 * named set is reported as missing roles rather than silently
 * falling back to shipped demo clips.
 */
function discoverPresenterClips(workDir) {
  const dir = presenterClipsDir(workDir);
  const result = {
    dir,
    mode: '',
    clips: [],
    byRole: {},
    missing: [...PRESENTER_ROLES],
    voiceoverPath: '',
    timingsPath: '',
  };
  const voiceover = path.join(dir, 'voiceover.mp3');
  if (nonEmptyFile(voiceover)) result.voiceoverPath = voiceover;
  const timings = path.join(dir, 'presenter-timings.json');
  if (nonEmptyFile(timings)) result.timingsPath = timings;
  if (!fs.existsSync(dir)) return result;

  const named = {};
  for (const role of PRESENTER_ROLES) {
    const file = path.join(dir, `${role}.mp4`);
    if (nonEmptyFile(file)) named[role] = file;
  }
  if (Object.keys(named).length) {
    result.mode = 'named';
    result.byRole = named;
    result.clips = PRESENTER_ROLES.filter((role) => named[role])
      .map((role) => ({ role, name: `${role}.mp4`, path: named[role] }));
    result.missing = PRESENTER_ROLES.filter((role) => !named[role]);
    return result;
  }

  const chunks = fs.readdirSync(dir)
    .map((name) => {
      const match = /^chunk-(\d+)\.mp4$/i.exec(name);
      return match ? { name, index: Number(match[1]), path: path.join(dir, name) } : null;
    })
    .filter((item) => item && nonEmptyFile(item.path))
    .sort((a, b) => a.index - b.index || a.name.localeCompare(b.name));
  if (chunks.length) {
    result.mode = 'chunks';
    result.clips = chunks.map((chunk) => ({ role: 'chunk', name: chunk.name, index: chunk.index, path: chunk.path }));
    result.byRole = {
      hook: chunks[0].path,
      mid: chunks[Math.floor(chunks.length / 2)].path,
      cta: chunks[chunks.length - 1].path,
    };
    const indices = new Set(chunks.map(c => c.index));
    const last = Math.max(3, chunks[chunks.length - 1].index);
    if (!Number.isSafeInteger(last) || last > 1000 || indices.has(0) || indices.size !== chunks.length) {
      throw new Error('Invalid or duplicate presenter chunk number.');
    }
    result.missing = Array.from({ length: last }, (_, i) => i + 1)
      .filter(i => !indices.has(i)).map(i => 'chunk-' + String(i).padStart(2, '0'));
  }
  return result;
}

function missingPresenterClipsError(workDir, discovery = discoverPresenterClips(workDir)) {
  const missing = discovery.missing.length ? discovery.missing.join(', ') : 'hook, mid, cta';
  return new Error(
    `Missing per-job presenter clips (${missing}) in ${discovery.dir}. ` +
    'Generate them with media.generate_video from skills/vidnets-saas/presenter/vidnets-presenter.png ' +
    '(one clip per script chunk, warm British enthusiastic young male presenter, same man, same Vidnets studio; ' +
    'Shorts clips must be native vertical 9:16 full-frame), trim each to its first spoken pass, and place ' +
    'hook.mp4/mid.mp4/cta.mp4 (or chunk-01.mp4, chunk-02.mp4, ...) in presenter-clips/. ' +
    'Shipped demo clips must never stand in for this job. ' +
    'Demo smoke tests only: set saasOptions.useShippedDemoAssets=true.'
  );
}

function assertPresenterClips(workDir) {
  const discovery = discoverPresenterClips(workDir);
  if (!discovery.clips.length || discovery.missing.length) {
    throw missingPresenterClipsError(workDir, discovery);
  }
  return discovery;
}

function readPresenterTimings(workDir) {
  const file = path.join(presenterClipsDir(workDir), 'presenter-timings.json');
  if (!nonEmptyFile(file)) return [];
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`Invalid presenter timings JSON at ${file}: ${error.message}`);
  }
  const sentences = Array.isArray(parsed) ? parsed : parsed?.sentences;
  if (!Array.isArray(sentences)) {
    throw new Error(`Presenter timings at ${file} must be { sentences: [{ text, start, end }] }.`);
  }
  return sentences.map((sentence, index) => {
    const text = String(sentence?.text || '').trim();
    const start = Number(sentence?.start);
    const end = Number(sentence?.end);
    if (!text || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
      throw new Error(`Presenter timing ${index + 1} at ${file} is invalid (text/start/end required, end > start).`);
    }
    return { text, start, end };
  }).sort((a, b) => a.start - b.start);
}

function splitSentences(scriptText) {
  return String(scriptText || '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

/**
 * Estimate sentence timings proportionally to spoken length. Measured
 * presenter-timings.json always wins; this is only the fallback so a
 * composition can cut scenes on sentence boundaries.
 */
function estimateSentenceTimings(scriptText, durationSeconds) {
  const sentences = splitSentences(scriptText);
  const duration = Number(durationSeconds) || 0;
  if (!sentences.length || duration <= 0) return [];
  const weights = sentences.map((sentence) => Math.max(1, sentence.split(/\s+/).filter(Boolean).length));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let cursor = 0;
  return sentences.map((sentence, index) => {
    const start = cursor;
    const end = index === sentences.length - 1
      ? duration
      : cursor + (duration * weights[index] / total);
    cursor = end;
    return { text: sentence, start: Number(start.toFixed(3)), end: Number(end.toFixed(3)) };
  });
}

function execFileAsync(binary, args, { signal, timeoutMs = 10 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(binary, args, {
      signal,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

/**
 * Build the one continuous voiceover from presenter clip audio.
 * Natural speed only: silence is removed with silenceremove, the
 * voice is never sped up (no atempo anywhere in this chain).
 */
async function buildPresenterVoiceover({ clips, outputPath, signal, ffmpegBin = '', runFn = null, syncToClips = false } = {}) {
  const paths = (Array.isArray(clips) ? clips : [])
    .map((clip) => (typeof clip === 'string' ? clip : clip?.path))
    .filter(Boolean);
  if (!paths.length) throw new Error('Cannot build presenter voiceover: no presenter clips supplied.');
  for (const file of paths) {
    if (!nonEmptyFile(file)) throw new Error(`Presenter clip is missing or empty: ${file}`);
  }
  const binary = ffmpegBin || await ffmpeg.resolveBinary('ffmpeg');
  if (!binary) throw new Error('FFmpeg was not found to build the presenter voiceover. Set FFMPEG_PATH or MUSE_FFMPEG_DIR.');
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const silence = 'silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.02:' +
    'stop_periods=-1:stop_threshold=-45dB:stop_silence=0.02';
  const filters = paths.map((_, index) => {
    // Generated takes have already been trimmed to speech. Removing pauses
    // again would shift subsequent cuts and break mouth sync.
    const trim = syncToClips ? `atrim=duration=${Number(clips[index].duration)}` : silence;
    return `[${index}:a]aresample=44100,pan=stereo|c0=c0|c1=c0,${trim},asetpts=PTS-STARTPTS[a${index}]`;
  });
  const concatInputs = paths.map((_, index) => `[a${index}]`).join('');
  filters.push(`${concatInputs}concat=n=${paths.length}:v=0:a=1[out]`);
  const args = ['-y', '-v', 'error'];
  for (const file of paths) args.push('-i', file);
  args.push(
    '-filter_complex', filters.join(';'),
    '-map', '[out]',
    '-codec:a', 'libmp3lame', '-b:a', '160k',
    outputPath
  );
  const run = typeof runFn === 'function' ? runFn : execFileAsync;
  await run(binary, args, { signal });
  if (!nonEmptyFile(outputPath)) {
    throw new Error(`Presenter voiceover build produced no audio at ${outputPath}.`);
  }
  return outputPath;
}

/**
 * Framing guard: Long clips are landscape, Shorts clips are native
 * vertical. A landscape clip on a vertical canvas (or vice versa) is
 * refused — never ffmpeg-cropped into the other framing.
 */
async function assertPresenterClipFraming(clip, orientation, { probeFn = null } = {}) {
  const meta = typeof orientation === 'string'
    ? (orientation === 'shorts'
      ? { orientation: 'shorts', width: 1080, height: 1920 }
      : { orientation: 'long', width: 1920, height: 1080 })
    : orientation;
  if (!meta || !['long', 'shorts'].includes(meta.orientation)) {
    throw new Error(`Unknown saas-presenter orientation for framing guard: ${orientation?.orientation || orientation}`);
  }
  const file = typeof clip === 'string' ? clip : clip?.path;
  let probe = clip && typeof clip === 'object' && Number(clip.width) > 0 ? clip : null;
  if (!probe) {
    if (!file || !nonEmptyFile(file)) throw new Error(`Presenter clip is missing or empty: ${file || '(no path)'}`);
    probe = probeFn ? await probeFn(file) : await ffmpeg.probeVideo(file);
  }
  const width = Number(probe.width) || 0;
  const height = Number(probe.height) || 0;
  if (!width || !height || probe.hasVideo === false) {
    throw new Error(`Presenter clip ${file || ''} has no readable video stream (${width}x${height}).`);
  }
  const isPortrait = height > width;
  const isLandscape = width > height;
  if (meta.orientation === 'shorts' && !isPortrait) {
    throw new Error(
      `Presenter clip ${file || ''} is ${width}x${height} but Shorts requires native vertical 9:16 framing; ` +
      'regenerate it vertical — never ffmpeg-crop a landscape clip for Shorts.'
    );
  }
  if (meta.orientation === 'long' && !isLandscape) {
    throw new Error(
      `Presenter clip ${file || ''} is ${width}x${height} but Long requires landscape framing; regenerate it landscape.`
    );
  }
  return { ...probe, width, height, path: file || probe.path || '' };
}

module.exports = {
  PRESENTER_ROLES,
  saasSkillRoot,
  presenterRuntimeStatus,
  presenterClipsDir,
  discoverPresenterClips,
  missingPresenterClipsError,
  assertPresenterClips,
  readPresenterTimings,
  splitSentences,
  estimateSentenceTimings,
  buildPresenterVoiceover,
  assertPresenterClipFraming,
};
