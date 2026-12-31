'use strict';

// Media speed Phase 0+1 (Dec 31, 2026 plan
// ~/workspace/media-speed-plan-20261231.md): pure, deterministic
// helpers for HIS attempt zones (intro 80% / mid 40% / end 20%),
// entity-before-support role ordering, the Commons ladder 5->3
// with head-noun validation, still-query cleanup, Commons/YouTube
// balance lanes, and yield-line v2 telemetry. No LLM here — the
// smart query engine is Phase 2 and is deliberately NOT built.
// Every helper is pure and unit-tested; adapters/documentary.js
// wires them into the ladder. Kill-switches live at the call sites
// (VIDZEO_CLIP_SHARE=off, MUSE_DOCUMENTARY_COMMONS_LADDER_V2=0,
// MUSE_DOCUMENTARY_BALANCE_LANES=0,
// MUSE_DOCUMENTARY_STILL_QUERY_CLEAN=0,
// MUSE_DOCUMENTARY_ZONE_DEADLINES=0).

const CLIP_ZONE_RATES = { intro: 0.80, mid: 0.40, end: 0.20 };
const CLIP_ZONE_BOUNDS = { introEnd: 0.25, midEnd: 0.70 };
// Zone budgets from MEASURED serial costs (elephant harness,
// Dec 31): Commons search 10-12s, YouTube extraction ~35s,
// vision 16-25s. The old 120/75/45s could not serially complete
// Commons probe + YouTube + vision in mid/end — the deadline
// fired mid-extraction and the candidate was lost unverified.
// Model (seconds, worst honest path per zone):
//   Commons miss (1-2 searches)      12-24
//   YouTube extraction               35
//   section download (range, ~26s)   15   (was full-file: unbounded)
//   ffprobe + candidate trim + gate   8
//   vision                           25
//   finalize trim                     8
//   = 103 (end, 1 search) .. 115 (intro/mid, 2 searches)
// Intro additionally absorbs ONE vision-rejected candidate
// (download+trim+vision ~50s) before the YouTube path: 180s.
// Mid keeps slack over the 115s path for slow extraction: 150s.
// End is one cheap complete path, no reject absorption: 110s.
// Total media stays bounded: attempted shots (80/40/20 of zones)
// each capped by their zone budget over 3 lanes, clip-retry pass
// separately capped (clipRetryTotalBudgetMs), pass 2 only for
// unresolved shots. mediaBudgetModel() below logs the bound.
const ZONE_COST_MODEL_SEC = {
  commonsSearch: 12, ytExtraction: 35, ytSectionDownload: 15,
  probeTrimGate: 8, vision: 25, finalize: 8, rejectedCandidate: 50,
};
const ZONE_SHOT_BUDGET_MS = { intro: 180000, mid: 150000, end: 110000 };
const ZONE_CANDIDATE_CAPS = { intro: 4, mid: 3, end: 2 };

// Worst-case clip-ladder wall bound for a plan: every attempted
// shot burns its full zone budget, spread over `lanes` lanes.
// Attempted counts use HIS zone rates on zone shot counts
// (soundbites excluded by caller approximation). This is a
// ceiling for logging, not a prediction — landed shots exit the
// ladder as soon as a candidate verifies.
function mediaBudgetModel({ totalShots = 0, lanes = 3, budgetsMs = ZONE_SHOT_BUDGET_MS } = {}) {
  const ranges = clipZoneRanges(totalShots);
  let attempted = 0;
  let serialMs = 0;
  const byZone = {};
  for (const range of ranges) {
    const count = Math.max(0, range.to - range.from);
    const target = clipZoneTarget(range.name, count, totalShots);
    byZone[range.name] = { shots: count, attempted: target, budgetMs: budgetsMs[range.name] || 0 };
    attempted += target;
    serialMs += target * (budgetsMs[range.name] || 0);
  }
  const laneCount = Math.max(1, Math.min(3, Number(lanes) || 1));
  return {
    attempted, serialMs, lanes: laneCount,
    worstWallMs: Math.ceil(serialMs / laneCount), byZone,
  };
}

