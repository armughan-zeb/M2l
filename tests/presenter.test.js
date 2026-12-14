'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const presenter = require('../lib/presenter');
const saasPresenter = require('../adapters/saasPresenter');
const ffmpeg = require('../lib/ffmpeg');

function tmpWorkDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'presenter-test-'));
}

function makeClip(file, { width = 640, height = 360, seconds = 1, freq = 440 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `testsrc=size=${width}x${height}:rate=30:duration=${seconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=${seconds}`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file,
  ]);
  return file;
}

test('clip discovery: named roles, chunks, partial set reported missing', () => {
  const workDir = tmpWorkDir();
  const dir = presenter.presenterClipsDir(workDir);
  assert.deepEqual(presenter.discoverPresenterClips(workDir).missing, ['hook', 'mid', 'cta']);
  assert.throws(() => presenter.assertPresenterClips(workDir), /Missing per-job presenter clips/);
  assert.throws(() => presenter.assertPresenterClips(workDir), /media\.generate_video/);

  makeClip(path.join(dir, 'hook.mp4'));
  const partial = presenter.discoverPresenterClips(workDir);
  assert.equal(partial.mode, 'named');
  assert.deepEqual(partial.missing, ['mid', 'cta']);

  const chunkDir = tmpWorkDir();
  const chunks = presenter.presenterClipsDir(chunkDir);
  makeClip(path.join(chunks, 'chunk-02.mp4'));
  makeClip(path.join(chunks, 'chunk-01.mp4'));
  makeClip(path.join(chunks, 'chunk-03.mp4'));
  const found = presenter.assertPresenterClips(chunkDir);
  assert.equal(found.mode, 'chunks');
  assert.deepEqual(found.clips.map((clip) => clip.name), ['chunk-01.mp4', 'chunk-02.mp4', 'chunk-03.mp4']);
  assert.match(found.byRole.hook, /chunk-01/);
  assert.match(found.byRole.cta, /chunk-03/);
});

test('presenter timings: measured file validated, estimate proportional', () => {
  const workDir = tmpWorkDir();
  const dir = presenter.presenterClipsDir(workDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'presenter-timings.json'), JSON.stringify({
    sentences: [
      { text: 'Second.', start: 2, end: 4 },
      { text: 'First.', start: 0, end: 2 },
    ],
  }));
  assert.deepEqual(presenter.readPresenterTimings(workDir).map((s) => s.text), ['First.', 'Second.']);
  fs.writeFileSync(path.join(dir, 'presenter-timings.json'), '{"sentences":[{"text":"x","start":3,"end":3}]}');
  assert.throws(() => presenter.readPresenterTimings(workDir), /invalid/);

  const estimated = presenter.estimateSentenceTimings('One two three. Four five.', 10);
  assert.equal(estimated.length, 2);
  assert.equal(estimated[0].start, 0);
  assert.equal(estimated[1].end, 10);
  assert.ok(estimated[0].end > estimated[1].end - estimated[0].end);
});

test('voiceover build concatenates clip audio at natural speed, no atempo', async () => {
  const workDir = tmpWorkDir();
  const dir = presenter.presenterClipsDir(workDir);
  const clips = [
    makeClip(path.join(dir, 'hook.mp4'), { freq: 440 }),
    makeClip(path.join(dir, 'mid.mp4'), { freq: 550 }),
    makeClip(path.join(dir, 'cta.mp4'), { freq: 660 }),
  ];
  let seenArgs = null;
  const outputPath = path.join(workDir, 'voiceover.mp3');
  await presenter.buildPresenterVoiceover({
    clips,
    outputPath,
    runFn: async (binary, args, opts) => {
      seenArgs = args;
      const { execFile } = require('child_process');
      await new Promise((resolve, reject) => {
        execFile(binary, args, opts, (error) => (error ? reject(error) : resolve()));
      });
    },
  });
  assert.ok(!seenArgs.join(' ').includes('atempo'));
  assert.match(seenArgs.join(' '), /silenceremove/);
  const probe = await ffmpeg.probeVideo(outputPath);
  assert.ok(probe.hasAudio);
  assert.ok(probe.duration > 2 && probe.duration < 3.5, `duration ${probe.duration}`);
});

test('framing guard refuses landscape-on-vertical and vice versa', async () => {
  const workDir = tmpWorkDir();
  const landscape = makeClip(path.join(workDir, 'landscape.mp4'), { width: 640, height: 360 });
  const portrait = makeClip(path.join(workDir, 'portrait.mp4'), { width: 360, height: 640 });
  await presenter.assertPresenterClipFraming(landscape, 'long');
  await presenter.assertPresenterClipFraming(portrait, 'shorts');
  await assert.rejects(presenter.assertPresenterClipFraming(landscape, 'shorts'), /native vertical 9:16/);
  await assert.rejects(presenter.assertPresenterClipFraming(portrait, 'long'), /requires landscape/);
});

