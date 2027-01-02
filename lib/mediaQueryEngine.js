'use strict';

// Smart LLM query engine (Dec 31, 2026 media-speed plan §3, Phase 2).
//
// Muse inference only (zero cost, compulsory — never OpenRouter)
// writes TITLE-STYLE YouTube queries per scene by subject nature:
//   celeb:      "Ben Shapiro university speech",
//               "Donald Trump Chinese tariffs"
//   city:       "Karachi streets", "aerial view of Karachi"
//   historical: "1965 war raw footage"
// instead of the mechanical scene-phrase queries research used to
// invent ("fragrance bottles shelf display youtube"), which returned
// haul/review/listicle junk that validation then dropped 35-76% of.
//
// Design bounds (plan §3, all fail-open):
//   - batched <=24 scenes, grouped by (entity, sceneClass, role)
//     cluster, max 2 batches concurrent (pool headroom);
//   - per-batch timeout 75s, whole-engine budget 180s long / 60s
//     shorts, maxAttempts 1 per batch — this is an enhancement,
//     not generation; persistent retries here would stall media.
//     Zero-terminal-failure is satisfied by the deterministic
//     Phase 1 fallback, never by retrying forever;
//   - checkpointed to work/<jobId>/media-queries.json (hash of
//     shot queries + genre + title) so resume never re-pays
//     inference and a resumed job uses identical queries;
//   - cross-job disk cache (30-day TTL, size-capped) keyed by
//     hash of (genre, normalized query, clipQuery, role hint);
//   - every LLM row is CODE-validated field by field (no invented
//     entities/years/proper nouns, negative terms, head-noun
//     stoplist, length limits); invalid fields fall back
//     individually, valid fields are still used;
//   - kill-switch MUSE_DOCUMENTARY_SMART_QUERIES=0 skips the
//     engine entirely — Phase 1 behaviour byte-for-byte.
//
// The engine replaces mechanical query CONSTRUCTION only. It does
// not replace research (YouTube URLs still come from agent web
// search, copied verbatim, never invented, never searched from
// code) or the planner (shots/beats/quotas unchanged — attempted
// zones are decided in normalizeShots before this runs).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const mediaSpeed = require('./mediaSpeed');
const { GENRE_LANE_DEFAULTS } = require('./genreStyle');

const SCENE_CLASSES = [
  'person_speech', 'person_performance', 'person_event', 'person_portrait',
  'city_place', 'historical_event', 'wildlife', 'nature_landscape',
  'engineering_machine', 'product_brand', 'crime_evidence', 'sport_action',
  'tech_product', 'crowd_event', 'generic_support', 'abstract_concept',
];
const ROLES = ['anchor', 'evidence', 'support'];

// Query angles that are never documentary footage of the subject.
// A youtubeQuery/stillQuery carrying one is rejected field-wise and
// the deterministic fallback is used instead. `gameplay` is exempt
// only when the genre/subject is actually gaming.
const NEGATIVE_QUERY_TERMS = [
  'haul', 'review', 'reviews', 'unboxing', 'reaction', 'tutorial',
  'routine', 'asmr', 'compilation', 'vlog', 'challenge', 'prank',
  'grwm', 'movie', 'trailer', 'cartoon', 'anime', 'podcast',
  'slideshow', 'wallpaper', 'meme', 'cosplay', 'gameplay',
];
const NEGATIVE_QUERY_PHRASES = [/\btop\s*\d+\b/i, /\btier\s*list\b/i];

// Scene-class vocabulary: a youtubeQuery must contain the entity or
// a token of its scene class (or a clipQuery subject token), so a
// fluent-but-off-subject query cannot slip through.
const SCENE_CLASS_TOKENS = {
  person_speech: ['speech', 'debate', 'interview', 'address', 'rally', 'podium', 'speaking', 'lecture', 'press'],
  person_performance: ['concert', 'performance', 'live', 'tour', 'singing', 'stage', 'show'],
  person_event: ['premiere', 'awards', 'ceremony', 'carpet', 'event', 'arrival', 'gala'],
  person_portrait: ['portrait', 'photo', 'photoshoot', 'closeup'],
  city_place: ['streets', 'street', 'aerial', 'skyline', 'city', 'view', 'timelapse', 'traffic', 'downtown'],
  historical_event: ['war', 'battle', 'footage', 'archive', 'newsreel', 'historical', 'ceremony', 'disaster'],
  wildlife: ['hunting', 'wildlife', 'animal', 'safari', 'habitat', 'footage', 'nature'],
  nature_landscape: ['landscape', 'aerial', 'nature', 'mountain', 'ocean', 'forest', 'desert', 'river', 'timelapse'],
  engineering_machine: ['working', 'construction', 'machine', 'factory', 'timelapse', 'footage', 'operation'],
  product_brand: ['launch', 'official', 'product', 'keynote', 'reveal', 'commercial'],
  crime_evidence: ['news', 'court', 'police', 'evidence', 'trial', 'archive', 'footage'],
  sport_action: ['highlights', 'match', 'race', 'game', 'championship', 'final', 'footage'],
  tech_product: ['launch', 'keynote', 'official', 'demo', 'product', 'reveal'],
  crowd_event: ['crowd', 'protest', 'parade', 'festival', 'fans', 'march', 'rally'],
  generic_support: ['workers', 'office', 'warehouse', 'hands', 'street', 'city', 'crowd', 'display'],
  abstract_concept: ['chart', 'graph', 'data', 'money', 'stock', 'growth', 'market'],
};

