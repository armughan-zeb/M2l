'use strict';
// Soundbite + footage-pool + stock-support tests (Dec 11 2026 order):
// pause narration for a 3-5s speech clip, pool similar-topic YouTube
// URLs per shot, general stock only for supporting visuals.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);

const documentary = require('../adapters/documentary');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'soundbite-'));
const baseShot = (over = {}) => ({
  beat: 'development', kind: 'image', durationSec: 10,
  query: 'donald trump rally crowd', title: 'RALLY', sub: 'The crowd',
  zoomIn: true, center: false, ...over,
});

test('normalizeShots: soundbite frames are inserted on top of voiceover coverage', () => {
  const shots = documentary.normalizeShots([
    baseShot({ query: 'donald trump white house exterior' }),
    baseShot({
      kind: 'video', soundbite: true, speaker: 'Donald Trump', quote: 'the line',
      durationSec: 4, query: 'donald trump speech podium',
      sourceUrl: 'https://www.youtube.com/watch?v=AAA11111111',
      sourceUrls: ['https://www.youtube.com/watch?v=BBB22222222', 'https://www.youtube.com/watch?v=BBB22222222'],
      sourceStartSec: 42,
    }),
    baseShot({ query: 'donald trump supporters flags' }),
    baseShot({ query: 'donald trump closing skyline', center: true }),
  ], 1800, { title: 'Donald Trump Speech' });
  const bite = shots[1];
  assert.equal(bite.soundbite, true);
  assert.equal(bite.dur, 96, '4s at 24fps standard');
  assert.equal(bite.speaker, 'Donald Trump');
  assert.equal(bite.sourceStartSec, 42);
  assert.deepEqual(bite.sourceUrls, ['https://www.youtube.com/watch?v=BBB22222222'], 'pool deduped');
  const regular = shots.filter((s) => !s.soundbite).reduce((a, s) => a + s.dur, 0);
  assert.equal(regular, 1800, 'narration shots still cover the full voiceover');
  assert.equal(shots[shots.length - 1].from + shots[shots.length - 1].dur, 1896, 'timeline extends by the bite');
});

test('normalizeShots: soundbites are capped and never open or close the film', () => {
  const many = [baseShot({ kind: 'video', soundbite: true, query: 'a speech one' })];
  for (let i = 0; i < 6; i += 1) many.push(baseShot({ kind: 'video', soundbite: true, query: `a speech ${i + 2}` }));
  many.push(baseShot({ kind: 'video', soundbite: true, query: 'a speech last' }));
  const shots = documentary.normalizeShots(many, 1800, { title: 'Speech Film' });
  assert.equal(shots.filter((s) => s.soundbite).length, 1, '60s film gets one bite');
  assert.equal(shots[0].soundbite, false);
  assert.equal(shots[shots.length - 1].soundbite, false);
});

test('finalizeSoundbiteTimeline: landed bite pauses narration, failed bite collapses', () => {
  const mk = (over) => ({ index: 0, from: 0, dur: 900, assetType: 'image', assetPath: 'images/a.jpg', ...over });
  const landed = documentary.finalizeSoundbiteTimeline([
    mk({ index: 0 }),
    mk({ index: 1, dur: 96, soundbite: true, speaker: 'Donald Trump', assetType: 'video', assetPath: 'footage/shot-2.mp4', hasAudio: true, source: 'https://example.com/speech' }),
    mk({ index: 2 }),
  ], 1800);
  assert.equal(landed.totalFrames, 1896);
  assert.equal(landed.soundbites.length, 1);
  assert.equal(landed.soundbites[0].voiceAtSec, 37.5);
  assert.equal(landed.soundbites[0].durationSec, 4);
  assert.equal(landed.shots[2].from, 996);

  const failed = documentary.finalizeSoundbiteTimeline([
    mk({ index: 0 }),
    mk({ index: 1, dur: 96, soundbite: true, assetType: 'image', assetPath: 'images/b.jpg', hasAudio: false }),
    mk({ index: 2 }),
  ], 1800);
  assert.equal(failed.totalFrames, 1800, 'no silent gap when the bite misses');
  assert.equal(failed.soundbites.length, 0);
  assert.equal(failed.shots.length, 2);
  assert.equal(failed.shots[0].dur, 900, 'narration shots unchanged');
});