function clipZoneRates(env = process.env) {
  const raw = String(env?.VIDZEO_CLIP_ZONE_RATES || '').trim();
  if (raw) {
    const parts = raw.split(',').map((p) => Number(p.trim()));
    if (parts.length === 3 && parts.every((p) => Number.isFinite(p) && p >= 0 && p <= 100)) {
      // Emergency rollback lever only; defaults are HIS numbers.
      return { intro: parts[0] / 100, mid: parts[1] / 100, end: parts[2] / 100 };
    }
  }
  return { ...CLIP_ZONE_RATES };
}

function clipZoneOf(index, total) {
  const n = Math.max(1, Number(total) || 1);
  if (index < Math.round(n * CLIP_ZONE_BOUNDS.introEnd)) return 'intro';
  if (index < Math.round(n * CLIP_ZONE_BOUNDS.midEnd)) return 'mid';
  return 'end';
}

function clipZoneRanges(total) {
  const n = Math.max(0, Number(total) || 0);
  const introEnd = Math.round(n * CLIP_ZONE_BOUNDS.introEnd);
  const midEnd = Math.round(n * CLIP_ZONE_BOUNDS.midEnd);
  return [
    { name: 'intro', from: 0, to: introEnd },
    { name: 'mid', from: introEnd, to: midEnd },
    { name: 'end', from: midEnd, to: n },
  ];
}

// Attempt target for one zone. `count` is the zone's NON-soundbite
// shot count (soundbites are always attempted and excluded from
// the quota denominator). Rounding matches the plan's worked
// table (60 -> 12/11/4, 131 -> 26/24/8, 240 -> 48/43/14, blended
// 44%); small plans (<10 shots, e.g. an 8-shot short) ceil so the
// short stays clip-led (8 -> 2/2/1).
function clipZoneTarget(zone, count, total, rates = CLIP_ZONE_RATES) {
  const c = Math.max(0, Number(count) || 0);
  if (!c) return 0;
  const rate = rates[zone] ?? 0;
  const raw = c * rate;
  const target = (Number(total) || 0) < 10 ? Math.ceil(raw) : Math.round(raw);
  return Math.max(0, Math.min(c, target));
}

// Deterministic role derivation until the Phase 2 engine supplies
// role hints. anchor = named entity/person/event beat (proper noun
// in clipQuery/query, a speaker, or a planner role hint);
// evidence = specific non-generic beat; support = stockOk generic
// beat a scene class can honestly serve.
const ROLE_BONUS = { anchor: 4, evidence: 3, support: 1 };
function deriveShotRole(shot = {}) {
  if (shot.soundbite) return 'anchor';
  const hint = String(shot.role || shot.clipRole || '').trim().toLowerCase();
  if (['anchor', 'evidence', 'support'].includes(hint)) return hint;
  if (shot.stockOk) return 'support';
  if (String(shot.speaker || '').trim()) return 'anchor';
  const text = `${shot.clipQuery || ''} ${shot.query || ''}`;
  // Proper noun: capitalized word that is not sentence-initial in
  // the clipQuery, or any capitalized word inside clipQuery.
  const clipWords = String(shot.clipQuery || '').split(/\s+/).filter(Boolean);
  if (clipWords.some((w) => /^[A-Z][a-z]/.test(w) || /^[A-Z]{2,}$/.test(w))) return 'anchor';
  if (/\s[A-Z][a-z]{2,}/.test(text)) return 'anchor';
  return 'evidence';
}

