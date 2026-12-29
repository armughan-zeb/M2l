'use strict';

/**
 * Directed studio (Dec 29 2026, Armughan order: implement Vidzeo
 * Anti-Templated Unique Documentary Editing System, replace old
 * templated approach).
 *
 * Adapted to M2l standing rules:
 * - Muse inference only (OpenRouter refused in this pipeline).
 * - Genre profile (lib/genreStyle.js) hard-constrains the concept:
 *   wildlife never gets tech editing.
 * - Only low-level primitives are reusable (lib/directed/primitives.ts);
 *   no finished templates/cards/past TSX ever enter the coder prompt.
 * - Originality gate (lib/editHistory.js) reserves structural
 *   signatures transactionally; collisions replan up to 2 times.
 * - Per-shot TSX authored fresh, compiled in an isolated sanitized
 *   child (scripts/compile-directed-shot.mjs), exact-error repair x2.
 * - Zero terminal failure: any stage failure falls back disclosed
 *   (clean media hold / legacy layout), never stalls or fails a job.
 * Kill-switch: MUSE_DOCUMENTARY_DIRECTED=0 (emergency fallback only).
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const log = require('./log');
const { genrePromptBlock, genreViolations } = require('./genreStyle');
const { sanitizeFrameText } = require('./variation');

function directedEnabled(env = process.env) {
  const raw = String(env.MUSE_DOCUMENTARY_DIRECTED ?? '').trim().toLowerCase();
  if (raw === '0' || raw === 'off' || raw === 'false') return false;
  return true;
}

/** Directed-shot budget: every shot on short films, spread cap on long. */
function directedBudget(durationSec, shotCount, env = process.env) {
  const cap = Math.max(1, Number(env.MUSE_DOCUMENTARY_DIRECTED_MAX_SHOTS) || 64);
  const shots = Math.max(0, Math.floor(Number(shotCount) || 0));
  if (!shots) return 0;
  const dur = Number(durationSec) || 0;
  if (dur <= 240) return Math.min(shots, cap);
  return Math.min(shots, cap);
}

/** Pick directed shot indices spread across the film, hook+closing in. */
function selectDirectedShots(shots, budget) {
  const list = Array.isArray(shots) ? shots : [];
  const eligible = list.map((s, i) => i).filter((i) => !list[i]?.soundbite);
  if (eligible.length <= budget) return eligible;
  const picked = new Set([eligible[0], eligible[eligible.length - 1]]);
  const step = eligible.length / Math.max(1, budget);
  for (let k = 0; k < budget && picked.size < budget; k += 1) {
    picked.add(eligible[Math.min(eligible.length - 1, Math.floor(k * step))]);
  }
  for (const i of eligible) {
    if (picked.size >= budget) break;
    picked.add(i);
  }
  return [...picked].sort((a, b) => a - b).slice(0, budget);
}

const HEX_RE = /^#[0-9a-fA-F]{6}$/;
function cleanHex(value, fallback) {
  const v = String(value || '').trim();
  return HEX_RE.test(v) ? v.toUpperCase() : fallback;
}
function luminance(hex) {
  const n = parseInt(String(hex).slice(1), 16);
  const r = (n >> 16) & 255; const g = (n >> 8) & 255; const b = n & 255;
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

const CONCEPT_SCHEMA = {
  type: 'object',
  properties: {
    concept_name: { type: 'string' },
    mood: { type: 'string' },
    surface_mode: { type: 'string', enum: ['light', 'dark', 'mixed'] },
    palette: {
      type: 'object',
      properties: {
        background: { type: 'string' }, surface: { type: 'string' },
        primary: { type: 'string' }, secondary: { type: 'string' },
        accent: { type: 'string' }, accent2: { type: 'string' },
      },
      required: ['background', 'primary', 'accent'],
    },
    typography: {
      type: 'object',
      properties: {
        display_font_id: { type: 'string' }, body_font_id: { type: 'string' },
        mono_font_id: { type: 'string' },
      },
      required: ['display_font_id'],
    },
    motion_personality: { type: 'string' },
    transition_language: { type: 'array', items: { type: 'string' } },
    graphic_system: {
      type: 'object',
      properties: {
        motif: { type: 'string' }, grid: { type: 'string' },
        ornament: { type: 'string' }, label_style: { type: 'string' },
        data_style: { type: 'string' }, media_treatment: { type: 'string' },
      },
      required: ['motif', 'label_style', 'media_treatment'],
    },
    shots: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          shotIndex: { type: 'integer' },
          role: { type: 'string', enum: ['opener', 'evidence', 'stat', 'soundbite', 'reveal', 'timeline', 'comparison', 'atmosphere', 'finale'] },
          visual_grammar: { type: 'string' },
          visual_idea: { type: 'string' },
          on_screen_text: { type: 'string' },
          sub_text: { type: 'string' },
          focal_zone: { type: 'string' },
          mask_mode: { type: 'string' },
          camera_motion: { type: 'string' },
          transition_in: { type: 'string' },
          animation_choreography: { type: 'string' },
        },
        required: ['shotIndex', 'visual_grammar', 'visual_idea', 'on_screen_text'],
      },
    },
  },
  required: ['concept_name', 'palette', 'typography', 'graphic_system', 'shots'],
};

