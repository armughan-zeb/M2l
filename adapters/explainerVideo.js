'use strict';

/**
 * Explainer Video engine adapter (132 catalog styles, explainer-video/).
 *
 * Scene authoring is the agent step (skills/explainer-video/SKILL.md +
 * Armughan's rules: 8-frame reference, 5-8 acts, match materials, contact
 * sheet). This adapter renders the authored scene HTML — or a catalog style
 * demo when no scene was authored — through core/build-film.mjs, which runs
 * readcheck QA, mixes audio to -14 LUFS, and renders deterministic frames.
 *
 * Job fields: videoStyle 'explainer-video' (or 'explainer:<style-id>'),
 * explainerOptions: { styleId, sceneHtml, durationSeconds (default 30,
 * long/short both supported), fps }. Mode/aspect come from resolveVideoMode
 * (long 1920x1080 / shorts 1080x1920), same as every other engine.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const log = require('../lib/log');
const { writeJsonAtomic } = require('../lib/config');
const { resolveVideoStyle, resolveVideoMode } = require('../lib/videoStyle');
const { parseJsonOutput } = require('../lib/command');

const ENGINE_ROOT = path.join(__dirname, '..', 'explainer-video');
let ensureDepsPromise = null;

function hasRuntimeFiles() {
  try {
    return fs.existsSync(path.join(ENGINE_ROOT, 'core', 'build-film.mjs'))
      && fs.existsSync(path.join(ENGINE_ROOT, 'scripts', 'extract-reference-frames.mjs'))
      && fs.existsSync(path.join(ENGINE_ROOT, 'styles'))
      && fs.existsSync(path.join(ENGINE_ROOT, 'package.json'));
  } catch {
    return false;
  }
}

function hasDependencies() {
  return fs.existsSync(path.join(ENGINE_ROOT, 'node_modules', 'playwright-core'))
    && fs.existsSync(path.join(ENGINE_ROOT, 'node_modules', 'three'));
}

function available() {
  return hasRuntimeFiles() && hasDependencies();
}

function ensureDependencies({ signal } = {}) {
  if (hasDependencies()) return Promise.resolve('present');
  if (ensureDepsPromise) return ensureDepsPromise;
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  ensureDepsPromise = new Promise((resolve, reject) => {
    log.info('[explainer] Installing explainer-video dependencies (playwright-core, three)...');
    const child = spawn(npmBin, ['install', '--omit=dev', '--no-audit', '--no-fund'], {
      cwd: ENGINE_ROOT,
      env: process.env,
      shell: process.platform === 'win32',
      windowsHide: true,
    });
    let output = '';
    const onAbort = () => { try { child.kill('SIGTERM'); } catch {} };
    if (signal) {
      if (signal.aborted) { onAbort(); return reject(signal.reason || new Error('Cancelled')); }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    child.on('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (code === 0 && hasDependencies()) resolve('installed');
      else reject(new Error(`explainer-video npm install exited ${code}: ${output.trim().slice(-600)}`));
    });
  }).finally(() => { ensureDepsPromise = null; });
  return ensureDepsPromise;
}

function resolveExplainerDuration(job = {}) {
  const raw = job.explainerOptions?.durationSeconds ?? job.durationSeconds
    ?? (Number(job.targetDurationMinutes) > 0 ? Number(job.targetDurationMinutes) * 60 : null);
  const duration = raw === null || raw === undefined ? 30 : Number(raw);
  if (!Number.isFinite(duration) || duration < 5 || duration > 3600) {
    throw new Error(`Explainer duration must be 5..3600 seconds (got ${raw}); default is 30.`);
  }
  return duration;
}

function resolveSceneTarget(job = {}, workDir, styleId) {
  const candidates = [
    job.explainerOptions?.sceneHtml,
    workDir && path.join(workDir, 'explainer-scene', 'index.html'),
    workDir && path.join(workDir, 'explainer', 'index.html'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    const resolved = path.resolve(String(candidate));
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) return resolved;
  }
  if (styleId) return styleId; // catalog demo
  throw new Error(
    'Explainer job needs an authored scene (explainerOptions.sceneHtml or <workDir>/explainer-scene/index.html) '
    + 'or a catalog styleId (explainerOptions.styleId / videoStyle explainer:<style-id>). '
    + 'Scene authoring follows skills/explainer-video/SKILL.md.'
  );
}

function runNode(script, args, { cwd, onProgress, signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { cwd, env: process.env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    let stderrBuf = '';
    const onAbort = () => { try { child.kill('SIGTERM'); } catch {} };
    if (signal) {
      if (signal.aborted) { onAbort(); return reject(signal.reason || new Error('Cancelled')); }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => {
      const chunk = String(d);
      stderr += chunk;
      stderrBuf += chunk;
      const lines = stderrBuf.split(/\r?\n/);
      stderrBuf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (trimmed.startsWith('EXPL_PROGRESS ')) {
          try {
            const p = JSON.parse(trimmed.slice('EXPL_PROGRESS '.length));
            const pct = Math.max(0, Math.min(100, Number(p.pct) || 0));
            const overall = Math.round(45 + pct * 0.43);
            onProgress?.(overall, `Explainer frame ${p.frame}/${p.total} (${pct}%)`);
            continue;
          } catch { /* fall through to log */ }
        }
        if (trimmed.startsWith('EXPL_STAGE ')) {
          try {
            const s = JSON.parse(trimmed.slice('EXPL_STAGE '.length));
            onProgress?.(45, s.detail || `Explainer ${s.stage}`);
            log.info('[explainer] ' + (s.detail || s.stage));
            continue;
          } catch { /* fall through to log */ }
        }
        log.info('[explainer] ' + trimmed.slice(0, 500));
      }
    });
    child.on('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (stderrBuf.trim()) log.info('[explainer] ' + stderrBuf.trim().slice(0, 500));
      if (code === 0) resolve(stdout);
      else reject(new Error(`explainer ${path.basename(script)} exited ${code}: ${(stderr || stdout).trim().slice(-800)}`));
    });
  });
}

