'use strict';
/**
 * Graphic intensity / visual rest (Dec 30 2026, Armughan order:
 * "no need to use the graphics on each and every scene, rest some
 * scenes, where its not needed").
 *
 * Every shot gets an intensity before art direction:
 *  - graphic: full directed treatment (opening, key stat/fact,
 *    map/diagram, reveal, section transition, closing)
 *  - light:   minimal label only (name/place/date), media leads
 *  - rest:    clean media hold, NO overlay graphics — emotional /
 *             beauty / action / clip-led / soundbite scenes breathe
 *
 * Enforced in code, not prompt-only: genre target share for full
 * graphics, max consecutive graphic scenes, max non-graphic run,
 * weakest graphic scenes demoted first. Deterministic scoring.
 * Kill-switch: MUSE_DOCUMENTARY_GRAPHIC_REST=0 (all-graphic legacy).
 */

const GENRE_GRAPHIC_SHARE = {
  wildlife_nature: 0.40,
  discovery_lost: 0.45,
  space_science: 0.45,
  history_royal: 0.50,
  general: 0.50,
  engineering_transport: 0.55,
  photo_archival: 0.55,
  sport_motor: 0.55,
  crime_mystery: 0.60,
  tech: 0.60,
  celebrity_culture: 0.60,
  gaming_gta: 0.65,
};

function graphicRestEnabled(env = process.env) {
  const raw = String(env.MUSE_DOCUMENTARY_GRAPHIC_REST ?? '').trim().toLowerCase();
  return !(raw === '0' || raw === 'off' || raw === 'false');
}

/** How much a shot earns full graphics. Higher = graphic. */
function graphicScore(shot, index, total) {
  const s = shot || {};
  if (s.soundbite) return -100;
  const text = `${s.title || ''} ${s.sub || ''} ${s.narration || s.text || ''} ${s.query || ''}`.toLowerCase();
  let score = 0;
  if (index === 0) score += 50; // opening earns graphics
  if (index === total - 1 && total > 2) score += 40; // closing
  if (/\d/.test(text)) score += 18; // stat / date / measurement
  if (/\b(map|route|diagram|compare|comparison|versus|vs\.?|timeline|record|first|biggest|largest|fastest|population|percent|million|billion|km|metres|meters|kg|degrees)\b/.test(text)) score += 16;
  if (/\b(reveal|secret|truth|discovered|evidence|proof|result|answer)\b/.test(text)) score += 10;
  if (s.kind === 'graphic' || s.assetType === 'graphic') score += 20;
  // Rest signals: beauty/emotion/action, clip-led scenes breathe.
  if (/\b(beautiful|silent|silence|dawn|dusk|sunset|sunrise|hunting|chase|running|swimming|flying|grazing|sleeping|mother|cub|calf|alone|vast|quiet|still|watch|waits|waiting)\b/.test(text)) score -= 14;
  if (s.kind === 'video' || s.assetType === 'video' || s.clipQuery) score -= 6; // footage-led
  if (s.kind === 'image' || s.assetType === 'image') score += 4; // stills need treatment more
  // Slight spread preference: avoid clustering picks at one end.
  score += Math.sin((index + 1) * 2.399963) * 2;
  return score;
}

/**
 * Plan intensity for every shot.
 * opts: { genreId, durationSec, mode ('long'|'short'), env }
 * Returns { intensities: ['graphic'|'light'|'rest',...], counts,
 *           targetGraphicShare, maxConsecutiveGraphic }
 */