function buildArtDirectionMessages({
  title, channelName = '', scriptText = '', shots = [], directedIndices = [],
  genreStyle = null, fonts = [], collisionFeedback = '', recentConcepts = [],
}) {
  const fontList = fonts.map((f) => `${f.id} (${f.display.split(',')[0]}, mood ${f.mood || ''})`).join('; ');
  const shotLines = directedIndices.map((i) => {
    const s = shots[i] || {};
    return `shot ${i}: title="${s.title || ''}" sub="${s.sub || ''}" query="${s.query || ''}" kind=${s.kind || ''} narration="${String(s.narration || s.text || '').slice(0, 180)}"`;
  }).join('\n');
  return [
    {
      role: 'system',
      content: [
        'You are an award-winning documentary film art director and motion designer. You NEVER reuse templates, generic lower-thirds, bottom caption bars, or repetitive layouts. Design a COMPLETELY ORIGINAL visual world tailored uniquely to this story subject, era, materials and evidence — the graphic system must be invented from the subject world itself (its documents, instruments, landscapes, artefacts), not from broadcast defaults.',
        'First invent graphic_system: motif (the recurring bespoke visual device), grid (composition geometry), ornament, label_style, data_style, media_treatment (grade/crop/mask language). Every shot then transforms that system differently — same film, never same layout.',
        'Per shot give: role (opener|evidence|stat|soundbite|reveal|timeline|comparison|atmosphere|finale), visual_grammar (unique structural idea name, never generic template names), focal_zone (upper_left|upper_right|mid_left|mid_right|center|lower_left|lower_right|full_bleed), mask_mode (none|diagonal_slash|rect_frame|split_screen|iris|vertical_strip), camera_motion (push|pull|pan|drift|snap_zoom|hold), transition_in (story-specific name), on_screen_text (0-7 punchy words), visual_idea (concrete layout/graphic/crop/evidence instructions, 2-3 sentences), animation_choreography (entry order, hold, reveal, exit with easing feel).',
        'ANTI-GENERIC RULES: never repeat consecutive visual_grammar or focal_zone; at least 70% of shots must have distinct focal zones and grammars; no shot may be "media + title card"; each shot needs a data/evidence element or a bespoke geometry device; opener and finale must be structurally unlike anything mid-film.',
        'Data (dates, numbers, places, names) ONLY from the script — invent nothing; every number on screen must appear verbatim in the script. Never put beat/section labels (hook, intro, climax) on screen.',
        `Typography: choose font ids ONLY from this verified bundled list: ${fontList}. Display/body/mono must be three distinct families where the genre allows.`,
        genrePromptBlock(genreStyle),
        recentConcepts.length ? `FORBIDDEN recent concepts on this channel (do not repeat or closely imitate):\n${recentConcepts.map((c) => `- ${c}`).join('\n')}` : '',
        collisionFeedback ? `ORIGINALITY GATE REJECTED your previous plan: ${collisionFeedback}. Design a structurally different opening and shot-grammar sequence.` : '',
      ].filter(Boolean).join('\n'),
    },
    {
      role: 'user',
      content: [
        `Title: ${title || 'Documentary'}${channelName ? `\nChannel: ${channelName}` : ''}`,
        `Design the film concept, graphic system, and one directed treatment for EACH of these shots:\n${shotLines}`,
        `Script:\n${String(scriptText || '').slice(0, 10000)}`,
      ].join('\n\n'),
    },
  ];
}