function installPlaywrightChromium({ signal } = {}) {
  const cli = path.join(ENGINE_ROOT, 'node_modules', 'playwright-core', 'cli.js');
  if (!fs.existsSync(cli)) return Promise.reject(new Error('playwright-core CLI missing'));
  return new Promise((resolve, reject) => {
    log.info('[explainer] No local Chromium found; installing playwright-core Chromium...');
    const child = spawn(process.execPath, [cli, 'install', 'chromium'], {
      cwd: ENGINE_ROOT,
      env: process.env,
      windowsHide: true,
    });
    let output = '';
    const onAbort = () => { try { child.kill('SIGTERM'); } catch {} };
    if (signal) {
      if (signal.aborted) { onAbort(); return reject(signal.reason || new Error('Cancelled')); }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    child.on('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (code === 0) resolve('installed');
      else reject(new Error(`playwright-core install chromium exited ${code}: ${output.trim().slice(-600)}`));
    });
  });
}

async function runNodeWithBrowserRetry(script, args, opts = {}) {
  try {
    return await runNode(script, args, opts);
  } catch (err) {
    const msg = String(err?.message || '');
    if (/Looks like Playwright was just installed|download new browsers|Executable doesn't exist/i.test(msg)) {
      await installPlaywrightChromium({ signal: opts.signal });
      return runNode(script, args, opts);
    }
    throw err;
  }
}

function buildStoryPayload(job = {}, scriptText = '') {
  const title = String(job.title || '').trim();
  const channelName = String(job.channel?.name || job.drive?.channelName || 'Vidnets Studio').trim();
  const sentences = String(scriptText || '')
    .split(/(?<=[.!?])\s+/)
    .map(s => s.trim())
    .filter(s => s.length > 8);
  const words = title.split(/\s+/).filter(Boolean);
  const mid = Math.max(1, Math.min(3, Math.ceil(words.length / 2)));
  const headline = words.slice(0, mid).join(' ') || channelName;
  const tagline = words.slice(mid).join(' ') || sentences[0] || title;
  const statLabel = (sentences[1] || sentences[0] || title).slice(0, 38).replace(/[.!?,;:\s]+$/, '');
  const ctaText = (sentences[sentences.length - 1] || channelName).slice(0, 42).replace(/[.!?,;:\s]+$/, '');
  const four = [
    sentences[0] || title,
    sentences[1] || sentences[0] || title,
    sentences[2] || sentences[1] || sentences[0] || title,
    sentences[3] || sentences[sentences.length - 1] || channelName,
  ];
  return {
    owner: channelName,
    name: headline,
    fullName: channelName,
    headline,
    tagline,
    statLabel,
    ctaText,
    ctaSub: channelName,
    installCmd: ctaText,
    language: 'Explainer',
    license: 'Original',
    stars: 0,
    pills: [channelName, '24fps Studio', job.videoMode === 'shorts' ? '9:16 Short' : '16:9 Long'],
    captions: four,
  };
}

