'use strict';

// Original vector host and motion graphics driven by the saved neural voice.
const fs = require('fs');
const path = require('path');
const { runCommand, commandLine } = require('../lib/command');
const { writeJsonAtomic } = require('../lib/config');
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
const { attachScreens } = require('../lib/presenterSources');
const { timedNarration, storyboard, fps } = require('../lib/animatedPresenter');

const PROJECT_BY_ORIENTATION = Object.freeze({
  long: 'vidnets-explainer',
  shorts: 'vidnets-explainer-portrait',
});
const DEFAULT_COMPOSITION = Object.freeze({
  long: 'VidnetsMaster',
  shorts: 'VidnetsMasterPortrait',
});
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

// Only the build configuration travels from the original projects. Copy no demo media or code.
const SHARED_ASSETS = [
  ['brand/vidnets-logo.png', 'brand/vidnets-logo.png'],
  ...['fonts/PlusJakartaSans-Bold.ttf', 'fonts/JetBrainsMono-Bold.ttf', 'audio/modern_cinematic.mp3',
      'audio/data_tick.wav','audio/whoosh_soft.wav','audio/reveal_chime.wav'].map(file =>
        ['vidnets-saas-ui-kit/assets/' + file, file])
];

function prepareProject({ workDir, orientation, env = process.env, adaptiveRoot = null }) {
  const skillRoot = presenter.saasSkillRoot(env);
  const templateDir = path.join(skillRoot, PROJECT_BY_ORIENTATION[orientation.orientation]);
  const projectDir = path.resolve(workDir, adaptiveRoot ? 'adaptive-project' : 'saas-animated-project');
  fs.mkdirSync(path.join(projectDir, 'src'), {recursive:true});
  for (const name of ['package.json', 'remotion.config.ts', 'src/index.ts']) {
    fs.copyFileSync(path.join(templateDir, name), path.join(projectDir, name));
  }
  writeJsonAtomic(path.join(projectDir,'tsconfig.json'), {compilerOptions:{
    target:'ES2022',module:'ESNext',moduleResolution:'Bundler',jsx:'react-jsx',
    strict:true,skipLibCheck:true,resolveJsonModule:true,esModuleInterop:true,noEmit:true
  },include:['src']});
  if (adaptiveRoot) {
    fs.copyFileSync(path.join(adaptiveRoot,'Root.tsx'),path.join(projectDir,'src','Root.tsx'));
  } else for (const [name, dest] of [['JobPresenter.tsx','Root.tsx'],['Host.tsx','Host.tsx'],['Panels.tsx','Panels.tsx']]) {
    fs.copyFileSync(path.join(skillRoot,name),path.join(projectDir,'src',dest));
  }
  materializeSharedAssets({projectDir, skillRoot});
  return { projectDir, skillRoot, templateDir };
}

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
    throw new Error(`Vidnets SaaS composition uses forbidden Remotion wrappers (${offenders.join('; ')}).`);
  }
}

