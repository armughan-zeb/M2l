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
 *
 * Elephant test (Dec 31 2026, frame 2010/3174 browser crash): the
 * freeze flag WAS set, yet resume reused 1/9 heroes and re-authored
 * 8, dropping all 4 finished chunks. Root cause: shot identity
 * included the editorial title/sub and the graded-asset path, which
 * are NOT stable across a restart. A fresh still asset carries no
 * `title` key, so the resolved shot keeps the planner title; the
 * media-checkpoint resume candidate explicitly sets title:'' (the
 * still's source title), overwriting the planner title. Every still
 * hero's shotHash therefore changed on resume and planHeroReuse
 * regenerated it — frozen only bypassed fallback-status regeneration,
 * never a hash mismatch. The one video hero reused because its
 * Commons source title IS checkpointed identically. The same title
 * drift also changed sectionContentHash, so chunk pruning dropped
 * finished chunks even where frames were unchanged.
 *
 * Fix contract (this revision):
 * - Shot identity is what the component was authored against and
 *   cannot be re-derived differently on resume: raw asset path,
 *   asset type, duration, canvas. Editorial title/sub (planner text
 *   vs media-source text, spread-order dependent) and the graded
 *   path (derived cache keyed by a history-dependent grade) are
 *   excluded — the component receives title/asset via props.
 * - Checkpoint entries carry the explicit shot identity fields, so a
 *   genuinely changed shot is detected field-by-field and only that
 *   hero regenerates, frozen or not.
 * - Legacy entries (hash only, computed with the volatile fields)
 *   cannot prove shot identity from the hash alone. When frozen
 *   (composition/chunks exist) and the plan matches, the freeze wins
 *   and the hero is reused identically; pre-freeze a mismatch still
 *   regenerates, since no chunks exist to lose.
 * - A 'generated' hero under freeze is reused as validated without
 *   re-validation: the composition already imports it and rendered
 *   frames with it, so re-validating can only flip the hero set
 *   under finished chunks.
 * - Section content hash likewise excludes title/sub and the graded
 *   path; chunks are kept by asset/layout/frames/component hash.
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
 * Identity of the shot a component was authored/validated against:
 * raw asset path, asset type, duration and canvas — the fields baked
 * into the codegen prompt and still validation. Editorial title/sub
 * are deliberately excluded: a fresh still asset has no title key
 * (planner title survives the resolved-shot spread) while the
 * media-checkpoint resume candidate sets title:'' (source title),
 * so the same shot hashes differently after a restart (elephant
 * test: 8/9 heroes re-authored under a set freeze flag). The graded
 * asset path is excluded for the same reason — it is a derived
 * cache path keyed by a history-dependent grade string. The
 * component receives asset/title via props, so neither change
 * invalidates the authored TSX. A genuine asset/type/duration/
 * canvas change still re-authors only that shot.
 */
function shotIdentity(shot, { width = 0, height = 0 } = {}) {
  const s = shot || {};
  return {
    assetPath: String(s.assetPath || ''),
    assetType: s.assetType === 'video' ? 'video' : 'image',
    dur: Math.max(0, Math.floor(Number(s.dur) || 0)),
    width: Number(width) || 0,
    height: Number(height) || 0,
  };
}

function shotContentHash(shot, opts = {}) {
  return hashObject(shotIdentity(shot, opts));
}

/**
 * Compare a checkpoint entry's explicit shot identity against the
 * current shot. Returns true/false when the entry carries identity
 * fields, null for legacy hash-only entries (identity unprovable —
 * the old hash mixed in volatile title/sub/graded-path fields).
 */
function entryShotMatches(entry, identity) {
  if (!entry || typeof entry !== 'object') return null;
  const hasIdentity = typeof entry.shotAssetPath === 'string'
    || typeof entry.shotAssetType === 'string'
    || Number.isFinite(Number(entry.shotDur));
  if (!hasIdentity) return null;
  return String(entry.shotAssetPath || '') === identity.assetPath
    && String(entry.shotAssetType || '') === identity.assetType
    && Math.floor(Number(entry.shotDur) || 0) === identity.dur
    && (Number(entry.shotWidth) || 0) === identity.width
    && (Number(entry.shotHeight) || 0) === identity.height;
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
    // Explicit shot identity: a changed shot is detected
    // field-by-field on resume, never inferred from a hash that
    // mixed in volatile editorial text (see header).
    shotAssetPath: shotIdentity(shot, { width, height }).assetPath,
    shotAssetType: shotIdentity(shot, { width, height }).assetType,
    shotDur: shotIdentity(shot, { width, height }).dur,
    shotWidth: Number(width) || 0,
    shotHeight: Number(height) || 0,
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
      // Shot identity: explicit fields when the entry carries them
      // (genuine change => regenerate only this hero, frozen or
      // not); hash equality for current-format entries; legacy
      // hash-only entries mixed volatile title/sub/graded-path into
      // the hash, so a mismatch there proves nothing about the shot.
      const identity = shotIdentity(shots[hero.shotIndex], { width, height });
      const explicitMatch = entryShotMatches(entry, identity);
      // Legacy hash formula (graded path + title + sub): accept it
      // when it still reproduces from the current shot (e.g. video
      // heroes whose source title is checkpointed identically), so
      // only truly unprovable entries fall through to freeze/pre-
      // freeze handling below.
      const cur = shots[hero.shotIndex] || {};
      const legacyHash = hashObject({
        assetPath: String(cur.gradedAssetPath || cur.assetPath || ''),
        assetType: identity.assetType,
        dur: identity.dur,
        title: String(cur.title || ''),
        sub: String(cur.sub || ''),
        width: identity.width,
        height: identity.height,
      });
      const hashMatch = !entry.shotHash || entry.shotHash === shotHash || entry.shotHash === legacyHash;
      let shotMatches;
      let shotWhy = 'shot content changed';
      if (legacy) shotMatches = true;
      else if (explicitMatch !== null) shotMatches = explicitMatch;
      else if (hashMatch) shotMatches = true;
      else if (frozen) {
        // Freeze wins over an unprovable legacy hash mismatch: a
        // composition/chunks already exist for this exact hero, and
        // re-authoring it is the elephant-test defect (title drift
        // alone flipped 8/9 shot hashes). New entries carry explicit
        // identity, so genuine changes are still caught above.
        shotMatches = true;
        shotWhy = 'legacy shot hash mismatch under freeze (volatile title/graded drift); frozen hero reused identical';
      } else shotMatches = false;
      if (!planMatches) why = 'hero plan changed';
      else if (!shotMatches) why = shotWhy;
      else if (entry.status === 'validated' || entry.status === 'generated') {
        if (!entry.code) why = 'checkpoint entry has no code';
        else if (entry.hash && entry.hash !== componentHash(entry.code)) why = 'component hash mismatch';
        else if (entry.status === 'validated') { action = 'reuse'; why = shotWhy.startsWith('legacy') ? shotWhy : 'validated component checkpoint'; }
        else if (frozen) {
          // Composition/render already exists importing this exact
          // component; re-validating can only flip it to fallback
          // and move section boundaries under finished chunks.
          action = 'reuse';
          why = 'frozen generated component (composition exists; no re-validation)';
        } else { action = 'validate'; why = 'codegen checkpointed, validation pending'; }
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
        // Frozen 'generated' reuses as validated: the composition
        // already imports it, so its shot keeps director_hero layout.
        status: action === 'reuse' && entry.status === 'generated' && frozen ? 'validated' : entry.status,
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
 * shot timing and the exact director component (by hash) for hero
 * shots. Editorial title/sub and the graded-asset path are excluded:
 * both drift across a restart without any frame changing (fresh
 * still keeps the planner title, media-checkpoint resume overwrites
 * it with the source title ''; the graded path is keyed by a
 * history-dependent grade). Including them dropped all 4 finished
 * elephant-test chunks on resume. Hero on-screen text identity is
 * already covered by directorComponentHash + the frozen blueprint.
 */
function sectionContentHash(section) {
  const shots = Array.isArray(section?.shots) ? section.shots : [];
  if (!shots.length) return '';
  return hashObject(shots.map((s) => ({
    assetPath: String(s?.assetPath || ''),
    layout: String(s?.layout || ''),
    from: Math.round(Number(s?.from) || 0),
    dur: Math.round(Number(s?.dur) || 0),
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
  if (entry.contentHash && wantHash) {
    if (entry.contentHash === wantHash) return true;
    // Legacy section hash (graded path + title + sub mixed in):
    // accept when it still reproduces from the current section, so
    // in-flight chunks survive the hash-format change. When title
    // drifted (elephant stills) it cannot reproduce — those chunks
    // were already unprovable under the old identity.
    const legacyHash = hashObject((Array.isArray(section.shots) ? section.shots : []).map((s) => ({
      assetPath: String(s?.assetPath || ''),
      gradedAssetPath: String(s?.gradedAssetPath || ''),
      layout: String(s?.layout || ''),
      from: Math.round(Number(s?.from) || 0),
      dur: Math.round(Number(s?.dur) || 0),
      title: String(s?.title || ''),
      sub: String(s?.sub || ''),
      directorComponentHash: String(s?.directorComponentHash || ''),
    })));
    return entry.contentHash === legacyHash;
  }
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
  shotIdentity,
  shotContentHash,
  heroCheckpointEntry,
  planHeroReuse,
  blueprintReusable,
  sectionContentHash,
  pruneCompletedChunks,
};
