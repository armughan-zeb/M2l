'use strict';

/**
 * Directed checkpoint identity + resume planning (Dec 30 2026, CZ078:
 * kept 9 render chunks, dropped 18 on resume).
 *
 * Root cause of CZ078: the directed blueprint checkpoint WAS reused,
 * but director-components.json only cached VALIDATED heroes (fallback
 * heroes were stored with code:''), so every resume re-codegenned all
 * fallback heroes (15 -> 4 -> 3; 357s + 245s of codegen). Each newly
 * validated hero flipped its shot layout to director_hero, which moved
 * the hybrid ffmpeg/Remotion section boundaries; chunk pruning keyed
 * sections by filename index + frame range + asset paths only, so 18
 * finished chunks no longer matched their owning section and were
 * dropped. The components checkpoint was also written only after ALL
 * codegen+validation finished (a crash mid-stage lost every authored
 * component), and cache hits required the component file to still
 * exist on disk even though the code itself was in the checkpoint.
 *
 * Fix contract implemented here (pure, testable):
 * - Every hero gets a stable planHash (blueprint treatment + concept)
 *   and shotHash (asset/type/duration/canvas). Authored TSX is stored
 *   with its content hash; reuse requires all three to match.
 * - Once a composition/render exists for the job the hero set is
 *   FROZEN: validated AND fallback heroes are reused identically with
 *   zero codegen, so section boundaries and chunks cannot move.
 *   Before the freeze, a failed-validation hero may regenerate (no
 *   chunks exist to lose yet); a 'generated' hero (codegen done,
 *   validation interrupted) re-validates without codegen.
 * - Render chunks carry a per-section content hash (assets, layouts,
 *   frames, director component hashes). Pruning keeps a chunk when a
 *   current section has the same frame range and content — even under
 *   a different section index (rename rescue) — and drops only
 *   genuinely changed sections.
 * - Blueprint reuse is keyed by title+narration (blueprintKey), not
 *   the volatile input digest (voice/captions/target changes must not
 *   replan art direction or re-reserve originality on resume).
 */

const crypto = require('node:crypto');

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function hashObject(value) {
  return sha256(stableStringify(value));
}

/** Identity of the art-direction inputs: title + narration only. */
function blueprintKey({ title = '', narration = '' } = {}) {
  return hashObject({ title: String(title || ''), narration: String(narration || '') });
}

function conceptHash(concept) {
  return concept ? hashObject(concept) : '';
}

function componentHash(code) {
  return code ? sha256(String(code)) : '';
}

/**
 * Stable identity of one hero's planned treatment. Volatile fields
 * (ms, attempts, neighbour grammar, editorial index after soundbite
 * remap) are excluded: they do not change the authored component's
 * validity. Intensity IS included — a graphic/light flip is a
 * different brief and must re-author (graphic-rest rule stays intact
 * for new plans; frozen jobs keep their saved intensity plan).
 */
function heroPlanHash(hero, concept) {
  const h = hero || {};
  return hashObject({
    planShotIndex: Number.isFinite(Number(h.planShotIndex)) ? Number(h.planShotIndex) : Number(h.shotIndex),
    intent: h.intent || '',
    role: h.role || '',
    intensity: h.intensity || 'graphic',
    visualIdea: h.visualIdea || '',
    visualGrammar: h.visualGrammar || '',
    onScreenText: h.onScreenText || '',
    subText: h.subText || '',
    data: h.data || {},
    zone: h.zone || '',
    focalZone: h.focalZone || '',
    maskMode: h.maskMode || '',
    cameraMotion: h.cameraMotion || '',
    transitionIn: h.transitionIn || '',
    animationChoreography: h.animationChoreography || '',
    conceptHash: conceptHash(concept),
  });
}

/**
 * Identity of the shot a component was authored/validated against.
 * The component receives the asset via props, but asset type, duration
 * and canvas were baked into the codegen prompt and still validation,
 * so a change in any of them re-authors only that shot.
 */
function shotContentHash(shot, { width = 0, height = 0 } = {}) {
  const s = shot || {};
  return hashObject({
    assetPath: String(s.gradedAssetPath || s.assetPath || ''),
    assetType: s.assetType === 'video' ? 'video' : 'image',
    dur: Math.max(0, Math.floor(Number(s.dur) || 0)),
    title: String(s.title || ''),
    sub: String(s.sub || ''),
    width: Number(width) || 0,
    height: Number(height) || 0,
  });
}

