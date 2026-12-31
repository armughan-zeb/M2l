'use strict';

/**
 * Director edit (Dec 27 2026, user order: "optimize it the best balanced").
 *
 * The documentary editor picks from 15 fixed layouts / 8 style grammars;
 * at scale that reads templated. This stage adds bespoke hero scenes:
 *   1. ONE LLM blueprint call picks hero beats and describes a unique
 *      visual idea per beat (data only from the script).
 *   2. Parallel LLM codegen writes a self-contained Remotion component
 *      per hero scene (bounded concurrency, one retry, hard timeouts).
 *   3. Cheap-first validation: static scan -> esbuild compile ->
 *      one bundle + 3 still frames per hero at 1/4 scale + black check.
 *   4. Any failure falls back to the existing layout engine for that
 *      shot, disclosed in the manifest. Production never stalls on it.
 *
 * Balanced budget: hero scenes scale with duration (short 4, 10-min
 * long ~10, cap 12); the rest of the video keeps the ffmpeg/Remotion
 * split untouched. Kill-switch: MUSE_DOCUMENTARY_DIRECTOR=0.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const log = require('./log');
const { sanitizeFrameText } = require('./variation');
const { genrePromptBlock, genreViolations } = require('./genreStyle');
const { tasteGate } = require('./directedQuality');

const HERO_INTENTS = [
  'hook', 'turning_point', 'number', 'place', 'person', 'climax', 'closing', 'evidence',
];

const SAFE_ZONES = [
  'upper_left', 'upper_right', 'mid_left', 'mid_right', 'center', 'lower_left', 'lower_right',
];

function directorEnabled(env = process.env) {
  const raw = String(env.MUSE_DOCUMENTARY_DIRECTOR ?? '').trim().toLowerCase();
  if (raw === '0' || raw === 'off' || raw === 'false') return false;
  if (raw === '1' || raw === 'on' || raw === 'true') return true;
  return true; // default ON (proof-gated; see director-edit proof report)
}

/** Adaptive hero budget: bespoke scenes scale with duration, cap 12. */
function heroBudget(durationSec, shotCount = 0) {
  const dur = Math.max(0, Number(durationSec) || 0);
  let budget;
  if (dur <= 75) budget = 4;
  else if (dur <= 180) budget = 6;
  else if (dur <= 420) budget = 8;
  else if (dur <= 900) budget = 10;
  else budget = 12;
  const shots = Math.floor(Number(shotCount) || 0);
  if (shots > 0) budget = Math.min(budget, Math.max(1, Math.ceil(shots / 3)));
  return budget;
}

const NUMBER_RE = /\b(1[0-9]{3}|20[0-9]{2}|[$£€]?\d+(?:\.\d+)?\s?(?:%|M|B|K|MPH|KM|TONS|YEARS|MILES|SECONDS)|[0-9]{1,3}(?:,[0-9]{3})+)\b/i;
const TURNING_RE = /\b(but|then|until|suddenly|instead|however|finally|never|first|last|only|secret|truth|died|killed|vanished|discovered|revealed)\b/i;

/** Score a shot for bespoke treatment; only high-value beats qualify. */
function heroScore(shot, index, total) {
  let score = 0;
  const text = `${shot?.title || ''} ${shot?.sub || ''} ${shot?.query || ''}`;
  if (index === 0) score += 5;
  if (index === 1) score += 2;
  if (index === total - 1) score += 4;
  if (NUMBER_RE.test(text)) score += 3;
  if (TURNING_RE.test(text)) score += 2;
  const layout = String(shot?.layout || '');
  if (['stat_counter', 'data_chart', 'map_route', 'chronology_timeline', 'contrast_comparison', 'process_diagram'].includes(layout)) score += 3;
  if (['kinetic_title', 'impact_slab', 'chapter_slate', 'evidence_bracket', 'framed_archival'].includes(layout)) score += 2;
  if (shot?.soundbite) score -= 10; // speech scenes keep their own treatment
  return score;
}

/**
 * Pick hero candidate shot indices: highest scores, spread across the
 * timeline (no two adjacent unless the video is tiny), hook + closing
 * always candidates when budget allows.
 */
