'use strict';

/**
 * Vidnets SaaS presenter adapter.
 *
 * Renders saas-presenter jobs only (Long 1920x1080 / Shorts
 * 1080x1920) from the skill projects in skills/vidnets-saas/. The
 * presenter clips are generated per job by the agent and placed in
 * <workDir>/presenter-clips/; missing clips fail closed and shipped
 * demo clips never stand in for a real job (demo mode is an explicit
 * smoke-test flag). Documentary and stickman never enter this path.
 */

const fs = require('fs');
const path = require('path');
const { runCommand, commandLine } = require('../lib/command');
const log = require('../lib/log');
const ffmpeg = require('../lib/ffmpeg');
const { registerStageProcess } = require('../lib/stageCleanup');
const {
  ENGINES,
  resolveVideoStyle,
  resolveVideoMode,
  assertPresenterAllowed,
  defaultVoiceForStyle,
} = require('../lib/videoStyle');
const presenter = require('../lib/presenter');
const { ensurePresenterClips } = require('../lib/presenterClips');

const PROJECT_BY_ORIENTATION = Object.freeze({
  long: 'vidnets-explainer',
  shorts: 'vidnets-explainer-portrait',
});
const DEFAULT_COMPOSITION = Object.freeze({
  long: 'VidnetsMaster',
  shorts: 'VidnetsMasterPortrait',
});
const DEMO_ASSETS = Object.freeze({
  long: Object.freeze({
    voiceover: 'public/audio/voiceover-100.mp3',
    hook: 'public/presenter/hook-100.mp4',
    mid: 'public/presenter/mid-100.mp4',
    cta: 'public/presenter/cta-100.mp4',
  }),
  shorts: Object.freeze({
    voiceover: 'public/audio/voiceover-100-v3.mp3',
    hook: 'public/presenter/hook-100-v3.mp4',
    mid: 'public/presenter/mid-100-v3.mp4',
    cta: 'public/presenter/cta-100-v3.mp4',
  }),
});
const COPY_EXCLUDES = new Set(['node_modules', 'out', 'work', '.thumbnails', 'package-lock.json', '.DS_Store']);

function saasOptions(job = {}) {
  return {
    ...(job.channel?.saasOptions || {}),
    ...(job.videoOptions?.saasOptions || {}),
    ...(job.saasOptions || {}),
  };
}