// Head-noun stoplist: adjective/generic first words that made the
// old 1-word Commons rung return 15-20 irrelevant videos
// (daemon.log evidence: red, fan, stage, premium, royal, jam,
// document, business...). A 1-word rung is only sent when the word
// is a validated entity/proper noun or scene-class token.
const HEAD_NOUN_STOPLIST = new Set([
  'premium', 'empty', 'red', 'fan', 'royal', 'stage', 'document',
  'business', 'jam', 'luxury', 'modern', 'beautiful', 'amazing',
  'best', 'top', 'new', 'old', 'big', 'small', 'great', 'famous',
  'popular', 'special', 'perfect', 'ultimate', 'incredible',
  'stunning', 'gorgeous', 'elegant', 'exclusive', 'iconic',
  'legendary', 'mysterious', 'secret', 'hidden', 'dark', 'bright',
  'golden', 'silver', 'white', 'black', 'blue', 'green', 'pink',
  'hot', 'cold', 'fast', 'slow', 'busy', 'quiet', 'loud', 'happy',
  'sad', 'angry', 'young', 'first', 'last', 'next', 'other',
  'general', 'generic', 'various', 'different', 'many', 'much',
  'thing', 'things', 'stuff', 'people', 'person', 'man', 'woman',
  'day', 'night', 'time', 'year', 'years', 'way', 'ways', 'part',
  'scene', 'shot', 'video', 'photo', 'image', 'picture', 'view',
  'close', 'wide', 'detail', 'study', 'documentary', 'footage',
  'archive', 'archival', 'historical', 'vintage', 'aerial',
  'interior', 'exterior', 'portrait', 'background', 'foreground',
]);

function isValidHeadNoun(word, { sceneClassTokens = null } = {}) {
  const w = String(word || '').trim();
  if (!w || w.length < 3) return false;
  if (/^[A-Z]/.test(w)) return true; // proper noun / entity
  const lower = w.toLowerCase();
  if (HEAD_NOUN_STOPLIST.has(lower)) return false;
  if (sceneClassTokens && sceneClassTokens.has(lower)) return true;
  // Verb/adjective forms are not head nouns (sprinting, tripping,
  // rebranding were sent to Commons by the distinctive rung).
  if (/(ing|edly)$/.test(lower) && lower.length > 5) return false;
  return true;
}

// Drop leading stoplist words: "premium shelf" -> ["shelf"],
// "empty studio" -> ["studio"], "royal procession" ->
// ["procession"]. Proper nouns are never dropped.
function cleanClipWords(words) {
  const list = (Array.isArray(words) ? words : []).filter(Boolean);
  let i = 0;
  while (i < list.length - 1 && !isValidHeadNoun(list[i])) i += 1;
  return list.slice(i);
}