function selectHeroCandidates(shots, budget) {
  const list = Array.isArray(shots) ? shots : [];
  const cap = Math.max(0, Math.floor(Number(budget) || 0));
  if (!list.length || cap === 0) return [];
  const scored = list
    .map((shot, index) => ({ index, score: heroScore(shot, index, list.length) }))
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const picked = [];
  for (const cand of scored) {
    if (picked.length >= cap) break;
    if (list.length > 6 && picked.some((p) => Math.abs(p - cand.index) <= 1)) continue;
    picked.push(cand.index);
  }
  // Fill remaining budget with best remaining even if adjacent.
  if (picked.length < cap) {
    for (const cand of scored) {
      if (picked.length >= cap) break;
      if (!picked.includes(cand.index)) picked.push(cand.index);
    }
  }
  return picked.sort((a, b) => a - b);
}

// --- Anti-repeat history -------------------------------------------------

function ideaTokens(idea) {
  return new Set(
    String(idea || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)
      .filter((w) => w.length > 3)
  );
}

function ideaSimilarity(a, b) {
  const ta = ideaTokens(a);
  const tb = ideaTokens(b);
  if (!ta.size || !tb.size) return 0;
  let hit = 0;
  for (const w of ta) if (tb.has(w)) hit += 1;
  return hit / Math.min(ta.size, tb.size);
}

function isRepeatIdea(idea, recentIdeas, threshold = 0.6) {
  return (Array.isArray(recentIdeas) ? recentIdeas : [])
    .some((recent) => ideaSimilarity(idea, recent) >= threshold);
}

function directorHistoryPath(channelName, baseDir) {
  const slug = String(channelName || 'default').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'default';
  return path.join(baseDir, `director-history-${slug}.json`);
}

function readDirectorHistory(filePath) {
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(data?.ideas) ? data.ideas.filter((i) => typeof i === 'string') : [];
  } catch {
    return [];
  }
}

function appendDirectorHistory(filePath, ideas, keep = 60) {
  const clean = (Array.isArray(ideas) ? ideas : []).map((i) => String(i || '').trim()).filter(Boolean);
  if (!clean.length) return readDirectorHistory(filePath);
  const next = [...readDirectorHistory(filePath), ...clean].slice(-keep);
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ ideas: next, updatedAt: new Date().toISOString() }, null, 2));
    fs.renameSync(tmp, filePath);
  } catch (error) {
    log.warn(`[director] history write failed (${error.message}); anti-repeat continues in-memory only`);
  }
  return next;
}

// --- Blueprint ------------------------------------------------------------

const BLUEPRINT_SCHEMA = {
  type: 'object',
  properties: {
    heroes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          shotIndex: { type: 'integer' },
          intent: { type: 'string', enum: HERO_INTENTS },
          visualIdea: { type: 'string' },
          onScreenText: { type: 'string' },
          subText: { type: 'string' },
          data: { type: 'object' },
          mediaNeed: { type: 'string' },
          zone: { type: 'string', enum: SAFE_ZONES },
        },
        required: ['shotIndex', 'intent', 'visualIdea', 'onScreenText'],
      },
    },
  },
  required: ['heroes'],
};

function buildBlueprintMessages({ title, scriptText, shots, candidateIndices, budget, recentIdeas = [], channelName = '', genreStyle = null }) {
  const candidates = (candidateIndices || []).map((i) => {
    const s = shots[i] || {};
    return `shot ${i}: beat=${s.beat || ''} title="${s.title || ''}" sub="${s.sub || ''}" query="${s.query || ''}" layout=${s.layout || ''}`;
  }).join('\n');
  const recent = recentIdeas.slice(-25).map((i) => `- ${i}`).join('\n');
  return [
    {
      role: 'system',
      content: [
        'You are the director-editor of a faceless documentary channel. You plan bespoke hero scenes: unique motion-graphic treatments invented for THIS video only, never generic templates.',
        'Rules: data (dates, numbers, places, names) ONLY from the script — invent nothing. Never put beat/section labels (hook, intro, climax) on screen. Each visual idea must be buildable in Remotion with one media asset (clip or still) plus text/graphics/SVG.',
        genrePromptBlock(genreStyle),
        recent ? `FORBIDDEN recent visual ideas on this channel (do not repeat or closely imitate):\n${recent}` : '',
      ].filter(Boolean).join('\n'),
    },
    {
      role: 'user',
      content: [
        `Title: ${title || 'Documentary'}${channelName ? `\nChannel: ${channelName}` : ''}`,
        `Pick up to ${budget} hero scenes from these candidate shots only:\n${candidates}`,
        'For each: shotIndex, intent, visualIdea (one concrete sentence describing the unique treatment), onScreenText (short, punchy, from script facts), subText (optional), data (object of script facts used, e.g. {"year":"1964","place":"Buckingham Palace"}), mediaNeed (specific media query for this scene), zone.',
        `Script:\n${String(scriptText || '').slice(0, 12000)}`,
      ].join('\n\n'),
    },
  ];
}