function browserCandidates(env = process.env) {
  const repoRoot = path.resolve(__dirname, '..');
  const candidates = [
    env.REMOTION_BROWSER_EXECUTABLE,
    env.MUSE_REMOTION_CHROME,
    '/opt/chrome-headless-shell-linux64/chrome-headless-shell',
    path.join(env.HOME || process.env.HOME || '', 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
    '/home/hatch/chrome-headless-shell-linux64/chrome-headless-shell',
    '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    path.join(repoRoot, 'node_modules', '.remotion', 'chrome-headless-shell', 'linux64', 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
    path.join(repoRoot, 'node_modules', '.remotion', 'chrome-headless-shell'),
  ].filter(Boolean);
  const binaries = new Set();
  for (const candidate of candidates) {
    try {
      const resolved = fs.realpathSync(candidate);
      if (!fs.statSync(resolved).isFile()) continue;
      fs.accessSync(resolved, fs.constants.X_OK);
      binaries.add(resolved);
    } catch { /* missing, directory or non-executable */ }
  }
  return [...binaries];
}

function browserExecutablePath(env = process.env) {
  return browserCandidates(env)[0] || '';
}

function copyProjectTree(source, destination) {
  fs.cpSync(source, destination, {
    recursive: true,
    filter: (src) => !COPY_EXCLUDES.has(path.basename(src)),
  });
}

function prepareProject({ workDir, orientation, options, env = process.env }) {
  const skillRoot = presenter.saasSkillRoot(env);
  const prepared = String(options.projectDir || '').trim();
  if (prepared) {
    const projectDir = path.resolve(prepared);
    if (!fs.existsSync(path.join(projectDir, 'package.json')) || !fs.existsSync(path.join(projectDir, 'src', 'index.ts'))) {
      throw new Error(`saasOptions.projectDir is not a Remotion project (package.json + src/index.ts required): ${projectDir}`);
    }
    materializeSharedAssets({ projectDir, skillRoot });
    return { projectDir, skillRoot, prepared: true };
  }
  const templateDir = path.join(skillRoot, PROJECT_BY_ORIENTATION[orientation.orientation]);
  if (!fs.existsSync(path.join(templateDir, 'package.json'))) {
    throw new Error(`Vidnets SaaS Remotion project is missing: ${templateDir}`);
  }
  const projectDir = path.join(workDir, 'saas-presenter-project');
  fs.rmSync(projectDir, { recursive: true, force: true });
  copyProjectTree(templateDir, projectDir);
  // remotion.config.ts aliases @vidnets/ui-kit to ../vidnets-saas-ui-kit/src,
  // so the kit travels as a sibling of the per-job project copy.
  const uiKitSource = path.join(skillRoot, 'vidnets-saas-ui-kit');
  const uiKitDestination = path.join(workDir, 'vidnets-saas-ui-kit');
  if (fs.existsSync(uiKitSource)) {
    fs.rmSync(uiKitDestination, { recursive: true, force: true });
    copyProjectTree(uiKitSource, uiKitDestination);
  }
  materializeSharedAssets({ projectDir, skillRoot });
  return { projectDir, skillRoot, prepared: false, templateDir };
}

/**
 * Slim package (Dec 14): shared binary assets ship ONCE in the repo
 * (ui-kit assets + presenter/ + brand/) instead of duplicated inside
 * both Remotion projects. Materialize them into the per-job project
 * copy at the exact public/ paths compositions reference, so renders
 * see byte-identical assets. Existing files (demo clips/voiceover,
 * agent-written assets) are never overwritten.
 */
const SHARED_ASSETS = Object.freeze([
  // [canonical source relative to skill root, destination in project public/]
  ['presenter/vidnets-presenter.png', 'presenter/vidnets-presenter.png'],
  ['vidnets-saas-ui-kit/assets/presenter/vidnets-presenter.jpg', 'presenter/vidnets-presenter.jpg'],
  ['brand/vidnets-logo.png', 'brand/vidnets-logo.png'],
  ['vidnets-saas-ui-kit/assets/brand/vidnets-icon-glow.png', 'brand/vidnets-icon-glow.png'],
  ['vidnets-saas-ui-kit/assets/fonts/JetBrainsMono-Bold.ttf', 'fonts/JetBrainsMono-Bold.ttf'],
  ['vidnets-saas-ui-kit/assets/fonts/PlusJakartaSans-Regular.ttf', 'fonts/PlusJakartaSans-Regular.ttf'],
  ['vidnets-saas-ui-kit/assets/fonts/PlusJakartaSans-Bold.ttf', 'fonts/PlusJakartaSans-Bold.ttf'],
  ['vidnets-saas-ui-kit/assets/audio/modern_cinematic.mp3', 'audio/modern_cinematic.mp3'],
  ['vidnets-saas-ui-kit/assets/audio/data_tick.wav', 'audio/data_tick.wav'],
  ['vidnets-saas-ui-kit/assets/audio/impact_soft.wav', 'audio/impact_soft.wav'],
  ['vidnets-saas-ui-kit/assets/audio/reveal_chime.wav', 'audio/reveal_chime.wav'],
  ['vidnets-saas-ui-kit/assets/audio/typing_burst.wav', 'audio/typing_burst.wav'],
  ['vidnets-saas-ui-kit/assets/audio/whoosh_soft.wav', 'audio/whoosh_soft.wav'],
  ['vidnets-saas-ui-kit/assets/cards/2d-doodle.jpg', 'cards/2d-doodle.jpg'],
  ['vidnets-saas-ui-kit/assets/cards/documentary.jpg', 'cards/documentary.jpg'],
  ['vidnets-saas-ui-kit/assets/cards/doodle-verse.jpg', 'cards/doodle-verse.jpg'],
  ['vidnets-saas-ui-kit/assets/cards/map-animation.jpg', 'cards/map-animation.jpg'],
  ['vidnets-saas-ui-kit/assets/cards/minecraft.jpg', 'cards/minecraft.jpg'],
  ['vidnets-saas-ui-kit/assets/cards/stickman.jpg', 'cards/stickman.jpg'],
]);

function materializeSharedAssets({ projectDir, skillRoot }) {
  const materialized = [];
  for (const [sourceRel, destRel] of SHARED_ASSETS) {
    const source = path.join(skillRoot, sourceRel);
    const destination = path.join(projectDir, 'public', destRel);
    if (fs.existsSync(destination)) continue;
    if (!fs.existsSync(source)) {
      throw new Error(`Vidnets SaaS shared asset is missing from the skill package: ${sourceRel}`);
    }
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
    materialized.push(destRel);
  }
  return materialized;
}

async function ensureDependencies({ projectDir, templateDir, skillRoot, signal, runFn }) {
  const modules = path.join(projectDir, 'node_modules');
  if (fs.existsSync(path.join(modules, '@remotion', 'cli'))) return 'present';
  const cached = templateDir ? path.join(templateDir, 'node_modules') : '';
  if (cached && fs.existsSync(path.join(cached, '@remotion', 'cli'))) {
    fs.symlinkSync(cached, modules, process.platform === 'win32' ? 'junction' : 'dir');
    return 'linked';
  }
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  await runFn(commandLine(npmBin, ['install', '--no-audit', '--no-fund']), {
    cwd: projectDir,
    signal,
    timeoutMs: 10 * 60 * 1000,
    label: 'Vidnets SaaS Remotion npm install',
  });
  const patch = path.join(skillRoot, 'scripts', 'patch-remotion-port-check.js');
  if (fs.existsSync(patch)) {
    await runFn(commandLine(process.execPath, [patch, projectDir]), {
      cwd: projectDir,
      signal,
      timeoutMs: 60 * 1000,
      label: 'Vidnets SaaS Remotion port-check patch',
    });
  }
  return 'installed';
}

function copyAsset(source, destination) {
  if (!fs.existsSync(source) || fs.statSync(source).size === 0) {
    throw new Error(`Vidnets SaaS asset is missing or empty: ${source}`);
  }
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  if (path.resolve(source) !== path.resolve(destination)) fs.copyFileSync(source, destination);
  return destination;
}

function assertNoForbiddenCompositionCode(projectDir) {
  const srcDir = path.join(projectDir, 'src');
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) {
        const text = fs.readFileSync(file, 'utf8');
        // Comments documenting the ban are fine; JSX/import usage is not.
        const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
        if (/<OffthreadVideo\b|import[^;]*\bOffthreadVideo\b/.test(code)) offenders.push(`${path.relative(projectDir, file)}: OffthreadVideo`);
        if (/<CameraMotionBlur\b|import[^;]*\bCameraMotionBlur\b/.test(code)) offenders.push(`${path.relative(projectDir, file)}: CameraMotionBlur`);
      }
    }
  };
  if (fs.existsSync(srcDir)) walk(srcDir);
  if (offenders.length) {
    throw new Error(`Vidnets SaaS composition uses forbidden Remotion wrappers (${offenders.join('; ')}); presenter clips play through plain Video with no CameraMotionBlur wrapper.`);
  }
}

