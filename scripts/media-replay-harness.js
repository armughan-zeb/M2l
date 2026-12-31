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
const mediaQueryEngine = require('../lib/mediaQueryEngine');
const clipVision = require('../lib/clipVision');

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

// Phase 2 offline proof (mocked LLM rows — no inference, no
// network): subject-nature query examples for celeb / city /
// historical / wildlife scenes through CODE validation, attempted
// zones unchanged, and the research-validation improvement that
// is measurable offline (smart-query subject tokens rescue an
// on-subject title the mechanical clipQuery gate dropped; junk
// still drops). Landed improvement is NOT claimed here — that
// needs the first real job manifest.
function phase2Proof() {
  const context = {
    title: 'Ben Shapiro, Karachi and the 1965 War',
    genreId: 'celebrity_culture',
    scriptText: 'Ben Shapiro spoke at a university. Donald Trump announced Chinese tariffs. Karachi streets flooded. The 1965 war began. A honey badger hunted.',
  };
  const scenes = [
    { label: 'celeb', shot: { kind: 'video', beat: 'development', query: 'Ben Shapiro speaking at a university event', clipQuery: 'Ben Shapiro speech', clipZone: 'intro' },
      raw: { entity: 'Ben Shapiro', sceneClass: 'person_speech', role: 'anchor', youtubeQuery: 'Ben Shapiro university speech', youtubeQueryAlt: 'Ben Shapiro campus debate footage', commonsQuery: 'Ben Shapiro', stillQuery: 'Ben Shapiro speaking university' } },
    { label: 'celeb-topic', shot: { kind: 'video', beat: 'development', query: 'Donald Trump tariffs on China', clipQuery: 'Donald Trump tariffs', clipZone: 'intro' },
      raw: { entity: 'Donald Trump', sceneClass: 'person_speech', role: 'anchor', youtubeQuery: 'Donald Trump Chinese tariffs', youtubeQueryAlt: 'Donald Trump tariffs announcement', commonsQuery: 'Donald Trump', stillQuery: 'Donald Trump tariffs podium' } },
    { label: 'city', shot: { kind: 'video', beat: 'development', query: 'Karachi city streets traffic', clipQuery: 'Karachi streets', clipZone: 'mid', stockOk: true },
      raw: { entity: 'Karachi', sceneClass: 'city_place', role: 'support', youtubeQuery: 'Karachi streets', youtubeQueryAlt: 'aerial view of Karachi', commonsQuery: 'Karachi', stillQuery: 'Karachi streets traffic' } },
    { label: 'historical', shot: { kind: 'video', beat: 'development', query: '1965 war soldiers archive', clipQuery: '1965 war', clipZone: 'mid' },
      raw: { entity: '', sceneClass: 'historical_event', role: 'evidence', youtubeQuery: '1965 war raw footage', youtubeQueryAlt: '1965 war archive newsreel', commonsQuery: '1965 war', stillQuery: '1965 war soldiers' } },
    { label: 'wildlife', shot: { kind: 'video', beat: 'development', query: 'honey badger hunting savanna', clipQuery: 'honey badger', clipZone: 'intro' },
      raw: { entity: 'honey badger', sceneClass: 'wildlife', role: 'anchor', youtubeQuery: 'honey badger hunting', youtubeQueryAlt: 'honey badger savanna footage', commonsQuery: 'honey badger', stillQuery: 'honey badger savanna' } },
  ];
  const examples = scenes.map(({ label, shot, raw }) => {
    const fallback = mediaQueryEngine.fallbackRow(shot, context);
    const { row, rejected } = mediaQueryEngine.validateSmartRow(raw, shot, context);
    return { label, fallbackYt: fallback.youtubeQuery, smartYt: row.youtubeQuery, smartAlt: row.youtubeQueryAlt, commons: row.commonsQuery, still: row.stillQuery, role: row.role, sceneClass: row.sceneClass, rejected };
  });
  // Research validation, offline: old gate subject tokens came
  // from clipQuery only; new gate adds supplied smart-query tokens.
  const titles = ['Perfume Bottles Display Counter', 'Perfume Haul Unboxing', 'Bottles on a table'];
  const gate = (subjectText) => titles.filter((t) => {
    if (documentary.clipTitleHasNegativeSignal(t, subjectText)) return false;
    const hits = [...new Set(subjectText.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean))]
      .filter((w) => t.toLowerCase().includes(w));
    return hits.length >= 2;
  });
  const oldSupplied = gate('fragrance shelf');
  const newSupplied = gate('fragrance shelf perfume bottles display perfume bottles shelf');
  return { examples, researchValidation: { titles, oldSupplied, newSupplied } };
}