function normalizeBlueprint(raw, { candidateIndices = [], budget = 0, recentIdeas = [], genreStyle = null } = {}) {
  const heroesRaw = Array.isArray(raw?.heroes) ? raw.heroes : [];
  const allowed = new Set(candidateIndices);
  const seen = new Set();
  const heroes = [];
  const dropped = [];
  for (const h of heroesRaw) {
    const shotIndex = Math.floor(Number(h?.shotIndex));
    const visualIdea = String(h?.visualIdea || '').trim().slice(0, 400);
    if (!allowed.has(shotIndex) || seen.has(shotIndex) || !visualIdea) {
      dropped.push({ shotIndex, reason: 'invalid or duplicate candidate' });
      continue;
    }
    const violations = genreViolations(visualIdea, genreStyle);
    if (violations.length) {
      dropped.push({ shotIndex, reason: `cross-genre visual idea for ${genreStyle.id}: ${violations.join(', ')}` });
      continue;
    }
    if (isRepeatIdea(visualIdea, recentIdeas)) {
      dropped.push({ shotIndex, reason: 'repeat of recent channel visual idea' });
      continue;
    }
    if (heroes.some((x) => isRepeatIdea(visualIdea, [x.visualIdea]))) {
      dropped.push({ shotIndex, reason: 'duplicate idea within blueprint' });
      continue;
    }
    seen.add(shotIndex);
    const data = {};
    if (h.data && typeof h.data === 'object' && !Array.isArray(h.data)) {
      for (const [k, v] of Object.entries(h.data).slice(0, 8)) {
        if (typeof v === 'string' || typeof v === 'number') {
          data[String(k).slice(0, 40)] = sanitizeFrameText(String(v).slice(0, 80));
        }
      }
    }
    heroes.push({
      shotIndex,
      intent: HERO_INTENTS.includes(h.intent) ? h.intent : 'evidence',
      visualIdea,
      onScreenText: sanitizeFrameText(String(h.onScreenText || '').slice(0, 90)),
      subText: sanitizeFrameText(String(h.subText || '').slice(0, 140)),
      data,
      mediaNeed: String(h.mediaNeed || '').trim().slice(0, 160),
      zone: SAFE_ZONES.includes(h.zone) ? h.zone : 'upper_left',
    });
    if (heroes.length >= Math.max(0, budget)) break;
  }
  return { heroes: heroes.sort((a, b) => a.shotIndex - b.shotIndex), dropped };
}

// --- Component codegen -----------------------------------------------------