/** Validate/normalize a concept; genre + font + palette hard gates. */
function normalizeConcept(raw, { directedIndices = [], genreStyle = null, fonts = [], fallbackDNA = null } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const conceptName = sanitizeFrameText(String(raw.concept_name || '').trim().slice(0, 80));
  if (!conceptName) return null;
  if (genreViolations(`${conceptName} ${raw.mood || ''} ${raw.motion_personality || ''}`, genreStyle).length) return null;
  const fontById = new Map(fonts.map((f) => [f.id, f]));
  const genreFontIds = genreStyle?.fontIds?.length ? new Set(genreStyle.fontIds) : null;
  const pickFont = (id) => {
    const f = fontById.get(String(id || '').trim());
    if (!f) return null;
    if (genreFontIds && !genreFontIds.has(f.id)) return null;
    return f;
  };
  const displayFont = pickFont(raw.typography?.display_font_id);
  if (!displayFont) return null;
  const bodyFont = pickFont(raw.typography?.body_font_id) || displayFont;
  const monoFont = pickFont(raw.typography?.mono_font_id) || displayFont;
  const fb = fallbackDNA?.palette || {};
  const palette = {
    background: cleanHex(raw.palette?.background, fb.background || '#101014'),
    surface: cleanHex(raw.palette?.surface, fb.surface || '#1A1A20'),
    primary: cleanHex(raw.palette?.primary, fb.primary || '#F5F2EA'),
    secondary: cleanHex(raw.palette?.secondary, fb.secondary || '#C9C4B8'),
    accent: cleanHex(raw.palette?.accent, fb.accent || '#E0A458'),
    accent2: cleanHex(raw.palette?.accent2, fb.accent2 || '#7FA8A0'),
  };
  palette.border = palette.accent;
  palette.textContrast = luminance(palette.accent) > 0.55 ? '#0B0C0E' : '#FFFFFF';
  const surfaceMode = ['light', 'dark', 'mixed'].includes(raw.surface_mode)
    ? raw.surface_mode
    : (luminance(palette.background) > 0.5 ? 'light' : 'dark');
  const allowed = new Set(directedIndices);
  const seen = new Set();
  const shots = [];
  for (const s of Array.isArray(raw.shots) ? raw.shots : []) {
    const shotIndex = Math.floor(Number(s?.shotIndex));
    if (!allowed.has(shotIndex) || seen.has(shotIndex)) continue;
    const visualIdea = String(s.visual_idea || '').trim().slice(0, 400);
    const visualGrammar = String(s.visual_grammar || '').trim().slice(0, 80);
    if (!visualIdea || !visualGrammar) continue;
    if (genreViolations(`${visualGrammar} ${visualIdea}`, genreStyle).length) continue;
    seen.add(shotIndex);
    const FOCAL = ['upper_left', 'upper_right', 'mid_left', 'mid_right', 'center', 'lower_left', 'lower_right', 'full_bleed'];
    const MASKS = ['none', 'diagonal_slash', 'rect_frame', 'split_screen', 'iris', 'vertical_strip'];
    const CAMERA = ['push', 'pull', 'pan', 'drift', 'snap_zoom', 'hold'];
    const ROLES = ['opener', 'evidence', 'stat', 'soundbite', 'reveal', 'timeline', 'comparison', 'atmosphere', 'finale'];
    let focalZone = FOCAL.includes(s.focal_zone) ? s.focal_zone : '';
    // Diversity repair: consecutive same focal zone rotates to the
    // next zone instead of shipping a repeated composition.
    const prev = shots[shots.length - 1];
    if (focalZone && prev && prev.focalZone === focalZone) {
      focalZone = FOCAL[(FOCAL.indexOf(focalZone) + 3) % FOCAL.length];
    }
    shots.push({
      shotIndex,
      role: ROLES.includes(s.role) ? s.role : (shotIndex === directedIndices[0] ? 'opener' : 'evidence'),
      intent: shotIndex === directedIndices[0] ? 'hook' : 'evidence',
      visualGrammar,
      visualIdea,
      onScreenText: sanitizeFrameText(String(s.on_screen_text || '').slice(0, 90)),
      subText: sanitizeFrameText(String(s.sub_text || '').slice(0, 140)),
      focalZone,
      maskMode: MASKS.includes(s.mask_mode) ? s.mask_mode : 'none',
      cameraMotion: CAMERA.includes(s.camera_motion) ? s.camera_motion : 'drift',
      transitionIn: String(s.transition_in || '').slice(0, 60),
      animationChoreography: String(s.animation_choreography || '').slice(0, 200),
      zone: focalZone && focalZone !== 'full_bleed' ? focalZone : 'center',
      data: {},
    });
  }
  if (!shots.length) return null;
  return {
    conceptName,
    mood: String(raw.mood || '').slice(0, 160),
    surfaceMode,
    palette,
    typography: { display: displayFont, body: bodyFont, mono: monoFont },
    motionPersonality: String(raw.motion_personality || '').slice(0, 200),
    transitionLanguage: (Array.isArray(raw.transition_language) ? raw.transition_language.join(', ') : String(raw.transition_language || '')).slice(0, 300),
    graphicSystem: {
      motif: String(raw.graphic_system?.motif || '').slice(0, 240),
      grid: String(raw.graphic_system?.grid || '').slice(0, 200),
      ornament: String(raw.graphic_system?.ornament || '').slice(0, 200),
      labelStyle: String(raw.graphic_system?.label_style || '').slice(0, 200),
      dataStyle: String(raw.graphic_system?.data_style || '').slice(0, 200),
      mediaTreatment: String(raw.graphic_system?.media_treatment || '').slice(0, 240),
    },
    shots: shots.sort((a, b) => a.shotIndex - b.shotIndex),
  };
}

