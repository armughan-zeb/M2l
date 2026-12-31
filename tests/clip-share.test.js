'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const documentary = require('../adapters/documentary');
// Dec 31 order (HIS numbers exact, supersedes Dec 29 60-70%):
// attempt intro (first 25%) 80%, mid (next 45%) 40%, end (last
// 30%) 20% — blended 44%. Entity beats before support inside a
// zone; soundbites always attempted, excluded from denominator.
function plan(shots, plannedVideo) {
  return Array.from({ length: shots }, (_, i) => ({
    kind: i < plannedVideo ? 'video' : 'image',
    durationSec: 6, query: `GTA VI scene ${i}`, title: `Shot ${i}`,
  }));
}
const videoCount = (shots) => shots.filter((s) => s.kind === 'video').length;
function zoneCounts(shots) {
  const out = {};
  for (const s of shots) {
    out[s.clipZone] = out[s.clipZone] || { video: 0, total: 0 };
    out[s.clipZone].total += 1;
    if (s.kind === 'video' && !s.soundbite) out[s.clipZone].video += 1;
  }
  return out;
}
test('clip zones: exact HIS 80/40/20 math (60/131/240/8)', () => {
  const expected = {
    60: { intro: 12, mid: 11, end: 4, total: 27 },
    131: { intro: 26, mid: 24, end: 8, total: 58 },
    240: { intro: 48, mid: 43, end: 14, total: 105 },
    8: { intro: 2, mid: 2, end: 1, total: 5 },
  };
  for (const [n, want] of Object.entries(expected)) {
    const out = documentary.normalizeShots(plan(Number(n), 0), Number(n) * 180, { title: 'GTA VI test' });
    const zones = zoneCounts(out);
    assert.equal(zones.intro.video, want.intro, `${n} intro`);
    assert.equal(zones.mid.video, want.mid, `${n} mid`);
    assert.equal(zones.end.video, want.end, `${n} end`);
    assert.equal(videoCount(out), want.total, `${n} total`);
  }
});
test('clip zones: blended attempt rate is 44%, intro > mid > end', () => {
  const out = documentary.normalizeShots(plan(200, 20), 200 * 180, { title: 'Wildlife test' });
  const zones = zoneCounts(out);
  assert.ok(Math.abs(videoCount(out) / 200 - 0.44) < 0.02, `share ${videoCount(out) / 200}`);
  assert.ok(zones.intro.video / zones.intro.total > zones.mid.video / zones.mid.total);
  assert.ok(zones.mid.video / zones.mid.total > zones.end.video / zones.end.total);
  assert.equal(out[0].kind, 'video');
});
test('clip zones: surplus video demotes to 80/40/20', () => {
  const out = documentary.normalizeShots(plan(100, 95), 100 * 180, { title: 'GTA VI test' });
  const zones = zoneCounts(out);
  assert.equal(zones.intro.video, 20);
  assert.equal(zones.mid.video, 18);
  assert.equal(zones.end.video, 6);
  assert.equal(videoCount(out), 44);
});
test('clip zones: entity beats promoted before support beats', () => {
  const shots = Array.from({ length: 100 }, (_, i) => ({
    kind: 'image', durationSec: 6, title: `Shot ${i}`,
    query: i >= 20 && i < 25 ? `Rihanna concert scene ${i}` : `city crowd scene ${i}`,
    clipQuery: i >= 20 && i < 25 ? 'Rihanna concert' : 'city crowd',
    stockOk: !(i >= 20 && i < 25),
  }));
  const out = documentary.normalizeShots(shots, 100 * 180, { title: 'Rihanna' });
  for (let i = 20; i < 25; i += 1) assert.equal(out[i].kind, 'video', `entity shot ${i}`);
  assert.equal(zoneCounts(out).intro.video, 20);
});
test('clip zones: demotion never drops anchor while support remains attempted', () => {
  const shots = Array.from({ length: 100 }, (_, i) => ({
    kind: i < 25 ? 'video' : 'image', durationSec: 6, title: `Shot ${i}`,
    query: i < 5 ? `Rihanna concert scene ${i}` : `city crowd scene ${i}`,
    clipQuery: i < 5 ? 'Rihanna concert' : 'city crowd',
    stockOk: i >= 5,
  }));
  const out = documentary.normalizeShots(shots, 100 * 180, { title: 'Rihanna' });
  for (let i = 0; i < 5; i += 1) assert.equal(out[i].kind, 'video', `anchor shot ${i}`);
  assert.equal(zoneCounts(out).intro.video, 20);
});
test('clip zones: soundbites excluded from quota denominator, never demoted', () => {
  const shots = plan(100, 100);
  shots[10] = {
    ...shots[10], soundbite: true, speaker: 'Donald Trump',
    query: 'Donald Trump speech', clipQuery: 'Donald Trump speech',
  };
  const out = documentary.normalizeShots(shots, 100 * 180, { title: 'Trump film' });
  const bite = out.find((s) => s.soundbite);
  assert.ok(bite);
  assert.equal(bite.kind, 'video');
  assert.equal(zoneCounts(out).intro.video, 19);
  assert.equal(out.filter((s) => s.clipZone === 'intro' && s.kind === 'video').length, 20);
});
test('clip share: kill-switch leaves the plan alone', () => {
  process.env.VIDZEO_CLIP_SHARE = 'off';
  try {
    const out = documentary.normalizeShots(plan(100, 10), 100 * 180, { title: 'GTA VI test' });
    assert.equal(videoCount(out), 10);
    assert.ok(out.every((s) => s.clipZone && s.clipRole));
  } finally { delete process.env.VIDZEO_CLIP_SHARE; }
});
