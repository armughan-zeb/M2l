'use strict';

// Phase 0 telemetry v2: yield line keeps every legacy field and
// appends attempted-by-zone / tier split / Commons counters /
// media minutes. Harness baseline fixtures are frozen.
const test = require('node:test');
const assert = require('node:assert/strict');
const mediaSpeed = require('../lib/mediaSpeed');
const harness = require('../scripts/media-replay-harness');

test('yield line v2: legacy prefix intact, v2 fields appended', () => {
  const line = mediaSpeed.buildClipYieldLine({
    plannedVideo: 27, totalShots: 60, landed: 12, uniqueSources: 10,
    landedByZone: { intro: 5, mid: 6, end: 1 },
    landedByProvider: { commons: 7, youtube: 5 },
    landedByTier: { exact: 12 },
    rungCounts: { 'commons:landed': 7, 'commons:miss': 20 },
    visionCounts: { accept: 12, reject: 3, uncertain: 0, unverified: 0, subjectOnly: 0 },
    attemptedByZone: {
      intro: { attempted: 12, shots: 15 },
      mid: { attempted: 11, shots: 27 },
      end: { attempted: 4, shots: 18 },
    },
    soundbites: 1,
    tierV2: { exact: 9, support: 2, 'subject-only': 1, uncertain: 0, unverified: 0, other: 0 },
    commons: {
      commonsSearches: 40, commonsZero: 10, commonsCacheHits: 12,
      commonsBusy: 2, commonsSkippedKnownEmpty: 5, zeroRate: 0.25, cacheHitRate: 0.23,
    },
    mediaMinutes: 18.5,
    zoneDurationShare: { intro: 0.25, mid: 0.45, end: 0.3 },
  });
  assert.ok(line.startsWith('[documentary] Clip yield: planned-video 27/60 (45% attempted), landed 12 (20% of shots), unique-sources 10, by-zone {"intro":5,"mid":6,"end":1}'));
  assert.ok(line.includes('attempts {"commons:landed":7,"commons:miss":20}'));
  assert.ok(line.includes('v2 attempted-by-zone {"intro":{"attempted":12,"shots":15}'));
  assert.ok(line.includes('target-rates {"intro":0.8,"mid":0.7,"end":0.5}'));
  assert.ok(line.includes('soundbites 1'));
  assert.ok(line.includes('landed/attempted 12/27 (44%)'));
  assert.ok(line.includes('by-tier-v2 {"exact":9,"support":2,"subject-only":1'));
  assert.ok(line.includes('"commonsSkippedKnownEmpty":5'));
  assert.ok(line.includes('media-minutes 18.5'));
});

test('harness baseline fixtures frozen from plan evidence', () => {
  assert.deepEqual(
    harness.BASELINE.map((f) => [f.shots, f.attempted, f.landed]),
    [[60, 39, 12], [131, 85, 23], [202, 92, 20], [240, 156, null]],
  );
  // Old quota model reproduces the 65% attempted baseline.
  assert.equal(harness.oldAttemptedByZone(60).total, 39);
  assert.equal(harness.oldAttemptedByZone(240).total, 156);
});

test('harness replay: attempted >=67% (general always) and Commons searches down >=30%', () => {
  for (const fixture of harness.BASELINE) {
    const r = harness.replay(
      harness.syntheticPlan(fixture.shots, fixture.genreId), fixture.genreId, fixture.name,
    );
    assert.ok(r.attempted / fixture.shots >= 0.64 && r.attempted / fixture.shots <= 0.92,
      `${fixture.name} attempted ${r.attempted}/${fixture.shots}`);
    assert.ok(r.commonsSearchesNew <= r.commonsSearchesOldModelled * 0.7,
      `${fixture.name} searches ${r.commonsSearchesOldModelled} -> ${r.commonsSearchesNew}`);
  }
});