test('runtime status finds the committed skill hierarchy', () => {
  const status = presenter.presenterRuntimeStatus();
  assert.equal(status.available, true, status.missing.join(', '));
  assert.match(status.root, /skills[/\\]vidnets-saas$/);
});

test('adapter fails loud on missing clips and never uses demo assets implicitly', async () => {
  const workDir = tmpWorkDir();
  await assert.rejects(
    saasPresenter.render(
      { jobId: 'saas-missing', videoStyle: 'saas-presenter' },
      'Hook sentence. Middle sentence. Closing sentence.',
      workDir,
      { skipDependencyInstall: true }
    ),
    /Missing per-job presenter clips/
  );
  assert.ok(!fs.existsSync(path.join(workDir, 'video.mp4')));
});

test('adapter refuses the shipped demo composition for a real job', async () => {
  const workDir = tmpWorkDir();
  const dir = presenter.presenterClipsDir(workDir);
  makeClip(path.join(dir, 'hook.mp4'));
  makeClip(path.join(dir, 'mid.mp4'));
  makeClip(path.join(dir, 'cta.mp4'));
  await assert.rejects(
    saasPresenter.render(
      { jobId: 'saas-demo-comp', videoStyle: 'saas' },
      'Hook sentence. Middle sentence. Closing sentence.',
      workDir,
      { skipDependencyInstall: true }
    ),
    /speaks the demo script/
  );
});

test('adapter materializes canonical assets and stamps provenance (prepared project)', async () => {
  const workDir = tmpWorkDir();
  const dir = presenter.presenterClipsDir(workDir);
  makeClip(path.join(dir, 'hook.mp4'));
  makeClip(path.join(dir, 'mid.mp4'));
  makeClip(path.join(dir, 'cta.mp4'));
  const projectDir = path.join(workDir, 'job-project');
  fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'package.json'), '{"name":"job-project"}');
  fs.writeFileSync(path.join(projectDir, 'src', 'index.ts'), 'export {};');
  fs.writeFileSync(path.join(projectDir, 'src', 'Main.tsx'), 'export const Main = () => null;');

  const result = await saasPresenter.render(
    {
      jobId: 'saas-prepared',
      videoStyle: 'saas-presenter',
      saasOptions: { composition: 'JobMaster', projectDir },
    },
    'Hook sentence here. Middle sentence follows. Closing call to action.',
    workDir,
    {
      skipDependencyInstall: true,
      renderFn: async ({ outputPath }) => {
        makeClip(outputPath, { width: 1920, height: 1080, seconds: 1 });
      },
    }
  );
  assert.equal(result.meta.engine, 'saas-presenter');
  assert.equal(result.meta.demo, false);
  for (const asset of ['public/audio/voiceover.mp3', 'public/presenter/hook.mp4', 'public/presenter/mid.mp4', 'public/presenter/cta.mp4']) {
    assert.ok(fs.existsSync(path.join(projectDir, asset)), asset);
  }
  const manifest = JSON.parse(fs.readFileSync(result.meta.saasManifestPath, 'utf8'));
  assert.equal(manifest.engine, 'saas-presenter');
  assert.equal(manifest.demo, false);
  assert.equal(manifest.presenter_clips.length, 3);
  assert.ok(manifest.sentence_timings.length >= 3);
});

test('demo mode is explicit and marked demo in the manifest', async () => {
  const workDir = tmpWorkDir();
  const result = await saasPresenter.render(
    {
      jobId: 'saas-demo',
      videoStyle: 'saas',
      saasOptions: { useShippedDemoAssets: true },
    },
    'Demo script.',
    workDir,
    {
      skipDependencyInstall: true,
      renderFn: async ({ outputPath, demo }) => {
        assert.equal(demo, true);
        makeClip(outputPath, { width: 1920, height: 1080, seconds: 1 });
      },
    }
  );
  assert.equal(result.meta.demo, true);
  const manifest = JSON.parse(fs.readFileSync(result.meta.saasManifestPath, 'utf8'));
  assert.equal(manifest.demo, true);
  // Template copy carries the ui-kit sibling the remotion config aliases.
  assert.ok(fs.existsSync(path.join(workDir, 'saas-presenter-project', 'src', 'Root.tsx')));
  assert.ok(fs.existsSync(path.join(workDir, 'vidnets-saas-ui-kit', 'src', 'index.ts')));
  assert.ok(!fs.existsSync(path.join(workDir, 'saas-presenter-project', 'node_modules')));
});