// Commons ladder v2: at most 3 searches —
//   1. entity/class 2-word (head-noun cleaned)
//   2. validated head noun / entity 1-word
//   3. class-generic 2-word (support/stockOk) or entity+class
//      (exact beats) or synonym variant
// The intitle rung (77% zero in 503 logged searches) and the
// distinctive-longest rung (verb magnet) are deleted. With
// ladderV2=false the legacy 5-search ladder is rebuilt for the
// kill-switch. `maxSearches` is the balance-lane budget (entity
// person probe = 1, city/support = 2, Commons-rich = 3, end = 1).
function words2(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean).slice(0, 2).join(' ');
}
function buildCommonsLadder({
  clipQuery = '', query = '', allowGeneric = false,
  maxSearches = 3, ladderV2 = true,
  sceneClassTokens = new Set(), synonyms = {}, dropWords = new Set(),
  seedQuery = '',
} = {}) {
  const ladder = [];
  const push = (q) => {
    const v = String(q || '').trim().replace(/\s+/g, ' ');
    if (v && !ladder.some((x) => x.toLowerCase() === v.toLowerCase())) ladder.push(v);
  };
  const words = String(clipQuery || '').split(/\s+/).filter(Boolean);
  if (!words.length) return ladder;
  const entityWords = (sceneClassTokens.has(words[0]?.toLowerCase()) && words.length >= 3)
    ? words.slice(1) : words;

  if (!ladderV2) {
    // Legacy ladder (kill-switch rollback), capped at 5 searches.
    if (entityWords.length >= 2) push(entityWords.slice(0, 2).join(' '));
    if (entityWords.length) push(entityWords[0]);
    const distinctive = words.filter((w) => w.length >= 5 && !dropWords.has(w.toLowerCase()))
      .sort((a, b) => b.length - a.length)[0];
    push(distinctive);
    const distinctiveSyn = distinctive && (synonyms[distinctive.toLowerCase()] || [])[0];
    if (distinctiveSyn) push(distinctiveSyn);
    if (entityWords.length >= 2) push(entityWords.slice(0, 2).map((w) => `intitle:${w}`).join(' '));
    const classWords = [...new Set(`${clipQuery} ${query}`.toLowerCase().split(/[^a-z0-9]+/)
      .filter((w) => sceneClassTokens.has(w)))].slice(0, 2);
    for (const w of classWords) push(w);
    if (entityWords.length && classWords.length) push(`${entityWords[0]} ${classWords[0]}`);
    if (allowGeneric && classWords.length >= 2) push(classWords.slice(0, 2).join(' '));
    return ladder.slice(0, Math.max(1, Math.min(5, maxSearches || 5)));
  }

  // Phase 2 smart-query seed: the engine's validated 1-2 word
  // commonsQuery is searched FIRST; the Phase 1 ladder follows as
  // the remaining angles inside the same lane budget.
  if (seedQuery) push(words2(seedQuery));
  const cleaned = cleanClipWords(entityWords);
  const classWords = [...new Set(`${clipQuery} ${query}`.toLowerCase().split(/[^a-z0-9]+/)
    .filter((w) => sceneClassTokens.has(w)))].slice(0, 2);
  // 1. Two-word entity/class phrase (or the single cleaned word).
  if (cleaned.length >= 2) push(cleaned.slice(0, 2).join(' '));
  else if (cleaned.length === 1) push(cleaned[0]);
  // 2. Validated head noun / entity word alone. A stoplist head
  // was already dropped ("premium shelf" probes "shelf", never
  // "premium"). Proper noun wins (entity name); otherwise the
  // most distinctive valid noun — English noun-phrase head is
  // last ("Florida Everglades" -> "Everglades", "honey badger"
  // -> "badger", "steam locomotive" -> "locomotive"). This
  // replaces the deleted distinctive-longest rung with a
  // head-noun-validated version (no verb magnets).
  const validWords = cleaned.filter((w) => isValidHeadNoun(w, { sceneClassTokens }));
  const properWords = validWords.filter((w) => /^[A-Z]/.test(w));
  // Last proper noun is the head ("Florida Everglades" ->
  // "Everglades", "Donald Trump" -> "Trump", "Rihanna concert"
  // -> "Rihanna").
  const head = properWords[properWords.length - 1]
    || [...validWords].sort((a, b) => b.length - a.length)[0];
  if (head) push(head);
  // 3. Third angle.
  if (allowGeneric && classWords.length >= 2) {
    push(classWords.slice(0, 2).join(' '));
  } else if (head && classWords.length && classWords[0] !== head.toLowerCase()) {
    push(`${head} ${classWords[0]}`);
  } else if (head) {
    const syn = (synonyms[head.toLowerCase()] || [])[0];
    if (syn) push(syn);
    else if (classWords.length) push(classWords[0]);
  }
  return ladder.slice(0, Math.max(1, Math.min(3, maxSearches || 3)));
}