/** Deterministic disclosed fallback concept from genre-constrained DNA. */
function fallbackConcept({ title = '', genreStyle = null, fallbackDNA = null, directedIndices = [], shots = [] } = {}) {
  const dna = fallbackDNA || {};
  const fonts = {
    display: { id: dna.fontId || 'dm_sans', display: dna.fonts?.display || 'DM Sans, sans-serif', body: dna.fonts?.body || 'Inter, sans-serif', mono: dna.fonts?.mono || 'monospace' },
  };
  fonts.body = fonts.display; fonts.mono = fonts.display;
  return {
    conceptName: `${genreStyle?.label || 'Documentary'} — ${String(title).slice(0, 40) || 'directed fallback'}`,
    mood: 'disclosed fallback concept (art direction unavailable)',
    surfaceMode: luminance(dna.palette?.background || '#101014') > 0.5 ? 'light' : 'dark',
    palette: { ...(dna.palette || {}), border: dna.palette?.accent || '#888888', textContrast: dna.palette?.textContrast || '#FFFFFF' },
    typography: fonts,
    graphicSystem: { motif: 'quiet editorial rule', grid: 'asymmetric margins', ornament: '', labelStyle: 'small caps plate', dataStyle: 'plain numerals', mediaTreatment: 'gentle grade, slow push' },
    motionPersonality: 'restrained editorial drift',
    transitionLanguage: 'dissolve',
    shots: directedIndices.map((i) => ({
      shotIndex: i,
      intent: i === directedIndices[0] ? 'hook' : 'evidence',
      visualGrammar: `fallback grammar ${i}`,
      visualIdea: `Clean media-led treatment for: ${shots[i]?.title || 'this beat'}`,
      onScreenText: sanitizeFrameText(String(shots[i]?.title || '').slice(0, 90)),
      subText: sanitizeFrameText(String(shots[i]?.sub || '').slice(0, 140)),
      focalZone: '', maskMode: '', cameraMotion: 'slow push', transitionIn: 'dissolve',
      animationChoreography: 'gentle entrance, hold, fade',
      zone: 'upper_left', data: {},
    })),
    fallback: true,
  };
}

/**
 * Plan a directed film: art direction via Muse inference, originality
 * gate reserve, replan up to 2 on collision. Never throws: returns
 * { concept, signature, replans, error } with fallback concept on failure.
 */
async function planDirectedFilm({
  infer, title, channelName = '', scriptText = '', shots = [], directedIndices = [],
  genreStyle = null, fonts = [], fallbackDNA = null, historyPath = '', jobId = '',
  recentConcepts = [], timeoutMs = 240000,
} = {}) {
  const started = Date.now();
  let collisionFeedback = '';
  let lastError = '';
  for (let attempt = 0; attempt <= 2; attempt += 1) {
    try {
      const reply = await infer({
        operation: 'documentary_art_direction',
        messages: buildArtDirectionMessages({
          title, channelName, scriptText, shots, directedIndices,
          genreStyle, fonts, collisionFeedback, recentConcepts,
        }),
        json: CONCEPT_SCHEMA,
        timeoutMs,
      });
      const concept = normalizeConcept(reply?.data, { directedIndices, genreStyle, fonts, fallbackDNA });
      if (!concept) throw new Error('art direction failed normalization (genre/font/palette gate)');
      if (historyPath) {
        const { checkAndReserve } = require('./editHistory');
        const reserved = checkAndReserve({ jobId, concept, blueprint: concept, historyPath });
        if (!reserved.ok) {
          collisionFeedback = typeof reserved.collision === 'string' ? reserved.collision : JSON.stringify(reserved.collision || 'structural signature collides with a previous film');
          log.warn(`[directed] originality gate rejected concept "${concept.conceptName}" (${collisionFeedback}); replanning`);
          continue;
        }
        return { concept, signature: reserved.signature, replans: attempt, ms: Date.now() - started, error: '' };
      }
      return { concept, signature: '', replans: attempt, ms: Date.now() - started, error: '' };
    } catch (error) {
      lastError = String(error?.message || error).slice(0, 300);
      break; // inference layer already persistent-retries; do not loop here
    }
  }
  return {
    concept: fallbackConcept({ title, genreStyle, fallbackDNA, directedIndices, shots }),
    signature: '', replans: 0, ms: Date.now() - started,
    error: lastError || collisionFeedback || 'art direction unavailable',
  };
}

