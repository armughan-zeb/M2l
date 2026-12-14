'use strict';

/**
 * Vidnets SaaS presenter adapter — tech videos with the Vidnets brand
 * presenter, in the locked vidnets-saas skill style.
 *
 * A job requests it with style 'saas-presenter' (aliases: saas,
 * vidnets-saas, presenter) and orientation 'long' (1920x1080) or
 * 'shorts' (1080x1920) — see lib/videoStyle.js. The presenter appears
 * on screen only at the hook, one mid beat, and the CTA; the voice is
 * the presenter-clip voice throughout, at natural speed, with silence
 * removed — never a TTS voice, never a speed change.
 *
 * Pipeline (mirrors the skill workflow in vidnets-saas/SKILL.md):
 *   1. Copy the orientation's Remotion project (vidnets-saas/
 *      vidnets-explainer for Long, vidnets-explainer-portrait for
 *      Shorts) into the job work dir.
 *   2. Materialize the job's presenter voiceover + clips from
 *      workDir/presenter-clips/ (agent-generated per the skill:
 *      media.generate_video from the presenter PNG, one clip per
 *      script chunk, plus presenter-timings.json). The voiceover is
 *      written to public/audio/voiceover.mp3 and the clips to
 *      public/presenter/{hook,mid,cta}.mp4 — the canonical paths job
 *      compositions must reference.
 *   3. Render the composition named by job.saasOptions.composition
 *      (default VidnetsMaster / VidnetsMasterPortrait) with the
 *      Remotion CLI at concurrency 3.
 *
 * The agent writes the job's composition (scenes + timings, per the
 * skill's scene-by-scene storyboard) into the copied project before
 * the render step, or reuses a shipped one. Demo mode
 * (job.saasOptions.useShippedDemoAssets === true) renders a shipped
 * composition with its shipped assets for smoke-testing only — those
 * clips speak the shipped script and must never stand in for a real
 * job's voiceover.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const log = require('../lib/log');
const ffmpeg = require('../lib/ffmpeg');
const { writeJsonAtomic } = require('../lib/config');
const { assertNoOpenRouterKey } = require('../lib/museInference');
const { runCommand, commandLine } = require('../lib/command');
const {
  resolveVideoStyle,
  resolveOrientation,
  ENGINES,
} = require('../lib/videoStyle');
const {
  presenterRuntimeStatus,
  presenterClipsDir,
  findPresenterClips,
  presenterClipsComplete,
  resolvePresenterVoiceover,
  assertPresenterClipFraming,
  saasProjectDir,
  SAAS_SKILL_DIRNAME,
} = require('../lib/presenter');

const FPS = 30;
const DEFAULT_COMPOSITIONS = Object.freeze({
  long: 'VidnetsMaster',
  shorts: 'VidnetsMasterPortrait',
});

function saasBrowserExecutablePath(repoRoot, env = process.env) {
  const candidates = [
    env.REMOTION_BROWSER_EXECUTABLE,
    env.MUSE_REMOTION_CHROME,
    path.join(repoRoot, 'node_modules', '.remotion', 'chrome-headless-shell', '158.0.8127.2-remotion-v3', 'linux64', 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
    '/opt/chrome-headless-shell-linux64/chrome-headless-shell',
    '/home/hatch/chrome-headless-shell-linux64/chrome-headless-shell',
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) || '';
}

function saasInputDigest(job, narration, orientation) {
  return crypto.createHash('sha256').update(JSON.stringify({
    title: job.title || '',
    narration,
    orientation: orientation.orientation,
    composition: job.saasOptions?.composition || DEFAULT_COMPOSITIONS[orientation.orientation],
    engine: ENGINES.SAAS_PRESENTER,
  })).digest('hex');
}

function copyDirRecursive(src, dest, { skipNames = new Set(['node_modules', 'out', 'work', '.remotion']) } = {}) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (skipNames.has(entry.name)) continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirRecursive(srcPath, destPath, { skipNames });
    else if (entry.isFile()) fs.copyFileSync(srcPath, destPath);
  }
}

function copyFileIfExists(src, dest) {
  if (!fs.existsSync(src)) return false;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  return true;
}

async function ensureProjectDeps(projectDir, { signal, nodeBin = process.execPath } = {}) {
  if (fs.existsSync(path.join(projectDir, 'node_modules', 'remotion', 'package.json'))) {
    return { installed: false };
  }
  log.info('[saas-presenter] Installing Remotion project dependencies (npm install)');
  const npmCli = path.join(__dirname, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const attempts = fs.existsSync(npmCli)
    ? [commandLine(nodeBin, [npmCli, 'install', '--no-audit', '--no-fund'])]
    : [];
  attempts.push(commandLine('npm', ['install', '--no-audit', '--no-fund']));
  let lastError = null;
  for (const command of attempts) {
    try {
      await runCommand(command, {
        cwd: projectDir, timeoutMs: 15 * 60 * 1000, signal, label: 'npm install (saas-presenter project)',
      });
      return { installed: true };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function runPortCheckPatch(projectDir, { signal } = {}) {
  const patchScript = path.join(__dirname, '..', 'vidnets-saas', 'scripts', 'patch-remotion-port-check.js');
  if (!fs.existsSync(patchScript)) return;
  // The patch rewrites the Remotion port check inside node_modules; it
  // must run after every npm install (npm replaces node_modules), and
  // against the JOB's project copy — not the skill's project.
  await runCommand(commandLine(process.execPath, [patchScript, projectDir]), {
    cwd: projectDir, timeoutMs: 60 * 1000, signal, label: 'Remotion port-check patch',
  }).catch((error) => {
    log.warn(`[saas-presenter] Port-check patch failed (${error.message}); continuing — render may fail on the port check`);
  });
}

async function render(job, scriptText, workDir, options = {}) {
  const resolved = resolveVideoStyle(job);
  if (resolved.engine !== ENGINES.SAAS_PRESENTER) {
    throw new Error(
      `Style isolation violation: SaaS presenter adapter refused job with resolved engine=${resolved.engine} (${resolved.style})`
    );
  }
  assertNoOpenRouterKey();

  const narration = String(scriptText || '').trim();
  if (!narration) throw new Error('SaaS presenter render requires non-empty narration scriptText');

  const repoRoot = path.resolve(__dirname, '..');
  const runtime = presenterRuntimeStatus(repoRoot);
  if (!runtime.available) {
    throw new Error(`Vidnets SaaS skill is missing required files under ${runtime.root}: ${runtime.missing.join(', ')}`);
  }

  const orientation = resolveOrientation(job);
  const compositionId = String(
    job.saasOptions?.composition || DEFAULT_COMPOSITIONS[orientation.orientation]
  ).trim();
  const demoMode = job.saasOptions?.useShippedDemoAssets === true;
  const templateDir = saasProjectDir(repoRoot, orientation);
  const projectDir = path.join(workDir, 'saas-presenter-project');
  const inputDigest = saasInputDigest(job, narration, orientation);

  const markerPath = path.join(projectDir, 'saas-input.json');
  let prevMarker = null;
  try { prevMarker = JSON.parse(fs.readFileSync(markerPath, 'utf8')); } catch { /* ignore */ }
  if (!fs.existsSync(path.join(projectDir, 'package.json'))) {
    log.info(`[saas-presenter] Job ${job.jobId}: copying ${orientation.orientation} project (${path.basename(templateDir)})`);
    copyDirRecursive(templateDir, projectDir);
    // The project resolves @vidnets/ui-kit to a SIBLING directory
    // (../vidnets-saas-ui-kit via tsconfig paths + the webpack alias
    // in remotion.config.ts), so the kit must travel with the copy —
    // without it tsc and the render both fail on the import.
    const kitSrc = path.join(repoRoot, SAAS_SKILL_DIRNAME, 'vidnets-saas-ui-kit');
    const kitDest = path.join(workDir, 'vidnets-saas-ui-kit');
    if (!fs.existsSync(path.join(kitDest, 'package.json'))) {
      copyDirRecursive(kitSrc, kitDest);
    }
  } else if (prevMarker && prevMarker.digest !== inputDigest) {
    // New inputs: drop the previous job's voiceover/clips so a stale
    // voice can never speak a new script.
    for (const stale of [
      path.join('public', 'audio', 'voiceover.mp3'),
      path.join('public', 'presenter', 'hook.mp4'),
      path.join('public', 'presenter', 'mid.mp4'),
      path.join('public', 'presenter', 'cta.mp4'),
    ]) {
      try { fs.rmSync(path.join(projectDir, stale), { force: true }); } catch { /* ignore */ }
    }
  }
  writeJsonAtomic(markerPath, { digest: inputDigest, composition: compositionId, orientation: orientation.orientation, jobId: job.jobId, updatedAt: new Date().toISOString() });

  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const signal = options.signal;

  // --- Presenter voiceover + clips (canonical paths) ---
  const clipsDir = presenterClipsDir(workDir);
  const jobClips = findPresenterClips(clipsDir);
  const voiceoverOut = path.join(projectDir, 'public', 'audio', 'voiceover.mp3');
  let voiceover;
  if (presenterClipsComplete(jobClips) || fs.existsSync(path.join(clipsDir, 'voiceover.mp3'))) {
    log.info(`[saas-presenter] Job ${job.jobId}: resolving presenter voiceover from presenter-clips/`);
    onProgress(10, '[saas-presenter] Building presenter voiceover (natural speed, silence removed)', true);
    // Framing guard: Shorts clips must be AI-generated vertical 9:16
    // full-bleed; a landscape clip on a vertical canvas fails closed.
    await assertPresenterClipFraming(jobClips, { width: orientation.width, height: orientation.height });
    voiceover = await resolvePresenterVoiceover(clipsDir, voiceoverOut, { signal });
    for (const slot of ['hook', 'mid', 'cta']) {
      if (jobClips[slot]) copyFileIfExists(jobClips[slot], path.join(projectDir, 'public', 'presenter', `${slot}.mp4`));
    }
  } else if (demoMode) {
    log.warn(`[saas-presenter] Job ${job.jobId}: DEMO MODE — no job presenter clips; rendering shipped composition with shipped assets (wrong voice for any other script)`);
    const shipped = await ffmpeg.probeVideo(path.join(projectDir, 'public', 'audio', 'voiceover-100.mp3')).catch(() => null);
    if (!shipped || !(shipped.duration > 0)) {
      throw new Error('Demo mode needs the shipped voiceover-100.mp3 in the copied project');
    }
    voiceover = { path: path.join(projectDir, 'public', 'audio', 'voiceover-100.mp3'), durationSec: shipped.duration, source: 'shipped-demo' };
  } else {
    throw new Error(
      `SaaS presenter job ${job.jobId} has no presenter clips in ${clipsDir}: generate them with the Vidnets SaaS skill ` +
      `(media.generate_video from vidnets-saas/presenter/vidnets-presenter.png, hook / mid / cta, plus presenter-timings.json) ` +
      `and place them in presenter-clips/ before rendering`
    );
  }
  const voiceDurationSec = voiceover.durationSec;
  log.info(`[saas-presenter] Job ${job.jobId}: voiceover ready (${voiceDurationSec.toFixed(2)}s, source=${voiceover.source})`);

  // --- Dependencies + port-check patch ---
  await ensureProjectDeps(projectDir, { signal });
  await runPortCheckPatch(projectDir, { signal });

  // --- Typecheck (fail fast before the render) ---
  const tscBin = path.join(projectDir, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
  if (fs.existsSync(tscBin)) {
    await runCommand(commandLine(tscBin, ['--noEmit']), {
      cwd: projectDir, timeoutMs: 5 * 60 * 1000, signal, label: 'tsc --noEmit (saas-presenter project)',
    });
  }

  // --- Render ---
  const browserExec = saasBrowserExecutablePath(repoRoot);
  const rawVideo = path.join(workDir, 'video.mp4');
  const tmpDir = path.join(workDir, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const renderArgs = [
    'remotion', 'render', compositionId, rawVideo,
    '--codec=h264', '--crf=18', '--concurrency=3', '--timeout=120000',
  ];
  if (browserExec) renderArgs.push(`--browser-executable=${browserExec}`);
  log.info(`[saas-presenter] Job ${job.jobId}: rendering ${compositionId} (${orientation.width}x${orientation.height}@${FPS}fps, voiceover ${voiceDurationSec.toFixed(2)}s)`);
  onProgress(50, `[saas-presenter] Rendering ${orientation.width}x${orientation.height} master (${compositionId})`, true);
  // Remotion writes audio-mix temps to TMPDIR; /tmp is a small tmpfs
  // here, so point it at the work dir (same lesson as the 2-minute
  // YouTube Policies render).
  const renderEnv = { ...process.env, TMPDIR: tmpDir };
  await runCommand(commandLine(npxBin, renderArgs), {
    cwd: projectDir, env: renderEnv, timeoutMs: null, signal, label: `remotion render ${compositionId}`,
  });
  if (!fs.existsSync(rawVideo)) {
    throw new Error('Remotion SaaS presenter render finished without producing video.mp4');
  }
  const probe = await ffmpeg.probeVideo(rawVideo).catch(() => null);
  if (!probe || !(probe.duration > 0)) {
    throw new Error('Remotion SaaS presenter render produced an unreadable video.mp4');
  }

  return {
    videoPath: rawVideo,
    thumbnailPath: '',
    meta: {
      engine: ENGINES.SAAS_PRESENTER,
      videoStyle: resolved.style,
      skill: 'vidnets-saas',
      orientation: orientation.orientation,
      aspect: orientation.aspect,
      width: orientation.width,
      height: orientation.height,
      composition: compositionId,
      voice: 'vidnets-presenter-clip',
      voiceoverSource: voiceover.source,
      durationSeconds: probe.duration,
    },
  };
}

module.exports = {
  FPS,
  DEFAULT_COMPOSITIONS,
  saasBrowserExecutablePath,
  saasInputDigest,
  render,
};