function buildComponentMessages({ hero, shot, visualDNA, width, height, fps, previousError = '', genreStyle = null }) {
  const dna = visualDNA || {};
  const palette = dna.palette || {};
  const fonts = dna.fonts || {};
  return [
    {
      role: 'system',
      content: [
        'You write ONE self-contained Remotion component in TypeScript/TSX. Output ONLY code, no markdown fences, no explanation.',
        'Contract: `export const HeroScene: React.FC<any> = (props) => {...}`. Props: assetPath (string, public-relative), assetType ("video"|"image"), title, sub, data (object), palette, fonts, zone, durationInFrames, width, height.',
        'Imports allowed ONLY from "react", "remotion", and "../directed/primitives" (low-level math/geometry/scale primitives: clamp, easeOutCubic, easeInOutQuad, interpolateClamped, measureTextBox, rectMask, polygonMask, computeCropFrame, cameraMatrix, pathLengthDash, linearScale, bandScale, mercatorProject). No finished templates/cards exist to reuse — invent the composition. Use useCurrentFrame, useVideoConfig, interpolate, spring, AbsoluteFill, Sequence, Img, OffthreadVideo (muted), staticFile(assetPath) for media.',
        'Forbidden: fetch, fs, process, require, eval, Function, timers, window, document, external URLs, dangerouslySetInnerHTML, Math.random, Date.now, dynamic import.',
        hero.intensity === 'light'
          ? 'LIGHT-LABEL SCENE (visual rest): media leads full-bleed with slow camera motion; add ONLY one minimal label (name/place/date) in the film label style with a small motif mark. No panels, no counters, no diagrams, no headline hierarchy. Quiet, brief fade in/out. Anything more fails the rest brief.'
          : 'QUALITY BAR (a taste gate rejects generic work and sends it back): a complete layered composition. Required layers: (1) media treatment — grade/filter, crop, camera scale/pan, mask or frame geometry; (2) the film graphic-system motif transformed for THIS shot (rules, registration marks, plates, diagrams, annotations invented from the subject world); (3) three-level typographic hierarchy (micro label / display headline / body or data line) in the exact film fonts; (4) a data or evidence element (counter, bar, scale, timeline, comparison, annotation) using ONLY script facts; (5) choreography — staggered entry, hold with subtle continuous motion, exit. FORBIDDEN generic forms: single rounded card + title, bottom-third caption bar, centred text on plain gradient, plain lower-third. Text readable at phone size, guaranteed contrast (scrim/shadow if media busy). Never beat labels, never display intent/zone words. Fill the full frame.',
        `Canvas ${width}x${height} at ${fps}fps. Palette: ${JSON.stringify(palette)}. Fonts: display=${fonts.display || 'Archivo Black, sans-serif'} body=${fonts.body || 'Inter, sans-serif'} mono=${fonts.mono || 'inherit'}. Use ONLY this palette and these fonts.`,
        genrePromptBlock(genreStyle || dna.genreStyle),
        previousError ? `Your previous attempt failed validation: ${previousError}. Fix it.` : '',
      ].filter(Boolean).join('\n'),
    },
    {
      role: 'user',
      content: [
        `Visual idea: ${hero.visualIdea}`,
        hero.visualGrammar ? `Visual grammar (invented for this film): ${hero.visualGrammar}. Mask: ${hero.maskMode || ''}. Camera: ${hero.cameraMotion || ''}. Transition in: ${hero.transitionIn || ''}. Choreography: ${hero.animationChoreography || ''}.` : '',
        hero.conceptName ? `Film concept: ${hero.conceptName} — motion: ${hero.motionPersonality || ''}; transitions: ${hero.transitionLanguage || ''}; surface: ${hero.surfaceMode || ''}.` : '',
        hero.graphicSystem ? `Film graphic system (transform it, do not repeat a previous shot layout): motif=${hero.graphicSystem.motif || ''}; grid=${hero.graphicSystem.grid || ''}; ornament=${hero.graphicSystem.ornament || ''}; label_style=${hero.graphicSystem.labelStyle || ''}; data_style=${hero.graphicSystem.dataStyle || ''}; media_treatment=${hero.graphicSystem.mediaTreatment || ''}.` : '',
        hero.role ? `Shot role: ${hero.role}. Focal zone: ${hero.focalZone || hero.zone || ''} — compose INTO that zone, keep the opposite side for media breathing room.` : '',
        hero.neighbourGrammar ? `Neighbouring shot grammar to differ from structurally: ${hero.neighbourGrammar}.` : '',
        `Intent: ${hero.intent}. Zone: ${hero.zone}.`,
        `On-screen text: "${hero.onScreenText}"${hero.subText ? ` Sub: "${hero.subText}"` : ''}`,
        `Data (script facts only): ${JSON.stringify(hero.data || {})}`,
        `Media: assetType=${shot?.assetType || 'image'} (assetPath passed via props). Shot title="${shot?.title || ''}" sub="${shot?.sub || ''}".`,
        'Write the component now.',
      ].join('\n'),
    },
  ];
}

function extractComponentCode(raw) {
  let text = String(raw || '').trim();
  const fenced = text.match(/```(?:tsx|ts|jsx|js)?\s*\r?\n([\s\S]*?)\r?\n```/);
  if (fenced) text = fenced[1].trim();
  return text;
}