/** Copy primitives into the Remotion project (only reusable layer). */
function installPrimitives(projectDir) {
  const src = path.join(__dirname, 'directed', 'primitives.ts');
  const destDir = path.join(projectDir, 'src', 'directed');
  fs.mkdirSync(destDir, { recursive: true });
  const dest = path.join(destDir, 'primitives.ts');
  fs.copyFileSync(src, dest);
  return dest;
}

/**
 * Isolated compiler: sanitized child process, stripped env, memory cap.
 * Returns { ok, problems[] } — never throws.
 */
function compileDirectedShot({ code, projectDir = '', timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    const script = path.join(__dirname, '..', 'scripts', 'compile-directed-shot.mjs');
    const child = execFile(
      process.execPath,
      ['--max-old-space-size=256', script],
      {
        timeout: timeoutMs,
        env: { PATH: process.env.PATH || '', NODE_ENV: 'production' },
        maxBuffer: 1024 * 1024,
      },
      (error, stdout) => {
        try {
          const parsed = JSON.parse(String(stdout || '').trim().split('\n').pop());
          resolve({ ok: Boolean(parsed.ok), problems: parsed.problems || [] });
        } catch {
          resolve({ ok: false, problems: [`compiler child failed: ${String(error?.message || 'no output').slice(0, 200)}`] });
        }
      }
    );
    child.stdin.end(JSON.stringify({ code: String(code || ''), projectDir }));
  });
}

const FONT_FILES = {
  'Archivo Black': [400], 'Playfair Display': [700, 900], Cinzel: [700, 900],
  'Space Grotesk': [500, 700], Oswald: [500, 700], Merriweather: [700, 900],
  'Bebas Neue': [400], 'DM Sans': [400, 700, 900], Inter: [400, 700],
  Anton: [400], Audiowide: [400], 'Barlow Condensed': [600, 700],
  Bungee: [400], Caveat: [700], Montserrat: [700], 'Open Sans': [700],
  Orbitron: [700], 'Patrick Hand': [400], 'Plus Jakarta Sans': [400],
  Poppins: [400], Righteous: [400], Roboto: [700],
  Lora: [400, 700], 'JetBrains Mono': [400, 700], 'Roboto Mono': [400, 700],
};

/**
 * Install ONLY the concept's chosen bundled fonts into the project
 * and return @font-face CSS. Verified files in assets/fonts (OFL).
 * Missing file = disclosed empty CSS, system fallback, never fails.
 */
function installFonts(projectDir, concept) {
  const families = new Set();
  for (const role of ['display', 'body', 'mono']) {
    const stack = concept?.typography?.[role]?.[role] || concept?.typography?.[role]?.display || '';
    for (const fam of Object.keys(FONT_FILES)) {
      if (String(stack).includes(fam)) families.add(fam);
    }
  }
  const destDir = path.join(projectDir, 'public', 'fonts');
  const rules = [];
  for (const fam of families) {
    for (const weight of FONT_FILES[fam]) {
      const file = `${fam.replace(/\s+/g, '')}-${weight}.ttf`;
      const src = path.join(__dirname, '..', 'assets', 'fonts', file);
      if (!fs.existsSync(src)) continue;
      fs.mkdirSync(destDir, { recursive: true });
      fs.copyFileSync(src, path.join(destDir, file));
      rules.push(`@font-face{font-family:'${fam}';font-weight:${weight};font-style:normal;src:url('/fonts/${file}') format('truetype');}`);
    }
  }
  return rules.join('\n');
}

function conceptDigest(concept) {
  return crypto.createHash('sha256').update(JSON.stringify(concept || {})).digest('hex');
}

module.exports = {
  directedEnabled,
  directedBudget,
  selectDirectedShots,
  CONCEPT_SCHEMA,
  buildArtDirectionMessages,
  normalizeConcept,
  fallbackConcept,
  planDirectedFilm,
  installPrimitives,
  installFonts,
  compileDirectedShot,
  conceptDigest,
};