async function render(job, scriptText, workDir, options = {}) {
  const style = resolveVideoStyle(job);
  const mode = resolveVideoMode(job, style);
  const styleId = style.explainerStyleId || null;
  const duration = resolveExplainerDuration(job);
  const fps = 24; // Standard M2L frame rate across all engines/videos
  const cleanScript = String(scriptText || '').trim();
  const scriptWords = cleanScript ? cleanScript.split(/\s+/).filter(Boolean).length : 0;
  const hasAuthoredScene = Boolean(
    (job.explainerOptions?.sceneHtml && fs.existsSync(path.resolve(String(job.explainerOptions.sceneHtml))))
    || (workDir && fs.existsSync(path.join(workDir, 'explainer-scene', 'index.html')))
    || (workDir && fs.existsSync(path.join(workDir, 'explainer', 'index.html')))
  );
  if (!hasAuthoredScene && scriptWords < 15) {
    throw new Error(`Explainer job refused: narration script is empty/too short (${scriptWords} words). Refusing to render silent demo slop.`);
  }
  if (!hasRuntimeFiles()) {
    throw new Error('Explainer runtime files are missing under explainer-video/.');
  }
  await ensureDependencies({ signal: options.signal });
  fs.mkdirSync(workDir, { recursive: true });
  const target = resolveSceneTarget(job, workDir, styleId);
  const scriptFile = path.join(workDir, 'script.txt');
  if (cleanScript) fs.writeFileSync(scriptFile, cleanScript + '\n', 'utf8');
  const payloadFile = path.join(workDir, 'explainer-payload.json');
  const storyPayload = buildStoryPayload(job, cleanScript);
  writeJsonAtomic(payloadFile, storyPayload);
  const voice = String(
    job.voice
    || job.explainerOptions?.voice
    || job.channel?.videoOptions?.voice
    || 'en-US-ChristopherNeural'
  ).trim();
  // Quality gate: 8 reference frames for the chosen style (cached after first run).
  let referenceFrames = null;
  if (styleId) {
    options.onProgress?.(25, `Extracting ${styleId} reference frames`);
    const out = await runNodeWithBrowserRetry(path.join(ENGINE_ROOT, 'scripts', 'extract-reference-frames.mjs'),
      [styleId, '--aspect', mode.aspect], { cwd: ENGINE_ROOT, onProgress: options.onProgress, signal: options.signal });
    referenceFrames = parseJsonOutput(out) || {};
    log.info(`Explainer reference frames: ${referenceFrames.contact} (cached=${referenceFrames.cached})`);
  }
  const videoPath = path.join(workDir, 'video.mp4');
  const posterPath = path.join(workDir, 'thumbnail.webp');
  options.onProgress?.(40, `Rendering narrated explainer ${styleId || 'custom'} (${mode.aspect}, 24fps, ${voice})`);
  const buildArgs = [
    target, '--aspect', mode.aspect, '--fps', String(fps),
    '--duration', String(duration), '--out', videoPath, '--poster', posterPath,
    '--payload-file', payloadFile,
    '--voice', voice,
    '--burn-captions',
  ];
  if (cleanScript) {
    buildArgs.push('--narration-file', scriptFile, '--require-voice');
  }
  const out = await runNodeWithBrowserRetry(path.join(ENGINE_ROOT, 'core', 'build-film.mjs'), buildArgs,
    { cwd: ENGINE_ROOT, onProgress: options.onProgress, signal: options.signal });
  const result = parseJsonOutput(out) || {};
  if (!fs.existsSync(videoPath) || fs.statSync(videoPath).size === 0) {
    throw new Error('Explainer render reported success but video.mp4 is missing/empty.');
  }
  if (!hasAuthoredScene && (!result.hasVoice || result.demoSlop || !result.voiceSha256)) {
    throw new Error('Explainer render failed anti-slop guard: missing real voiceover or fell back to un-personalized demo.');
  }
  const manifestPath = path.join(workDir, 'video.explainer-video-manifest.json');
  writeJsonAtomic(manifestPath, {
    engine: 'explainer-video',
    style: 'explainer-video',
    style_id: styleId,
    job_id: job.jobId || '',
    title: job.title || '',
    mode: mode.mode,
    aspect: mode.aspect,
    width: mode.width,
    height: mode.height,
    fps,
    duration_seconds: Number(result.duration) || duration,
    has_voice: Boolean(result.hasVoice),
    tts_engine: result.ttsEngine || null,
    voice: result.voice || voice,
    voice_sha256: result.voiceSha256 || null,
    narration_seconds: Number(result.narrationSeconds) || 0,
    narration_words: Number(result.narrationWords) || scriptWords,
    captions_burned: Boolean(result.captionsBurned),
    captions_srt: result.captionsSrt || null,
    demo_slop: Boolean(result.demoSlop),
    reference_contact_sheet: referenceFrames?.contact || null,
    created_at: new Date().toISOString(),
  });
  options.onProgress?.(100, `Explainer render finished (${styleId || 'custom'}, VO=${result.narrationSeconds}s)`);
  return {
    videoPath,
    thumbnailPath: fs.existsSync(posterPath) ? posterPath : '',
    meta: {
      engine: 'explainer-video', styleId, duration: result.duration, fps, aspect: mode.aspect,
      mode: mode.mode, width: mode.width, height: mode.height,
      hasVoice: Boolean(result.hasVoice), voice: result.voice || voice,
      narrationSeconds: Number(result.narrationSeconds) || 0,
      referenceContactSheet: referenceFrames?.contact || null,
      manifestPath,
    },
  };
}

module.exports = { render, buildStoryPayload, available, hasRuntimeFiles, hasDependencies, ensureDependencies, resolveExplainerDuration, resolveSceneTarget, ENGINE_ROOT };
