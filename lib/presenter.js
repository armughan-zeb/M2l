'use strict';

/**
 * Vidnets presenter helpers — saas-presenter engine ONLY.
 *
 * Documentary and 2d_stickman do not use this module and are
 * unchanged; the presenter belongs only to Vidnets SaaS.
 *
 * The presenter is the Vidnets brand presenter (vidnets-saas/presenter/
 * vidnets-presenter.png). He appears on screen only at the hook, one mid
 * beat, and the CTA, and the video's voice is his presenter-clip voice —
 * never a TTS voice — so the mouth matches the voice while he is visible.
 *
 * Locked skill rules carried over from vidnets-saas/SKILL.md:
 *   - Shorts clips are AI-generated vertical 9:16 full-bleed framing.
 *     Never ffmpeg-crop a landscape clip for Shorts framing.
 *   - Natural speed only: no atempo anywhere. Silence is removed with
 *     silenceremove; the voice itself is never sped up.
 *   - Presenter clips play muted (the voiceover audio underneath IS the
 *     clip audio), through plain Video, never OffthreadVideo.
 *   - No CameraMotionBlur wrapper (it blanked the last frame of scenes).
 *
 * Per-job presenter clips are agent-generated (media.generate_video from
 * the presenter PNG, one clip per script chunk) and placed in the job's
 * work dir under presenter-clips/ with presenter-timings.json:
 *   presenter-clips/
 *     hook.mp4 | mid.mp4 | cta.mp4   (or chunk-01.mp4, chunk-02.mp4, ...)
 *     voiceover.mp3                  (optional: pre-built, sentence-cut)
 *     presenter-timings.json         (optional: { sentences: [{text, start, end}] })
 *
 * The shipped vidnets-saas project media (Master / YouTube Policies
 * clips) speak those videos' scripts and must NOT be reused for a
 * different job's voiceover.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ffmpegLib = require('./ffmpeg');
const log = require('./log');

const SAAS_SKILL_DIRNAME = 'vidnets-saas';
const PRESENTER_CLIPS_DIRNAME = 'presenter-clips';
const PRESENTER_IMAGE = path.join('presenter', 'vidnets-presenter.png');
const LONG_PROJECT_DIRNAME = 'vidnets-explainer';
const SHORTS_PROJECT_DIRNAME = 'vidnets-explainer-portrait';

function saasSkillDir(repoRoot = path.resolve(__dirname, '..')) {
  return path.join(repoRoot, SAAS_SKILL_DIRNAME);
}

function saasProjectDir(repoRoot, orientation) {
  const isVertical = orientation && (orientation === 'shorts' || orientation.isVertical);
  return path.join(
    saasSkillDir(repoRoot),
    isVertical ? SHORTS_PROJECT_DIRNAME : LONG_PROJECT_DIRNAME
  );
}

function presenterClipsDir(workDir) {
  return path.join(workDir, PRESENTER_CLIPS_DIRNAME);
}

function presenterRuntimeStatus(repoRoot = path.resolve(__dirname, '..')) {
  const root = saasSkillDir(repoRoot);
  const required = [
    path.join(root, PRESENTER_IMAGE),
    path.join(root, 'presenter.yaml'),
    path.join(root, LONG_PROJECT_DIRNAME, 'package.json'),
    path.join(root, SHORTS_PROJECT_DIRNAME, 'package.json'),
  ];
  const missing = required.filter((file) => !fs.existsSync(file));
  return { root, available: missing.length === 0, missing };
}

/**
 * Find the hook / mid / cta presenter clips in a directory.
 * Prefers files named hook-, mid- or cta- (or containing pipeline for
 * the mid beat), then -100- (natural-speed word-cut) builds, then any
 * other match. Returns { hook, mid, cta } with absolute paths or nulls.
 */
