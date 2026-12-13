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

test('loadPresenterTimings validates sentences and presenterWordsForSentences weights by length', () => {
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

  const words = presenter.presenterWordsForSentences([
    { text: 'a bb', start: 0, end: 3 },
  ]);
  assert.equal(words.length, 2);
  assert.equal(words[0].w, 'a');
  assert.equal(words[0].s, 0);
  assert.equal(words[0].e, 1);
  assert.equal(words[1].w, 'bb');
  assert.equal(words[1].e, 3);
});

test('stickmanLinesForSentences mirrors the voice_muse.py lines.json shape', () => {
  const lines = presenter.stickmanLinesForSentences([
    { text: 'Hello world', start: 0, end: 2 },
    { text: 'Goodbye', start: 2.5, end: 5 },
  ]);
  assert.equal(lines.duration, 5);
  assert.equal(lines.engine, 'vidnets-presenter-clip');
  assert.equal(lines.speed, 1);
  assert.deepEqual(lines.lines[0], { i: 0, text: 'Hello world', say: 'Hello world', start: 0, end: 2 });
  assert.deepEqual(lines.lines[1], { i: 1, text: 'Goodbye', say: 'Goodbye', start: 2.5, end: 5 });
});

test('planPresenterSegments tiles hook/mid/CTA with no gaps or overlaps', () => {
  const segments = presenter.planPresenterSegments({
    durationSec: 30,
    clipDurations: { hook: 4, mid: 3, cta: 5 },
  });
  assert.deepEqual(segments, [
    { slot: 'hook', start: 0, duration: 4 },
    { slot: 'mid', start: 13.5, duration: 3 },
    { slot: 'cta', start: 25, duration: 5 },
  ]);
  // Clips longer than the video are clamped, never overlapping.
  const tight = presenter.planPresenterSegments({
    durationSec: 10,
    clipDurations: { hook: 8, mid: 8, cta: 8 },
  });
  assert.equal(tight[0].start + tight[0].duration <= tight[1].start, true);
  assert.equal(tight[1].start + tight[1].duration <= tight[2].start, true);
  assert.equal(tight[2].start + tight[2].duration <= 10, true);
  assert.throws(() => presenter.planPresenterSegments({ durationSec: 10, clipDurations: {} }), /positive hook\/mid\/cta/);
});

test('buildSpliceFilterGraph swaps video windows and keeps the audio untouched', () => {
  const { inputs, filterComplex } = presenter.buildSpliceFilterGraph({
    width: 1920,
    height: 1080,
    segments: [
      { slot: 'hook', start: 0, duration: 4 },
      { slot: 'mid', start: 15, duration: 3 },
      { slot: 'cta', start: 25, duration: 5 },
    ],
    clips: { hook: '/clips/hook.mp4', mid: '/clips/mid.mp4', cta: '/clips/cta.mp4' },
  });
  assert.deepEqual(inputs, ['/clips/hook.mp4', '/clips/mid.mp4', '/clips/cta.mp4']);
  // Three presenter windows + two main-footage parts = 5 concat inputs.
  assert.match(filterComplex, /concat=n=5:v=1:a=0/);
  // Presenter windows are scaled/cropped to the canvas (full-bleed).
  assert.match(filterComplex, /scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080/);
  // Audio is never touched by the graph (copied from the main input).
  assert.equal(filterComplex.includes('0:a'), false);
  assert.throws(
    () => presenter.buildSpliceFilterGraph({
      width: 1920, height: 1080,
      segments: [{ slot: 'hook', start: 0, duration: 4 }],
      clips: { hook: null, mid: null, cta: null },
    }),
    /needs a clip file/
  );
});

test('presenterRuntimeStatus finds the copied skill in the repo', () => {
  const status = presenter.presenterRuntimeStatus(path.resolve(__dirname, '..'));
  assert.equal(status.available, true, `missing: ${status.missing.join(', ')}`);
  assert.equal(status.missing.length, 0);
});

test('splicePresenterClips swaps video windows end to end and refuses a framing mismatch', async () => {
  const ffmpegBin = await ffmpegLib.resolveBinary('ffmpeg');
  const dir = makeTempDir('presenter-splice-');
  const run = (args) => {
    const result = spawnSync(ffmpegBin, args, { stdio: 'ignore' });
    assert.equal(result.status, 0, `ffmpeg ${args.slice(0, 3).join(' ')} failed`);
  };
  const main = path.join(dir, 'main.mp4');
  run(['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=1920x1080:rate=30:duration=12',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-y', main]);
  const clips = {};
  for (const [slot, color] of [['hook', 'red'], ['mid', 'green'], ['cta', 'blue']]) {
    const file = path.join(dir, `${slot}.mp4`);
    run(['-v', 'error', '-f', 'lavfi', '-i', `color=c=${color}:size=1920x1080:rate=30:duration=4`,
      '-f', 'lavfi', '-i', 'sine=frequency=880:duration=4',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-y', file]);
    clips[slot] = file;
  }
  const out = path.join(dir, 'spliced.mp4');
  const result = await presenter.splicePresenterClips({
    ffmpegBin, videoPath: main, clips, width: 1920, height: 1080, outPath: out,
  });
  assert.equal(result.segments.length, 3);
  assert.equal(result.segments[0].slot, 'hook');
  const probe = await ffmpegLib.probeVideo(out);
  assert.ok(Math.abs(probe.duration - 12) < 0.5, `output duration ${probe.duration}`);
  assert.equal(probe.width, 1920);
  assert.equal(probe.height, 1080);

  // A portrait clip must never be spliced into a landscape canvas.
  const portrait = path.join(dir, 'portrait.mp4');
  run(['-v', 'error', '-f', 'lavfi', '-i', 'color=c=white:size=1080x1920:rate=30:duration=4',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', portrait]);
  await assert.rejects(
    presenter.splicePresenterClips({
      ffmpegBin, videoPath: main,
      clips: { hook: portrait, mid: clips.mid, cta: clips.cta },
      width: 1920, height: 1080, outPath: path.join(dir, 'bad.mp4'),
    }),
    /framing mismatch/
  );
});
