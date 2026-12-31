'use strict';

// Media replay harness (Phase 0, Dec 31 2026 plan §6): offline,
// no network, no inference. Replays shot plans through the OLD
// (65% blended, 5-search Commons ladder incl. intitle) and NEW
// (HIS 80/40/20, ladder 5->3, balance lanes, still cleanup) logic
// and prints attempted-by-zone, modelled Commons searches, and
// query examples before/after. Baseline fixtures are the frozen
// numbers from the plan §0 evidence table (daemon.log clip-yield
// lines); a saved shots-plan.json can be replayed with
//   node scripts/media-replay-harness.js --plan <shots-plan.json> --genre celebrity_culture
// A harness pass is NOT production proof — the first real job
// manifest after each phase is.

const fs = require('node:fs');
const documentary = require('../adapters/documentary');
const mediaSpeed = require('../lib/mediaSpeed');

// Frozen baseline (plan §0, HEAD 3a52694).
const BASELINE = [
  { name: 'CZ078 Royal Warrants', shots: 60, attempted: 39, landed: 12, genreId: 'history_royal' },
  { name: 'Disney teen idol', shots: 131, attempted: 85, landed: 23, genreId: 'celebrity_culture' },
  { name: 'SW007 Honey Badger', shots: 202, attempted: 92, landed: 20, genreId: 'wildlife_nature' },
  { name: 'Rihanna (240, in production at plan time)', shots: 240, attempted: 156, landed: null, genreId: 'celebrity_culture' },
];

// Deterministic synthetic plan with an entity/support mix like a
// real planner output (entity beats + stockOk support beats).
function syntheticPlan(n, genreId) {
  const entity = genreId === 'wildlife_nature' ? 'honey badger'
    : genreId === 'history_royal' ? 'Prince Edward' : 'Rihanna';
  return Array.from({ length: n }, (_, i) => {
    const support = i % 3 === 2;
    return {
      kind: 'image',
      durationSec: 6,
      beat: i === 0 ? 'hook' : 'development',
      query: support
        ? `Fallout ${entity} premium shelf display scene ${i + 1} documentary`
        : `${entity} concert stage scene ${i + 1} documentary`,
      clipQuery: support ? 'premium shelf' : `${entity} concert`,
      stockOk: support,
      title: `Shot ${i + 1}`,
    };
  });
}

function oldAttemptedByZone(n) {
  // Pre-Phase-1 quotas: intro ceil(92%), mid round(65%), end takes
  // the remainder of the 65% blended target.
  const introEnd = Math.round(n * 0.25);
  const midEnd = Math.round(n * 0.70);
  const intro = Math.ceil(introEnd * 0.92);
  const mid = Math.round((midEnd - introEnd) * 0.65);
  const total = Math.max(Math.ceil(n * 0.60), Math.min(Math.floor(n * 0.70), Math.round(n * 0.65)));
  const end = Math.max(0, Math.min(n - midEnd, total - intro - mid));
  return { intro, mid, end, total: intro + mid + end };
}

function replay(shots, genreId, title) {
  const normalized = documentary.normalizeShots(shots, shots.length * 180, { title });
  const attemptedByZone = {};
  let commonsSearchesNew = 0;
  let commonsSearchesOld = 0;
  for (const shot of normalized) {
    if (shot.kind !== 'video' || shot.soundbite) continue;
    attemptedByZone[shot.clipZone] = (attemptedByZone[shot.clipZone] || 0) + 1;
    const lane = mediaSpeed.mediaLaneFor({ genreId, shot, zone: shot.clipZone });
    commonsSearchesNew += mediaSpeed.buildCommonsLadder({
      clipQuery: shot.clipQuery, query: shot.query,
      allowGeneric: Boolean(shot.stockOk),
      maxSearches: lane.commonsMaxSearches, ladderV2: true,
      sceneClassTokens: new Set(['savanna', 'wildlife', 'city', 'ocean', 'forest']),
    }).length;
    commonsSearchesOld += mediaSpeed.buildCommonsLadder({
      clipQuery: shot.clipQuery, query: shot.query,
      allowGeneric: Boolean(shot.stockOk),
      maxSearches: 5, ladderV2: false,
      sceneClassTokens: new Set(['savanna', 'wildlife', 'city', 'ocean', 'forest']),
    }).length;
  }
  // Old model: every old-attempted shot paid the old ladder too.
  const old = oldAttemptedByZone(shots.length);
  const perShotOld = normalized.filter((s) => s.kind === 'video').length
    ? commonsSearchesOld / Math.max(1, normalized.filter((s) => s.kind === 'video').length)
    : 0;
  return {
    attemptedByZone,
    attempted: Object.values(attemptedByZone).reduce((a, b) => a + b, 0),
    oldAttempted: old,
    commonsSearchesNew,
    commonsSearchesOldModelled: Math.round(perShotOld * old.total),
    normalized,
  };
}