function findPresenterClips(dir) {
  const found = { hook: null, mid: null, cta: null };
  if (!dir || !fs.existsSync(dir)) return found;
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((name) => /\.mp4$/i.test(name));
  } catch {
    return found;
  }
  const score = (name, slot, aliases) => {
    const lower = name.toLowerCase();
    const isSlot = aliases.some((alias) => lower.includes(alias));
    if (!isSlot) return -1;
    let points = 0;
    if (/^hook[-_.]/i.test(name) || /^mid[-_.]/i.test(name) || /^cta[-_.]/i.test(name)) points += 3;
    if (/-100[-_.]/i.test(name) || /-100\./i.test(name)) points += 2;
    if (/master-\d+-hook/i.test(name) || /master-\d+-pipeline/i.test(name) || /master-\d+-cta/i.test(name)) points += 1;
    return points;
  };
  for (const [slot, aliases] of [
    ['hook', ['hook']],
    ['mid', ['mid', 'pipeline']],
    ['cta', ['cta']],
  ]) {
    let best = null;
    let bestScore = -1;
    for (const name of files) {
      const points = score(name, slot, aliases);
      if (points > bestScore) {
        bestScore = points;
        best = name;
      }
    }
    if (best) found[slot] = path.join(dir, best);
  }
  return found;
}

function presenterClipsComplete(clips) {
  return Boolean(clips && clips.hook && clips.mid && clips.cta);
}

/**
 * Read presenter-timings.json: { sentences: [{ text, start, end }] }.
 * Returns null when absent or invalid — callers fail closed with a
 * clear error instead of guessing timings.
 */
function loadPresenterTimings(dir) {
  const file = path.join(dir, 'presenter-timings.json');
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || !Array.isArray(parsed.sentences) || !parsed.sentences.length) return null;
    const sentences = parsed.sentences
      .map((item) => ({
        text: String(item.text || '').trim(),
        start: Number(item.start),
        end: Number(item.end),
      }))
      .filter((item) => item.text && Number.isFinite(item.start) && Number.isFinite(item.end) && item.end > item.start);
    if (!sentences.length) return null;
    return { sentences, voiceoverDuration: Number(parsed.voiceoverDuration) || sentences[sentences.length - 1].end };
  } catch {
    return null;
  }
}

function runFfmpeg(ffmpegBin, args, { signal, label = 'ffmpeg presenter' } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error(`${label} was cancelled`));
    const child = spawn(ffmpegBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', (error) => reject(error));
    child.on('close', (code) => {
      if (code === 0) return resolve();
      reject(new Error(`${label} failed (exit ${code}): ${stderr.slice(-500)}`));
    });
    signal?.addEventListener?.('abort', () => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, { once: true });
  });
}

/**
 * Resolve the job's presenter voiceover. Prefers a pre-built
 * presenter-clips/voiceover.mp3 (sentence-cut by the agent per the
 * skill workflow); otherwise builds one from the clips in slot order
 * (hook, mid, cta, then any chunk-*.mp4 in name order) by concatenating
 * clip audio and removing silence — natural speed, no atempo.
 * Returns { path, durationSec, source: 'supplied' | 'built' }.
 */