/** Serialize one hero result into the components checkpoint. */
function heroCheckpointEntry(hero, { concept = null, shot = null, width = 0, height = 0 } = {}) {
  const status = hero?.status || 'fallback';
  const code = (status === 'validated' || status === 'generated') ? String(hero.code || '') : '';
  return {
    planShotIndex: Number.isFinite(Number(hero?.planShotIndex)) ? Number(hero.planShotIndex) : Number(hero?.shotIndex),
    shotIndex: Number(hero?.shotIndex),
    intent: hero?.intent || '',
    intensity: hero?.intensity || 'graphic',
    visualIdea: hero?.visualIdea || '',
    status,
    reason: hero?.reason || '',
    attempts: hero?.attempts || 0,
    planHash: heroPlanHash(hero, concept),
    shotHash: shotContentHash(shot, { width, height }),
    hash: code ? componentHash(code) : '',
    code,
  };
}

/**
 * Decide, per hero, whether the checkpointed component is reused
 * identically, re-validated only, or regenerated. Pure.
 *
 * heroes: current plan (editorial shotIndex + planShotIndex set).
 * cachedHeroes: director-components.json heroes (may be legacy:
 *   no planShotIndex/planHash/shotHash — matched by editorial
 *   shotIndex + visualIdea, validated code still reused).
 * frozen: a composition/render already exists for this job; the hero
 *   set (including fallbacks) must not change under finished chunks.
 */
function planHeroReuse({ heroes = [], cachedHeroes = [], concept = null, shots = [], width = 0, height = 0, frozen = false } = {}) {
  const byPlan = new Map();
  const byEditorial = new Map();
  for (const entry of Array.isArray(cachedHeroes) ? cachedHeroes : []) {
    if (!entry || typeof entry !== 'object') continue;
    if (Number.isFinite(Number(entry.planShotIndex))) byPlan.set(Number(entry.planShotIndex), entry);
    if (Number.isFinite(Number(entry.shotIndex))) byEditorial.set(Number(entry.shotIndex), entry);
  }
  const reuse = [];
  const validateOnly = [];
  const generate = [];
  const decisions = [];
  for (const hero of heroes) {
    const planShotIndex = Number.isFinite(Number(hero.planShotIndex)) ? Number(hero.planShotIndex) : Number(hero.shotIndex);
    const planHash = heroPlanHash(hero, concept);
    const shotHash = shotContentHash(shots[hero.shotIndex], { width, height });
    let entry = byPlan.get(planShotIndex) || null;
    let legacy = false;
    if (!entry) {
      const cand = byEditorial.get(Number(hero.shotIndex));
      if (cand && !Number.isFinite(Number(cand.planShotIndex))) { entry = cand; legacy = true; }
    }
    let action = 'generate';
    let why = 'no checkpoint entry';
    if (entry) {
      const planMatches = legacy
        ? String(entry.visualIdea || '') === String(hero.visualIdea || '')
        : entry.planHash === planHash;
      const shotMatches = legacy || !entry.shotHash ? true : entry.shotHash === shotHash;
      if (!planMatches) why = 'hero plan changed';
      else if (!shotMatches) why = 'shot content changed';
      else if (entry.status === 'validated' || entry.status === 'generated') {
        if (!entry.code) why = 'checkpoint entry has no code';
        else if (entry.hash && entry.hash !== componentHash(entry.code)) why = 'component hash mismatch';
        else if (entry.status === 'validated') { action = 'reuse'; why = 'validated component checkpoint'; }
        else { action = 'validate'; why = 'codegen checkpointed, validation pending'; }
      } else if (entry.status === 'fallback') {
        if (frozen) { action = 'reuse'; why = 'frozen fallback (render exists; hero set must not move)'; }
        else why = 'failed validation before render freeze; regenerate';
      } else {
        why = `unknown checkpoint status ${entry.status || '(none)'}`;
      }
    }
    const decided = {
      ...hero,
      planShotIndex,
      planHash,
      shotHash,
      ...(action !== 'generate' ? {
        status: entry.status,
        code: entry.code || '',
        hash: entry.code ? componentHash(entry.code) : '',
        reason: entry.reason || '',
        attempts: entry.attempts || 0,
        cached: true,
      } : {}),
    };
    decisions.push({ planShotIndex, shotIndex: hero.shotIndex, action, why });
    if (action === 'reuse') reuse.push(decided);
    else if (action === 'validate') validateOnly.push(decided);
    else generate.push(decided);
  }
  return { reuse, validateOnly, generate, decisions };
}

/**
 * May the saved directed blueprint be reused without replanning (and
 * without touching the originality reservation)? Keyed by
 * title+narration; legacy blueprints fall back to the input digest.
 * Genre must match and every concept shot must still exist.
 */