const FORBIDDEN_PATTERNS = [
  [/\bfetch\s*\(/, 'fetch'],
  [/\brequire\s*\(/, 'require'],
  [/\bprocess\s*\./, 'process'],
  [/\beval\s*\(/, 'eval'],
  [/\bFunction\s*\(/, 'Function constructor'],
  [/\bsetTimeout\b|\bsetInterval\b/, 'timers'],
  [/\bwindow\s*\./, 'window'],
  [/\bdocument\s*\./, 'document'],
  [/dangerouslySetInnerHTML/, 'dangerouslySetInnerHTML'],
  [/https?:\/\//, 'external URL'],
  [/from\s+['"](?:fs|node:|child_process|os|path|http|https|net)['"]/, 'node builtin import'],
  [/__dirname|__filename/, 'filesystem path'],
  [/\bMath\.random\s*\(/, 'Math.random'],
  [/\bDate\.now\s*\(/, 'Date.now'],
  [/\bimport\s*\(/, 'dynamic import'],
];

function staticScanComponent(code, genreStyle = null) {
  const text = String(code || '');
  const problems = [];
  const violations = genreViolations(text, genreStyle);
  if (violations.length) problems.push(`cross-genre style for ${genreStyle.id}: ${violations.join(', ')}`);
  if (text.length < 200) problems.push('component too small');
  if (text.length > 30000) problems.push('component too large');
  if (!/export\s+const\s+HeroScene/.test(text)) problems.push('missing export const HeroScene');
  const imports = [...text.matchAll(/import[\s\S]*?from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  for (const source of imports) {
    if (!['react', 'remotion', '@vidzeo/directed-primitives', '../directed/primitives'].includes(source)) problems.push(`disallowed import: ${source}`);
  }
  for (const [re, label] of FORBIDDEN_PATTERNS) {
    if (re.test(text)) problems.push(`forbidden: ${label}`);
  }
  return { ok: problems.length === 0, problems };
}

/** Cheap compile check via the template project's esbuild (transpile only). */
function compileCheckComponent(code, projectDir) {
  try {
    const esbuildPath = require.resolve('esbuild', { paths: [projectDir] });
    const esbuild = require(esbuildPath);
    esbuild.transformSync(String(code || ''), { loader: 'tsx', target: 'es2020' });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error?.message || error).slice(0, 300) };
  }
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length || 1)) }, async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

function withTimeout(promise, timeoutMs, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Generate + scan + compile-check hero components in parallel.
 * infer: async ({operation, messages, json, timeoutMs}) => ({data})
 * One retry per hero with the validation error fed back. Failures are
 * returned as status:'fallback' with a reason — never thrown.
 */
async function generateHeroComponents({
  heroes, shots, visualDNA, width, height, fps = 24,
  infer, projectDir, concurrency = 3, timeoutMs = 180000,
  compileCheck = compileCheckComponent, scriptText = '',
  onResult = null,
}) {
  const started = Date.now();
  const acceptedSignatures = [];
  const results = await mapLimit(heroes || [], concurrency, async (hero) => {
    const shot = shots[hero.shotIndex] || {};
    const t0 = Date.now();
    let lastError = '';
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const reply = await withTimeout(
          infer({
            operation: 'documentary_director_component',
            messages: buildComponentMessages({
              hero, shot, visualDNA, width, height, fps,
              genreStyle: visualDNA?.genreStyle || null,
              previousError: attempt > 1 ? lastError : '',
            }),
            json: false,
            timeoutMs,
          }),
          timeoutMs + Math.min(5000, timeoutMs),
          `director component shot ${hero.shotIndex}`
        );
        const code = extractComponentCode(reply?.data);
        const scan = staticScanComponent(code, visualDNA?.genreStyle || null);
        if (!scan.ok) throw new Error(`static scan: ${scan.problems.join('; ')}`);
        const compiled = await compileCheck(code, projectDir);
        if (!compiled.ok) throw new Error(`compile: ${compiled.error}`);
        const taste = tasteGate(code, {
          scriptText,
          heroText: `${hero.onScreenText || ''} ${hero.subText || ''} ${JSON.stringify(hero.data || {})} ${shot?.title || ''} ${shot?.sub || ''}`,
          palette: visualDNA?.palette || {},
          fonts: visualDNA?.fonts || {},
          neighbourSignatures: acceptedSignatures.slice(-4),
          intensity: hero.intensity || 'graphic',
        });
        if (!taste.ok) throw new Error(`taste gate: ${taste.problems.join('; ')}`);
        if (taste.signature) acceptedSignatures.push(taste.signature);
        const generatedHero = {
          ...hero,
          status: 'generated',
          code,
          hash: crypto.createHash('sha256').update(code).digest('hex'),
          attempts: attempt,
          ms: Date.now() - t0,
        };
        // Incremental checkpoint hook: authored code is persisted the
        // moment it exists, so a crash mid-codegen loses nothing.
        try { onResult?.(generatedHero); } catch { /* checkpoint is best-effort */ }
        return generatedHero;
      } catch (error) {
        lastError = String(error?.message || error).slice(0, 300);
      }
    }
    const fallbackHero = { ...hero, status: 'fallback', reason: lastError, attempts: 3, ms: Date.now() - t0 };
    try { onResult?.(fallbackHero); } catch { /* checkpoint is best-effort */ }
    return fallbackHero;
  });
  return { heroes: results, ms: Date.now() - started };
}

// --- Still-frame validation -------------------------------------------------

function heroComponentFileName(hero) {
  return `Hero${hero.shotIndex}.tsx`;
}

function directorPropsFor(hero, shot, visualDNA, width, height) {
  return {
    assetPath: String(shot?.gradedAssetPath || shot?.assetPath || ''),
    assetType: shot?.assetType === 'video' ? 'video' : 'image',
    title: hero.onScreenText || shot?.title || '',
    sub: hero.subText || shot?.sub || '',
    data: hero.data || {},
    palette: visualDNA?.palette || {},
    fonts: visualDNA?.fonts || {},
    zone: hero.zone || 'upper_left',
    durationInFrames: Math.max(1, Math.floor(Number(shot?.dur) || 192)),
    width,
    height,
  };
}

/**
 * Write generated components into the project and validate with one
 * bundle + 3 stills per hero at 1/4 scale. Runtime throw or black
 * frames => that hero falls back; others keep going. Bundle failure
 * => all fall back (disclosed). Returns heroes with status updated
 * to 'validated' | 'fallback' and stillPaths for the contact sheet.
 */
async function validateHeroComponents({
  heroes, shots, visualDNA, width, height, fps = 24,
  projectDir, browserExec = '', stillDir, timeoutMs = 240000,
  bundleFn, renderStillFn, blackCheckFn, onResult = null,
}) {
  const generated = (heroes || []).filter((h) => h.status === 'generated');
  if (!generated.length) return { heroes, ms: 0, stills: [] };
  const started = Date.now();
  const directorDir = path.join(projectDir, 'src', 'director');
  fs.mkdirSync(directorDir, { recursive: true });
  for (const hero of generated) {
    fs.writeFileSync(path.join(directorDir, heroComponentFileName(hero)), hero.code, 'utf8');
  }
  const segments = generated.map((hero) => {
    const shot = shots[hero.shotIndex] || {};
    return { hero, dur: Math.max(24, Math.floor(Number(shot.dur) || 192)) };
  });
  let cursor = 0;
  for (const seg of segments) { seg.from = cursor; cursor += seg.dur; }
  const imports = generated.map((h) => `import { HeroScene as Hero${h.shotIndex} } from "./director/Hero${h.shotIndex}";`).join('\n');
  const sequences = segments.map((seg) => {
    const props = JSON.stringify(directorPropsFor(seg.hero, shots[seg.hero.shotIndex], visualDNA, width, height));
    return `      <Sequence from={${seg.from}} durationInFrames={${seg.dur}}><Hero${seg.hero.shotIndex} {...${props}} /></Sequence>`;
  }).join('\n');
  const validateTsx = `import React from "react";
import { AbsoluteFill, Composition, Sequence } from "remotion";
${imports}
const Validate: React.FC = () => (
  <AbsoluteFill style={{ background: "#000" }}>
${sequences}
  </AbsoluteFill>
);
export const DirectorValidateRoot: React.FC = () => (
  <Composition id="DirectorValidate" component={Validate} durationInFrames={${cursor}} fps={${fps}} width={${width}} height={${height}} />
);
`;
  fs.writeFileSync(path.join(projectDir, 'src', 'DirectorValidate.tsx'), validateTsx, 'utf8');
  fs.writeFileSync(
    path.join(projectDir, 'src', 'director-validate.ts'),
    'import { registerRoot } from "remotion";\nimport { DirectorValidateRoot } from "./DirectorValidate";\nregisterRoot(DirectorValidateRoot);\n',
    'utf8'
  );

  const stills = [];
  const failAll = (reason) => ({
    heroes: heroes.map((h) => (h.status === 'generated' ? { ...h, status: 'fallback', reason } : h)),
    ms: Date.now() - started,
    stills,
  });

  let bundle;
  try {
    const makeBundle = bundleFn || (async () => {
      const remotionStream = require('./remotionStream');
      return remotionStream.createRemotionBundle({ projectDir, entryPoint: 'src/director-validate.ts' });
    });
    bundle = await withTimeout(makeBundle(), timeoutMs, 'director validation bundle');
  } catch (error) {
    return failAll(`validation bundle failed: ${String(error?.message || error).slice(0, 200)}`);
  }

  try {
    const remotionBrowser = require('./remotionBrowser');
    let activeBrowserExec = browserExec || remotionBrowser.browserExecutablePath(process.env, { projectDir });
    let triedUndefined = activeBrowserExec === '';
    let cachedCompositions = null;
    const renderStill = renderStillFn || (async ({ frame, output }) => {
      const rendererPath = require.resolve('@remotion/renderer', { paths: [projectDir] });
      const renderer = require(rendererPath);
      for (let browserTry = 0; browserTry < 6; browserTry += 1) {
        try {
          if (!cachedCompositions) {
            cachedCompositions = await renderer.getCompositions(bundle.serveUrl, {
              browserExecutable: activeBrowserExec || undefined,
            });
          }
          const composition = cachedCompositions.find((c) => c.id === 'DirectorValidate') || cachedCompositions[0];
          await renderer.renderStill({
            composition,
            serveUrl: bundle.serveUrl,
            output,
            frame,
            scale: 0.25,
            imageFormat: 'jpeg',
            browserExecutable: activeBrowserExec || undefined,
            timeoutInMilliseconds: 60000,
          });
          return;
        } catch (err) {
          if (!remotionBrowser.isBrowserPolicyError(err)) throw err;
          const next = remotionBrowser.pickNextBrowserExecutable({ current: activeBrowserExec, triedUndefined, projectDir });
          if (!next) throw err;
          activeBrowserExec = next.browserExec;
          triedUndefined = next.triedUndefined;
          cachedCompositions = null;
        }
      }
    });
    fs.mkdirSync(stillDir, { recursive: true });
    const byIndex = new Map(heroes.map((h) => [h.shotIndex, h]));
    for (const seg of segments) {
      const hero = byIndex.get(seg.hero.shotIndex);
      const frames = [seg.from + 2, seg.from + Math.floor(seg.dur / 2), seg.from + seg.dur - 3];
      const paths = [];
      try {
        for (let i = 0; i < frames.length; i += 1) {
          const output = path.join(stillDir, `hero-${seg.hero.shotIndex}-${i}.jpg`);
          await withTimeout(renderStill({ frame: frames[i], output }), 90000, `director still shot ${seg.hero.shotIndex}`);
          if (!fs.existsSync(output) || fs.statSync(output).size < 1024) {
            throw new Error('still frame missing or empty');
          }
          paths.push(output);
        }
        if (blackCheckFn) {
          const black = await blackCheckFn(paths);
          if (black) throw new Error('still frames are black');
        }
        hero.status = 'validated';
        hero.stillPaths = paths;
        stills.push(...paths);
      } catch (error) {
        hero.status = 'fallback';
        hero.reason = `still validation: ${String(error?.message || error).slice(0, 200)}`;
      }
      // Incremental checkpoint hook (validated code + terminal
      // fallback persisted per hero, not only at stage end).
      try { onResult?.(hero); } catch { /* checkpoint is best-effort */ }
    }
    return { heroes, ms: Date.now() - started, stills };
  } finally {
    try { bundle?.dispose?.(); } catch { /* ignore */ }
  }
}

module.exports = {
  HERO_INTENTS,
  SAFE_ZONES,
  directorEnabled,
  heroBudget,
  heroScore,
  selectHeroCandidates,
  ideaSimilarity,
  isRepeatIdea,
  directorHistoryPath,
  readDirectorHistory,
  appendDirectorHistory,
  BLUEPRINT_SCHEMA,
  buildBlueprintMessages,
  normalizeBlueprint,
  buildComponentMessages,
  extractComponentCode,
  staticScanComponent,
  compileCheckComponent,
  generateHeroComponents,
  validateHeroComponents,
  heroComponentFileName,
  directorPropsFor,
  mapLimit,
  withTimeout,
};