async function resolvePresenterVoiceover(clipsDir, outPath, { signal } = {}) {
  const supplied = path.join(clipsDir, 'voiceover.mp3');
  if (fs.existsSync(supplied)) {
    const info = await ffmpegLib.probeVideo(supplied).catch(() => null);
    if (info && info.duration > 0) {
      fs.copyFileSync(supplied, outPath);
      log.info(`[presenter] Using agent-supplied presenter voiceover (${info.duration.toFixed(2)}s)`);
      return { path: outPath, durationSec: info.duration, source: 'supplied' };
    }
    throw new Error(`presenter voiceover ${supplied} is unreadable (no duration); regenerate it per the Vidnets SaaS skill`);
  }
  const clips = findPresenterClips(clipsDir);
  const ordered = [clips.hook, clips.mid, clips.cta].filter(Boolean);
  const chunkFiles = fs.existsSync(clipsDir)
    ? fs.readdirSync(clipsDir).filter((name) => /^chunk[-_.].*\.mp4$/i.test(name)).sort()
    : [];
  for (const name of chunkFiles) ordered.push(path.join(clipsDir, name));
  if (!ordered.length) {
    throw new Error(
      `No presenter clips in ${clipsDir}: generate them with the Vidnets SaaS skill ` +
      `(media.generate_video from vidnets-saas/presenter/vidnets-presenter.png, hook / mid / cta) ` +
      `and place them in presenter-clips/ before rendering with the presenter`
    );
  }
  const ffmpegBin = await ffmpegLib.resolveBinary('ffmpeg');
  const tmpDir = fs.mkdtempSync(path.join(path.dirname(outPath), 'presenter-voice-'));
  try {
    const listPath = path.join(tmpDir, 'clips.txt');
    fs.writeFileSync(listPath, ordered.map((file) => `file '${file.replace(/'/g, "'\\''")}'`).join('\n'), 'utf8');
    const joined = path.join(tmpDir, 'joined.m4a');
    await runFfmpeg(ffmpegBin, [
      '-v', 'error', '-f', 'concat', '-safe', '0', '-i', listPath,
      '-vn', '-c:a', 'aac', '-b:a', '192k', '-y', joined,
    ], { signal, label: 'ffmpeg presenter voiceover join' });
    // Silence removal only — natural speed, never atempo (the 1.1x
    // atempo disturbed the presenter; see vidnets-saas skill history).
    await runFfmpeg(ffmpegBin, [
      '-v', 'error', '-i', joined,
      '-af', 'silenceremove=start_periods=1:start_threshold=-40dB:start_silence=0.05:stop_periods=-1:stop_threshold=-40dB:stop_silence=0.05',
      '-c:a', 'libmp3lame', '-q:a', '4', '-y', outPath,
    ], { signal, label: 'ffmpeg presenter voiceover silence removal' });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  const info = await ffmpegLib.probeVideo(outPath).catch(() => null);
  if (!info || !(info.duration > 0)) {
    throw new Error('Presenter voiceover build produced no audio; check the presenter clips');
  }
  log.info(`[presenter] Built presenter voiceover from ${ordered.length} clip(s) (${info.duration.toFixed(2)}s, silence removed)`);
  return { path: outPath, durationSec: info.duration, source: 'built' };
}

/**
 * Framing guard (vidnets-saas skill rule): in Shorts the presenter
 * clips must be AI-generated vertical 9:16 full-bleed framing — never
 * a landscape presenter in a vertical frame (and never a portrait
 * clip in a landscape frame). Fail closed on a mismatch.
 */
async function assertPresenterClipFraming(clips, { width, height } = {}) {
  const canvasWidth = width || 1920;
  const canvasHeight = height || 1080;
  const verticalCanvas = canvasHeight > canvasWidth;
  for (const slot of ['hook', 'mid', 'cta']) {
    if (!clips || !clips[slot]) continue;
    const clipInfo = await ffmpegLib.probeVideo(clips[slot]).catch(() => null);
    if (!clipInfo || !(clipInfo.width > 0) || !(clipInfo.height > 0)) {
      throw new Error(`Cannot use presenter: unreadable ${slot} clip ${clips[slot]}`);
    }
    const verticalClip = clipInfo.height > clipInfo.width;
    if (verticalClip !== verticalCanvas) {
      throw new Error(
        `Presenter ${slot} clip framing mismatch: canvas is ${canvasWidth}x${canvasHeight} ` +
        `(${verticalCanvas ? 'shorts' : 'long'}) but the clip is ${clipInfo.width}x${clipInfo.height} ` +
        `(${verticalClip ? 'portrait' : 'landscape'}). In Shorts, generate the presenter clips ` +
        `in vertical 9:16 with media.generate_video — never ffmpeg-crop a landscape clip.`
      );
    }
  }
}

module.exports = {
  SAAS_SKILL_DIRNAME,
  PRESENTER_CLIPS_DIRNAME,
  saasSkillDir,
  saasProjectDir,
  presenterClipsDir,
  presenterRuntimeStatus,
  findPresenterClips,
  presenterClipsComplete,
  loadPresenterTimings,
  resolvePresenterVoiceover,
  assertPresenterClipFraming,
};