test('buildShotsPlanMessages + schema carry soundbite, pool and stock rules', () => {
  const msgs = documentary.buildShotsPlanMessages({
    title: 'Donald Trump Speech', scriptText: 'He stepped to the podium.',
    voiceDurationSec: 600, targetDurationMinutes: 10, channel: {},
  });
  const sys = msgs[0].content;
  assert.match(sys, /SOUNDBITES/);
  assert.match(sys, /sourceStartSec/);
  assert.match(sys, /FOOTAGE POOL/);
  assert.match(sys, /stockOk/);
  const props = documentary.SHOTS_PLAN_SCHEMA.json_schema.schema.properties.shots.items.properties;
  for (const key of ['soundbite', 'speaker', 'quote', 'sourceStartSec', 'sourceUrls', 'stockOk']) {
    assert.ok(props[key], `schema has ${key}`);
  }
});

test('searchStockStillsPdf: official APIs only when keys exist, keys never in results', async () => {
  const noKeys = await documentary.searchStockStillsPdf('city crowd', { env: {} });
  assert.equal(noKeys.length, 0);
  assert.equal(noKeys.missReason, 'no-keys', 'miss reason recorded (Jan 2 observability)');
  const calls = [];
  const fetchFn = async (url, opts) => {
    calls.push({ url: String(url), auth: opts?.headers?.Authorization || '' });
    if (String(url).includes('pexels')) {
      return { ok: true, json: async () => ({ photos: [{ alt: 'city crowd', src: { large: 'https://images.pexels.com/x.jpg' } }] }) };
    }
    return { ok: true, json: async () => ({ hits: [{ tags: 'city, crowd', largeImageURL: 'https://cdn.pixabay.com/y.jpg' }] }) };
  };
  const out = await documentary.searchStockStillsPdf('city crowd', {
    env: { PEXELS_API_KEY: 'pexels-secret', PIXABAY_API_KEY: 'pixabay-secret' }, fetchFn,
  });
  assert.equal(out.length, 2);
  assert.equal(out[0].url, 'https://images.pexels.com/x.jpg');
  assert.equal(out[1].url, 'https://cdn.pixabay.com/y.jpg');
  assert.ok(!JSON.stringify(out).includes('secret'));
  assert.equal(calls[0].auth, 'pexels-secret');
});

test('trim keepAudio + buildSoundbiteAudioTrack splice speech into the voiceover', async () => {
  const dir = tmp();
  try {
    const projectDir = path.join(dir, 'documentary-project');
    fs.mkdirSync(path.join(projectDir, 'public', 'footage'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, 'public', 'audio'), { recursive: true });
    // Raw speech clip: 12s picture + tone; trim 4s from 5s in, keep audio.
    const raw = path.join(dir, 'raw.mp4');
    await execFileAsync('ffmpeg', ['-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=12:size=1280x720:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', raw], { timeout: 120000 });
    const dest = path.join(projectDir, 'public', 'footage', 'shot-2.mp4');
    assert.equal(await documentary.trimDownloadedClip(raw, dest, 4, 1920, 1080, { startSec: 5, keepAudio: true }), true);
    const { stdout } = await execFileAsync('ffprobe', ['-v', 'error', '-show_entries',
      'stream=codec_type,width,height', '-show_entries', 'format=duration', '-of', 'json', dest]);
    const probe = JSON.parse(stdout);
    assert.ok(probe.streams.some((s) => s.codec_type === 'audio'), 'soundbite trim keeps audio');
    assert.ok(Math.abs(Number(probe.format.duration) - 4) < 0.6);

    const voicePath = path.join(projectDir, 'public', 'audio', 'voiceover.mp3');
    await execFileAsync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi',
      '-i', 'sine=frequency=220:duration=20', '-c:a', 'libmp3lame', voicePath], { timeout: 60000 });
    const mixed = await documentary.buildSoundbiteAudioTrack({
      voicePath, voiceDurationSec: 20, projectDir,
      soundbites: [{ assetPath: 'footage/shot-2.mp4', voiceAtSec: 8, durationSec: 4 }],
    });
    assert.ok(mixed && fs.existsSync(mixed));
    const { stdout: mixOut } = await execFileAsync('ffprobe', ['-v', 'error',
      '-show_entries', 'format=duration', '-of', 'json', mixed]);
    const mixDur = Number(JSON.parse(mixOut).format.duration);
    assert.ok(Math.abs(mixDur - 24) < 0.8, `mixed track = voiceover + bite, got ${mixDur}`);
    assert.equal(await documentary.buildSoundbiteAudioTrack({
      voicePath, voiceDurationSec: 20, projectDir, soundbites: [],
    }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
