'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const documentary = require('../adapters/documentary');
// Dec 29 order: attempt 60-70% clips (target ~65%), ~30% images,
// front-loaded — intro (first 25%) nearly all video, mid mixed,
// end image-heavier. Percentage of shot count, never fixed 8-11.
function plan(shots, plannedVideo) {
  return Array.from({ length: shots }, (_, i) => ({
    kind: i < plannedVideo ? 'video' : 'image',
    durationSec: 6, query: `GTA VI scene ${i}`, title: `Shot ${i}`,
  }));
}
const videoCount = (shots) => shots.filter((s) => s.kind === 'video').length;
function zoneShare(shots, zone) {
  const z = shots.filter((s) => s.clipZone === zone);
  return z.filter((s) => s.kind === 'video').length / Math.max(1, z.length);
}
test('clip share: ~10% planned video promoted to 60-70% of shots', () => {
  for (const [shots, planned] of [[100,10],[140,9],[58,6],[48,9],[20,2],[202,92],[280,126]]) {
    const out = documentary.normalizeShots(plan(shots, planned), shots * 180, { title: 'GTA VI test' });
    const share = videoCount(out) / shots;
    assert.ok(share >= 0.60 && share <= 0.70, `${shots} shots -> ${videoCount(out)} video (${share})`);
  }
});
test('clip positioning: intro nearly all clips, end image-heavier', () => {
  const out = documentary.normalizeShots(plan(200, 20), 200 * 180, { title: 'Wildlife test' });
  assert.ok(zoneShare(out, 'intro') >= 0.85, `intro ${zoneShare(out, 'intro')}`);
  assert.ok(zoneShare(out, 'mid') >= 0.55 && zoneShare(out, 'mid') <= 0.75, `mid ${zoneShare(out, 'mid')}`);
  assert.ok(zoneShare(out, 'end') <= 0.50, `end ${zoneShare(out, 'end')}`);
  assert.ok(zoneShare(out, 'intro') > zoneShare(out, 'mid'));
  assert.ok(zoneShare(out, 'mid') > zoneShare(out, 'end'));
  assert.equal(out[0].kind, 'video');
});
test('clip share: surplus video demotes end-first into the band', () => {
  const out = documentary.normalizeShots(plan(100, 95), 100 * 180, { title: 'GTA VI test' });
  const share = videoCount(out) / 100;
  assert.ok(share >= 0.60 && share <= 0.70, `share ${share}`);
  assert.ok(zoneShare(out, 'end') <= 0.50, `end ${zoneShare(out, 'end')}`);
});
test('clip share: correctly positioned 65% plan is left alone', () => {
  const shots = plan(100, 0);
  shots.forEach((s, i) => { s.kind = (i < 23 || (i >= 25 && i < 54) || (i >= 70 && i < 83)) ? 'video' : 'image'; });
  const out = documentary.normalizeShots(shots, 100 * 180, { title: 'GTA VI test' });
  assert.equal(videoCount(out), 65);
});
test('clip share: short plans under 10 shots are untouched', () => {
  const out = documentary.normalizeShots(plan(9, 1), 9 * 180, { title: 'GTA VI test' });
  assert.equal(videoCount(out), 1);
});
test('clip share: kill-switch leaves the plan alone', () => {
  process.env.VIDZEO_CLIP_SHARE = 'off';
  try {
    const out = documentary.normalizeShots(plan(100, 10), 100 * 180, { title: 'GTA VI test' });
    assert.equal(videoCount(out), 10);
  } finally { delete process.env.VIDZEO_CLIP_SHARE; }
});
