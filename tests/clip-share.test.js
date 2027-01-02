'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const documentary = require('../adapters/documentary');
// Jan 2, 2027 real-footage order (supersedes Dec 31 80/40/20,
// production landed 126/1262 = 10% video): attempt intro 80%,
// mid 70%, end 50% — blended ~67%, target real-clip share
// 60-70%. General/stock_only beats always attempted; promotion
// role-parity; soundbites excluded from denominator.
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
test('clip zones: exact 80/70/50 math (60/131/240/8)', () => {
  const expected = {
    60: { intro: 12, mid: 19, end: 9, total: 40 },
    131: { intro: 26, mid: 41, end: 20, total: 87 },
    240: { intro: 48, mid: 76, end: 36, total: 160 },
    8: { intro: 2, mid: 3, end: 1, total: 6 },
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
test('clip zones: blended attempt rate is ~67%, intro > mid > end', () => {
  const out = documentary.normalizeShots(plan(200, 20), 200 * 180, { title: 'Wildlife test' });
  const zones = zoneCounts(out);
  assert.ok(Math.abs(videoCount(out) / 200 - 0.67) < 0.02, `share ${videoCount(out) / 200}`);
  assert.ok(zones.intro.video / zones.intro.total > zones.mid.video / zones.mid.total);
  assert.ok(zones.mid.video / zones.mid.total > zones.end.video / zones.end.total);
  assert.equal(out[0].kind, 'video');
});
test('clip zones: surplus video demotes to 80/70/50', () => {
  const out = documentary.normalizeShots(plan(100, 95), 100 * 180, { title: 'GTA VI test' });
  const zones = zoneCounts(out);
  assert.equal(zones.intro.video, 20);
  assert.equal(zones.mid.video, 32);
  assert.equal(zones.end.video, 15);
  assert.equal(videoCount(out), 67);
});
test('clip zones: general/support beats always attempted (parity, not last)', () => {
  const shots = Array.from({ length: 100 }, (_, i) => ({
    kind: 'image', durationSec: 6, title: `Shot ${i}`,
    query: i >= 20 && i < 25 ? `Rihanna concert scene ${i}` : `city crowd scene ${i}`,
    clipQuery: i >= 20 && i < 25 ? 'Rihanna concert' : 'city crowd',
    stockOk: !(i >= 20 && i < 25),
  }));
  const out = documentary.normalizeShots(shots, 100 * 180, { title: 'Rihanna' });
  // General beats are clip beats: every support shot attempted.
  for (let i = 0; i < 100; i += 1) {
    if (i >= 20 && i < 25) continue;
    assert.equal(out[i].kind, 'video', `general shot ${i}`);
    assert.ok(['general', 'stock_only'].includes(out[i].clipTag), `tag ${i}`);
  }
});
test('clip zones: demotion is not support-first', () => {
  const shots = Array.from({ length: 100 }, (_, i) => ({
    kind: i < 25 ? 'video' : 'image', durationSec: 6, title: `Shot ${i}`,
    query: i < 5 ? `Rihanna concert scene ${i}` : `city crowd scene ${i}`,
    clipQuery: i < 5 ? 'Rihanna concert' : 'city crowd',
    stockOk: i >= 5,
  }));
  const out = documentary.normalizeShots(shots, 100 * 180, { title: 'Rihanna' });
  for (let i = 0; i < 5; i += 1) assert.equal(out[i].kind, 'video', `anchor shot ${i}`);
  // Support beats demoted by quota are re-promoted as general
  // clip attempts — never stripped first.
  assert.equal(zoneCounts(out).intro.video, 25);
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