// Still-query cleanup (deterministic): strip shot numbers
// ("scene 110"), "documentary", duplicate words, and wrong niche
// anchors; entity anchor only on anchor/evidence beats, support
// stills are scene-only. `keepTokens` = legit entity/title tokens;
// `anchorLabel` = niche anchor that must survive for the
// relatedness gate (e.g. "GTA VI").
//   anchor:  "Fallout Rihanna makeup artist brushes scene 110
//             documentary" -> "Rihanna makeup artist brushes"
//   support: same -> "makeup artist brushes"
function cleanStillQuery(query, {
  role = '', stockOk = false, keepTokens = [], entityTokens = [], anchorLabel = '',
  stripLeadingWords = [],
} = {}) {
  const tokenSet = (list) => new Set((Array.isArray(list) ? list : [])
    .flatMap((t) => String(t || '').toLowerCase().split(/[^a-z0-9]+/)).filter(Boolean));
  const entity = tokenSet(entityTokens);
  const keep = new Set([...tokenSet(keepTokens), ...entity]);
  const anchorWords = String(anchorLabel || '').trim().split(/\s+/).filter(Boolean);
  const anchorLower = new Set(anchorWords.map((w) => w.toLowerCase()));
  let words = String(query || '').trim().split(/\s+/).filter(Boolean);
  // Strip "scene 110" / "shot 12" and bare trailing numbers.
  words = words.filter((w, i, arr) => {
    const lower = w.toLowerCase();
    if (/^(scene|shot)$/.test(lower) && /^\d+$/.test(arr[i + 1] || '')) return false;
    if (/^\d+$/.test(w) && /^(scene|shot)$/i.test(arr[i - 1] || '')) return false;
    if (lower === 'documentary') return false;
    return true;
  });
  const isSupport = role === 'support' || stockOk;
  // Explicit wrong-anchor words (e.g. a franchise name that is not
  // this job's niche, planner-anchored into every query) strip
  // even when they appear in title/clipQuery keep tokens.
  const stripLeading = new Set((Array.isArray(stripLeadingWords) ? stripLeadingWords : [])
    .map((w) => String(w || '').toLowerCase()).filter(Boolean));
  while (words.length > 1 && stripLeading.has(words[0].toLowerCase())
    && !anchorLower.has(words[0].toLowerCase())) {
    words = words.slice(1);
  }
  // Wrong-anchor strip: leading capitalized words that are neither
  // a keep token nor the niche anchor, when a keep token follows
  // ("Fallout Rihanna ..." — Fallout is not this job's entity).
  if (keep.size) {
    while (words.length > 1) {
      const first = words[0];
      const lower = first.toLowerCase();
      if (keep.has(lower) || anchorLower.has(lower)) break;
      if (!/^[A-Z]/.test(first)) break;
      const restHasKeep = words.slice(1).some((w) => keep.has(w.toLowerCase()));
      if (!restHasKeep) break;
      words = words.slice(1);
    }
  }
  // Support beats: drop the entity anchor at the head so the still
  // search is scene-only (anchor-every-query poisons supporting
  // stills). The niche anchor label is exempt (gate requirement).
  // Only ENTITY tokens (title/speaker) are stripped here — scene
  // words from clipQuery must survive ("city crowd" stays).
  if (isSupport && entity.size) {
    while (words.length > 2) {
      const lower = words[0].toLowerCase();
      if (anchorLower.has(lower)) break;
      if (!entity.has(lower)) break;
      words = words.slice(1);
    }
  }
  // Dedupe (order-preserving, case-insensitive).
  const seen = new Set();
  words = words.filter((w) => {
    const lower = w.toLowerCase();
    if (seen.has(lower)) return false;
    seen.add(lower);
    return true;
  });
  const cleaned = words.join(' ').trim();
  return cleaned || String(query || '').trim();
}