async function render(job, scriptText, workDir, options = {}) {
  const style = resolveVideoStyle(job);
  if (style.engine !== ENGINES.SAAS_PRESENTER) {
    throw new Error(`Style isolation violation: saasPresenter adapter received a ${style.style} job; refusing to render.`);
  }
  assertPresenterAllowed(job, style);
  defaultVoiceForStyle(job); // Atlas TTS guard; presenter clips carry the voice.
  const orientation = resolveVideoMode(job, style);
  const opts = saasOptions(job);
  const demo = opts.useShippedDemoAssets === true;
  const composition = String(opts.composition || DEFAULT_COMPOSITION[orientation.orientation]).trim();
  if (!/^[A-Za-z0-9_-]+$/.test(composition)) {
    throw new Error(`Invalid saasOptions.composition "${composition}".`);
  }
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const runFn = typeof options.runFn === 'function' ? options.runFn : runCommand;
  fs.mkdirSync(workDir, { recursive: true });

  const runtime = presenter.presenterRuntimeStatus(options.env || process.env);
  if (!runtime.available) {
    throw new Error(`Vidnets SaaS skill runtime is incomplete; missing: ${runtime.missing.join(', ')}`);
  }

  let discovery = null;
  if (!demo) {
    discovery = await ensurePresenterClips({
      job, scriptText, workDir, orientation, skillRoot: runtime.root, onProgress, options,
    });
  } else {
    log.warn(`[saas-presenter] Job ${job.jobId}: DEMO MODE — shipped demo assets, smoke test only, never a real job voiceover.`);
  }

  onProgress(8, `Preparing Vidnets SaaS ${orientation.orientation} project (${orientation.width}x${orientation.height})`);
  const { projectDir, skillRoot, prepared, templateDir } = prepareProject({
    workDir,
    orientation,
    options: opts,
    env: options.env || process.env,
  });

  const automatic = !demo && !prepared;
  if (automatic) {
    if (composition !== DEFAULT_COMPOSITION[orientation.orientation]) {
      throw new Error('A custom presenter composition requires saasOptions.projectDir.');
    }
    // Replace the demo entry point in the private copy. No generated code
    // or module paths from the worker reply are executed.
    fs.copyFileSync(path.join(skillRoot, 'JobPresenter.tsx'), path.join(projectDir, 'src', 'Root.tsx'));
  }
  assertNoForbiddenCompositionCode(projectDir);

  const publicDir = path.join(projectDir, 'public');
  const voiceoverDestination = path.join(publicDir, 'audio', 'voiceover.mp3');
  let voiceoverSource = '';
  let timings = [];
  if (demo) {
    const assets = DEMO_ASSETS[orientation.orientation];
    for (const role of presenter.PRESENTER_ROLES) {
      copyAsset(path.join(projectDir, assets[role]), path.join(publicDir, 'presenter', `${role}.mp4`));
    }
    voiceoverSource = copyAsset(path.join(projectDir, assets.voiceover), voiceoverDestination);
  } else {
    for (const role of presenter.PRESENTER_ROLES) {
      copyAsset(discovery.byRole[role], path.join(publicDir, 'presenter', `${role}.mp4`));
    }
    if (!automatic && discovery.voiceoverPath) {
      voiceoverSource = copyAsset(discovery.voiceoverPath, voiceoverDestination);
    } else {
      onProgress(18, 'Building presenter-clip voiceover at natural speed');
      voiceoverSource = await presenter.buildPresenterVoiceover({
        clips: discovery.clips,
        syncToClips: automatic,
        outputPath: voiceoverDestination,
        signal: options.signal,
        runFn: options.ffmpegRunFn,
      });
    }
    if (automatic) {
      let seconds = 0;
      const fps = 30;
      const takes = discovery.clips.map((clip, i) => {
        const start = seconds;
        seconds += clip.duration;
        const role = presenter.PRESENTER_ROLES.find(r => discovery.byRole[r] === clip.path);
        const from = Math.round(start * fps);
        const frames = Math.round(seconds * fps) - from;
        if (frames < 1) throw new Error(`Presenter clip ${i + 1} is shorter than a frame.`);
        timings.push({ text: clip.text, start, end: seconds });
        return { from, frames, role: role || '', text: clip.text };
      });
      const data = { composition, width: orientation.width, height: orientation.height, fps, takes };
      fs.writeFileSync(path.join(projectDir, 'src', 'job.json'), JSON.stringify(data));
    } else {
      timings = presenter.readPresenterTimings(workDir);
    }
    if (!timings.length) {
      let duration = 0;
      try { duration = (await ffmpeg.probeVideo(voiceoverDestination)).duration || 0; } catch { duration = 0; }
      timings = presenter.estimateSentenceTimings(scriptText, duration);
    }
    if (timings.length) {
      const payload = JSON.stringify({ sentences: timings }, null, 2) + '\n';
      fs.writeFileSync(path.join(workDir, 'presenter-timings.generated.json'), payload, 'utf8');
      fs.mkdirSync(publicDir, { recursive: true });
      fs.writeFileSync(path.join(publicDir, 'presenter-timings.json'), payload, 'utf8');
    }
  }

  if (!options.skipDependencyInstall) {
    onProgress(28, 'Checking Vidnets SaaS Remotion dependencies');
    await ensureDependencies({ projectDir, templateDir, skillRoot, signal: options.signal, runFn });
  }

  const outputPath = path.join(workDir, 'video.mp4');
  const browsers = browserCandidates(options.env || process.env);
  const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const args = [
    'remotion', 'render', 'src/index.ts', composition,
    `--output=${outputPath}`,
    '--codec=h264', '--crf=18', '--concurrency=3', '--timeout=120000', '--overwrite',
  ];
  onProgress(35, `Rendering Vidnets SaaS ${composition} (${orientation.width}x${orientation.height})`);
  let maxFrame = -1;
  const onLine = (line, control) => {
    const match = String(line || '').match(/(\d+)\s*\/\s*(\d+)/);
    if (!match) return;
    const done = Number(match[1]) || 0;
    const total = Number(match[2]) || 0;
    if (done > maxFrame) {
      maxFrame = done;
      control?.touchActivity?.();
    }
    if (total > 0) onProgress(35 + Math.round((done / total) * 60), `Rendering Vidnets SaaS frames ${done}/${total}`);
  };
  if (typeof options.renderFn === 'function') {
    await options.renderFn({ job, scriptText, workDir, projectDir, composition, orientation, outputPath, demo });
  } else {
    const launch = browser => runFn(commandLine(npxBin, browser ? [...args, `--browser-executable=${browser}`] : args), {
      cwd: projectDir,
      signal: options.signal,
      timeoutMs: null,
      inactivityTimeoutMs: Number(process.env.MUSE_REMOTION_INACTIVITY_MS) || 20 * 60 * 1000,
      label: `Vidnets SaaS Remotion render (${composition})`,
      onStdoutLine: onLine,
      onStderrLine: onLine,
      onSpawn: (spawn) => registerStageProcess(job.jobId, 'render', spawn),
    });
    try {
      await launch(browsers[0]);
    } catch (error) {
      if (options.signal?.aborted || maxFrame > 0 || !/failed to launch|spawn .*EACCES|failed to start.*browser/i.test(error.message)) throw error;
      if (!browsers[1]) throw new Error('SaaS browser launch failed. Check Chrome executable and runtime libraries. Presenter clips retained.', { cause: error });
      onProgress(35, 'Chrome launch failed. Trying another installed browser with the same clips');
      await launch(browsers[1]);
    }
  }
  if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
    throw new Error(`Vidnets SaaS render finished without producing ${outputPath}.`);
  }

  let probe = null;
  if (!options.skipProbe) {
    probe = options.probeFn ? await options.probeFn(outputPath) : await ffmpeg.probeVideo(outputPath);
    if (Number(probe.width) !== orientation.width || Number(probe.height) !== orientation.height) {
      throw new Error(`Vidnets SaaS master is ${probe.width}x${probe.height}; expected ${orientation.width}x${orientation.height} for ${orientation.orientation}.`);
    }
    if (probe.hasAudio === false) throw new Error('Vidnets SaaS master has no audio stream; presenter voiceover is missing.');
  }

  const manifest = {
    engine: ENGINES.SAAS_PRESENTER,
    style: style.style,
    skill: 'vidnets-saas',
    job_id: String(job.jobId || ''),
    orientation: orientation.orientation,
    aspect: orientation.aspect,
    width: orientation.width,
    height: orientation.height,
    composition,
    demo,
    presenter_clips: demo
      ? DEMO_ASSETS[orientation.orientation]
      : discovery.clips.map((clip) => ({ role: clip.role, name: clip.name, path: clip.path })),
    voiceover: voiceoverSource,
    timing_source: automatic ? 'measured-clip-durations' : 'project',
    sentence_timings: timings,
    duration_seconds: Number(probe?.duration) || 0,
    created_at: new Date().toISOString(),
  };
  const manifestPath = path.join(workDir, 'video.saas-presenter-manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  onProgress(100, 'Vidnets SaaS render finished');
  return {
    videoPath: outputPath,
    thumbnailPath: '',
    meta: {
      engine: ENGINES.SAAS_PRESENTER,
      videoStyle: style.style,
      orientation: orientation.orientation,
      width: orientation.width,
      height: orientation.height,
      composition,
      demo,
      durationSeconds: manifest.duration_seconds,
      saasManifestPath: manifestPath,
    },
  };
}

module.exports = {
  SHARED_ASSETS,
  materializeSharedAssets,
  render,
  saasOptions,
  browserExecutablePath,
  prepareProject,
  assertNoForbiddenCompositionCode,
  PROJECT_BY_ORIENTATION,
  DEFAULT_COMPOSITION,
  DEMO_ASSETS,
};