const SMART_QUERY_SCHEMA = {
  type: 'json_schema',
  json_schema: {
    name: 'documentary_smart_queries',
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['scenes'],
      properties: {
        scenes: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['shot', 'entity', 'sceneClass', 'role', 'youtubeQuery', 'youtubeQueryAlt', 'commonsQuery', 'stillQuery', 'stockQuery'],
            properties: {
              shot: { type: 'number' },
              entity: { type: 'string' },
              sceneClass: { type: 'string', enum: SCENE_CLASSES },
              role: { type: 'string', enum: ROLES },
              youtubeQuery: { type: 'string' },
              youtubeQueryAlt: { type: 'string' },
              commonsQuery: { type: 'string' },
              stillQuery: { type: 'string' },
              stockQuery: { type: 'string' },
              confidence: { type: 'number' },
            },
          },
        },
      },
    },
  },
};

function tokens(text) {
  return String(text || '').normalize('NFKD').replace(/\p{M}/gu, '')
    .toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}
function tokenSet(text) { return new Set(tokens(text)); }
function words(text) {
  return String(text || '').trim().replace(/\s+/g, ' ').split(' ').filter(Boolean);
}
function hashOf(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 24);
}
function envInt(env, name, fallback) {
  const raw = Number(env?.[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}
function smartQueriesEnabled(env = process.env) {
  return String(env?.MUSE_DOCUMENTARY_SMART_QUERIES ?? '').trim() !== '0';
}

// --- Deterministic hints / fallback (Phase 1 behaviour) ---

// Entity hint: planner hint / speaker first, else the capitalized
// proper-noun run inside clipQuery ("Ben Shapiro university" ->
// "Ben Shapiro", "Rihanna concert" -> "Rihanna").
function deriveEntityHint(shot = {}) {
  const hint = String(shot.entity || shot.speaker || '').trim();
  if (hint) return hint.slice(0, 60);
  const clipWords = words(shot.clipQuery || '');
  const proper = [];
  for (const w of clipWords) {
    if (/^[A-Z][a-z]/.test(w) || /^[A-Z]{2,}$/.test(w)) proper.push(w);
    else if (proper.length) break;
  }
  return proper.join(' ');
}

const SCENE_CLASS_RULES = [
  ['person_speech', /\b(speech|debate|interview|podium|rally speech|address|lecture|press conference|speaking)\b/i],
  ['person_performance', /\b(concert|performance|singing|live show|tour|on stage|music video)\b/i],
  ['person_event', /\b(red carpet|premiere|award|gala|ceremony arrival|photocall)\b/i],
  ['historical_event', /\b(war|battle|newsreel|archive footage|coronation|invasion|siege|disaster|earthquake|explosion|liberation)\b/i],
  ['crime_evidence', /\b(court|trial|police|crime scene|evidence|prison|arrest|murder|investigation)\b/i],
  ['sport_action', /\b(match|race|championship|goal|boxing|grand prix|olympic|stadium|highlights)\b/i],
  ['city_place', /\b(streets?|skyline|aerial view|city|downtown|traffic|harbour|harbor|port city)\b/i],
  ['wildlife', /\b(savanna|grassland|wildlife|safari|predator|herd|hunting|animal|species|habitat)\b/i],
  ['engineering_machine', /\b(locomotive|train|factory|machinery|construction|bridge|dam|rocket|aircraft|ship|engine|turbine|snowplow)\b/i],
  ['nature_landscape', /\b(mountain|ocean|forest|desert|river|glacier|volcano|waterfall|landscape|coast|island)\b/i],
  ['crowd_event', /\b(crowd|protest|parade|festival|march|fans|queue|demonstration)\b/i],
  ['product_brand', /\b(launch|keynote|product|brand|perfume|lipstick|bottles?|phone|car reveal)\b/i],
  ['abstract_concept', /\b(chart|graph|stock market|revenue|growth|inflation|data|money)\b/i],
];
const GENRE_SCENE_CLASS = {
  wildlife_nature: 'wildlife',
  celebrity_culture: 'person_event',
  history_royal: 'historical_event',
  engineering_transport: 'engineering_machine',
  space_science: 'engineering_machine',
  crime_mystery: 'crime_evidence',
  sport_motor: 'sport_action',
  tech: 'tech_product',
  discovery_lost: 'historical_event',
  photo_archival: 'historical_event',
  gaming_gta: 'generic_support',
  general: 'generic_support',
};
function deriveSceneClassHint(shot = {}, genreId = '') {
  const hint = String(shot.sceneClass || '').trim();
  if (SCENE_CLASSES.includes(hint)) return hint;
  const text = `${shot.clipQuery || ''} ${shot.query || ''}`;
  for (const [sceneClass, re] of SCENE_CLASS_RULES) {
    if (re.test(text)) return sceneClass;
  }
  if (shot.stockOk) return 'generic_support';
  return GENRE_SCENE_CLASS[genreId] || 'generic_support';
}

function contextHaystack(shot, context = {}) {
  return tokenSet([
    context.title || '', context.scriptText || '', context.topicTag || '',
    shot?.query || '', shot?.clipQuery || '', shot?.speaker || '',
    shot?.entity || '', shot?.title || '',
  ].join(' '));
}

// Deterministic Phase 1 row: what the pipeline used before the
// engine existed (clipQuery-led research query, cleaned still,
// head-noun-cleaned Commons phrase). Fail-open target for every
// engine failure mode.
function fallbackRow(shot = {}, context = {}) {
  const role = mediaSpeed.deriveShotRole(shot);
  const sceneClass = deriveSceneClassHint(shot, context.genreId || '');
  const haystack = contextHaystack(shot, context);
  let entity = deriveEntityHint(shot);
  if (entity && !tokens(entity).every((t) => haystack.has(t))) entity = '';
  const entityHint = entity;
  if (role === 'support' && sceneClass.startsWith('person_')) entity = '';
  let clipWords = mediaSpeed.cleanClipWords(words(shot.clipQuery || shot.query || ''));
  if (role === 'support' && sceneClass.startsWith('person_') && entityHint) {
    // Support fallback must not impersonate the named person
    // either: strip entity tokens from the deterministic phrase.
    const entityTokens = tokenSet(entityHint);
    clipWords = clipWords.filter((w) => !entityTokens.has(w.toLowerCase()));
    if (!clipWords.length) clipWords = (SCENE_CLASS_TOKENS[sceneClass] || ['scene']).slice(0, 2);
  }
  const clipPhrase = clipWords.slice(0, 4).join(' ') || 'documentary subject';
  let youtubeQuery = clipPhrase;
  if (words(youtubeQuery).length < 2) youtubeQuery = `${youtubeQuery} footage`;
  youtubeQuery = words(youtubeQuery).slice(0, 7).join(' ');
  let youtubeQueryAlt = /\bfootage\b/i.test(youtubeQuery)
    ? words(`${clipPhrase} archive`).slice(0, 7).join(' ')
    : words(`${clipPhrase} footage`).slice(0, 7).join(' ');
  if (youtubeQueryAlt.toLowerCase() === youtubeQuery.toLowerCase()) {
    youtubeQueryAlt = words(`${clipPhrase} documentary`).slice(0, 7).join(' ');
  }
  const commonsQuery = clipWords.slice(0, 2).join(' ') || clipPhrase;
  let stillQuery = mediaSpeed.cleanStillQuery(shot.query || clipPhrase, {
    role, stockOk: Boolean(shot.stockOk),
    keepTokens: [shot.clipQuery || ''],
    entityTokens: [entityHint, context.title || ''],
  });
  stillQuery = words(stillQuery).slice(0, 6).join(' ');
  if (words(stillQuery).length < 2) stillQuery = words(`${clipPhrase} scene`).slice(0, 6).join(' ');
  // Stock query (Jan 2 audit): scene-class motion phrase derived
  // from the scene-only still query (support beats never carry
  // the entity name into a generic stock search).
  let stockQuery = words(stillQuery).slice(0, 5).join(' ');
  if (role === 'support' && entityHint) {
    const entityTokens = tokenSet(entityHint);
    stockQuery = words(stockQuery).filter((w) => !entityTokens.has(w.toLowerCase())).join(' ');
  }
  stockQuery = mediaSpeed.cleanVisualQuery(stockQuery, {
    entityTokens: role === 'support' ? [entityHint] : [],
  });
  if (words(stockQuery).length < 2) stockQuery = mediaSpeed.cleanVisualQuery(clipPhrase, {
    entityTokens: role === 'support' ? [entityHint] : [],
  });
  if (words(stockQuery).length < 2) stockQuery = `${stockQuery} footage`.trim();
  return {
    entity, sceneClass, role, youtubeQuery, youtubeQueryAlt,
    commonsQuery, stillQuery, stockQuery, confidence: 0,
  };
}

// --- Code validation (never prompt trust) ---

function negativeTermIn(query, { genreId = '', subjectText = '' } = {}) {
  const q = String(query || '');
  for (const re of NEGATIVE_QUERY_PHRASES) if (re.test(q)) return 'top-N';
  const gaming = genreId === 'gaming_gta' || /\b(gta|gameplay|video game)\b/i.test(subjectText);
  for (const t of tokens(q)) {
    if (!NEGATIVE_QUERY_TERMS.includes(t)) continue;
    if (t === 'gameplay' && gaming) continue;
    return t;
  }
  return '';
}

// Strip invented years and invented capitalized proper nouns (a
// venue/event/person the script never names: "Ben Shapiro Harvard
// speech" with no Harvard in the script -> "Ben Shapiro speech").
// Returns the cleaned query; caller re-checks length.
function stripInventedTokens(query, haystack) {
  return words(query).filter((w) => {
    const bare = w.replace(/[^A-Za-z0-9]/g, '');
    if (/^(1[0-9]{3}|20[0-9]{2})$/.test(bare)) return haystack.has(bare);
    if (/^[A-Z][a-z]{2,}$/.test(bare) && !haystack.has(bare.toLowerCase())) return false;
    return true;
  }).join(' ');
}

function validateYoutubeQuery(rawQuery, { shot, context, entity, sceneClass, fallback }) {
  let q = words(rawQuery).join(' ');
  if (!q) return { value: fallback, rejected: 'empty' };
  const negative = negativeTermIn(q, {
    genreId: context.genreId || '',
    subjectText: `${shot.clipQuery || ''} ${shot.query || ''} ${context.title || ''}`,
  });
  if (negative) return { value: fallback, rejected: `negative:${negative}` };
  if (/\byoutube\b/i.test(q)) return { value: fallback, rejected: 'youtube-word' };
  if (/https?:\/\//i.test(q)) return { value: fallback, rejected: 'url' };
  const haystack = contextHaystack(shot, context);
  q = stripInventedTokens(q, haystack);
  const qWords = words(q);
  if (qWords.length < 2 || qWords.length > 7) {
    return { value: fallback, rejected: `length:${qWords.length}` };
  }
  const qTokens = tokenSet(q);
  const entityTokens = tokens(entity);
  const classTokens = SCENE_CLASS_TOKENS[sceneClass] || [];
  const clipTokens = tokens(shot.clipQuery || '');
  const grounded = entityTokens.some((t) => qTokens.has(t))
    || classTokens.some((t) => qTokens.has(t))
    || clipTokens.some((t) => t.length >= 3 && qTokens.has(t));
  if (!grounded) return { value: fallback, rejected: 'ungrounded' };
  return { value: q, rejected: '' };
}

// Validate one LLM row field by field. Returns { row, rejected }
// where rejected lists "field:reason" for every field that fell
// back — logged, never silent.
function validateSmartRow(raw, shot = {}, context = {}) {
  // Fallback respects the row's claimed role: a support row that
  // fails validation must fall back to support-safe queries, not
  // re-derive an anchor row that impersonates the entity.
  const claimedRole = ROLES.includes(String(raw?.role || '').toLowerCase())
    ? String(raw.role).toLowerCase() : '';
  const fallback = fallbackRow(
    claimedRole ? { ...shot, role: claimedRole } : shot, context);
  const rejected = [];
  if (!raw || typeof raw !== 'object') {
    return { row: fallback, rejected: ['row:missing'] };
  }
  const haystack = contextHaystack(shot, context);

  let sceneClass = String(raw.sceneClass || '').trim();
  if (!SCENE_CLASSES.includes(sceneClass)) {
    rejected.push(`sceneClass:${sceneClass || 'empty'}`);
    sceneClass = fallback.sceneClass;
  }
  let role = String(raw.role || '').trim().toLowerCase();
  if (!ROLES.includes(role)) {
    rejected.push(`role:${role || 'empty'}`);
    role = fallback.role;
  }
  // No invented entities: every entity token must appear in the
  // title, script, shot query/clipQuery, speaker, or planner hint.
  let entity = words(raw.entity).join(' ').slice(0, 60);
  if (entity && !tokens(entity).every((t) => haystack.has(t))) {
    rejected.push(`entity:invented:${entity}`);
    entity = '';
  }
  if (!entity && role === 'anchor') {
    // Anchor requires a validated entity; demote honestly.
    rejected.push('role:anchor-without-entity');
    role = shot.stockOk ? 'support' : 'evidence';
    entity = fallback.entity && role !== 'support' ? fallback.entity : entity;
    if (entity && role === 'evidence') role = 'anchor';
  }
  const claimedEntity = entity;
  if (role === 'support' && sceneClass.startsWith('person_') && entity) {
    // A support beat must not impersonate a named person.
    rejected.push('entity:support-person');
    entity = '';
  }

  const yt = validateYoutubeQuery(raw.youtubeQuery, {
    shot, context, entity: entity || fallback.entity, sceneClass, fallback: fallback.youtubeQuery,
  });
  if (yt.rejected) rejected.push(`youtubeQuery:${yt.rejected}`);
  const ytAlt = validateYoutubeQuery(raw.youtubeQueryAlt, {
    shot, context, entity: entity || fallback.entity, sceneClass, fallback: fallback.youtubeQueryAlt,
  });
  if (ytAlt.rejected) rejected.push(`youtubeQueryAlt:${ytAlt.rejected}`);

  // Commons: 1-2 words only (CirrusSearch ANDs terms), head word
  // must survive the stoplist, support must not carry a person
  // entity impersonation.
  let commonsQuery = words(raw.commonsQuery).join(' ');
  const commonsWords = words(commonsQuery);
  const commonsBad = !commonsWords.length || commonsWords.length > 2
    || !mediaSpeed.isValidHeadNoun(commonsWords[0])
    || negativeTermIn(commonsQuery, { genreId: context.genreId || '' })
    || (role === 'support' && sceneClass.startsWith('person_')
      && tokens(claimedEntity || fallback.entity).some((t) => tokenSet(commonsQuery).has(t)));
  if (commonsBad) {
    rejected.push(`commonsQuery:${commonsQuery || 'empty'}`);
    commonsQuery = fallback.commonsQuery;
  }

  // Still: 2-6 words, no shot numbers, no "documentary", no
  // negative angle, no invented year/proper noun.
  let stillQuery = words(raw.stillQuery).join(' ');
  const stillNegative = negativeTermIn(stillQuery, {
    genreId: context.genreId || '',
    subjectText: `${shot.clipQuery || ''} ${shot.query || ''}`,
  });
  stillQuery = stripInventedTokens(stillQuery, haystack);
  const stillWords = words(stillQuery);
  if (role === 'support' && sceneClass.startsWith('person_') && claimedEntity
    && tokens(claimedEntity).every((t) => tokenSet(stillQuery).has(t))) {
    rejected.push('stillQuery:support-person');
    stillQuery = fallback.stillQuery;
  } else if (stillWords.length < 2 || stillWords.length > 6 || stillNegative
    || /\b(scene|shot)\s*\d+\b/i.test(stillQuery)
    || /\bdocumentary\b/i.test(stillQuery)) {
    rejected.push(`stillQuery:${stillNegative || `length:${stillWords.length}`}`);
    stillQuery = fallback.stillQuery;
  }

  // Stock: 2-5 word scene-class motion query (Pexels/Pixabay rank
  // on action/setting words, unlike the 1-2 word Commons phrase).
  // Support beats must never carry the entity name — generic
  // stock impersonating a named person/entity is the failure this
  // field exists to prevent. Missing field (old checkpoint/cache
  // rows) falls back to the deterministic derivation.
  let stockQuery = words(raw.stockQuery).join(' ');
  const stockNegative = negativeTermIn(stockQuery, {
    genreId: context.genreId || '',
    subjectText: `${shot.clipQuery || ''} ${shot.query || ''}`,
  });
  stockQuery = stripInventedTokens(stockQuery, haystack);
  const stockWords = words(stockQuery);
  const stockEntityTokens = tokens(claimedEntity || fallback.entity);
  if (!stockWords.length) {
    stockQuery = fallback.stockQuery;
  } else if (stockWords.length < 2 || stockWords.length > 4 || stockNegative
    || /\b(scene|shot)\s*\d+\b/i.test(stockQuery)
    || /\bdocumentary\b/i.test(stockQuery)
    || (role === 'support' && stockEntityTokens.some((t) => tokenSet(stockQuery).has(t)))) {
    rejected.push(`stockQuery:${stockNegative || `length:${stockWords.length}`}`);
    stockQuery = fallback.stockQuery;
  }

  const confidence = Number(raw.confidence);
  return {
    row: {
      entity, sceneClass, role,
      youtubeQuery: yt.value,
      youtubeQueryAlt: ytAlt.value,
      commonsQuery, stillQuery, stockQuery,
      confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0,
    },
    rejected,
  };
}

// --- Prompt ---

function narrationExcerpt(shot, shots, scriptText) {
  const script = String(scriptText || '').trim();
  if (!script) return '';
  const totalDur = (shots || []).reduce((acc, s) => acc + (Number(s.dur) || 0), 0);
  if (!totalDur) return script.slice(0, 240);
  const from = Math.max(0, Number(shot.from) || 0);
  const start = Math.floor((from / totalDur) * script.length);
  return script.slice(Math.max(0, start - 60), start + 220).replace(/\s+/g, ' ').trim();
}

function buildSmartQueryMessages(batch, context = {}) {
  const system = [
    'You are the media query writer for a documentary build. For each scene, write search queries the way REAL videos of that scene are actually titled — title-style, subject-nature, short. Never long scene sentences.',
    'Subject-nature rules:',
    '- Person speaking/debating: "<person> <venue/context> speech|debate" (e.g. "Ben Shapiro university speech"). Person + policy/topic: "<person> <topic>" (e.g. "Donald Trump Chinese tariffs"). Performer: "<person> concert performance live". Athlete: "<person> <match/event> highlights" only if the script names it.',
    '- City/place: "<city> streets", "aerial view of <city>", "<city> skyline timelapse" (e.g. "Karachi streets", "aerial view of Karachi").',
    '- Historical: "<event/year> raw footage", "<event> archive footage newsreel" (e.g. "1965 war raw footage") — a year ONLY if the script/shot states it.',
    '- Wildlife: "<species> <behaviour> footage" (e.g. "honey badger hunting"). Engineering: "<machine> working footage", "<structure> construction timelapse". Product: "<product> official launch".',
    '- Support beats (role "support"): query the scene class a stranger would title ("warehouse workers loading boxes", "perfume bottles display") — never force the entity name in.',
    'Fields per scene: entity (the named person/place/event/species the scene is about, copied from the script/title/shot — NEVER invented; empty string for pure support), sceneClass, role (anchor = named entity is the subject; evidence = specific place/object/document the claim rests on; support = honest generic scene class serves), youtubeQuery (2-7 words, title-style), youtubeQueryAlt (a second angle: archive/official/class broadening), commonsQuery (1-2 words ONLY — entity or class head noun, never adjective-first), stillQuery (2-6 words; entity-anchored only for anchor/evidence, scene-only for support; no shot numbers, no "documentary"), stockQuery (2-4 concrete visual nouns; no still words, no narration glue, no -keyword operators; the Pexels/Pixabay scene-class MOTION phrase with action/setting words, e.g. "warehouse workers loading boxes", "aerial city traffic timelapse" — support beats scene-only, NEVER the entity/person name; anchor/evidence beats still write the honest generic scene class, stock is only ever used for support).',
    'Never: the word "youtube" in a query, haul/review/unboxing/top-5/reaction/tutorial/routine/gameplay/ASMR/compilation angles, invented events/years/venues/people, URLs.',
    'Return ONLY schema-valid JSON with one row per scene, shot numbers exactly as given. Never call OpenRouter.',
  ].join('\n');
  const lines = batch.map(({ shot, index }) => JSON.stringify({
    shot: index,
    beat: shot.beat || '',
    zone: shot.clipZone || '',
    kind: shot.kind || '',
    roleHint: mediaSpeed.deriveShotRole(shot),
    entityHint: deriveEntityHint(shot),
    sceneClassHint: deriveSceneClassHint(shot, context.genreId || ''),
    query: shot.query || '',
    clipQuery: shot.clipQuery || '',
    stockOk: Boolean(shot.stockOk),
    narration: narrationExcerpt(shot, context.shots || [], context.scriptText || ''),
  }));
  const user = [
    `DOCUMENTARY TITLE: ${context.title || 'Documentary'}`,
    `GENRE: ${context.genreLabel || context.genreId || 'general'}${context.topicTag ? ` (topicTag ${context.topicTag})` : ''}`,
    `Write smart queries for these ${batch.length} scene(s):`,
    ...lines,
  ].join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

// --- Batching: cluster by (entity, sceneClass, role), pack <=24 ---

function planBatches(shots, context = {}, { batchSize = 24 } = {}) {
  const cap = Math.max(1, Math.min(24, Number(batchSize) || 24));
  // Dedupe identical scenes: one engine row shared.
  const representatives = new Map();
  const shotToRep = new Map();
  (shots || []).forEach((shot, index) => {
    const key = hashOf(`${shot.query || ''}|${shot.clipQuery || ''}|${shot.beat || ''}`);
    if (!representatives.has(key)) representatives.set(key, { shot, index, members: [] });
    representatives.get(key).members.push(index);
    shotToRep.set(index, key);
  });
  const groups = new Map();
  for (const rep of representatives.values()) {
    const entity = deriveEntityHint(rep.shot).toLowerCase();
    const sceneClass = deriveSceneClassHint(rep.shot, context.genreId || '');
    const role = mediaSpeed.deriveShotRole(rep.shot);
    const key = `${entity}|${sceneClass}|${role}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(rep);
  }
  // Priority: intro video scenes first (retention + research
  // supply), then mid video, end video, then image scenes — if the
  // total budget runs out, the tail degrades to fallback, never
  // the opening.
  const zoneRank = { intro: 0, mid: 1, end: 2 };
  const repPriority = (rep) => (rep.shot.kind === 'video' ? 0 : 3)
    + (zoneRank[rep.shot.clipZone] ?? 1);
  const orderedGroups = [...groups.values()]
    .map((reps) => reps.sort((a, b) => a.index - b.index))
    .sort((a, b) => (Math.min(...a.map(repPriority)) - Math.min(...b.map(repPriority)))
      || (a[0].index - b[0].index));
  const batches = [];
  let current = [];
  const flush = () => { if (current.length) { batches.push(current); current = []; } };
  for (const reps of orderedGroups) {
    for (const rep of reps) {
      if (current.length >= cap) flush();
      current.push(rep);
    }
  }
  flush();
  return { batches, representatives, shotToRep };
}

// --- Cache + checkpoint ---

function defaultCachePath(env = process.env) {
  const configured = String(env?.MUSE_DOCUMENTARY_SMART_QUERY_CACHE_PATH || '').trim();
  if (configured) return configured;
  return path.join(os.homedir(), 'workspace', 'vidnets-runtime', 'media-query-cache.json');
}
function cacheKeyFor(shot, context = {}) {
  return hashOf([
    context.genreId || '',
    words(shot.query || '').join(' ').toLowerCase(),
    words(shot.clipQuery || '').join(' ').toLowerCase(),
    mediaSpeed.deriveShotRole(shot),
  ].join('|'));
}
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CACHE_MAX_ENTRIES = 2000;
function loadCache(cachePath, now = Date.now()) {
  if (!cachePath) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    const entries = parsed?.entries && typeof parsed.entries === 'object' ? parsed.entries : {};
    const fresh = {};
    for (const [key, entry] of Object.entries(entries)) {
      if (entry && entry.row && now - (Number(entry.ts) || 0) < CACHE_TTL_MS) fresh[key] = entry;
    }
    return fresh;
  } catch { return {}; } // corrupt cache = cache miss, fail-open
}
function saveCache(cachePath, entries) {
  if (!cachePath) return;
  try {
    const keys = Object.keys(entries)
      .sort((a, b) => (Number(entries[b].ts) || 0) - (Number(entries[a].ts) || 0))
      .slice(0, CACHE_MAX_ENTRIES);
    const trimmed = {};
    for (const key of keys) trimmed[key] = entries[key];
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const tmp = `${cachePath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries: trimmed }));
    fs.renameSync(tmp, cachePath);
  } catch { /* cache write is best-effort, never fails a job */ }
}

function checkpointHash(shots, context = {}) {
  return hashOf(JSON.stringify({
    title: context.title || '',
    genreId: context.genreId || '',
    shots: (shots || []).map((s) => [s.query || '', s.clipQuery || '', s.kind || '', s.beat || '']),
  }));
}

// --- Lane activation (plan §2, sceneClass wins over genre) ---

function laneForSmartShot({ genreId = '', shot = {}, zone = '' } = {}) {
  const sceneClass = String(shot.sceneClass || '').trim();
  if (!SCENE_CLASSES.includes(sceneClass) || shot.soundbite) return null;
  const role = ROLES.includes(shot.role) ? shot.role : mediaSpeed.deriveShotRole(shot);
  const genreLane = GENRE_LANE_DEFAULTS[genreId] || 'default';
  let lane;
  if (sceneClass.startsWith('person_')) {
    lane = { id: 'entity-person', commonsMaxSearches: 1, ytFirst: false, genericAllowed: false };
  } else if (['historical_event', 'wildlife', 'nature_landscape', 'engineering_machine'].includes(sceneClass)) {
    lane = { id: 'commons-first', commonsMaxSearches: 3, ytFirst: false, genericAllowed: role === 'support' };
  } else if (sceneClass === 'city_place') {
    lane = { id: 'city-support', commonsMaxSearches: 2, ytFirst: false, genericAllowed: role === 'support' };
  } else if (['product_brand', 'tech_product'].includes(sceneClass)) {
    lane = role === 'support'
      ? { id: 'support', commonsMaxSearches: 2, ytFirst: false, genericAllowed: true }
      : { id: 'product', commonsMaxSearches: 1, ytFirst: true, genericAllowed: false };
  } else if (sceneClass === 'crime_evidence') {
    lane = { id: 'crime', commonsMaxSearches: 2, ytFirst: false, genericAllowed: false };
  } else if (sceneClass === 'sport_action') {
    lane = role === 'anchor'
      ? { id: 'entity-person', commonsMaxSearches: 1, ytFirst: false, genericAllowed: false }
      : { id: 'default', commonsMaxSearches: 2, ytFirst: false, genericAllowed: role === 'support' };
  } else {
    // crowd_event / generic_support / abstract_concept
    lane = { id: 'support', commonsMaxSearches: 2, ytFirst: false, genericAllowed: true };
  }
  if (zone === 'end') {
    lane = { ...lane, commonsMaxSearches: Math.min(lane.commonsMaxSearches, 1), cheapEnd: true };
  }
  return { ...lane, role, sceneClass, genreLane };
}

// --- Engine ---

function applyRow(shot, row, source) {
  shot.entity = row.entity;
  shot.sceneClass = row.sceneClass;
  shot.role = row.role;
  shot.clipRole = row.role;
  shot.youtubeQuery = row.youtubeQuery;
  shot.youtubeQueryAlt = row.youtubeQueryAlt;
  shot.commonsQuery = row.commonsQuery;
  shot.stillQuery = row.stillQuery;
  shot.stockQuery = row.stockQuery || '';
  shot.clipTag = mediaSpeed.deriveClipTag(shot);
  // stock_only (pure atmosphere, stock primary): eligibility
  // must not depend on a planner stockOk flag the smart row
  // cannot set.
  if (shot.clipTag === 'stock_only') shot.stockOk = true;
  shot.smartQuerySource = source;
  return shot;
}

async function runSmartQueryEngine({
  shots, title = '', genreId = '', genreLabel = '', topicTag = '',
  scriptText = '', workDir = '', jobId = '', signal, inferFn,
  env = process.env, logFn, mode = '', cachePath, checkpointPath,
  batchTimeoutMs, totalTimeoutMs, concurrency, batchSize,
} = {}) {
  const log = typeof logFn === 'function' ? logFn : () => {};
  const list = Array.isArray(shots) ? shots : [];
  const stats = {
    llm: 0, cache: 0, fallback: 0, checkpoint: 0,
    batches: 0, batchesFailed: 0, wallMs: 0, skipped: '',
  };
  if (!smartQueriesEnabled(env)) {
    stats.skipped = 'kill-switch MUSE_DOCUMENTARY_SMART_QUERIES=0';
    return { shots: list, stats };
  }
  if (!list.length) { stats.skipped = 'no shots'; return { shots: list, stats }; }

  const startedAt = Date.now();
  const context = { title, genreId, genreLabel, topicTag, scriptText, shots: list };
  const rowsByShot = new Map(); // index -> { row, source }
  const hash = checkpointHash(list, context);
  const ckptPath = checkpointPath
    || (workDir ? path.join(workDir, 'media-queries.json') : '');

  // Checkpoint resume: identical plan -> identical queries, zero
  // inference re-spent.
  if (ckptPath) {
    try {
      const saved = JSON.parse(fs.readFileSync(ckptPath, 'utf8'));
      if (saved?.version === 1 && saved.hash === hash && saved.rows
        && Object.keys(saved.rows).length === list.length) {
        list.forEach((shot, index) => {
          const { row } = validateSmartRow(saved.rows[String(index)], shot, context);
          rowsByShot.set(index, { row, source: 'checkpoint' });
        });
        stats.checkpoint = list.length;
        stats.wallMs = Date.now() - startedAt;
        log(`[smart-query] checkpoint reused (${list.length} scene(s), hash ${hash}) — zero inference`);
        list.forEach((shot, index) => applyRow(shot, rowsByShot.get(index).row, 'checkpoint'));
        return { shots: list, stats };
      }
    } catch { /* no usable checkpoint: run the engine */ }
  }

  const isShort = mode === 'short' || mode === 'portrait' || list.length <= 12;
  const totalBudgetMs = totalTimeoutMs
    || envInt(env, 'MUSE_DOCUMENTARY_SMART_QUERY_TOTAL_MS', isShort ? 60000 : 180000);
  const perBatchMs = batchTimeoutMs
    || envInt(env, 'MUSE_DOCUMENTARY_SMART_QUERY_BATCH_MS', 75000);
  const maxConcurrent = Math.max(1, Math.min(2,
    concurrency || envInt(env, 'MUSE_DOCUMENTARY_SMART_QUERY_CONCURRENCY', 2)));
  const deadline = startedAt + totalBudgetMs;

  const { batches } = planBatches(list, context, {
    batchSize: batchSize || envInt(env, 'MUSE_DOCUMENTARY_SMART_QUERY_BATCH_SIZE', 24),
  });
  stats.batches = batches.length;

  const useCache = String(env?.MUSE_DOCUMENTARY_SMART_QUERY_CACHE ?? '').trim() !== '0';
  const resolvedCachePath = cachePath !== undefined ? cachePath
    : (useCache ? defaultCachePath(env) : '');
  const cache = loadCache(resolvedCachePath);
  let cacheDirty = false;

  // Cache first per representative; only cache misses go to LLM.
  const llmBatches = [];
  for (const batch of batches) {
    const misses = [];
    for (const rep of batch) {
      const key = cacheKeyFor(rep.shot, context);
      const hit = cache[key];
      if (hit?.row) {
        const { row, rejected } = validateSmartRow(hit.row, rep.shot, context);
        if (!rejected.length) {
          for (const member of rep.members) rowsByShot.set(member, { row, source: 'cache' });
          continue;
        }
      }
      misses.push(rep);
    }
    if (misses.length) llmBatches.push(misses);
  }

  const runBatch = async (batch) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || signal?.aborted) {
      stats.batchesFailed += 1;
      log(`[smart-query] batch of ${batch.length} scene(s) skipped: engine budget ${totalBudgetMs}ms exhausted — deterministic fallback`);
      return;
    }
    if (typeof inferFn !== 'function') {
      stats.batchesFailed += 1;
      return;
    }
    const timeoutMs = Math.max(1000, Math.min(perBatchMs, remaining));
    const messages = buildSmartQueryMessages(batch, context);
    let timer = null;
    try {
      const batchSignal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout
        ? (signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
          : AbortSignal.timeout(timeoutMs))
        : signal;
      const reply = await Promise.race([
        inferFn({
          operation: 'documentary_smart_queries',
          kind: 'text',
          messages,
          responseFormat: SMART_QUERY_SCHEMA,
          instructions: messages[0].content,
          jobId, timeoutMs, signal: batchSignal, workDir,
          maxAttempts: 1, // enhancement, not generation (plan §3)
          validate: (data) => (Array.isArray(data?.scenes) ? true
            : 'Smart query JSON must contain a "scenes" array.'),
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(
            new Error(`smart-query batch timed out after ${timeoutMs}ms`),
            { code: 'SMART_QUERY_TIMEOUT' })), timeoutMs);
        }),
      ]);
      const data = reply?.data ?? reply;
      const byShot = new Map();
      for (const entry of Array.isArray(data?.scenes) ? data.scenes : []) {
        byShot.set(Number(entry?.shot), entry);
      }
      for (const rep of batch) {
        const raw = byShot.get(rep.index);
        if (!raw) continue; // missing scene -> fallback below
        const { row, rejected } = validateSmartRow(raw, rep.shot, context);
        if (rejected.length) {
          log(`[smart-query] shot ${rep.index + 1}/${list.length} field fallback: ${rejected.join(', ')}`);
        }
        for (const member of rep.members) rowsByShot.set(member, { row, source: 'llm' });
        cache[cacheKeyFor(rep.shot, context)] = { row, ts: Date.now() };
        cacheDirty = true;
      }
    } catch (error) {
      // Fail-open: batch scenes fall back deterministically below.
      // A job-level abort is the only error that propagates, and
      // only via the caller's own signal checks — the engine
      // itself never fails or parks the job.
      stats.batchesFailed += 1;
      log(`[smart-query] batch of ${batch.length} scene(s) failed (${String(error?.message || error).slice(0, 160)}) — deterministic fallback, job continues`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  let nextBatch = 0;
  const workers = Array.from(
    { length: Math.min(maxConcurrent, llmBatches.length || 1) },
    async () => {
      while (nextBatch < llmBatches.length) {
        const batch = llmBatches[nextBatch];
        nextBatch += 1;
        await runBatch(batch);
      }
    },
  );
  await Promise.all(workers);

  // Every scene ends with a row: llm | cache | fallback.
  list.forEach((shot, index) => {
    if (!rowsByShot.has(index)) {
      rowsByShot.set(index, { row: fallbackRow(shot, context), source: 'fallback' });
    }
    const { row, source } = rowsByShot.get(index);
    stats[source] = (stats[source] || 0) + 1;
    applyRow(shot, row, source);
    log(`[smart-query] shot ${index + 1}/${list.length} zone=${shot.clipZone || '-'} role=${row.role} class=${row.sceneClass} entity="${row.entity}" yt="${row.youtubeQuery}" ytAlt="${row.youtubeQueryAlt}" commons="${row.commonsQuery}" still="${row.stillQuery}" stock="${row.stockQuery || ''}" src=${source}`);
  });

  if (cacheDirty) saveCache(resolvedCachePath, cache);
  if (ckptPath) {
    try {
      fs.mkdirSync(path.dirname(ckptPath), { recursive: true });
      const tmp = `${ckptPath}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({
        version: 1, hash, jobId, title, genreId,
        createdAt: new Date().toISOString(),
        stats: { llm: stats.llm, cache: stats.cache, fallback: stats.fallback, batches: stats.batches },
        rows: Object.fromEntries([...rowsByShot].map(([i, v]) => [String(i), v.row])),
      }, null, 2));
      fs.renameSync(tmp, ckptPath);
    } catch { /* checkpoint write best-effort; queries already applied */ }
  }
  stats.wallMs = Date.now() - startedAt;
  log(`[smart-query] engine done: ${stats.llm} llm, ${stats.cache} cache, ${stats.fallback} fallback of ${list.length} scene(s), ${stats.batches} batch(es) (${stats.batchesFailed} failed), ${stats.wallMs}ms`);
  return { shots: list, stats };
}

module.exports = {
  SCENE_CLASSES,
  ROLES,
  NEGATIVE_QUERY_TERMS,
  SMART_QUERY_SCHEMA,
  smartQueriesEnabled,
  deriveEntityHint,
  deriveSceneClassHint,
  fallbackRow,
  validateSmartRow,
  negativeTermIn,
  buildSmartQueryMessages,
  planBatches,
  cacheKeyFor,
  // Phase 5 verification surface: smart-query cache TTL/eviction.
  loadCache,
  saveCache,
  CACHE_TTL_MS,
  CACHE_MAX_ENTRIES,
  checkpointHash,
  laneForSmartShot,
  applyRow,
  runSmartQueryEngine,
};