function main() {
  const args = process.argv.slice(2);
  const planIdx = args.indexOf('--plan');
  const genreIdx = args.indexOf('--genre');
  const genreId = genreIdx >= 0 ? args[genreIdx + 1] : 'general';
  console.log('Media replay harness — baseline (plan §0, HEAD 3a52694) vs Phase 0+1');
  if (planIdx >= 0) {
    const plan = JSON.parse(fs.readFileSync(args[planIdx + 1], 'utf8'));
    const shots = Array.isArray(plan.shots) ? plan.shots : plan;
    const r = replay(shots, genreId, 'Replay');
    console.log(JSON.stringify({
      shots: shots.length, genreId,
      attemptedOld: r.oldAttempted, attemptedNew: r.attemptedByZone,
      commonsSearchesOldModelled: r.commonsSearchesOldModelled,
      commonsSearchesNew: r.commonsSearchesNew,
    }, null, 2));
    return;
  }
  for (const fixture of BASELINE) {
    const r = replay(syntheticPlan(fixture.shots, fixture.genreId), fixture.genreId, fixture.name);
    const searchCut = r.commonsSearchesOldModelled
      ? Math.round((1 - r.commonsSearchesNew / r.commonsSearchesOldModelled) * 100) : 0;
    console.log(
      `${fixture.name}: shots ${fixture.shots} genre ${fixture.genreId}`
      + ` | attempted baseline ${fixture.attempted} -> new ${r.attempted} ${JSON.stringify(r.attemptedByZone)}`
      + ` | landed baseline ${fixture.landed ?? 'n/a'}`
      + ` | Commons searches modelled old ${r.commonsSearchesOldModelled} -> new ${r.commonsSearchesNew} (-${searchCut}%)`,
    );
  }
  // Query examples before/after.
  const examples = [
    ['premium shelf', 'Fallout Rihanna premium shelf display scene 110 documentary'],
    ['Rihanna concert', 'Fallout Rihanna concert stage scene 12 documentary'],
    ['honey badger', 'honey badger savanna grassland scene 4 documentary'],
    ['royal procession', 'royal procession crowd scene 9 documentary'],
  ];
  for (const [clipQuery, query] of examples) {
    const oldLadder = mediaSpeed.buildCommonsLadder({
      clipQuery, query, allowGeneric: true, maxSearches: 5, ladderV2: false,
      sceneClassTokens: new Set(['savanna', 'wildlife']),
    });
    const newLadder = mediaSpeed.buildCommonsLadder({
      clipQuery, query, allowGeneric: true, maxSearches: 3, ladderV2: true,
      sceneClassTokens: new Set(['savanna', 'wildlife']),
    });
    console.log(`clipQuery "${clipQuery}": Commons ladder old ${JSON.stringify(oldLadder)} -> new ${JSON.stringify(newLadder)}`);
    console.log(`  still anchor "${query}" -> "${mediaSpeed.cleanStillQuery(query, { role: 'anchor', entityTokens: ['Rihanna'] })}"`);
    console.log(`  still support "${query}" -> "${mediaSpeed.cleanStillQuery(query, { role: 'support', stockOk: true, entityTokens: ['Rihanna'] })}"`);
  }
}

if (require.main === module) main();
module.exports = { BASELINE, syntheticPlan, oldAttemptedByZone, replay };