function planGraphicIntensity(shots, opts = {}) {
  const list = Array.isArray(shots) ? shots : [];
  const total = list.length;
  const env = opts.env || process.env;
  const isShort = opts.mode === 'short' || (Number(opts.durationSec) > 0 && Number(opts.durationSec) <= 75 && opts.mode !== 'long');
  let share = GENRE_GRAPHIC_SHARE[opts.genreId] ?? 0.5;
  if (isShort) share = Math.min(0.75, share + 0.2); // shorts denser
  const override = Number(env.MUSE_DOCUMENTARY_GRAPHIC_SHARE);
  if (Number.isFinite(override) && override > 0 && override <= 1) share = override;
  const maxConsecutiveGraphic = opts.genreId === 'wildlife_nature' || opts.genreId === 'discovery_lost' ? 2 : 3;

  if (!total) return { intensities: [], counts: { graphic: 0, light: 0, rest: 0 }, targetGraphicShare: share, maxConsecutiveGraphic };
  if (!graphicRestEnabled(env) || total <= 3) {
    const intensities = list.map((s) => (s?.soundbite ? 'rest' : 'graphic'));
    return { intensities, counts: countOf(intensities), targetGraphicShare: share, maxConsecutiveGraphic };
  }

  const scores = list.map((s, i) => graphicScore(s, i, total));
  const eligible = list.map((s, i) => i).filter((i) => !list[i]?.soundbite);
  // Full-graphic count: genre share of all shots, at least opener
  // (+closing on longer films), never every eligible shot when the
  // film is long enough to rest (keep >=25% non-graphic, >=2 rest/light).
  let graphicTarget = Math.round(total * share);
  graphicTarget = Math.max(total >= 6 ? 2 : 1, graphicTarget);
  const maxGraphic = Math.max(1, eligible.length - Math.max(2, Math.round(total * 0.25)));
  graphicTarget = Math.min(graphicTarget, maxGraphic);

  const ranked = [...eligible].sort((a, b) => scores[b] - scores[a] || a - b);
  const graphic = new Set();
  const runAt = (set, idx) => {
    let run = 1;
    for (let i = idx - 1; i >= 0 && set.has(i); i -= 1) run += 1;
    for (let i = idx + 1; i < total && set.has(i); i += 1) run += 1;
    return run;
  };
  // Forced anchors first (opener, closing), then strongest earners,
  // respecting the consecutive cap — weakest would-be graphics are
  // simply never picked (demoted to light/rest below).
  const anchors = [eligible[0], eligible[eligible.length - 1]].filter((v, i, a) => v !== undefined && a.indexOf(v) === i);
  for (const i of anchors) {
    if (graphic.size < graphicTarget) graphic.add(i);
  }
  for (const i of ranked) {
    if (graphic.size >= graphicTarget) break;
    if (graphic.has(i)) continue;
    if (runAt(graphic, i) > maxConsecutiveGraphic) continue;
    graphic.add(i);
  }
  // Fill remaining target ignoring cap only if cap starved the film
  // (tiny shot counts), still weakest-last.
  for (const i of ranked) {
    if (graphic.size >= graphicTarget) break;
    graphic.add(i);
  }
  // No long dead stretches: a non-graphic run > 4 promotes its
  // strongest shot to graphic (swap out weakest graphic elsewhere
  // if already at/over target and that graphic is not an anchor).
  for (let start = 0; start < total;) {
    if (graphic.has(start) || list[start]?.soundbite) { start += 1; continue; }
    let end = start;
    while (end < total && !graphic.has(end) && !list[end]?.soundbite) end += 1;
    if (end - start > 4) {
      const best = [...Array(end - start).keys()].map((k) => start + k)
        .sort((a, b) => scores[b] - scores[a])[0];
      if (graphic.size >= graphicTarget) {
        const weakest = [...graphic].filter((i) => !anchors.includes(i))
          .sort((a, b) => scores[a] - scores[b])[0];
        if (weakest !== undefined && scores[best] > scores[weakest]) graphic.delete(weakest);
      }
      graphic.add(best);
    }
    start = end;
  }

  // Light labels: next strongest non-graphic shots that carry a
  // name/place/date worth labelling, ~20% of shots, never adjacent
  // to another light if avoidable. Rest: everything else.
  const lightTarget = Math.min(
    Math.round(total * 0.2),
    Math.max(0, eligible.length - graphic.size - Math.max(1, Math.round(total * 0.2))),
  );
  const light = new Set();
  for (const i of ranked) {
    if (light.size >= lightTarget) break;
    if (graphic.has(i)) continue;
    if (light.has(i - 1) || light.has(i + 1)) continue;
    light.add(i);
  }
  for (const i of ranked) {
    if (light.size >= lightTarget) break;
    if (!graphic.has(i)) light.add(i);
  }

  const intensities = list.map((s, i) => {
    if (s?.soundbite) return 'rest';
    if (graphic.has(i)) return 'graphic';
    if (light.has(i)) return 'light';
    return 'rest';
  });
  return { intensities, counts: countOf(intensities), targetGraphicShare: share, maxConsecutiveGraphic, scores };
}

function countOf(intensities) {
  const counts = { graphic: 0, light: 0, rest: 0 };
  for (const v of intensities) counts[v] = (counts[v] || 0) + 1;
  return counts;
}

/**
 * Enforce intensity on an art-director blueprint: shots the plan
 * marked rest are removed from directed treatments even if the
 * model returned them; light/graphic tags are stamped from the
 * plan (model cannot upgrade a rest scene). Returns kept shots.
 */
function enforceIntensity(conceptShots, intensityPlan) {
  const intensities = intensityPlan?.intensities || [];
  return (Array.isArray(conceptShots) ? conceptShots : [])
    .filter((s) => intensities[s.shotIndex] !== 'rest')
    .map((s) => ({ ...s, intensity: intensities[s.shotIndex] || s.intensity || 'graphic' }));
}

module.exports = {
  GENRE_GRAPHIC_SHARE,
  graphicRestEnabled,
  graphicScore,
  planGraphicIntensity,
  enforceIntensity,
  countOf,
};