// Phase 3 offline replay (plan §4 proof gate, modelled): recorded-
// shape vision answers replayed through the OLD binary parsing
// (supportTier=false) vs the NEW role-aware tiers. Support-honest
// rejects must become support accepts; true wrong-entity rejects
// must stay rejects; zoo stays subject-only. No inference, no
// network — first real job manifest remains the production proof.
function phase3Proof() {
  const cases = [
    { label: 'support aerial city (entity absent, model rejects for absence)',
      data: { verdict: 'reject', subjectVisible: false, wrongEntity: false, sceneMatches: true, badContent: false, confidence: 0.9, reason: 'aerial city skyline, no named person', relevanceTier: 'support', entityVisible: false, sceneClassVisible: true, impersonationRisk: false },
      ctx: { role: 'support', sceneClass: 'city_place', entity: 'Karachi' } },
    { label: 'support savanna atmosphere (legacy shape)',
      data: { verdict: 'accept', subjectVisible: false, wrongEntity: false, sceneMatches: true, badContent: false, confidence: 0.9, reason: 'open savanna grassland' },
      ctx: { role: 'support', sceneClass: 'nature_landscape' } },
    { label: 'anchor city-only (singer absent)',
      data: { verdict: 'uncertain', subjectVisible: false, wrongEntity: false, sceneMatches: true, badContent: false, confidence: 0.6, reason: 'city streets, singer not visible', entityVisible: false, sceneClassVisible: true },
      ctx: { role: 'anchor', sceneClass: 'person_performance', entity: 'Rihanna' } },
    { label: 'impersonating dominant entity on support beat',
      data: { verdict: 'accept', subjectVisible: true, wrongEntity: true, sceneMatches: true, badContent: false, confidence: 0.9, reason: 'different named singer dominates', impersonationRisk: true, entityVisible: false, sceneClassVisible: true },
      ctx: { role: 'support', sceneClass: 'city_place', entity: 'Rihanna' } },
    { label: 'zoo polar bear for Arctic hunt',
      data: { verdict: 'accept', subjectVisible: true, wrongEntity: false, sceneMatches: false, settingMatches: false, actionMatches: false, badContent: false, confidence: 0.9, reason: 'polar bear in zoo enclosure on dirt', entityVisible: true, sceneClassVisible: false },
      ctx: { role: 'anchor', sceneClass: 'wildlife', entity: 'polar bear' } },
    { label: 'evidence generic aerial (place unverified)',
      data: { verdict: 'accept', subjectVisible: false, wrongEntity: false, sceneMatches: true, badContent: false, confidence: 0.8, reason: 'generic aerial city, not verifiably Karachi', entityVisible: false, sceneClassVisible: true },
      ctx: { role: 'evidence', sceneClass: 'city_place', entity: 'Karachi' } },
    { label: 'wrong entity elephant for honey badger',
      data: { verdict: 'reject', subjectVisible: false, wrongEntity: true, sceneMatches: true, badContent: false, confidence: 0.95, reason: 'savanna elephant, no honey badger' },
      ctx: { role: 'anchor', sceneClass: 'wildlife', entity: 'honey badger' } },
  ];
  return cases.map(({ label, data, ctx }) => {
    const oldV = clipVision.parseVisionVerdict(data, { ...ctx, supportTier: false });
    const newV = clipVision.parseVisionVerdict(data, ctx);
    return {
      label,
      old: `${oldV.decision}/${oldV.relevanceTier}`,
      new: `${newV.decision}/${newV.relevanceTier}`,
    };
  });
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
  const proof = phase2Proof();
  console.log('Phase 2 smart queries (mocked LLM rows through code validation, offline):');
  for (const ex of proof.examples) {
    console.log(`  ${ex.label}: fallback yt "${ex.fallbackYt}" -> smart yt "${ex.smartYt}" alt "${ex.smartAlt}" commons "${ex.commons}" still "${ex.still}" role=${ex.role} class=${ex.sceneClass} rejected=${JSON.stringify(ex.rejected)}`);
  }
  console.log('Phase 3 vision tiers replay (old binary -> role-aware, offline):');
  for (const c of phase3Proof()) {
    console.log(`  ${c.label}: ${c.old} -> ${c.new}`);
  }
  console.log(`  research validation offline: old clipQuery gate supplied ${JSON.stringify(proof.researchValidation.oldSupplied)} -> smart-query gate supplied ${JSON.stringify(proof.researchValidation.newSupplied)} (haul junk still dropped; landed improvement unproven until first real manifest)`);
}

if (require.main === module) main();
module.exports = { BASELINE, syntheticPlan, oldAttemptedByZone, replay, phase2Proof, phase3Proof };
