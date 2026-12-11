'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const documentary = require('../adapters/documentary');

// Dec 11 order: 40-50% of shots are ATTEMPTED as clips, rest are
// images — a percentage of the shot count, never a fixed 8-11.
function plan(shots, plannedVideo) {
  return Array.from({ length: shots }, (_, i) => ({
    kind: i < plannedVideo ? 'video' : 'image',
    durationSec: 6,
    query: `GTA VI scene ${i}`,
    title: `Shot ${i}`,
  }));
}

function videoCount(shots) {
  return shots.filter((s) => s.kind === 'video').length;
}

test('clip share: planner habit of ~10% video is promoted to ~45% of shots', () => {
  for (const [shots, planned] of [[100, 10], [140, 9], [58, 6], [48, 9], [20, 2]]) {
    const out = documentary.normalizeShots(plan(shots, planned), shots * 180, { title: 'GTA VI test' });
    const share = videoCount(out) / shots;
    assert.ok(share >= 0.40 && share <= 0.50, `${shots} shots -> ${videoCount(out)} video (${share})`);
  }
});

test('clip share: promoted clips spread through the film, not clustered', () => {
  const out = documentary.normalizeShots(plan(100, 0), 100 * 180, { title: 'GTA VI test' });
  const idx = out.map((s, i) => (s.kind === 'video' ? i : -1)).filter((i) => i >= 0);
  assert.ok(idx[0] < 10, `first clip at ${idx[0]}`);
  assert.ok(idx[idx.length - 1] > 90, `last clip at ${idx[idx.length - 1]}`);
  const gaps = idx.slice(1).map((v, k) => v - idx[k]);
  assert.ok(Math.max(...gaps) <= 5, `max gap ${Math.max(...gaps)}`);
});

test('clip share: plan already in band is left alone', () => {
  const out = documentary.normalizeShots(plan(100, 45), 100 * 180, { title: 'GTA VI test' });
  assert.equal(videoCount(out), 45);
});

test('clip share: no ceiling demotion — extra planned clips stay', () => {
  const out = documentary.normalizeShots(plan(100, 60), 100 * 180, { title: 'GTA VI test' });
  assert.equal(videoCount(out), 60);
});

test('clip share: short plans under 10 shots are untouched', () => {
  const out = documentary.normalizeShots(plan(9, 1), 9 * 180, { title: 'GTA VI test' });
  assert.equal(videoCount(out), 1);
});