function blueprintReusable(saved, { key = '', inputDigest = '', genreId = '', shotCount = 0 } = {}) {
  if (!saved || typeof saved !== 'object' || !saved.concept) return false;
  if (genreId && saved.genreId && saved.genreId !== genreId) return false;
  const keyMatches = saved.blueprintKey
    ? saved.blueprintKey === key
    : Boolean(inputDigest) && saved.digest === inputDigest;
  if (!keyMatches) return false;
  const shots = Array.isArray(saved.concept.shots) ? saved.concept.shots : [];
  if (!shots.length) return false;
  if (shotCount > 0 && shots.some((s) => !(Number(s?.shotIndex) >= 0 && Number(s.shotIndex) < shotCount))) return false;
  return true;
}

/**
 * Content identity of one render section: frame range is checked
 * separately; this covers what the frames SHOW — assets, layouts,
 * shot timing, on-screen text fields and the exact director
 * component (by hash) for hero shots. Volatile fields excluded.
 */
function sectionContentHash(section) {
  const shots = Array.isArray(section?.shots) ? section.shots : [];
  if (!shots.length) return '';
  return hashObject(shots.map((s) => ({
    assetPath: String(s?.assetPath || ''),
    gradedAssetPath: String(s?.gradedAssetPath || ''),
    layout: String(s?.layout || ''),
    from: Math.round(Number(s?.from) || 0),
    dur: Math.round(Number(s?.dur) || 0),
    title: String(s?.title || ''),
    sub: String(s?.sub || ''),
    directorComponentHash: String(s?.directorComponentHash || ''),
  })));
}

function sectionHasDirectorHero(section) {
  return (Array.isArray(section?.shots) ? section.shots : [])
    .some((s) => s?.layout === 'director_hero' || s?.directorComponentHash);
}

function entryMatchesSection(entry, section) {
  if (!entry || !section) return false;
  if (Number(section.start) !== Number(entry.start) || Number(section.end) !== Number(entry.end)) return false;
  const wantHash = sectionContentHash(section);
  if (entry.contentHash && wantHash) return entry.contentHash === wantHash;
  const wantAssets = (Array.isArray(section.shots) ? section.shots : []).map((x) => x?.assetPath || '');
  const haveAssets = Array.isArray(entry.shots) ? entry.shots.map(String) : null;
  if (wantAssets.length === 0) return haveAssets === null || haveAssets.length === 0;
  if (!haveAssets || haveAssets.length !== wantAssets.length) return false;
  if (!haveAssets.every((a, i) => a === wantAssets[i])) return false;
  // Legacy entry (no content hash): assets alone cannot prove the
  // director component/layout inside the chunk is current, so a
  // section containing a hero must re-render once under the new
  // checkpoint format. Non-hero sections keep the VE017 behaviour.
  if (!entry.contentHash && sectionHasDirectorHero(section)) return false;
  return true;
}

/**
 * Prune a saved render checkpoint to chunks whose content still
 * matches a current section. A chunk whose section moved to a
 * different index (boundary shift from a layout/mode flip) but kept
 * the same frame range and content is rescued by rename instead of
 * dropped. Pure: (completed, sections) -> { kept, dropped, renames }.
 * kept is keyed by the CURRENT section's chunk filename.
 */
function pruneCompletedChunks(completed, sections) {
  const entries = Object.entries(completed || {})
    .filter(([name]) => /^chunk_\d+\.mp4$/.test(name));
  const used = new Set();
  const kept = {};
  const renames = [];
  const ordered = [...(sections || [])].sort((a, b) => Number(a?.index) - Number(b?.index));
  for (const section of ordered) {
    const wantName = `chunk_${String(section.index).padStart(4, '0')}.mp4`;
    const matches = entries.filter(([name, entry]) => !used.has(name) && entryMatchesSection(entry, section));
    if (!matches.length) continue;
    const [name, entry] = matches.find(([n]) => n === wantName) || matches[0];
    used.add(name);
    kept[wantName] = {
      ...entry,
      start: section.start,
      end: section.end,
      shots: (Array.isArray(section.shots) ? section.shots : []).map((x) => x?.assetPath || ''),
      ...(sectionContentHash(section) ? { contentHash: sectionContentHash(section) } : {}),
    };
    if (name !== wantName) renames.push({ from: name, to: wantName });
  }
  const dropped = entries.map(([name]) => name).filter((name) => !used.has(name));
  return { kept, dropped, renames };
}

module.exports = {
  stableStringify,
  blueprintKey,
  conceptHash,
  componentHash,
  heroPlanHash,
  shotContentHash,
  heroCheckpointEntry,
  planHeroReuse,
  blueprintReusable,
  sectionContentHash,
  pruneCompletedChunks,
};