async function render(job, scriptText, workDir, options = {}) {
  const style = resolveVideoStyle(job);
  if (style.engine !== ENGINES.SAAS_PRESENTER) {
    throw new Error(`Style isolation violation: saasPresenter adapter received a ${style.style} job; refusing to render.`);
  }
  assertPresenterAllowed(job, style);
  const voice = defaultVoiceForStyle(job);
  const orientation = resolveVideoMode(job, style);
  const opts = saasOptions(job);
  if (opts.useShippedDemoAssets || opts.projectDir) throw new Error('Animated SaaS jobs require the built-in job composition.');
  const composition = DEFAULT_COMPOSITION[orientation.orientation];
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const runFn = typeof options.runFn === 'function' ? options.runFn : runCommand;
  fs.mkdirSync(workDir, { recursive: true });

  const runtime = presenter.presenterRuntimeStatus(options.env || process.env);
  if (!runtime.available) {
    throw new Error(`Vidnets SaaS skill runtime is incomplete; missing: ${runtime.missing.join(', ')}`);
  }

  onProgress(21, '[vidnets-saas] Preparing animated presenter and motion graphics');
  const { projectDir, skillRoot, templateDir } = prepareProject({workDir,orientation,env:options.env || process.env});
  assertNoForbiddenCompositionCode(projectDir);
  const minimumSeconds = Number(job.minimumDurationSeconds || job.minimumSeconds || job.requirements?.minimumSeconds ||
    (job.targetDurationMinutes ? Number(job.targetDurationMinutes) * 60 : 0));
  onProgress(23, `[vidnets-saas] Synthesizing narration (${voice}) and word timings`);
  const speech = await timedNarration(job, {
    script: scriptText, voice, workDir, skillRoot, minimumSeconds,
    signal: options.signal, pythonBin: options.pythonBin,
  }, {...options, onScriptExpanded(text) { scriptText = text; options.onScriptExpanded?.(text); }});
  const scenes = storyboard(speech.words, speech.duration);
  if (!scenes.length) throw new Error('Presenter narration has no timed scenes.');
  fs.copyFileSync(speech.wav, path.join(projectDir, 'public', 'audio', 'speech.wav'));
  onProgress(27, `[vidnets-saas] Timed ${scenes.length} scenes to ${speech.duration.toFixed(1)}s measured speech`);
  const sources = await attachScreens({job, scenes, workDir, projectDir, options, onProgress});
  const data = {composition, fps, width:orientation.width, height:orientation.height, scenes,
    envelope:speech.envelope, captions: job.videoOptions?.captionsEnabled !== false,
    music: job.videoOptions?.musicEnabled !== false };
  writeJsonAtomic(path.join(projectDir, 'src', 'job.json'), data);
  writeJsonAtomic(path.join(workDir, 'presenter-storyboard.json'), {voice, ...data, envelope:undefined});
  const outputPath = await renderComposition({job,scriptText,workDir,projectDir,templateDir,skillRoot,composition,orientation,options,onProgress,runFn});

  let probe = null;
  if (!options.skipProbe) {
    probe = options.probeFn ? await options.probeFn(outputPath) : await ffmpeg.probeVideo(outputPath);
    if (Number(probe.width) !== orientation.width || Number(probe.height) !== orientation.height) {
      throw new Error(`Vidnets SaaS master is ${probe.width}x${probe.height}; expected ${orientation.width}x${orientation.height} for ${orientation.orientation}.`);
    }
    if (Math.abs(probe.duration - speech.duration) > .35 || probe.duration < minimumSeconds) {
      throw new Error('Animated master duration does not match the timed speech.');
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
    demo: false,
    presenter: 'animated-vector',
    renderer: 'remotion',
    voice,
    voice_sha256: speech.hash,
    timing_source: 'edge-tts-word-boundaries',
    scene_count: scenes.length,
    sources,
    narration_seconds: speech.duration,
    duration_seconds: Number(probe?.duration) || 0,
    created_at: new Date().toISOString(),
  };
  const manifestPath = path.join(workDir, 'video.saas-presenter-manifest.json');
  writeJsonAtomic(manifestPath, manifest);
  onProgress(100, `[vidnets-saas] Verified master · ${scenes.length} scenes · ${sources.length} real assets`);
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
      demo: false,
      durationSeconds: manifest.duration_seconds,
      saasManifestPath: manifestPath,
    },
  };
}

async function renderComposition({job,scriptText,workDir,projectDir,templateDir,skillRoot,composition,orientation,options,onProgress,runFn=runCommand,label='Vidnets SaaS'}) {
  if (!options.skipDependencyInstall) {
    onProgress(30, `Checking ${label} Remotion dependencies`);
    await ensureDependencies({ projectDir, templateDir, skillRoot, signal: options.signal, runFn });
  }

  const outputPath = path.resolve(workDir, 'video.mp4');
  const browsers = browserCandidates(options.env || process.env);
  const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const args = [
    'remotion', 'render', 'src/index.ts', composition,
    `--output=${outputPath}`,
    '--codec=h264', '--crf=18', '--concurrency=3', '--timeout=120000', '--overwrite',
  ];
  onProgress(35, `Rendering ${label} ${composition} (${orientation.width}x${orientation.height})`);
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
    if (total > 0) {
      const pct = 35 + Math.round((done / total) * 60);
      // Real-time but not spammy: emit on >=2% steps and at completion.
      if (pct >= (onLine.lastPct || 0) + 2 || done >= total) {
        onLine.lastPct = pct;
        onProgress(pct, `Rendering ${label} frames ${done}/${total}`);
      }
    }
  };
  if (typeof options.renderFn === 'function') {
    await options.renderFn({ job, scriptText, workDir, projectDir, composition, orientation, outputPath, demo: false });
  } else {
    const launch = browser => runFn(commandLine(npxBin, browser ? [...args, `--browser-executable=${browser}`] : args), {
      cwd: projectDir,
      signal: options.signal,
      timeoutMs: null,
      inactivityTimeoutMs: Number(process.env.MUSE_REMOTION_INACTIVITY_MS) || 20 * 60 * 1000,
      label: `${label} Remotion render (${composition})`,
      onStdoutLine: onLine,
      onStderrLine: onLine,
      onSpawn: (spawn) => registerStageProcess(job.jobId, 'render', spawn),
    });
    try {
      await launch(browsers[0]);
    } catch (error) {
      if (options.signal?.aborted || maxFrame > 0 || !/failed to launch|spawn .*EACCES|failed to start.*browser/i.test(error.message)) throw error;
      if (!browsers[1]) throw new Error('Remotion browser launch failed. Check Chrome executable and runtime libraries. Narration retained.', { cause: error });
      onProgress(35, 'Chrome launch failed. Trying another installed browser with the same narration');
      await launch(browsers[1]);
    }
  }
  if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
    throw new Error(`${label} render finished without producing ${outputPath}.`);
  }

  return outputPath;
}

module.exports = {
  renderComposition,
  SHARED_ASSETS,
  materializeSharedAssets,
  render,
  saasOptions,
  browserExecutablePath,
  prepareProject,
  assertNoForbiddenCompositionCode,
  PROJECT_BY_ORIENTATION,
  DEFAULT_COMPOSITION,
};
