'use strict';

/**
 * Shared Vidnets presenter helpers — one place for every engine.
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

/**
 * Word timings from sentence timings by character-length weighting —
 * the same approximation 2d-stickman/tools/voice_muse.py uses for
 * words.json. Only used when no measured word timings are supplied.
 */
function presenterWordsForSentences(sentences) {
  const words = [];
  sentences.forEach((sentence, lineIndex) => {
    const parts = String(sentence.text || '').split(/\s+/).filter(Boolean);
    const total = parts.reduce((sum, word) => sum + word.length, 0) || 1;
    const span = sentence.end - sentence.start;
    let cursor = sentence.start;
    for (const word of parts) {
      const end = cursor + (span * word.length) / total;
      words.push({ w: word, line: lineIndex, s: Number(cursor.toFixed(3)), e: Number(end.toFixed(3)) });
      cursor = end;
    }
  });
  return words;
}

/**
 * 2D Stickman lines.json shape for a presenter voiceover, from measured
 * sentence timings. Mirrors voice_muse.py: lines carry i/text/say/start/
 * end, duration is the voiceover end, engine records the presenter clip
 * voice (never a TTS engine name).
 */
function stickmanLinesForSentences(sentences, { voice = 'vidnets-presenter-clip' } = {}) {
  const lines = sentences.map((sentence, i) => ({
    i,
    text: sentence.text,
    say: sentence.text,
    start: Number(sentence.start.toFixed(3)),
    end: Number(sentence.end.toFixed(3)),
  }));
  const duration = lines.length ? lines[lines.length - 1].end : 0;
  return {
    duration: Number(duration.toFixed(3)),
    voice,
    speed: 1,
    rate: '1.0x',
    engine: 'vidnets-presenter-clip',
    fallback_lines: [],
    lines,
  };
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
 * Plan where the presenter appears on screen: hook at 0, one mid beat
 * near the middle, CTA at the end. Pure function — clip durations are
 * inputs so it is unit-testable without ffmpeg.
 */
function planPresenterSegments({ durationSec, clipDurations }) {
  const total = Number(durationSec) || 0;
  if (!(total > 0)) throw new Error('planPresenterSegments needs a positive durationSec');
  let hookDur = Number(clipDurations?.hook) || 0;
  let midDur = Number(clipDurations?.mid) || 0;
  let ctaDur = Number(clipDurations?.cta) || 0;
  if (!hookDur || !midDur || !ctaDur) {
    throw new Error('planPresenterSegments needs positive hook/mid/cta clip durations');
  }
  // Clips longer than the video are scaled down proportionally so the
  // three windows still tile [0, total] with no gaps or overlaps.
  const sum = hookDur + midDur + ctaDur;
  if (sum > total) {
    const scale = total / sum;
    hookDur *= scale;
    midDur *= scale;
    ctaDur *= scale;
  }
  hookDur = Math.min(hookDur, total);
  ctaDur = Math.min(ctaDur, total - hookDur);
  midDur = Math.min(midDur, total - hookDur - ctaDur);
  const midStart = Math.max(hookDur, Math.min(total / 2 - midDur / 2, total - ctaDur - midDur));
  return [
    { slot: 'hook', start: 0, duration: hookDur },
    { slot: 'mid', start: midStart, duration: midDur },
    { slot: 'cta', start: total - ctaDur, duration: ctaDur },
  ];
}

/**
 * Build the ffmpeg filter graph that swaps the video (not the audio) of
 * the presenter windows into a finished master: the underlying voiceover
 * audio is untouched, and it IS the presenter-clip audio, so lip-sync
 * holds. Clip video is scaled/cropped to the canvas (full-bleed, the
 * Shorts framing rule) and freeze-filled if a clip runs short.
 * Pure function — returns { inputs, filterComplex } where inputs is the
 * ordered list of extra input files after the main video.
 */
function buildSpliceFilterGraph({ width, height, segments, clips }) {
  const total = segments.reduce((max, seg) => Math.max(max, seg.start + seg.duration), 0);
  const ordered = [...segments].sort((a, b) => a.start - b.start);
  const clipInputs = ordered.map((seg) => clips[seg.slot]);
  if (clipInputs.some((file) => !file)) {
    throw new Error('buildSpliceFilterGraph needs a clip file for every segment (hook/mid/cta)');
  }
  // Video parts: main footage between presenter windows, presenter clip
  // inside each window. The windows tile [0, total] with no gaps.
  const parts = [];
  const filters = [];
  let cursor = 0;
  let partIndex = 0;
  const addMainPart = (from, to) => {
    if (to - from <= 0) return;
    filters.push(`[0:v]trim=start=${from.toFixed(3)}:end=${to.toFixed(3)},setpts=PTS-STARTPTS[v${partIndex}]`);
    parts.push(`[v${partIndex}]`);
    partIndex += 1;
  };
  ordered.forEach((seg, i) => {
    addMainPart(cursor, seg.start);
    const inputIndex = i + 1;
    // Window durations never exceed the clip durations (see
    // planPresenterSegments), so trim alone is exact — no tpad: tpad's
    // stop_duration is extra padding, and it doubled every window.
    filters.push(
      `[${inputIndex}:v]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1,trim=0:${seg.duration.toFixed(3)},setpts=PTS-STARTPTS[v${partIndex}]`
    );
    parts.push(`[v${partIndex}]`);
    partIndex += 1;
    cursor = seg.start + seg.duration;
  });
  addMainPart(cursor, total);
  if (!parts.length) throw new Error('buildSpliceFilterGraph produced no video parts');
  filters.push(`${parts.join('')}concat=n=${parts.length}:v=1:a=0,fps=30,format=yuv420p[vout]`);
  return { inputs: clipInputs, filterComplex: filters.join(';') };
}

/**
 * Splice presenter clips into a finished master video (video only; the
 * audio track is copied untouched). Writes to outPath and verifies the
 * output duration matches the input within 0.5 s.
 */
async function splicePresenterClips({ ffmpegBin, videoPath, segments, clips, width, height, outPath, signal }) {
  const info = await ffmpegLib.probeVideo(videoPath).catch(() => null);
  if (!info || !(info.duration > 0)) throw new Error(`Cannot splice presenter into unreadable video ${videoPath}`);
  const durationSec = info.duration;
  const canvasWidth = width || info.width || 1920;
  const canvasHeight = height || info.height || 1080;
  // Framing guard (vidnets-saas skill rule): in Shorts the presenter
  // clips must be AI-generated vertical 9:16 full-bleed framing — never
  // a landscape presenter in a vertical frame (and never a portrait
  // clip stretched into a landscape frame). Fail closed.
  const verticalCanvas = canvasHeight > canvasWidth;
  for (const slot of ['hook', 'mid', 'cta']) {
    if (!clips[slot]) continue;
    const clipInfo = await ffmpegLib.probeVideo(clips[slot]).catch(() => null);
    if (!clipInfo || !(clipInfo.width > 0) || !(clipInfo.height > 0)) {
      throw new Error(`Cannot splice presenter: unreadable ${slot} clip ${clips[slot]}`);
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
  const planned = segments || planPresenterSegments({
    durationSec,
    clipDurations: await probeClipDurations(clips),
  });
  const { inputs, filterComplex } = buildSpliceFilterGraph({
    width: canvasWidth,
    height: canvasHeight,
    segments: planned,
    clips,
  });
  const bin = ffmpegBin || (await ffmpegLib.resolveBinary('ffmpeg'));
  const args = ['-v', 'error', '-i', videoPath];
  for (const file of inputs) args.push('-i', file);
  args.push(
    '-filter_complex', filterComplex,
    '-map', '[vout]', '-map', '0:a',
    '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast',
    '-c:a', 'copy', '-movflags', '+faststart', '-y', outPath
  );
  await runFfmpeg(bin, args, { signal, label: 'ffmpeg presenter splice' });
  const outInfo = await ffmpegLib.probeVideo(outPath).catch(() => null);
  if (!outInfo || Math.abs((outInfo.duration || 0) - durationSec) > 0.5) {
    throw new Error(`Presenter splice verification failed (in=${durationSec.toFixed(2)}s, out=${(outInfo && outInfo.duration) || 0}s)`);
  }
  return { path: outPath, durationSec: outInfo.duration, segments: planned };
}

async function probeClipDurations(clips) {
  const durations = {};
  for (const slot of ['hook', 'mid', 'cta']) {
    if (!clips[slot]) { durations[slot] = 0; continue; }
    const info = await ffmpegLib.probeVideo(clips[slot]).catch(() => null);
    durations[slot] = (info && info.duration) || 0;
  }
  return durations;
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
  presenterWordsForSentences,
  stickmanLinesForSentences,
  resolvePresenterVoiceover,
  planPresenterSegments,
  buildSpliceFilterGraph,
  splicePresenterClips,
  probeClipDurations,
};
