'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
// Exercise the isolated Muse transport with no provider environment.
delete process.env.OPENROUTER_API_KEY;
const presenter = require('../lib/presenter');
const { ensurePresenterClips } = require('../lib/presenterClips');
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

test('a successful text reply cannot substitute for actual media', async () => {
  const workDir = tmpWorkDir();
  await assert.rejects(saasPresenter.render(
    { jobId: 'saas-missing', videoStyle: 'saas-presenter' },
    'Hook sentence. Middle sentence. Closing sentence.', workDir,
    { skipDependencyInstall: true, inferFn: async () => ({ ok: true }) }
  ), /did not save chunk-01/);
  assert.ok(!fs.existsSync(path.join(workDir, 'video.mp4')));
});

test('generated clips resume after interruption and render only the job presentation', async () => {
  const workDir = tmpWorkDir();
  const job = { jobId: 'saas-auto', videoStyle: 'saas', orientation: 'shorts' };
  const script = 'Hook. Second. Third. Middle. Fifth. Sixth. Closing.';
  const names = [];
  const source = makeClip(path.join(workDir, 'test.mp4'), { width: 360, height: 640 });
  const options = {
    skipDependencyInstall: true,
    inferFn: async (request, { timeoutMs }) => {
      assert.equal(request.operation, 'saas_presenter_clips');
      assert.match(request.messages[0].content, /9:16/);
      assert.equal(timeoutMs, 900000);
      const { reference, outputDir, clips } = JSON.parse(request.messages[1].content);
      assert.equal(path.basename(reference), 'vidnets-presenter.png');
      assert.equal(outputDir, presenter.presenterClipsDir(workDir));
      names.push(clips.map(c => c.name));
      for (const { name } of clips) {
        fs.copyFileSync(source, path.join(outputDir, name));
        if (names.length === 1) throw new Error('interrupted');
      }
      return { ok: true };
    },
    renderFn: async ({ projectDir, outputPath, composition }) => {
      const timeline = JSON.parse(fs.readFileSync(path.join(projectDir, 'src', 'job.json')));
      assert.equal(timeline.composition, composition);
      assert.equal(timeline.takes.map(c => c.text).join(' '), script);
      assert.deepEqual(timeline.takes.filter(c => c.role).map(c => c.role), ['hook', 'mid', 'cta']);
      assert.equal(timeline.takes[3].from, 90);
      const root = fs.readFileSync(path.join(projectDir, 'src', 'Root.tsx'), 'utf8');
      assert.match(root, /job\.json/);
      assert.doesNotMatch(root, /-100|OffthreadVideo/);
      makeClip(outputPath, { width: 1080, height: 1920, seconds: 1 });
    },
  };
  await assert.rejects(saasPresenter.render(job, script, workDir, options), /interrupted/);
  assert.throws(() => presenter.assertPresenterClips(workDir), /chunk-02/);
  await assert.rejects(saasPresenter.render(job, script + ' Changed.', workDir, options), /different narration/);
  const result = await saasPresenter.render(job, script, workDir, options);
  assert.equal(result.meta.demo, false);
  assert.deepEqual(names.map(n => n.length), [3, 3, 1, 1]);
  assert.deepEqual(names.slice(2).flat(), ['chunk-02.mp4', 'chunk-03.mp4']);
});

test('partial named clips request only missing roles and reject silent takes', async () => {
  const workDir = tmpWorkDir();
  const dir = presenter.presenterClipsDir(workDir);
  makeClip(path.join(dir, 'hook.mp4'));
  const req = {
    workDir, job: { jobId: 'saas-named' }, scriptText: 'Hook. Middle. Close.',
    orientation: { orientation: 'long' }, skillRoot: presenter.saasSkillRoot(), onProgress: () => {},
    options: {
      inferFn: async request => {
        const { clips } = JSON.parse(request.messages[1].content);
        assert.ok(clips.length === 1 && ['mid.mp4', 'cta.mp4'].includes(clips[0].name));
        for (const { name } of clips) makeClip(path.join(dir, name));
        return { ok: true };
      },
      probeFn: async file => ({ width: 640, height: 360, duration: 1, hasAudio: !file.endsWith('mid.mp4') }),
    },
  };
  await assert.rejects(ensurePresenterClips(req), /mid.mp4 needs audible/);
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

test('two concurrent requests stay inside one job, drain on quota error and keep the checkpoint', async () => {
  const workDir = tmpWorkDir();
  let active = 0, peak = 0;
  const options = { inferFn: async request => {
    assert.equal(request.job_id, 'one-video');
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 25));
    active--;
    const result = { ok: false, error: 'Your video limit for the last 7 days has been reached.' };
    return require('../lib/museInference').parseInferenceAnswer(JSON.stringify(result), request);
  }};
  await assert.rejects(saasPresenter.render({ jobId: 'one-video', videoStyle: 'saas' },
    'Hook. Second. Third. Middle. Fifth. Sixth. Closing.', workDir, options), {code: 'PRESENTER_QUOTA'});
  assert.equal(peak, 2);
  assert.equal(active, 0);
  assert.ok(fs.existsSync(path.join(workDir, 'presenter-clips', 'clip-plan.json')));
  const drive = require('../lib/driveClient');
  const rows = ['WAIT_PRESENTER_QUOTA', 'RETRY_UNCOMPLETED'].map(museAction =>
    ({row: { museAction, attempts: 1 }, classification: {category: 'UNCOMPLETED'}}));
  assert.deepEqual(drive.orderedSheetCandidates(rows, {retryUncompleted: true}), [rows[1]]);
});

test('Chrome resolver skips directories and accepts a working executable', () => {
  const env = { REMOTION_BROWSER_EXECUTABLE: tmpWorkDir(), MUSE_REMOTION_CHROME: process.execPath };
  assert.equal(saasPresenter.browserExecutablePath(env), fs.realpathSync(process.execPath));
});
