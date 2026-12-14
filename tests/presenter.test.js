'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const presenter = require('../lib/presenter');
const ffmpegLib = require('../lib/ffmpeg');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('findPresenterClips discovers hook/mid/cta and prefers word-cut builds', () => {
  const dir = makeTempDir('presenter-clips-');
  for (const name of ['random.txt', 'hook.mp4', 'mid-100.mp4', 'mid.mp4', 'cta-100.mp4', 'master-4-pipeline.mp4']) {
    fs.writeFileSync(path.join(dir, name), 'x');
  }
  const found = presenter.findPresenterClips(dir);
  assert.equal(path.basename(found.hook), 'hook.mp4');
  assert.equal(path.basename(found.mid), 'mid-100.mp4');
  assert.equal(path.basename(found.cta), 'cta-100.mp4');
  assert.equal(presenter.presenterClipsComplete(found), true);
  assert.deepEqual(presenter.findPresenterClips(path.join(dir, 'missing')), { hook: null, mid: null, cta: null });
  assert.equal(presenter.presenterClipsComplete({ hook: 'a', mid: null, cta: 'c' }), false);
});

test('loadPresenterTimings validates sentences', () => {
  const dir = makeTempDir('presenter-timings-');
  fs.writeFileSync(path.join(dir, 'presenter-timings.json'), JSON.stringify({
    voiceoverDuration: 5,
    sentences: [
      { text: 'Hello world', start: 0, end: 2 },
      { text: 'Goodbye', start: 2.5, end: 5 },
    ],
  }));
  const timings = presenter.loadPresenterTimings(dir);
  assert.equal(timings.sentences.length, 2);
  assert.equal(timings.voiceoverDuration, 5);
  assert.equal(presenter.loadPresenterTimings(makeTempDir('presenter-timings-empty-')), null);
  fs.writeFileSync(path.join(dir, 'presenter-timings.json'), '{not json');
  assert.equal(presenter.loadPresenterTimings(dir), null);

});

test('presenterRuntimeStatus finds the copied skill in the repo', () => {
  const status = presenter.presenterRuntimeStatus(path.resolve(__dirname, '..'));
  assert.equal(status.available, true, `missing: ${status.missing.join(', ')}`);
  assert.equal(status.missing.length, 0);
});

test('assertPresenterClipFraming refuses a framing mismatch and accepts a match', async () => {
  const ffmpegBin = await ffmpegLib.resolveBinary('ffmpeg');
  const dir = makeTempDir('presenter-framing-');
  const run = (args) => {
    const result = spawnSync(ffmpegBin, args, { stdio: 'ignore' });
    assert.equal(result.status, 0, `ffmpeg ${args.slice(0, 3).join(' ')} failed`);
  };
  const landscape = path.join(dir, 'hook.mp4');
  run(['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:size=1920x1080:rate=30:duration=1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', landscape]);
  const portrait = path.join(dir, 'hook-portrait.mp4');
  run(['-v', 'error', '-f', 'lavfi', '-i', 'color=c=white:size=1080x1920:rate=30:duration=1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', portrait]);
  // Matching framing passes in both orientations.
  await presenter.assertPresenterClipFraming({ hook: landscape }, { width: 1920, height: 1080 });
  await presenter.assertPresenterClipFraming({ hook: portrait }, { width: 1080, height: 1920 });
  // A landscape presenter in a Shorts frame (and vice versa) fails closed.
  await assert.rejects(
    presenter.assertPresenterClipFraming({ hook: landscape }, { width: 1080, height: 1920 }),
    /framing mismatch/
  );
  await assert.rejects(
    presenter.assertPresenterClipFraming({ hook: portrait }, { width: 1920, height: 1080 }),
    /framing mismatch/
  );
});