// Commons/YouTube balance lanes (plan §2), decided per shot from
// genre + role + zone. Scene nature wins over genre default where
// deterministic signals exist (stockOk support, event/class
// tokens). Returns the Commons search budget and ordering flags
// the ladder consumes; YouTube always follows the Commons probe
// except lane F (product/brand: YouTube researched first, then a
// single Commons probe).
const EVENT_CLASS_TOKENS = new Set([
  'war', 'battle', 'ceremony', 'coronation', 'palace', 'castle',
  'disaster', 'explosion', 'newsreel', 'archive', 'historic',
  'historical', 'siege', 'invasion', 'earthquake', 'fire',
  'procession', 'parade', 'funeral', 'wedding', 'summit',
]);
function mediaLaneFor({ genreId = '', shot = {}, zone = '' } = {}) {
  const role = deriveShotRole(shot);
  const clipWords = String(shot.clipQuery || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const hasEventToken = clipWords.some((w) => EVENT_CLASS_TOKENS.has(w));
  let lane;
  if (shot.soundbite) {
    lane = { id: 'soundbite', commonsMaxSearches: 3, ytFirst: false, genericAllowed: false };
  } else if (role === 'support') {
    // City/place/generic support: Commons generic early (the exact
    // rung already accepts generic for stockOk, ranked exact-first).
    lane = { id: 'support', commonsMaxSearches: 2, ytFirst: false, genericAllowed: true };
  } else if (genreId === 'celebrity_culture'
    || (genreId === 'history_royal' && !hasEventToken)
    || (genreId === 'sport_motor' && role === 'anchor')) {
    // Lane A entity person: Commons holds little exact footage
    // for celebrity/royal people — 1 probe, then YouTube.
    lane = { id: 'entity-person', commonsMaxSearches: 1, ytFirst: false, genericAllowed: false };
  } else if (genreId === 'tech') {
    // Lane F product/brand: YouTube researched first, 1 probe after.
    lane = { id: 'product', commonsMaxSearches: 1, ytFirst: true, genericAllowed: false };
  } else if (genreId === 'crime_mystery') {
    lane = { id: 'crime', commonsMaxSearches: 2, ytFirst: false, genericAllowed: false };
  } else if (['wildlife_nature', 'engineering_transport', 'space_science',
    'discovery_lost', 'history_royal', 'photo_archival'].includes(genreId)
    || hasEventToken) {
    // Lanes B/C: Commons archive/nature/engineering genuinely earns.
    lane = { id: 'commons-first', commonsMaxSearches: 3, ytFirst: false, genericAllowed: false };
  } else {
    lane = { id: 'default', commonsMaxSearches: 2, ytFirst: false, genericAllowed: true };
  }
  // End zone: cheap attempts only — at most 1 Commons search (the
  // caller prefers an already-supplied researched YouTube URL
  // instead when one exists).
  if (zone === 'end' && !shot.soundbite) {
    lane = { ...lane, commonsMaxSearches: Math.min(lane.commonsMaxSearches, 1), cheapEnd: true };
  }
  return { ...lane, role };
}

// Yield-line v2 (Phase 0 telemetry): extends the existing
// "Clip yield:" line, never replaces its fields. Pure formatter so
// the format is snapshot-tested without a media run.
function buildClipYieldLine({
  plannedVideo = 0, totalShots = 0, landed = 0, uniqueSources = 0,
  landedByZone = {}, landedByProvider = {}, landedByTier = {},
  rungCounts = {}, visionCounts = {},
  attemptedByZone = {}, soundbites = 0, tierV2 = {},
  commons = {}, mediaMinutes = 0, zoneDurationShare = {},
  zoneRates = CLIP_ZONE_RATES, querySources = {},
} = {}) {
  const pct = (n, d) => (d ? Math.round((n / d) * 100) : 0);
  const attemptedTotal = Object.values(attemptedByZone)
    .reduce((acc, z) => acc + (Number(z?.attempted) || 0), 0);
  return `[documentary] Clip yield: planned-video ${plannedVideo}/${totalShots} (${pct(plannedVideo, totalShots)}% attempted), landed ${landed} (${pct(landed, totalShots)}% of shots), unique-sources ${uniqueSources}, by-zone ${JSON.stringify(landedByZone)}, by-provider ${JSON.stringify(landedByProvider)}, by-tier ${JSON.stringify(landedByTier)}, attempts ${JSON.stringify(rungCounts)}, vision ${JSON.stringify(visionCounts)}`
    + `, v2 attempted-by-zone ${JSON.stringify(attemptedByZone)} target-rates ${JSON.stringify(zoneRates)} soundbites ${soundbites} landed/attempted ${attemptedTotal ? `${landed}/${attemptedTotal} (${pct(landed, attemptedTotal)}%)` : 'n/a'} by-tier-v2 ${JSON.stringify(tierV2)} commons ${JSON.stringify(commons)} media-minutes ${mediaMinutes} zone-duration-share ${JSON.stringify(zoneDurationShare)} query-sources ${JSON.stringify(querySources)}`;
}

module.exports = {
  CLIP_ZONE_RATES,
  CLIP_ZONE_BOUNDS,
  ZONE_SHOT_BUDGET_MS,
  ZONE_CANDIDATE_CAPS,
  ZONE_COST_MODEL_SEC,
  mediaBudgetModel,
  HEAD_NOUN_STOPLIST,
  ROLE_BONUS,
  clipZoneRates,
  clipZoneOf,
  clipZoneRanges,
  clipZoneTarget,
  deriveShotRole,
  isValidHeadNoun,
  cleanClipWords,
  buildCommonsLadder,
  cleanStillQuery,
  mediaLaneFor,
  buildClipYieldLine,
};
