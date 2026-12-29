'use strict';

/**
 * Procedural Zero-Template Documentary Motion Graphics & Editorial Engine (`vidzeo-muse-worker`).
 *
 * Design philosophy (Vidnets-aligned + broadcast documentary craft):
 *   1. ZERO fixed visual templates & zero repetitive openers:
 *      Every video synthesizes its own unique Visual DNA (palette, typography pair,
 *      grade, opener grammar, style grammar, accent chrome) and consults
 *      `.editor-history.json` so consecutive renders never share the same look,
 *      opening beat, or predictable bottom captions.
 *   2. Honest Idle vs Animation Split:
 *      - Pure idle B-roll clips & static still holds (`layout: 'media_hold'`,
 *        `motion: 'static'`, `'cut'|'cross_dissolve'`) route cleanly to FFmpeg.
 *      - ALL animated images/clips (`ken_burns_*`, `pan_*`, parallax, animated
 *        transitions) AND ALL motion-graphic layouts route cleanly to Remotion.
 *   3. Purpose-Built Multi-Zone Documentary Craft (No bottom-strip slop):
 *      Overlays rotate across title-safe broadcast zones (`upper_left`, `upper_right`,
 *      `mid_left`, `mid_right`, `center`, `lower_left`, `lower_right`) respecting
 *      subject `focalSide`, avoiding consecutive bottom bars, and deploying real
 *      SVG `data_chart`, `map_route` (Natural Earth 1:110m public domain vectors),
 *      and spatial `process_diagram` scenes ONLY when narration & source data justify them.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { WORLD_COUNTRIES, resolveRouteSpec } = require('./worldGeo110m');
// NO-TEMPLATE (Nov 30 2026): the beat-label guard and the per-title
// variation resolvers live in lib/variation.js and are applied at every
// text choke point below — a beat/section label must never reach the screen.
const { sanitizeFrameText, sanitizeTopicTag, resolvePacingProfile, PACING_PROFILES } = require('./variation');
// Subject-native genre constraints (Dec 28): wildlife must not draw
// forensic/blueprint grammars, technical fonts or cool-steel grades
// from generic pools. Genre profile constrains every pool below.
const { resolveGenreStyle } = require('./genreStyle');

const DISPLAY_FONTS = [
  { id: 'archivo', display: 'Archivo Black, Impact, Arial, sans-serif', body: 'Inter, DM Sans, Helvetica, sans-serif', mono: 'JetBrains Mono, Consolas, monospace', mood: 'punch' },
  { id: 'playfair', display: 'Playfair Display, Georgia, Times New Roman, serif', body: 'Lora, Merriweather, Georgia, serif', mono: 'JetBrains Mono, Courier New, monospace', mood: 'heritage' },
  { id: 'cinzel', display: 'Cinzel, Georgia, serif', body: 'Lora, Inter, Georgia, serif', mono: 'Cinzel, Georgia, serif', mood: 'regal' },
  { id: 'grotesk', display: 'Space Grotesk, Inter, Arial, sans-serif', body: 'Inter, Segoe UI, sans-serif', mono: 'JetBrains Mono, Roboto Mono, monospace', mood: 'technical' },
  { id: 'oswald', display: 'Oswald, Impact, Arial, sans-serif', body: 'Inter, Arial, sans-serif', mono: 'JetBrains Mono, Consolas, monospace', mood: 'forensic' },
  { id: 'merriweather', display: 'Merriweather, Georgia, serif', body: 'DM Sans, Inter, sans-serif', mono: 'JetBrains Mono, monospace', mood: 'editorial' },
  { id: 'bebas', display: 'Bebas Neue, Impact, Archivo Black, sans-serif', body: 'Inter, DM Sans, sans-serif', mono: 'Roboto Mono, monospace', mood: 'kinetic' },
  { id: 'dm_sans', display: 'DM Sans, Inter, Helvetica Neue, sans-serif', body: 'Inter, Segoe UI, sans-serif', mono: 'Roboto Mono, monospace', mood: 'modern' },
  { id: 'anton', display: 'Anton, Archivo Black, Impact, sans-serif', body: 'Plus Jakarta Sans, Inter, sans-serif', mono: 'JetBrains Mono, monospace', mood: 'poster' },
  { id: 'barlow', display: 'Barlow Condensed, Oswald, Impact, sans-serif', body: 'Plus Jakarta Sans, Inter, sans-serif', mono: 'JetBrains Mono, monospace', mood: 'spec-sheet' },
  { id: 'jakarta', display: 'Plus Jakarta Sans, Inter, sans-serif', body: 'Plus Jakarta Sans, Inter, sans-serif', mono: 'JetBrains Mono, monospace', mood: 'clean-modern' },
  { id: 'montserrat', display: 'Montserrat, Poppins, Arial, sans-serif', body: 'Open Sans, Inter, sans-serif', mono: 'Roboto Mono, monospace', mood: 'glossy' },
  { id: 'poppins', display: 'Poppins, Montserrat, Arial, sans-serif', body: 'Open Sans, Inter, sans-serif', mono: 'Roboto Mono, monospace', mood: 'friendly-bold' },
  { id: 'caveat', display: 'Caveat, Patrick Hand, cursive', body: 'Lora, Georgia, serif', mono: 'JetBrains Mono, monospace', mood: 'field-journal' },
  { id: 'patrick', display: 'Patrick Hand, Caveat, cursive', body: 'DM Sans, Inter, sans-serif', mono: 'Roboto Mono, monospace', mood: 'hand-annotated' },
  { id: 'audiowide', display: 'Audiowide, Orbitron, sans-serif', body: 'Plus Jakarta Sans, Inter, sans-serif', mono: 'JetBrains Mono, monospace', mood: 'retro-tech' },
  { id: 'orbitron', display: 'Orbitron, Audiowide, sans-serif', body: 'Inter, sans-serif', mono: 'JetBrains Mono, monospace', mood: 'orbital' },
  { id: 'bungee', display: 'Bungee, Righteous, Archivo Black, sans-serif', body: 'Plus Jakarta Sans, Inter, sans-serif', mono: 'Roboto Mono, monospace', mood: 'arcade-poster' },
  { id: 'righteous', display: 'Righteous, Bungee, Archivo Black, sans-serif', body: 'Poppins, Inter, sans-serif', mono: 'Roboto Mono, monospace', mood: 'sunset-poster' },
  { id: 'lora', display: 'Lora, Merriweather, Georgia, serif', body: 'Lora, Georgia, serif', mono: 'JetBrains Mono, monospace', mood: 'literary' },
];

const SCENE_LAYOUTS = [
  'media_hold',
  'word_highlight_marker',
  'kinetic_title',
  'impact_slab',
  'outline_type',
  'stat_counter',
  'data_chart',
  'map_route',
  'chronology_timeline',
  'contrast_comparison',
  'process_diagram',
  'evidence_bracket',
  'corner_ident',
  'framed_archival',
  'chapter_slate',
];

const LEGACY_LAYOUT_ALIASES = {
  clean_full_bleed: 'media_hold',
  chapter_opener: 'chapter_slate',
  closing_summary: 'chapter_slate',
  keyword_spotlight: 'impact_slab',
  stat_focus: 'stat_counter',
  stat_callout: 'stat_counter',
  quote_panel: 'evidence_bracket',
  split_dossier: 'contrast_comparison',
  editorial_lower_third: 'corner_ident',
  archival_framed_matte: 'framed_archival',
  process_flow: 'process_diagram',
  flowchart: 'process_diagram',
  diagram: 'process_diagram',
  chart: 'data_chart',
  bar_chart: 'data_chart',
  line_chart: 'data_chart',
  map: 'map_route',
  map_spotlight: 'map_route',
  geo_map: 'map_route',
  timeline: 'chronology_timeline',
};

const SAFE_ZONES = [
  'upper_left',
  'upper_right',
  'mid_left',
  'mid_right',
  'center',
  'lower_left',
  'lower_right',
];

// Heavy weight on upper & middle broadcast zones so graphics sit thoughtfully around
// visual subjects instead of stacking across the bottom edge.
const ZONE_ROTATION_ORDER = [
  'upper_left',
  'mid_right',
  'upper_right',
  'mid_left',
  'lower_left',
  'upper_left',
  'lower_right',
  'mid_left',
];

const FULL_STAGE_LAYOUTS = new Set([
  'data_chart',
  'map_route',
  'process_diagram',
  'chronology_timeline',
  'contrast_comparison',
  'outline_type',
  'framed_archival',
]);

const OPENER_GRAMMARS = [
  'cold_open_pure',
  'staggered_kinetic_reveal',
  'archival_plate_zoom',
  'stat_shock_hook',
  'map_zoom_establish',
  'editorial_title_slate',
];

const STYLE_GRAMMARS = [
  { id: 'vox_paper_editorial', badgeRadius: 4, panelRadius: 6, panelOpacity: 0.88, ruleHeight: 4 },
  { id: 'fern_forensic_dark', badgeRadius: 2, panelRadius: 4, panelOpacity: 0.90, ruleHeight: 2 },
  { id: 'lemmino_monolith', badgeRadius: 0, panelRadius: 2, panelOpacity: 0.84, ruleHeight: 2 },
  { id: 'archive_serif_press', badgeRadius: 0, panelRadius: 2, panelOpacity: 0.89, ruleHeight: 3 },
  { id: 'kinetic_broadcast', badgeRadius: 6, panelRadius: 8, panelOpacity: 0.86, ruleHeight: 4 },
  { id: 'dossier_blueprint', badgeRadius: 2, panelRadius: 4, panelOpacity: 0.91, ruleHeight: 2 },
  { id: 'minimal_cinema', badgeRadius: 99, panelRadius: 8, panelOpacity: 0.78, ruleHeight: 2 },
  { id: 'high_contrast_swiss', badgeRadius: 0, panelRadius: 0, panelOpacity: 0.92, ruleHeight: 5 },
];

const CAMERA_MOTIONS = [
  'static',
  'ken_burns_push',
  'pull_out_reveal',
  'pan_left',
  'pan_right',
  'pan_vertical',
  'diagonal_drift',
  'alternate_zoom',
  'cinematic_parallax',
];

const ANIMATED_CAMERA_MOTIONS = CAMERA_MOTIONS.filter((m) => m !== 'static');

const TRANSITIONS = [
  'cut',
  'cross_dissolve',
  'slide_left',
  'slide_up',
  'snap_zoom',
  'light_leak',
  'ink_bleed',
  'push_blur',
];

const CARD_CORNERS = ['top_left', 'bottom_left', 'bottom_right', 'top_right'];
const MARKER_SHAPES = ['rule', 'bracket', 'dot', 'ticks'];
const GRADE_PROFILES = [
  { id: 'crisp_natural', filter: 'contrast(1.11) saturate(1.06) brightness(1.02)' },
  { id: 'warm_kodak', filter: 'contrast(1.14) saturate(0.90) sepia(0.11) brightness(1.03)' },
  { id: 'silver_noir', filter: 'contrast(1.20) saturate(0.68) sepia(0.03) brightness(1.01)' },
  { id: 'cool_steel', filter: 'contrast(1.13) saturate(0.92) hue-rotate(-6deg) brightness(1.02)' },
  { id: 'rich_velvet', filter: 'contrast(1.16) saturate(1.10) sepia(0.06) brightness(1.03)' },
  { id: 'archival_sepia', filter: 'contrast(1.13) saturate(0.82) sepia(0.17) brightness(1.04)' },
];

function hashSeed(input) {
  return crypto.createHash('sha256').update(String(input || '')).digest();
}

function seedUInt(hashBuf, byteOffset = 0) {
  return hashBuf.readUInt32BE(byteOffset % Math.max(1, hashBuf.length - 4));
}

function clamp(v, lo = 0, hi = 1) {
  return Math.max(lo, Math.min(hi, v));
}

function hslToHex(h, s, l) {
  const hue = ((Number(h) % 360) + 360) % 360;
  const sat = clamp(Number(s), 0, 100) / 100;
  const lit = clamp(Number(l), 0, 100) / 100;
  const a = sat * Math.min(lit, 1 - lit);
  const f = (n) => {
    const k = (n + hue / 30) % 12;
    const col = lit - a * Math.max(Math.min(k - 3, 9 - k, 1), -1);
    return Math.round(255 * col).toString(16).padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`.toUpperCase();
}

function relativeLuminance(hex) {
  const m = String(hex || '').match(/^#([\da-f]{6})$/i);
  if (!m) return 0;
  const rgb = [0, 2, 4].map((o) => parseInt(m[1].slice(o, o + 2), 16) / 255);
  const lin = rgb.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrastRatio(hexA, hexB) {
  const a = relativeLuminance(hexA);
  const b = relativeLuminance(hexB);
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  return (hi + 0.05) / (lo + 0.05);
}

function hueDistanceDeg(a, b) {
  const diff = Math.abs((((a % 360) + 360) % 360) - (((b % 360) + 360) % 360));
  return Math.min(diff, 360 - diff);
}

function hexToRgba(hex, alpha) {
  const m = String(hex || '').match(/^#([\da-f]{6})$/i);
  if (!m) return `rgba(255,255,255,${alpha})`;
  const r = parseInt(m[1].slice(0, 2), 16);
  const g = parseInt(m[1].slice(2, 4), 16);
  const b = parseInt(m[1].slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function defaultHistoryFile(env = process.env) {
  const root = String(env.MUSE_WORK_DIR || path.join(__dirname, '..', 'work')).trim();
  return path.join(root, '.editor-history.json');
}

function readRecentDesignSignatures(historyPath = defaultHistoryFile()) {
  try {
    if (!fs.existsSync(historyPath)) return [];
    const parsed = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
    return Array.isArray(parsed) ? parsed.slice(-15) : [];
  } catch {
    return [];
  }
}

function recordDesignSignature(visualDNA, historyPath = defaultHistoryFile()) {
  if (!visualDNA || !Number.isFinite(Number(visualDNA.hueDeg))) return;
  try {
    fs.mkdirSync(path.dirname(historyPath), { recursive: true });
    const existing = readRecentDesignSignatures(historyPath).filter((item) => item?.jobId !== visualDNA.jobId);
    const entry = {
      jobId: visualDNA.jobId || '',
      themeId: visualDNA.themeId || '',
      hueDeg: visualDNA.hueDeg,
      fontId: visualDNA.fontId || '',
      gradeId: visualDNA.gradeId || '',
      openerLayout: visualDNA.openerLayout || '',
      openerGrammar: visualDNA.openerGrammar || '',
      styleGrammar: visualDNA.styleGrammar || '',
      pacingProfile: visualDNA.pacingProfile || '',
      recordedAt: new Date().toISOString(),
    };
    const next = [...existing.slice(-14), entry];
    const tmp = `${historyPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, historyPath);
  } catch { /* non-fatal history persistence */ }
}

function moodHueWindows({ title, channel, templateId, topicTag, stylePreset }) {
  const hay = [stylePreset, templateId, channel?.name, channel?.niche, title, topicTag].filter(Boolean).join(' ').toLowerCase();
  // NO-TEMPLATE: six hue windows per topic class (was four) so same-niche
  // videos spread across the wheel instead of colliding on one accent.
  if (/crime|forensic|murder|after death|cold case|mystery|black box|autopsy/.test(hay)) {
    return [350, 12, 198, 28, 262, 318];
  }
  if (/wheel|motor|car|racing|porsche|mustang|ferrari|engine|speed/.test(hay)) {
    return [32, 8, 205, 45, 142, 268];
  }
  if (/train|rail|bridge|canal|engineering|steel|factory|locomotive|submarine|ocean|titan/.test(hay)) {
    return [196, 38, 165, 218, 28, 262];
  }
  if (/royal|crown|king|queen|monarch|palace|dynasty/.test(hay)) {
    return [44, 152, 342, 268, 196, 22];
  }
  if (/brit|london|victorian|empire|history|ancient|expedition|war/.test(hay)) {
    return [24, 354, 42, 178, 218, 142];
  }
  if (/space|cosmic|nasa|quantum|moon|galaxy|planet|ai|tech|cyber/.test(hay)) {
    return [238, 188, 275, 160, 318, 22];
  }
  if (/nature|ocean|wildlife|forest|earth|animal/.test(hay)) {
    return [142, 172, 82, 198, 28, 238];
  }
  return [22, 46, 158, 196, 238, 348, 28, 178];
}

function candidateFontsForContext({ title, channel, templateId, topicTag, stylePreset }) {
  const hay = [stylePreset, templateId, channel?.name, channel?.niche, title, topicTag].filter(Boolean).join(' ').toLowerCase();
  // NO-TEMPLATE: six fonts per topic class (was four) so same-niche videos
  // stop converging on the same typeface.
  if (/royal|brit|history|palace|victorian|crown|ancient|expedition/.test(hay)) {
    return DISPLAY_FONTS.filter((f) => ['playfair', 'cinzel', 'merriweather', 'dm_sans', 'archivo', 'grotesk'].includes(f.id));
  }
  if (/crime|forensic|mystery|after death|racing|motor|wheel/.test(hay)) {
    return DISPLAY_FONTS.filter((f) => ['oswald', 'archivo', 'bebas', 'grotesk', 'dm_sans', 'merriweather'].includes(f.id));
  }
  if (/rail|train|bridge|space|tech|engineering|ai|science/.test(hay)) {
    return DISPLAY_FONTS.filter((f) => ['grotesk', 'dm_sans', 'bebas', 'archivo', 'oswald', 'playfair'].includes(f.id));
  }
  return DISPLAY_FONTS;
}

/**
 * Procedurally synthesizes a completely unique Visual DNA palette, typography system,
 * opener grammar, and editorial style system per video — diverging from recent renders
 * so consecutive videos never reuse the same visual language or predictable intro.
 */
function synthesizeUniqueDesignSystem({
  templateId = 'standard',
  templateConfig = null,
  job = {},
  topicTag = '',
  headerText = '',
  stylePreset = '',
  creativeDirection = null,
  recentHistory = null,
  genreStyle = null,
} = {}) {
  const genre = genreStyle || resolveGenreStyle(job, { topicTag });
  const inGenre = (pool, ids, key = 'id') => {
    if (!ids?.length) return pool;
    const filtered = pool.filter((item) => ids.includes(typeof item === 'string' ? item : item[key]));
    return filtered.length ? filtered : pool;
  };
  const rawSeedKey = [
    job.jobId || '',
    job.title || headerText || '',
    job.channel?.id || job.channel?.name || '',
    topicTag || '',
    templateId || '',
    stylePreset || '',
  ].join('|');
  const buf = hashSeed(rawSeedKey);
  const s0 = seedUInt(buf, 0);
  const s1 = seedUInt(buf, 4);
  const s2 = seedUInt(buf, 8);
  const s3 = seedUInt(buf, 12);
  const s4 = seedUInt(buf, 16);

  const history = Array.isArray(recentHistory) ? recentHistory : readRecentDesignSignatures();
  const lastFour = history.filter((item) => item?.jobId !== job.jobId).slice(-4);
  const lastHues = lastFour.map((item) => Number(item.hueDeg)).filter(Number.isFinite);
  const lastFonts = new Set(lastFour.slice(-2).map((item) => item.fontId).filter(Boolean));
  const lastGrades = new Set(lastFour.slice(-2).map((item) => item.gradeId).filter(Boolean));
  const lastOpeners = new Set(lastFour.slice(-2).map((item) => item.openerLayout).filter(Boolean));
  const lastGrammars = new Set(lastFour.slice(-2).map((item) => item.openerGrammar).filter(Boolean));
  const lastStyles = new Set(lastFour.slice(-2).map((item) => item.styleGrammar).filter(Boolean));

  const windows = genre.id !== 'general'
    ? genre.hueWindows
    : moodHueWindows({ title: job.title || headerText, channel: job.channel, templateId, topicTag, stylePreset });
  // NO-TEMPLATE: wider hue jitter (±20°, was ±12°) on top of the widened
  // per-topic windows, so same-niche videos spread further apart.
  let hueDeg = (windows[s0 % windows.length] + ((s1 % 41) - 20) + 360) % 360;
  for (let probe = 0; probe < 12; probe += 1) {
    // Anti-repeat WITHIN genre: probe other genre hue windows, never
    // rotate +47° into another subject world's palette.
    const candidate = probe === 0 ? hueDeg
      : (windows[(s0 + probe) % windows.length] + ((s1 % 25) - 12) + 360) % 360;
    const tooClose = lastHues.some((prev) => hueDistanceDeg(candidate, prev) < 38);
    if (!tooClose) {
      hueDeg = candidate;
      break;
    }
  }
  const accentSat = 68 + (s2 % 24);
  const accentLit = 53 + (s3 % 13);
  let accent = hslToHex(hueDeg, accentSat, accentLit);

  const bgHue = (hueDeg + (s1 % 2 === 0 ? 18 : 205)) % 360;
  const background = hslToHex(bgHue, 18 + (s2 % 16), 4 + (s3 % 3));
  const surface = hslToHex(bgHue, 20 + (s2 % 14), 10 + (s4 % 4));
  const primary = hslToHex((bgHue + 40) % 360, 14, 96);
  const secondary = hslToHex(bgHue, 16, 80);

  if (contrastRatio(accent, background) < 4.5) {
    accent = hslToHex(hueDeg, Math.min(92, accentSat), 64);
  }
  const textContrast = contrastRatio('#0B0C0E', accent) >= contrastRatio('#FFFFFF', accent) ? '#0B0C0E' : '#FFFFFF';
  const accent2Hue = (hueDeg + (s4 % 2 === 0 ? 145 : 210)) % 360;
  const accent2 = hslToHex(accent2Hue, 62 + (s1 % 20), 62);

  const fontPool = inGenre(
    candidateFontsForContext({ title: job.title || headerText, channel: job.channel, templateId, topicTag, stylePreset }),
    genre.fontIds
  );
  const freshFonts = fontPool.filter((f) => !lastFonts.has(f.id));
  const fontPickPool = freshFonts.length ? freshFonts : fontPool;
  const pickedFont = fontPickPool[s1 % fontPickPool.length];

  const genreGrades = inGenre(GRADE_PROFILES, genre.gradeIds);
  const freshGrades = genreGrades.filter((g) => !lastGrades.has(g.id));
  const gradePool = freshGrades.length ? freshGrades : genreGrades;
  const pickedGrade = gradePool[s2 % gradePool.length];

  const genreGrammars = inGenre(OPENER_GRAMMARS, genre.openerGrammars);
  const freshGrammars = genreGrammars.filter((g) => !lastGrammars.has(g));
  const grammarPool = freshGrammars.length ? freshGrammars : genreGrammars;
  const requestedGrammar = String(creativeDirection?.openingStyle || '').trim();
  const pickedOpenerGrammar = genreGrammars.includes(requestedGrammar) && !lastGrammars.has(requestedGrammar)
    ? requestedGrammar
    : grammarPool[s4 % grammarPool.length];

  const openerPool = ['kinetic_title', 'word_highlight_marker', 'impact_slab', 'outline_type', 'framed_archival', 'chapter_slate'];
  const freshOpeners = openerPool.filter((o) => !lastOpeners.has(o));
  const pickedOpener = (freshOpeners.length ? freshOpeners : openerPool)[s3 % (freshOpeners.length || openerPool.length)];

  const genreStyles = inGenre(STYLE_GRAMMARS, genre.styleGrammarIds);
  const freshStyles = genreStyles.filter((st) => !lastStyles.has(st.id));
  const stylePool = freshStyles.length ? freshStyles : genreStyles;
  const pickedStyle = stylePool[(s0 + s3) % stylePool.length];

  const cfgNote = templateConfig?.id || '';
  // NO-TEMPLATE: the pacing profile is seeded from the same title, so the
  // shot rhythm and graphic density of this video are part of its DNA and
  // match the pacing the shot planner was told to use.
  const pacingProfile = resolvePacingProfile(job.title || headerText).id;

  return {
    jobId: job.jobId || '',
    seed: s0,
    themeId: `proc_${genre.id}_${pickedFont.id}_h${hueDeg}_${pacingProfile}`,
    genreId: genre.id,
    genreStyle: genre,
    hueDeg,
    fontId: pickedFont.id,
    gradeId: pickedGrade.id,
    openerGrammar: pickedOpenerGrammar,
    openerLayout: pickedOpener,
    styleGrammar: pickedStyle.id,
    pacingProfile,
    styleChrome: pickedStyle,
    markerStyle: MARKER_SHAPES[s4 % MARKER_SHAPES.length],
    templateAffinity: cfgNote,
    palette: {
      primary,
      secondary,
      accent,
      accent2,
      background,
      surface,
      border: hexToRgba(accent, 0.52),
      textContrast,
    },
    fonts: {
      display: pickedFont.display,
      body: pickedFont.body,
      mono: pickedFont.mono,
    },
    grade: pickedGrade.filter,
    vignetteStrength: Number((0.18 + (s3 % 4) * 0.05).toFixed(2)),
  };
}

function resolveVisualDNA(options = {}) {
  return synthesizeUniqueDesignSystem(options);
}

function normalizeLayoutName(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  if (SCENE_LAYOUTS.includes(clean)) return clean;
  if (LEGACY_LAYOUT_ALIASES[clean]) return LEGACY_LAYOUT_ALIASES[clean];
  return '';
}

function normalizeZone(raw, fallbackZone = 'upper_left') {
  const clean = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!clean) return fallbackZone;
  if (SAFE_ZONES.includes(clean)) return clean;
  if (clean === 'top_left') return 'upper_left';
  if (clean === 'top_right') return 'upper_right';
  if (clean === 'bottom_left') return 'lower_left';
  if (clean === 'bottom_right') return 'lower_right';
  if (clean === 'middle_left' || clean === 'left') return 'mid_left';
  if (clean === 'middle_right' || clean === 'right') return 'mid_right';
  if (clean.includes('center') || clean.includes('middle')) return 'center';
  if (clean.includes('top') && clean.includes('right')) return 'upper_right';
  if (clean.includes('top')) return 'upper_left';
  if (clean.includes('bottom') && clean.includes('right')) return 'lower_right';
  if (clean.includes('bottom')) return 'lower_left';
  return fallbackZone;
}

function zoneCornerFallback(zone) {
  switch (zone) {
    case 'upper_right': return 'top_right';
    case 'upper_left': return 'top_left';
    case 'lower_right': return 'bottom_right';
    case 'lower_left': return 'bottom_left';
    case 'mid_right': return 'top_right';
    case 'mid_left': return 'top_left';
    default: return 'top_left';
  }
}

function chooseShotZone({ shot, layout, index, seed, prevZone, focalSide }) {
  if (FULL_STAGE_LAYOUTS.has(layout)) {
    return shot.zone ? normalizeZone(shot.zone, 'center') : 'center';
  }
  if (shot.center === true) return 'center';
  const explicitZone = normalizeZone(shot.zone || shot.position || '', '');
  if (explicitZone) return explicitZone;

  const side = String(focalSide || shot.focalSide || '').toLowerCase();
  let pool = ZONE_ROTATION_ORDER;
  if (side === 'left') {
    pool = ['upper_right', 'mid_right', 'lower_right'];
  } else if (side === 'right') {
    pool = ['upper_left', 'mid_left', 'lower_left'];
  } else if (side === 'bottom' || side === 'lower') {
    pool = ['upper_left', 'upper_right', 'mid_left', 'mid_right'];
  } else if (side === 'top' || side === 'upper') {
    pool = ['mid_left', 'mid_right', 'lower_left', 'lower_right'];
  }

  // Never repeat exact zone back-to-back and prevent consecutive lower-edge clumping.
  const prevIsLower = String(prevZone || '').startsWith('lower_');
  const filtered = pool.filter((z) => z !== prevZone && !(prevIsLower && z.startsWith('lower_')));
  const candidates = filtered.length ? filtered : pool;
  return candidates[(seed + index * 3) % candidates.length];
}

function extractNumericCallout(title, sub) {
  const combined = `${title || ''} ${sub || ''}`;
  const m = combined.match(/\b(1[0-9]{3}|20[0-9]{2}|[$£€]?\d+(?:\.\d+)?\s?(?:%|M|B|K|MPH|KM|TONS|YEARS|MILES|SECONDS|CI)|[0-9]{1,3}(?:,[0-9]{3})+)\b/i);
  return m ? m[1].toUpperCase() : '';
}

function extractEmphasisPhrase(title, callout) {
  if (callout) return String(callout);
  const words = String(title || '').trim().split(/\s+/).filter(Boolean);
  if (words.length <= 2) return words.join(' ');
  return words.slice(-2).join(' ');
}

function extractComparisonPair(title, sub, shot = {}) {
  if (shot.compareLeft && shot.compareRight) {
    return { left: String(shot.compareLeft).trim(), right: String(shot.compareRight).trim() };
  }
  const combined = `${title || ''}`;
  const m = combined.match(/^(.{2,26}?)\s+(?:vs\.?|versus|against|or)\s+(.{2,26})$/i);
  if (m) return { left: m[1].trim(), right: m[2].trim() };
  const subM = String(sub || '').match(/^(.{2,24}?)\s+(?:vs\.?|versus)\s+(.{2,24})/i);
  if (subM) return { left: subM[1].trim(), right: subM[2].trim() };
  return null;
}

function hasQuoteContent(title, sub) {
  return /["“”]/.test(`${title || ''} ${sub || ''}`);
}

function parseNumericAnimationTarget(callout) {
  const raw = String(callout || '').trim();
  const m = raw.match(/^([^0-9.-]*)(\d+(?:[.,]\d+)?)(.*)$/);
  if (!m) return { prefix: '', target: 0, decimals: 0, suffix: raw };
  const numStr = m[2].replace(/,/g, '');
  const target = Number(numStr);
  const decimals = numStr.includes('.') ? (numStr.split('.')[1] || '').length : 0;
  return {
    prefix: m[1] || '',
    target: Number.isFinite(target) ? target : 0,
    decimals: Math.min(2, decimals),
    suffix: m[3] || '',
    hasComma: m[2].includes(','),
  };
}

function parseChartNumericValue(rawVal) {
  if (typeof rawVal === 'number') return Number.isFinite(rawVal) ? rawVal : NaN;
  const text = String(rawVal || '').trim().replace(/,/g, '');
  const m = text.match(/-?\d+(?:\.\d+)?/);
  if (!m) return NaN;
  const mult = /\btrillion\b|\d\s*T\b/i.test(text) ? 1e12
    : /\bbillion\b|\d\s*B\b/i.test(text) ? 1e9
      : /\bmillion\b|\d\s*M\b/i.test(text) ? 1e6
        : /\bthousand\b|\d\s*K\b/i.test(text) ? 1e3 : 1;
  return Number(m[0]) * mult;
}

function extractChartData(shot = {}) {
  const src = shot.chartData && typeof shot.chartData === 'object' ? shot.chartData
    : shot.chart && typeof shot.chart === 'object' ? shot.chart
      : null;
  if (!src) return null;

  const variant = String(src.variant || src.type || 'editorial_bar').toLowerCase().trim();
  const rawItems = Array.isArray(src.items) ? src.items : (Array.isArray(src.data) ? src.data : (Array.isArray(src.values) ? src.values : []));
  const items = rawItems.slice(0, 6).map((row) => {
    const label = String(row?.label || row?.name || '').trim().slice(0, 28);
    const value = String(row?.value ?? '').trim().slice(0, 24);
    const num = parseChartNumericValue(row?.value ?? row?.number);
    return { label, value: value || (Number.isFinite(num) ? String(num) : ''), number: num };
  }).filter((row) => row.label && row.value && Number.isFinite(row.number));

  const before = src.before && src.before.value != null
    ? { label: String(src.before.label || 'BEFORE').trim().slice(0, 24), value: String(src.before.value).trim(), number: parseChartNumericValue(src.before.value) }
    : null;
  const after = src.after && src.after.value != null
    ? { label: String(src.after.label || 'AFTER').trim().slice(0, 24), value: String(src.after.value).trim(), number: parseChartNumericValue(src.after.value) }
    : null;

  if (items.length >= 2) {
    return {
      variant: ['ranked_bars', 'horizontal_bars', 'trend_line', 'line', 'area', 'before_after_delta', 'delta'].includes(variant) ? variant : 'editorial_bar',
      title: String(src.title || shot.title || '').trim().slice(0, 64),
      unit: String(src.unit || '').trim().slice(0, 16),
      items,
    };
  }
  if (before && after && Number.isFinite(before.number) && Number.isFinite(after.number)) {
    return {
      variant: 'delta',
      title: String(src.title || shot.title || '').trim().slice(0, 64),
      before,
      after,
    };
  }
  return null;
}

function extractMapSpec(shot = {}, { allowTextFallback = false } = {}) {
  const route = shot.mapRoute || shot.locations || shot.location || null;
  if (!route && !allowTextFallback) return null;
  const fallbackText = allowTextFallback ? `${shot.title || ''} ${shot.sub || ''}` : '';
  const spec = resolveRouteSpec(route, fallbackText);
  if (!spec) return null;
  // Anti-templated (Dec 29): a casual single-country/place mention never
  // generates a filler map. Require 2+ distinct named places, or an
  // explicit map request on the shot.
  const explicitMap = shot.explicitMap === true || shot.explicit_map === true;
  const points = Array.isArray(spec.points) ? spec.points.length : 0;
  if (!explicitMap && points < 2) return null;
  return spec;
}

/**
 * Selects motion graphics ONLY where narration/data justify visual explanation or emphasis,
 * rotating opener grammars so videos never resemble previous ones or start with identical templates.
 */
function chooseShotLayout({
  shot,
  index,
  total,
  prevHighlightIdx,
  lastHighlightType,
  highlightCount = 0,
  maxHighlights = total,
  callout,
  comparePair,
  chartSpec,
  mapSpec,
  dna,
}) {
  const seed = Number(dna?.seed || 17);
  const explicit = normalizeLayoutName(shot.layout);

  // Never render fake/empty charts or empty maps even if requested explicitly
  if (explicit === 'data_chart' && !chartSpec) {
    return callout ? 'stat_counter' : 'word_highlight_marker';
  }
  if (explicit === 'map_route' && !mapSpec) {
    return 'word_highlight_marker';
  }
  if (explicit === 'media_hold') return 'media_hold';

  const spacing = prevHighlightIdx < 0 ? 99 : (index - prevHighlightIdx);

  // Opener variety logic: prevent predictable frame-0 template cloning across runs
  if (index === 0) {
    if (explicit) return explicit;
    const grammar = dna?.openerGrammar || 'staggered_kinetic_reveal';
    if (grammar === 'cold_open_pure') return 'media_hold';
    if (grammar === 'map_zoom_establish' && mapSpec) return 'map_route';
    if (grammar === 'stat_shock_hook' && callout) return 'stat_counter';
    if (grammar === 'archival_plate_zoom') return 'framed_archival';
    if (grammar === 'editorial_title_slate') return 'outline_type';
    if (grammar === 'staggered_kinetic_reveal') return 'kinetic_title';
    return dna?.openerLayout || 'kinetic_title';
  }

  // Delayed title reveal right after a cold open on shot 0
  if (index === 1 && dna?.openerGrammar === 'cold_open_pure' && prevHighlightIdx < 0) {
    if (explicit) return explicit;
    return dna?.openerLayout && dna.openerLayout !== 'framed_archival' ? dna.openerLayout : 'kinetic_title';
  }

  // Closing beat — NO-TEMPLATE: the closer is not chapter_slate every time.
  if (index === total - 1 && total >= 3 && shot.center !== false && spacing >= 2 && highlightCount <= maxHighlights) {
    if (explicit) return explicit;
    const closers = ['chapter_slate', 'outline_type', 'kinetic_title'];
    return closers[(seed + index) % closers.length];
  }

  // Respect explicit verified Muse layout choices (avoid overriding intentional diagrams/charts/highlights)
  if (explicit) {
    return explicit;
  }

  // Enforce clean footage breathing room (~55-68% uncluttered holds) and highlight budget for auto-planned shots
  const reserveClosingSlot = total >= 4 && index === total - 2 ? 1 : 0;
  if (spacing < 2 || highlightCount + reserveClosingSlot >= maxHighlights) {
    return 'media_hold';
  }

  // Data/narration-justified motion graphics (strict priority)
  if (chartSpec) return 'data_chart';
  if (mapSpec) return 'map_route';
  if (Array.isArray(shot.timelineEvents) && shot.timelineEvents.length >= 2) {
    return 'chronology_timeline';
  }
  if (Array.isArray(shot.steps) && shot.steps.length >= 2) {
    return 'process_diagram';
  }
  if (comparePair) return 'contrast_comparison';
  if (hasQuoteContent(shot.title, shot.sub)) return 'evidence_bracket';
  if (callout) {
    return lastHighlightType === 'stat_counter' ? 'word_highlight_marker' : 'stat_counter';
  }
  if (shot.center) {
    return lastHighlightType === 'impact_slab' ? 'outline_type' : 'impact_slab';
  }

  if (spacing >= 3) {
    const graphics = shot.kind === 'image'
      ? ['framed_archival', 'corner_ident', 'word_highlight_marker', 'outline_type', 'evidence_bracket']
      : ['word_highlight_marker', 'kinetic_title', 'corner_ident', 'impact_slab', 'evidence_bracket'];
    const filtered = graphics.filter((g) => g !== lastHighlightType);
    const pool = filtered.length ? filtered : graphics;
    return pool[(seed + index * 3) % pool.length];
  }

  return 'media_hold';
}

function chooseShotMotion({ shot, index, layout, prevMotion, seed }) {
  // Respect explicit animation instructions when provided cleanly
  if (shot.animated === false && layout === 'media_hold') {
    return 'static';
  }
  const explicitMotion = CAMERA_MOTIONS.includes(shot.motion) ? shot.motion : '';
  if (explicitMotion === 'static' && layout === 'media_hold' && shot.animated !== true) {
    return 'static';
  }
  if (explicitMotion && explicitMotion !== 'static' && explicitMotion !== prevMotion) {
    return explicitMotion;
  }

  // Idle clips & calm still holds route cleanly to FFmpeg without wasting Chrome frames.
  // Never emit two 'static' motions consecutively when adjacent holds need pacing separation.
  const canUseIdleStatic = layout === 'media_hold'
    && shot.animated !== true
    && prevMotion !== 'static'
    && (
      (shot.kind === 'video' && (index === 0 ? false : ((seed + index) % 2 === 0)))
      || (shot.kind === 'image' && index > 1 && ((seed + index) % 4 === 0))
    );
  if (canUseIdleStatic) {
    return 'static';
  }

  const pullPool = ['pull_out_reveal', 'pan_left', 'pan_right', 'pan_vertical'];
  const pushPool = ['ken_burns_push', 'diagonal_drift', 'alternate_zoom', 'cinematic_parallax', 'pan_left', 'pan_right'];
  const pool = shot.zoomIn === false ? pullPool : pushPool;
  const filtered = pool.filter((m) => m !== prevMotion);
  const candidates = filtered.length ? filtered : ANIMATED_CAMERA_MOTIONS;
  return candidates[(seed + index * 5) % candidates.length];
}

function chooseShotTransition({ shot, index, prevTransition, motion, seed }) {
  if (index === 0) return 'cross_dissolve';
  // Idle holds keep plain 'cut' / 'cross_dissolve' so FFmpeg handles them fast
  if (motion === 'static') {
    if (shot.transition === 'cross_dissolve') return 'cross_dissolve';
    return ((seed + index) % 3 === 0) ? 'cross_dissolve' : 'cut';
  }
  if (TRANSITIONS.includes(shot.transition) && shot.transition !== prevTransition) return shot.transition;
  const rhythm = ['cut', 'cut', 'cross_dissolve', 'slide_left', 'cut', 'light_leak', 'snap_zoom', 'ink_bleed', 'slide_up', 'push_blur'];
  let picked = rhythm[(seed + index * 7) % rhythm.length];
  if (picked === prevTransition && picked !== 'cut') {
    picked = rhythm[(seed + index * 7 + 1) % rhythm.length];
  }
  return picked;
}

function planEditorialShots(shots, visualDNA, options = {}) {
  const dna = visualDNA || {};
  const seed = Number(dna.seed || 17);
  const list = Array.isArray(shots) ? shots : [];
  const total = list.length;
  const preserveExplicit = Boolean(options.preserveExplicitLayouts);
  // NO-TEMPLATE: the motion-graphic budget follows this video's pacing
  // profile (brisk/staccato videos get more graphics, slow-burn fewer)
  // instead of a fixed 45% for every video.
  const pacing = PACING_PROFILES.find((p) => p.id === dna.pacingProfile) || PACING_PROFILES[1];
  const maxHighlights = total <= 3 ? total : Math.max(2, Math.floor(total * pacing.graphicShare));
  let highlightCount = 0;
  let prevHighlightIdx = -1;
  let lastHighlightType = '';
  let prevMotion = '';
  let prevTransition = '';
  let prevZone = '';

  return list.map((shot, index) => {
    // NO-TEMPLATE HARD BAN: no beat/section label may reach the screen.
    // Strip them from every piece of planner-written display text here, so
    // both render paths (Remotion composition + ffmpeg ASS captions) only
    // ever see clean text, even if a planner writes "HOOK" as a title.
    const cleanTitle = sanitizeFrameText(shot.title);
    const cleanSub = sanitizeFrameText(shot.sub);
    const callout = sanitizeFrameText(String(shot.callout || extractNumericCallout(cleanTitle, cleanSub) || '').slice(0, 24));
    const comparePair = extractComparisonPair(cleanTitle, cleanSub, shot);
    const chartSpec = extractChartData(shot);
    const explicit = normalizeLayoutName(shot.layout);
    const mapSpec = extractMapSpec(shot, { allowTextFallback: explicit === 'map_route' });
    if (chartSpec?.items) chartSpec.items = chartSpec.items.map((it) => ({ ...it, label: sanitizeFrameText(it.label) }));
    if (chartSpec?.title) chartSpec.title = sanitizeFrameText(chartSpec.title);
    if (chartSpec?.before) chartSpec.before = { ...chartSpec.before, label: sanitizeFrameText(chartSpec.before.label) };
    if (chartSpec?.after) chartSpec.after = { ...chartSpec.after, label: sanitizeFrameText(chartSpec.after.label) };
    if (mapSpec?.label) mapSpec.label = sanitizeFrameText(mapSpec.label);

    let layout = preserveExplicit && explicit
      ? explicit
      : chooseShotLayout({
          shot,
          index,
          total,
          prevHighlightIdx,
          lastHighlightType,
          highlightCount,
          maxHighlights,
          callout,
          comparePair,
          chartSpec,
          mapSpec,
          dna,
        });

    // Double guard even under preserveExplicitLayouts
    if (layout === 'data_chart' && !chartSpec) layout = callout ? 'stat_counter' : 'word_highlight_marker';
    if (layout === 'map_route' && !mapSpec) layout = 'word_highlight_marker';
    // Subject-native guard: cross-genre layouts never render (e.g.
    // forensic evidence_bracket / process_diagram on wildlife).
    const genreProfile = dna.genreStyle || null;
    if (genreProfile?.forbiddenLayouts?.includes(layout)) {
      layout = layout === 'evidence_bracket' ? 'corner_ident'
        : layout === 'framed_archival' ? 'corner_ident'
        : 'word_highlight_marker';
    }

    if (layout !== 'media_hold') {
      prevHighlightIdx = index;
      lastHighlightType = layout;
      highlightCount += 1;
    }

    const motion = chooseShotMotion({ shot, index, layout, prevMotion, seed });
    let transition = chooseShotTransition({ shot, index, prevTransition, motion, seed });
    if (genreProfile?.forbiddenTransitions?.includes(transition)) {
      transition = ['wildlife_nature', 'history_royal', 'discovery_lost', 'photo_archival'].includes(genreProfile.id)
        ? 'cross_dissolve' : 'snap_zoom';
    }
    const zone = layout !== 'media_hold'
      ? chooseShotZone({ shot, layout, index, seed, prevZone, focalSide: shot.focalSide })
      : (prevZone || 'upper_left');
    const corner = zoneCornerFallback(zone);
    const emphasis = sanitizeFrameText(String(shot.emphasisWords || shot.emphasis || extractEmphasisPhrase(cleanTitle, callout) || '').slice(0, 48));
    const timelineEvents = Array.isArray(shot.timelineEvents)
      ? shot.timelineEvents.slice(0, 4).map((e) => ({ ...e, date: sanitizeFrameText(e?.date), year: sanitizeFrameText(e?.year), label: sanitizeFrameText(e?.label) }))
      : [];
    const steps = Array.isArray(shot.steps)
      ? shot.steps.slice(0, 3).map((st) => ({ ...st, title: sanitizeFrameText(st?.title), desc: sanitizeFrameText(st?.desc) }))
      : [];
    const entryDelayFrames = Math.max(0, Math.min(45, Math.round(Number(shot.entryDelaySec || 0) * 30)));
    const isAnimated = layout !== 'media_hold'
      || shot.animated === true
      || !['static', 'idle', 'none'].includes(motion)
      || !['cut', 'cross_dissolve'].includes(transition);

    prevMotion = motion;
    prevTransition = transition;
    if (layout !== 'media_hold') prevZone = zone;

    return {
      ...shot,
      title: cleanTitle,
      sub: cleanSub,
      layout,
      zone,
      corner,
      motion,
      transition,
      animated: isAnimated,
      callout,
      emphasis,
      compareLeft: sanitizeFrameText(comparePair?.left || ''),
      compareRight: sanitizeFrameText(comparePair?.right || ''),
      timelineEvents,
      steps,
      chartSpec,
      mapSpec,
      entryDelayFrames,
    };
  });
}

function tsxString(value) {
  return JSON.stringify(String(value || ''));
}

function generateEditorialCompositionTsx({
  topicTag = 'DOCUMENTARY',
  headerText = '',
  shots = [],
  captionsEnabled = true,
  visualDNA = null,
  templateId = 'standard',
  templateConfig = null,
  job = {},
  preserveExplicitLayouts = false,
  directorScenes = null,
  fontFaceCss = '',
  fontFaceRules = [],
} = {}) {
  const dna = visualDNA || synthesizeUniqueDesignSystem({
    templateId,
    templateConfig,
    job,
    topicTag,
    headerText,
  });
  const enrichedShots = planEditorialShots(shots, dna, { preserveExplicitLayouts });
  const hasMapShot = enrichedShots.some((s) => s.layout === 'map_route' && s.mapSpec);
  const styleChrome = dna.styleChrome || STYLE_GRAMMARS[0];

  const compactCountriesData = hasMapShot
    ? JSON.stringify(WORLD_COUNTRIES.map((c) => ({ c: c.code, d: c.d })))
    : '[]';

  // Director hero scenes (Dec 27): validated bespoke components replace
  // the fixed-layout Shot for their index. Absent/empty = old path,
  // byte-identical composition.
  const directorByIndex = directorScenes && typeof directorScenes === 'object' ? directorScenes : {};
  const directorImports = Object.keys(directorByIndex)
    .map((i) => `import { HeroScene as DirectorHero${i} } from "./director/Hero${i}";`)
    .join('\n');

  const shotLines = enrichedShots.map((s, shotIndex) => {
    const directorProps = directorByIndex[shotIndex] || directorByIndex[String(shotIndex)];
    if (directorProps) {
      return `      <Sequence from={${s.from}} durationInFrames={${s.dur}}><DirectorHero${shotIndex} {...${JSON.stringify(directorProps)}} /></Sequence>`;
    }
    // Pre-grade (Dec 2): a shot whose still was graded at plan time
    // renders its graded copy with no CSS filter (graded prop). Any
    // shot without gradedAssetPath renders the original asset with the
    // filter — the fallback that keeps the old path.
    const cleanPath = String(s.gradedAssetPath || s.assetPath || '').replace(/"/g, '');
    const assetProp = s.assetType === 'video'
      ? `video="${cleanPath}"`
      : `image="${cleanPath}"`;
    const timelineJson = s.timelineEvents?.length ? JSON.stringify(s.timelineEvents) : '';
    const stepsJson = s.steps?.length ? JSON.stringify(s.steps) : '';
    const chartJson = s.chartSpec ? JSON.stringify(s.chartSpec) : '';
    const mapJson = s.mapSpec ? JSON.stringify(s.mapSpec) : '';
    const attrs = [
      `from={${s.from}}`,
      `dur={${s.dur}}`,
      assetProp,
      `title={${tsxString(s.title)}}`,
      s.sub ? `sub={${tsxString(s.sub)}}` : '',
      s.callout ? `callout={${tsxString(s.callout)}}` : '',
      s.emphasis ? `emphasis={${tsxString(s.emphasis)}}` : '',
      s.compareLeft ? `compareLeft={${tsxString(s.compareLeft)}}` : '',
      s.compareRight ? `compareRight={${tsxString(s.compareRight)}}` : '',
      timelineJson ? `timelineJson={${tsxString(timelineJson)}}` : '',
      stepsJson ? `stepsJson={${tsxString(stepsJson)}}` : '',
      chartJson ? `chartJson={${tsxString(chartJson)}}` : '',
      mapJson ? `mapJson={${tsxString(mapJson)}}` : '',
      s.entryDelayFrames ? `entryDelay={${s.entryDelayFrames}}` : '',
      `layout="${s.layout}"`,
      `zone="${s.zone || 'upper_left'}"`,
      `motion="${s.motion}"`,
      `transition="${s.transition}"`,
      `corner="${s.corner || 'top_left'}"`,
      s.beat ? `beat="${String(s.beat).replace(/"/g, '')}"` : '',
      s.zoomIn ? 'zoomIn' : '',
      s.center ? 'center' : '',
      s.gradedAssetPath ? 'graded' : '',
    ].filter(Boolean).join(' ');
    return `      <Shot ${attrs} />`;
  }).join('\n');

  const mapConstantBlock = hasMapShot
    ? `const MAP_COUNTRIES: Array<{ c: string; d: string }> = ${compactCountriesData};`
    : 'const MAP_COUNTRIES: Array<{ c: string; d: string }> = [];';

  const captionHelperBlock = captionsEnabled
    ? `
const renderHighlightedText = (text: string, phrase?: string) => {
  const cleanText = String(text || "");
  const needle = String(phrase || "").trim();
  const idx = needle ? cleanText.toLowerCase().indexOf(needle.toLowerCase()) : -1;
  if (idx < 0) return <>{cleanText}</>;
  const before = cleanText.slice(0, idx);
  const hit = cleanText.slice(idx, idx + needle.length);
  const after = cleanText.slice(idx + needle.length);
  return (
    <>
      {before}
      <span style={{ color: ACCENT }}>{hit}</span>
      {after}
    </>
  );
};

const HighlightRule: React.FC<{ progress: number; width: number; align?: "left" | "center" | "right" }> = ({ progress, width, align = "left" }) => (
  <div
    style={{
      marginTop: 14,
      width: Math.max(0, width * progress),
      maxWidth: "100%",
      height: STYLE_RULE_H,
      background: \`linear-gradient(90deg, \${ACCENT}, \${ACCENT2})\`,
      marginLeft: align === "center" ? "auto" : align === "right" ? "auto" : undefined,
      marginRight: align === "center" ? "auto" : undefined,
    }}
  />
);

const formatAnimatedNumber = (rawCallout: string, progress: number): string => {
  const raw = String(rawCallout || "").trim();
  const m = raw.match(/^([^0-9.-]*)(\\d+(?:[.,]\\d+)?)(.*)$/);
  if (!m) return raw;
  const prefix = m[1] || "";
  const rawNum = m[2];
  const hasComma = rawNum.includes(",");
  const target = Number(rawNum.replace(/,/g, ""));
  if (!Number.isFinite(target) || target === 0) return raw;
  const decimals = rawNum.includes(".") ? Math.min(2, (rawNum.split(".")[1] || "").length) : 0;
  const val = target * progress;
  const formatted = decimals > 0
    ? val.toFixed(decimals)
    : hasComma
      ? Math.round(val).toLocaleString("en-US")
      : String(Math.round(val));
  return \`\${prefix}\${formatted}\${m[3] || ""}\`;
};

const parseChartNumber = (rawVal: unknown): number => {
  if (typeof rawVal === "number") return Number.isFinite(rawVal) ? rawVal : NaN;
  const text = String(rawVal || "").trim().replace(/,/g, "");
  const m = text.match(/-?\\d+(?:\\.\\d+)?/);
  if (!m) return NaN;
  const mult = /\\btrillion\\b|\\d\\s*T\\b/i.test(text) ? 1e12
    : /\\bbillion\\b|\\d\\s*B\\b/i.test(text) ? 1e9
      : /\\bmillion\\b|\\d\\s*M\\b/i.test(text) ? 1e6
        : /\\bthousand\\b|\\d\\s*K\\b/i.test(text) ? 1e3 : 1;
  return Number(m[0]) * mult;
};

const resolveZoneBox = (zone: string, maxWidth = 880): { style: React.CSSProperties; textAlign: "left" | "center" | "right"; dirX: number; dirY: number } => {
  switch (zone) {
    case "upper_right":
      return { style: { position: "absolute", top: "9%", right: "7%", maxWidth }, textAlign: "right", dirX: 1, dirY: -1 };
    case "mid_left":
      return { style: { position: "absolute", top: "33%", left: "7%", maxWidth }, textAlign: "left", dirX: -1, dirY: 0 };
    case "mid_right":
      return { style: { position: "absolute", top: "33%", right: "7%", maxWidth }, textAlign: "right", dirX: 1, dirY: 0 };
    case "lower_left":
      return { style: { position: "absolute", bottom: "11%", left: "7%", maxWidth }, textAlign: "left", dirX: -1, dirY: 1 };
    case "lower_right":
      return { style: { position: "absolute", bottom: "11%", right: "7%", maxWidth }, textAlign: "right", dirX: 1, dirY: 1 };
    case "center":
      return { style: { position: "absolute", top: "30%", left: "9%", right: "9%", margin: "0 auto", maxWidth: Math.max(maxWidth, 1180) }, textAlign: "center", dirX: 0, dirY: 1 };
    case "upper_left":
    default:
      return { style: { position: "absolute", top: "9%", left: "7%", maxWidth }, textAlign: "left", dirX: -1, dirY: -1 };
  }
};

const StudioPanel: React.FC<{ children: React.ReactNode; style?: React.CSSProperties }> = ({ children, style }) => (
  <div
    style={{
      background: SURFACE_RGBA,
      border: \`1px solid \${BORDER_COLOR}\`,
      borderRadius: STYLE_PANEL_RADIUS,
      boxShadow: "0 24px 64px rgba(0,0,0,0.62)",
      padding: "28px 36px",
      ...style,
    }}
  >
    {children}
  </div>
);

const MapRouteOverlay: React.FC<{
  mapJson?: string;
  beat?: string;
  title: string;
  sub?: string;
  local: number;
  enter: number;
  wipe: number;
  opacity: number;
}> = ({ mapJson, beat, title, sub, enter, wipe, opacity }) => {
  let spec: {
    points: Array<{ name: string; label?: string; x: number; y: number }>;
    highlightedCodes: string[];
    focusX: number;
    focusY: number;
    zoom: number;
    label?: string;
  } | null = null;
  try { spec = mapJson ? JSON.parse(mapJson) : null; } catch { spec = null; }
  if (!spec || !Array.isArray(spec.points) || !spec.points.length) return null;

  const camEase = Math.min(1, enter * 1.15);
  const currentZoom = 1.05 + (Math.max(1.25, spec.zoom) - 1.05) * camEase;
  const cx = 600 + (spec.focusX - 600) * camEase;
  const cy = 350 + (spec.focusY - 350) * camEase;
  const tx = 600 - cx * currentZoom;
  const ty = 350 - cy * currentZoom;
  const highlightSet = new Set(spec.highlightedCodes || []);

  const pts = spec.points;
  const routeD = pts.length >= 2
    ? pts.map((pt, idx) => {
        if (idx === 0) return \`M \${pt.x} \${pt.y}\`;
        const prev = pts[idx - 1];
        const midX = (prev.x + pt.x) / 2;
        const arcLift = Math.min(95, Math.max(24, Math.hypot(pt.x - prev.x, pt.y - prev.y) * 0.24));
        const midY = (prev.y + pt.y) / 2 - arcLift;
        return \`Q \${midX.toFixed(1)} \${midY.toFixed(1)} \${pt.x} \${pt.y}\`;
      }).join(" ")
    : "";

  return (
    <div
      style={{
        position: "absolute",
        top: "10%",
        left: "7%",
        right: "7%",
        bottom: "10%",
        opacity,
        borderRadius: STYLE_PANEL_RADIUS,
        overflow: "hidden",
        background: BACKGROUND,
        border: \`1px solid \${BORDER_COLOR}\`,
        boxShadow: "0 28px 80px rgba(0,0,0,0.78)",
        pointerEvents: "none",
      }}
    >
      <div style={{ position: "absolute", top: 24, left: 32, right: 32, zIndex: 4, display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
        <div>
          <div style={{ fontFamily: MONO_FONT, fontSize: 18, fontWeight: 700, letterSpacing: 4, color: ACCENT, textTransform: "uppercase" }}>
            {\`GEOGRAPHIC LOCATOR // \${TOPIC_TAG}\`}
          </div>
          <div style={{ marginTop: 6, fontFamily: DISPLAY_FONT, fontSize: 38, fontWeight: 900, color: PRIMARY, textTransform: "uppercase", letterSpacing: "-0.01em" }}>
            {title || spec.label}
          </div>
        </div>
        {sub ? (
          <div style={{ maxWidth: 440, textAlign: "right", fontFamily: BODY_FONT, fontSize: 22, color: SECONDARY, lineHeight: 1.25 }}>
            {sub}
          </div>
        ) : null}
      </div>

      <svg viewBox="0 0 1200 700" style={{ width: "100%", height: "100%", display: "block" }}>
        <g opacity={0.14}>
          {[100, 200, 300, 400, 500, 600].map((y) => (
            <line key={\`lat-\${y}\`} x1={0} y1={y} x2={1200} y2={y} stroke={SECONDARY} strokeWidth={0.8} strokeDasharray="4 6" />
          ))}
          {[150, 300, 450, 600, 750, 900, 1050].map((x) => (
            <line key={\`lon-\${x}\`} x1={x} y1={0} x2={x} y2={700} stroke={SECONDARY} strokeWidth={0.8} strokeDasharray="4 6" />
          ))}
        </g>

        <g transform={\`translate(\${tx.toFixed(2)}, \${ty.toFixed(2)}) scale(\${currentZoom.toFixed(4)})\`}>
          {MAP_COUNTRIES.map((country, idx) => {
            const active = highlightSet.has(country.c);
            return (
              <path
                key={idx}
                d={country.d}
                fill={active ? ACCENT : SURFACE}
                fillOpacity={active ? 0.34 : 0.72}
                stroke={active ? ACCENT : SECONDARY}
                strokeOpacity={active ? 0.92 : 0.30}
                strokeWidth={active ? 1.8 : 0.8}
                vectorEffect="non-scaling-stroke"
              />
            );
          })}

          {routeD ? (
            <>
              <path
                d={routeD}
                fill="none"
                stroke={ACCENT2}
                strokeWidth={2.8 / currentZoom}
                strokeOpacity={0.35}
                strokeDasharray={\`\${6 / currentZoom} \${6 / currentZoom}\`}
              />
              <path
                d={routeD}
                fill="none"
                stroke={ACCENT}
                strokeWidth={4.2 / currentZoom}
                strokeLinecap="round"
                pathLength={100}
                strokeDasharray="100"
                strokeDashoffset={Math.round((1 - wipe) * 100)}
              />
            </>
          ) : null}

          {pts.map((pt, i) => {
            const delayProgress = Math.max(0, Math.min(1, wipe * 1.4 - i * 0.25));
            const rOuter = (18 / currentZoom) * (0.7 + 0.4 * delayProgress);
            const rInner = 6 / currentZoom;
            return (
              <g key={i} opacity={delayProgress}>
                <circle cx={pt.x} cy={pt.y} r={rOuter} fill={ACCENT} fillOpacity={0.20} stroke={ACCENT} strokeWidth={1.4 / currentZoom} />
                <circle cx={pt.x} cy={pt.y} r={rInner} fill={ACCENT} stroke={PRIMARY} strokeWidth={1.4 / currentZoom} />
                <g transform={\`translate(\${pt.x + (12 / currentZoom)}, \${pt.y - (10 / currentZoom)}) scale(\${(1 / currentZoom).toFixed(4)})\`}>
                  <rect x={0} y={-22} width={Math.max(82, Math.round(String(pt.label || pt.name).length * 10.6 + 24))} height={30} rx={4} fill={BACKGROUND} fillOpacity={0.92} stroke={ACCENT} strokeWidth={1.4} />
                  <text x={12} y={-2} fill={PRIMARY} fontFamily={MONO_FONT} fontSize={16} fontWeight={700}>
                    {String(pt.label || pt.name).toUpperCase()}
                  </text>
                </g>
              </g>
            );
          })}
        </g>
      </svg>
    </div>
  );
};

const DataChartOverlay: React.FC<{
  chartJson?: string;
  beat?: string;
  title: string;
  sub?: string;
  enter: number;
  wipe: number;
  opacity: number;
}> = ({ chartJson, beat, title, sub, enter, wipe, opacity }) => {
  let spec: {
    variant?: string;
    title?: string;
    unit?: string;
    items?: Array<{ label: string; value: string; number: number }>;
    before?: { label: string; value: string; number: number };
    after?: { label: string; value: string; number: number };
  } | null = null;
  try { spec = chartJson ? JSON.parse(chartJson) : null; } catch { spec = null; }
  if (!spec) return null;

  const variant = String(spec.variant || "editorial_bar").toLowerCase();
  const items = Array.isArray(spec.items) ? spec.items : [];
  const heading = spec.title || title;

  if (variant === "delta" && spec.before && spec.after) {
    return (
      <div style={{ position: "absolute", top: "24%", left: "9%", right: "9%", bottom: "22%", opacity, pointerEvents: "none" }}>
        <StudioPanel style={{ height: "100%", display: "flex", flexDirection: "column", justifyContent: "space-between" }}>
          <div style={{ fontFamily: MONO_FONT, fontSize: 19, fontWeight: 700, letterSpacing: 4, color: ACCENT, textTransform: "uppercase" }}>
            {TOPIC_TAG} // {heading}
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 120px 1fr", alignItems: "center", gap: 36, margin: "18px 0" }}>
            {[spec.before, spec.after].map((entry, idx) => {
              const step = Math.max(0, Math.min(1, (wipe - idx * 0.2) / 0.8));
              return (
                <div key={idx} style={{ borderBottom: \`4px solid \${idx ? ACCENT : SECONDARY}\`, paddingBottom: 22, opacity: step, transform: \`translateY(\${((1 - step) * 24).toFixed(1)}px)\` }}>
                  <div style={{ fontFamily: MONO_FONT, fontSize: 21, color: SECONDARY, textTransform: "uppercase", letterSpacing: 3 }}>{entry.label}</div>
                  <div style={{ marginTop: 10, fontFamily: DISPLAY_FONT, fontSize: 78, fontWeight: 900, color: idx ? ACCENT : PRIMARY, lineHeight: 1.0 }}>
                    {formatAnimatedNumber(entry.value, step)}
                  </div>
                </div>
              );
            }).reduce<React.ReactNode[]>((acc, el, i) => i ? [...acc, <div key="arr" style={{ height: 3, background: ACCENT, transform: \`scaleX(\${wipe})\` }} />, el] : [el], [])}
          </div>
          {sub ? <div style={{ fontFamily: BODY_FONT, fontSize: 25, color: SECONDARY }}>{sub}</div> : <div />}
        </StudioPanel>
      </div>
    );
  }

  if (items.length < 2) return null;
  const maxVal = Math.max(1, ...items.map((r) => Math.max(0, r.number || parseChartNumber(r.value) || 0)));

  return (
    <div style={{ position: "absolute", top: "16%", left: "9%", right: "9%", bottom: "16%", opacity, pointerEvents: "none" }}>
      <StudioPanel style={{ height: "100%", display: "flex", flexDirection: "column", justifyContent: "space-between" }}>
        <div>
          <div style={{ fontFamily: MONO_FONT, fontSize: 18, fontWeight: 700, letterSpacing: 4, color: ACCENT, textTransform: "uppercase" }}>
            {\`DATA BRIEF // \${TOPIC_TAG}\`}
          </div>
          <div style={{ marginTop: 8, fontFamily: DISPLAY_FONT, fontSize: 42, fontWeight: 900, color: PRIMARY, textTransform: "uppercase", letterSpacing: "-0.01em" }}>
            {heading}
          </div>
        </div>

        {(variant === "trend_line" || variant === "line" || variant === "area") ? (
          <svg viewBox="0 0 1160 440" style={{ width: "100%", height: "64%", overflow: "visible" }}>
            {[0, 1, 2, 3].map((g) => (
              <line key={g} x1={40} x2={1120} y1={50 + g * 100} y2={50 + g * 100} stroke="rgba(255,255,255,0.14)" strokeWidth={1.5} />
            ))}
            {(() => {
              const pts = items.map((row, idx) => ({
                x: 80 + idx * (980 / Math.max(1, items.length - 1)),
                y: 350 - (Math.max(0, row.number) / maxVal) * 280,
                label: row.label,
                value: row.value,
              }));
              const d = pts.map((p, idx) => \`\${idx ? "L" : "M"} \${p.x.toFixed(1)} \${p.y.toFixed(1)}\`).join(" ");
              const areaD = \`\${d} L \${pts[pts.length - 1].x.toFixed(1)} 350 L \${pts[0].x.toFixed(1)} 350 Z\`;
              return (
                <g>
                  <defs>
                    <clipPath id="chart-reveal-clip">
                      <rect x={0} y={0} width={Math.round(1160 * wipe)} height={440} />
                    </clipPath>
                  </defs>
                  <path d={areaD} fill={ACCENT} fillOpacity={0.22} clipPath="url(#chart-reveal-clip)" />
                  <path d={d} fill="none" stroke={ACCENT} strokeWidth={6} strokeLinecap="round" strokeLinejoin="round" clipPath="url(#chart-reveal-clip)" />
                  {pts.map((pt, i) => (
                    <g key={i} opacity={Math.min(1, Math.max(0, wipe * 1.4 - i * 0.15))}>
                      <circle cx={pt.x} cy={pt.y} r={9} fill={ACCENT} stroke={PRIMARY} strokeWidth={2} />
                      <text x={pt.x} y={pt.y - 20} textAnchor="middle" fill={PRIMARY} fontFamily={MONO_FONT} fontSize={22} fontWeight={800}>
                        {pt.value}
                      </text>
                      <text x={pt.x} y={405} textAnchor="middle" fill={SECONDARY} fontFamily={BODY_FONT} fontSize={20} fontWeight={700}>
                        {pt.label}
                      </text>
                    </g>
                  ))}
                </g>
              );
            })()}
          </svg>
        ) : (variant === "ranked_bars" || variant === "horizontal_bars") ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 22, flex: 1, justifyContent: "center", paddingTop: 12 }}>
            {items.map((row, idx) => {
              const step = Math.max(0, Math.min(1, (wipe - idx * 0.08) / 0.72));
              const pct = Math.max(4, (row.number / maxVal) * 100 * step);
              return (
                <div key={idx} style={{ display: "grid", gridTemplateColumns: "240px 1fr 160px", alignItems: "center", gap: 24 }}>
                  <div style={{ fontFamily: BODY_FONT, fontSize: 24, fontWeight: 700, color: PRIMARY, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{row.label}</div>
                  <div style={{ height: 28, background: "rgba(255,255,255,0.08)", borderRadius: 4, overflow: "hidden" }}>
                    <div style={{ width: \`\${pct.toFixed(1)}%\`, height: "100%", background: idx === 0 ? ACCENT : ACCENT2 }} />
                  </div>
                  <div style={{ textAlign: "right", fontFamily: MONO_FONT, fontSize: 26, fontWeight: 800, color: idx === 0 ? ACCENT : PRIMARY }}>
                    {formatAnimatedNumber(row.value, step)}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-around", flex: 1, paddingTop: 28, paddingBottom: 10, borderBottom: "2px solid rgba(255,255,255,0.28)", gap: 28 }}>
            {items.map((row, idx) => {
              const step = Math.max(0, Math.min(1, (wipe - idx * 0.08) / 0.72));
              const hPct = Math.max(6, (row.number / maxVal) * 76 * step);
              return (
                <div key={idx} style={{ flex: 1, height: "100%", display: "flex", flexDirection: "column", justifyContent: "flex-end", alignItems: "center", minWidth: 0 }}>
                  <div style={{ fontFamily: MONO_FONT, fontSize: 26, fontWeight: 800, color: idx === items.length - 1 ? ACCENT : PRIMARY, marginBottom: 12, opacity: step }}>
                    {formatAnimatedNumber(row.value, step)}
                  </div>
                  <div style={{ width: "58%", height: \`\${hPct.toFixed(1)}%\`, background: idx === items.length - 1 ? ACCENT : "rgba(245,247,245,0.82)", borderTop: \`4px solid \${PRIMARY}\`, borderRadius: "4px 4px 0 0" }} />
                  <div style={{ marginTop: 14, fontFamily: BODY_FONT, fontSize: 21, fontWeight: 700, color: SECONDARY, textAlign: "center", lineHeight: 1.2 }}>
                    {row.label}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {sub ? (
          <div style={{ fontFamily: BODY_FONT, fontSize: 22, color: SECONDARY, opacity: enter }}>
            {sub}
          </div>
        ) : null}
      </StudioPanel>
    </div>
  );
};

const Caption: React.FC<{
  title: string;
  sub?: string;
  callout?: string;
  emphasis?: string;
  compareLeft?: string;
  compareRight?: string;
  timelineJson?: string;
  stepsJson?: string;
  chartJson?: string;
  mapJson?: string;
  entryDelay?: number;
  layout: string;
  zone?: string;
  corner: string;
  beat?: string;
  local: number;
  dur: number;
  align?: "left" | "center" | "right";
}> = ({
  title,
  sub,
  callout,
  emphasis,
  compareLeft,
  compareRight,
  timelineJson,
  stepsJson,
  chartJson,
  mapJson,
  entryDelay = 0,
  layout,
  zone = "upper_left",
  corner,
  beat,
  local,
  dur,
  align = "left",
}) => {
  if (layout === "media_hold") {
    return null;
  }

  const shifted = Math.max(0, local - entryDelay);
  const enter = spring({ frame: shifted, fps: 24, config: { damping: 15, stiffness: 175, mass: 0.36 } });
  const wipe = interpolate(shifted, [3, 24], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  const exitStart = Math.max(18, dur - 12);
  const exit = interpolate(local, [exitStart, dur], [1, 0], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  const opacity = local < entryDelay ? 0 : Math.min(enter, exit);
  const dropShadow = "0 6px 24px rgba(0,0,0,0.85)";
  const placement = resolveZoneBox(zone);
  const textAlign = placement.textAlign;

  // 1. Geographic Map & Route Animation (Natural Earth public domain vectors)
  if (layout === "map_route") {
    return <MapRouteOverlay mapJson={mapJson} beat={beat} title={title} sub={sub} local={local} enter={enter} wipe={wipe} opacity={opacity} />;
  }

  // 2. Source-Bound Quantitative Chart
  if (layout === "data_chart") {
    return <DataChartOverlay chartJson={chartJson} beat={beat} title={title} sub={sub} enter={enter} wipe={wipe} opacity={opacity} />;
  }

  // 3. Spatial Connected Process Diagram (replaces flat bottom 3-card row)
  if (layout === "process_diagram") {
    let nodes: Array<{ title?: string; desc?: string }> = [];
    try { nodes = stepsJson ? JSON.parse(stepsJson) : []; } catch { nodes = []; }
    if (!nodes.length) {
      nodes = [
        { title, desc: sub || "" },
        { title: sub || "NEXT", desc: TOPIC_TAG },
      ];
    }
    const items = nodes.slice(0, 3);
    const coords = items.length === 2
      ? [{ xPct: 26, yPct: 48 }, { xPct: 74, yPct: 48 }]
      : [{ xPct: 20, yPct: 58 }, { xPct: 50, yPct: 36 }, { xPct: 80, yPct: 58 }];
    return (
      <div style={{ position: "absolute", top: "17%", left: "7%", right: "7%", bottom: "17%", opacity, pointerEvents: "none" }}>
        <StudioPanel style={{ position: "relative", height: "100%", padding: "28px 34px" }}>
          <div style={{ fontFamily: MONO_FONT, fontSize: 18, fontWeight: 700, letterSpacing: 4, color: ACCENT, textTransform: "uppercase" }}>
            {\`PROCESS SEQUENCE // \${TOPIC_TAG}\`}
          </div>
          <svg viewBox="0 0 1000 420" preserveAspectRatio="none" style={{ position: "absolute", inset: 0, width: "100%", height: "100%" }}>
            {coords.slice(0, -1).map((fromPt, idx) => {
              const toPt = coords[idx + 1];
              const x1 = fromPt.xPct * 10;
              const y1 = fromPt.yPct * 4.2;
              const x2 = toPt.xPct * 10;
              const y2 = toPt.yPct * 4.2;
              const cx = (x1 + x2) / 2;
              const cy = Math.min(y1, y2) - 42;
              const d = \`M \${x1} \${y1} Q \${cx} \${cy} \${x2} \${y2}\`;
              return (
                <path
                  key={idx}
                  d={d}
                  fill="none"
                  stroke={ACCENT}
                  strokeWidth={3.5}
                  strokeDasharray={400}
                  strokeDashoffset={Math.round(400 * (1 - wipe))}
                />
              );
            })}
          </svg>
          {items.map((step, idx) => {
            const pt = coords[idx] || coords[coords.length - 1];
            const nodeOpacity = Math.min(1, Math.max(0.18, wipe * 1.5 - idx * 0.22));
            return (
              <div
                key={idx}
                style={{
                  position: "absolute",
                  left: \`\${pt.xPct}%\`,
                  top: \`\${pt.yPct}%\`,
                  transform: \`translate(-50%, -50%) translateY(\${((1 - nodeOpacity) * 14).toFixed(1)}px)\`,
                  width: items.length === 2 ? "38%" : "27%",
                  background: BACKGROUND,
                  border: \`1.5px solid \${idx === items.length - 1 ? ACCENT : BORDER_COLOR}\`,
                  borderRadius: STYLE_PANEL_RADIUS,
                  padding: "20px 24px",
                  opacity: nodeOpacity,
                  boxShadow: "0 16px 36px rgba(0,0,0,0.48)",
                }}
              >
                <div style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
                  <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 28, height: 28, borderRadius: STYLE_BADGE_RADIUS, background: idx === items.length - 1 ? ACCENT : ACCENT2, color: CONTRAST, fontFamily: MONO_FONT, fontSize: 15, fontWeight: 900 }}>
                    0{idx + 1}
                  </span>
                  <span style={{ fontFamily: DISPLAY_FONT, fontSize: 27, fontWeight: 900, color: PRIMARY, textTransform: "uppercase" }}>
                    {step.title || ""}
                  </span>
                </div>
                {step.desc ? (
                  <div style={{ marginTop: 10, fontFamily: BODY_FONT, fontSize: 21, color: SECONDARY, lineHeight: 1.28 }}>
                    {step.desc}
                  </div>
                ) : null}
              </div>
            );
          })}
        </StudioPanel>
      </div>
    );
  }

  // 4. Elevated Center-Stage Chronology Timeline
  if (layout === "chronology_timeline") {
    let nodes: Array<{ date?: string; year?: string; label?: string }> = [];
    try { nodes = timelineJson ? JSON.parse(timelineJson) : []; } catch { nodes = []; }
    if (!nodes.length) {
      nodes = [
        { date: "ORIGIN", label: title },
        ...(sub ? [{ date: "SHIFT", label: sub }] : []),
      ];
    }
    return (
      <div style={{ position: "absolute", top: "28%", left: "8%", right: "8%", opacity, pointerEvents: "none" }}>
        <StudioPanel>
          <div style={{ fontFamily: MONO_FONT, fontSize: 18, fontWeight: 700, letterSpacing: 4, color: ACCENT, textTransform: "uppercase", marginBottom: 22 }}>
            {\`CHRONOLOGY // \${TOPIC_TAG}\`}
          </div>
          <div style={{ position: "relative", width: "100%", paddingTop: 26 }}>
            <div style={{ position: "absolute", top: 6, left: 8, right: 8, height: 2, background: "rgba(255,255,255,0.20)" }} />
            <div style={{ position: "absolute", top: 6, left: 8, width: \`calc(\${Math.round(wipe * 100)}% - 16px)\`, height: 3, background: ACCENT }} />
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 28 }}>
              {nodes.slice(0, 4).map((node, i, all) => {
                const isLastNode = i === all.length - 1;
                return (
                  <div
                    key={i}
                    style={{
                      flex: "0 1 280px",
                      display: "flex",
                      flexDirection: "column",
                      alignItems: isLastNode ? "flex-end" : i === 0 ? "flex-start" : "center",
                      textAlign: isLastNode ? "right" : i === 0 ? "left" : "center",
                      opacity: Math.min(1, Math.max(0.15, wipe * 1.6 - i * 0.2)),
                      transform: \`translateY(\${((1 - Math.min(1, wipe * 1.4)) * 12).toFixed(1)}px)\`,
                    }}
                  >
                    <div style={{ width: 14, height: 14, borderRadius: "50%", background: BACKGROUND, border: \`3px solid \${ACCENT}\`, marginTop: -26, marginBottom: 14 }} />
                    <div style={{ fontFamily: MONO_FONT, fontSize: 28, fontWeight: 900, color: ACCENT }}>{String(node.date || node.year || "").toUpperCase()}</div>
                    <div style={{ fontFamily: BODY_FONT, fontSize: 24, fontWeight: 700, color: PRIMARY, marginTop: 8, lineHeight: 1.24 }}>{String(node.label || "")}</div>
                  </div>
                );
              })}
            </div>
          </div>
        </StudioPanel>
      </div>
    );
  }

  // 5. Center-Stage Asymmetrical Contrast Comparison
  if (layout === "contrast_comparison") {
    const leftLabel = compareLeft || title;
    const rightLabel = compareRight || sub || "TODAY";
    return (
      <div style={{ position: "absolute", top: "28%", left: "9%", right: "9%", opacity, pointerEvents: "none" }}>
        <StudioPanel style={{ borderTop: \`3px solid \${ACCENT}\`, borderBottom: \`2px solid rgba(255,255,255,0.24)\`, padding: "36px 40px" }}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr auto 1fr", alignItems: "center", gap: 36 }}>
            <div style={{ textAlign: "right", fontFamily: DISPLAY_FONT, fontSize: 50, fontWeight: 900, color: PRIMARY, textTransform: "uppercase", transform: \`translateX(\${((1 - enter) * -30).toFixed(1)}px)\` }}>
              {leftLabel}
            </div>
            <div style={{ padding: "8px 14px", borderRadius: STYLE_BADGE_RADIUS, background: ACCENT, color: CONTRAST, fontFamily: MONO_FONT, fontSize: 22, fontWeight: 900, letterSpacing: 3 }}>
              VS
            </div>
            <div style={{ textAlign: "left", fontFamily: DISPLAY_FONT, fontSize: 50, fontWeight: 900, color: ACCENT2, textTransform: "uppercase", transform: \`translateX(\${((1 - enter) * 30).toFixed(1)}px)\` }}>
              {rightLabel}
            </div>
          </div>
        </StudioPanel>
      </div>
    );
  }

  // 6. Dynamic Multi-Zone Highlighter Marker Sweep
  if (layout === "word_highlight_marker") {
    const cleanText = String(title || "");
    const needle = String(emphasis || "").trim();
    const idx = needle ? cleanText.toLowerCase().indexOf(needle.toLowerCase()) : -1;
    return (
      <div
        style={{
          ...placement.style,
          textAlign,
          opacity,
          transform: \`translateY(\${(placement.dirY * (1 - enter) * 18).toFixed(1)}px)\`,
          filter: \`drop-shadow(\${dropShadow})\`,
          pointerEvents: "none",
        }}
      >
        <div style={{ display: "inline-flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
          <span style={{ width: Math.round(32 * wipe), height: STYLE_RULE_H, background: ACCENT }} />
          <span style={{ fontFamily: MONO_FONT, fontSize: 19, fontWeight: 700, letterSpacing: 4, color: ACCENT, textTransform: "uppercase" }}>
            {TOPIC_TAG}
          </span>
        </div>
        <div
          style={{
            fontFamily: DISPLAY_FONT,
            fontSize: cleanText.length > 28 ? 54 : 68,
            fontWeight: 900,
            lineHeight: 1.08,
            letterSpacing: "-0.02em",
            color: PRIMARY,
            textTransform: "uppercase",
          }}
        >
          {idx >= 0 ? (
            <>
              {cleanText.slice(0, idx)}
              <span
                style={{
                  position: "relative",
                  display: "inline-block",
                  isolation: "isolate",
                  padding: "2px 14px",
                  marginLeft: idx > 0 ? 4 : 0,
                  color: wipe > 0.35 ? CONTRAST : PRIMARY,
                }}
              >
                <span
                  style={{
                    position: "absolute",
                    left: 0,
                    top: "5%",
                    bottom: "5%",
                    width: \`\${Math.round(wipe * 100)}%\`,
                    background: ACCENT,
                    borderRadius: STYLE_BADGE_RADIUS,
                    zIndex: 0,
                  }}
                />
                <span style={{ position: "relative", zIndex: 1 }}>{cleanText.slice(idx, idx + needle.length)}</span>
              </span>
              {cleanText.slice(idx + needle.length)}
            </>
          ) : (
            cleanText
          )}
        </div>
        {sub ? (
          <div style={{ marginTop: 14, fontFamily: BODY_FONT, fontSize: 27, color: SECONDARY, lineHeight: 1.26 }}>
            {sub}
          </div>
        ) : null}
      </div>
    );
  }

  // 7. Kinetic Stacked Editorial Reveal (Modern Opener / Accent Anchor)
  if (layout === "kinetic_title") {
    const cleanText = String(title || "");
    const words = cleanText.split(/\\s+/).filter(Boolean);
    const lines = words.length <= 3
      ? [words.join(" ")]
      : [words.slice(0, Math.ceil(words.length / 2)).join(" "), words.slice(Math.ceil(words.length / 2)).join(" ")];
    return (
      <div
        style={{
          ...placement.style,
          textAlign,
          opacity,
          transform: \`translateX(\${(placement.dirX * (1 - enter) * 26).toFixed(1)}px)\`,
          filter: \`drop-shadow(\${dropShadow})\`,
          pointerEvents: "none",
        }}
      >
        <div style={{ fontFamily: MONO_FONT, fontSize: 19, fontWeight: 700, letterSpacing: 5, color: ACCENT, textTransform: "uppercase", marginBottom: 12 }}>
          {TOPIC_TAG}
        </div>
        {lines.map((line, i) => {
          const lp = Math.max(0, Math.min(1, enter * 1.3 - i * 0.22));
          return (
            <div
              key={i}
              style={{
                fontFamily: DISPLAY_FONT,
                fontSize: lines.length === 1 ? 74 : 64,
                fontWeight: 900,
                lineHeight: 0.98,
                letterSpacing: "-0.02em",
                color: PRIMARY,
                textTransform: "uppercase",
                opacity: lp,
                transform: \`translateY(\${((1 - lp) * 18).toFixed(1)}px)\`,
              }}
            >
              {renderHighlightedText(line, emphasis)}
            </div>
          );
        })}
        <HighlightRule progress={wipe} width={180} align={textAlign} />
        {sub ? <div style={{ marginTop: 14, fontFamily: BODY_FONT, fontSize: 27, color: SECONDARY, lineHeight: 1.28 }}>{sub}</div> : null}
      </div>
    );
  }

  // 8. Multi-Zone Impact Slab
  if (layout === "impact_slab") {
    const cleanText = String(title || "");
    const focus = String(emphasis || cleanText.split(" ").slice(-2).join(" ")).trim();
    const idx = focus ? cleanText.toLowerCase().indexOf(focus.toLowerCase()) : -1;
    const prefixText = idx > 0 ? cleanText.slice(0, idx).trim() : "";
    const slabText = idx >= 0 ? cleanText.slice(idx, idx + focus.length) : cleanText;
    const suffixText = idx >= 0 ? cleanText.slice(idx + focus.length).trim() : "";
    return (
      <div
        style={{
          ...placement.style,
          textAlign,
          opacity,
          transform: \`translateY(\${(placement.dirY * (1 - enter) * 20).toFixed(1)}px)\`,
          filter: \`drop-shadow(\${dropShadow})\`,
          pointerEvents: "none",
        }}
      >
        {prefixText ? (
          <div style={{ fontFamily: DISPLAY_FONT, fontSize: 48, fontWeight: 900, color: PRIMARY, letterSpacing: "-0.02em", textTransform: "uppercase", marginBottom: 8 }}>
            {prefixText}
          </div>
        ) : null}
        <div
          style={{
            display: "inline-block",
            background: ACCENT,
            color: CONTRAST,
            borderRadius: STYLE_BADGE_RADIUS,
            fontFamily: DISPLAY_FONT,
            fontSize: 66,
            fontWeight: 900,
            lineHeight: 0.96,
            padding: "10px 26px",
            textTransform: "uppercase",
            clipPath: \`inset(0 \${Math.round((1 - wipe) * 100)}% 0 0)\`,
          }}
        >
          {slabText}
        </div>
        {suffixText ? (
          <div style={{ fontFamily: DISPLAY_FONT, fontSize: 46, fontWeight: 900, color: PRIMARY, textTransform: "uppercase", marginTop: 8 }}>
            {suffixText}
          </div>
        ) : null}
        {sub ? <div style={{ marginTop: 14, fontFamily: BODY_FONT, fontSize: 27, color: SECONDARY }}>{sub}</div> : null}
      </div>
    );
  }

  // 9. Centered Hollow Magazine Outline Type
  if (layout === "outline_type") {
    const cleanText = String(title || "");
    const needle = String(emphasis || "").trim();
    const idx = needle ? cleanText.toLowerCase().indexOf(needle.toLowerCase()) : -1;
    return (
      <div
        style={{
          position: "absolute",
          left: "8%",
          right: "8%",
          top: zone === "lower_left" || zone === "lower_right" ? undefined : "28%",
          bottom: zone === "lower_left" || zone === "lower_right" ? "13%" : undefined,
          textAlign: "center",
          opacity,
          transform: \`scale(\${(0.95 + enter * 0.05).toFixed(4)})\`,
          filter: \`drop-shadow(\${dropShadow})\`,
          pointerEvents: "none",
        }}
      >
        <div style={{ fontFamily: DISPLAY_FONT, fontSize: 80, fontWeight: 900, lineHeight: 0.96, textTransform: "uppercase", letterSpacing: "-0.02em" }}>
          {idx >= 0 ? (
            <>
              <span style={{ WebkitTextStroke: \`2px \${PRIMARY}\`, WebkitTextFillColor: "transparent", color: "transparent" }}>
                {cleanText.slice(0, idx)}
              </span>
              <span style={{ color: ACCENT }}>{cleanText.slice(idx, idx + needle.length)}</span>
              <span style={{ WebkitTextStroke: \`2px \${PRIMARY}\`, WebkitTextFillColor: "transparent", color: "transparent" }}>
                {cleanText.slice(idx + needle.length)}
              </span>
            </>
          ) : (
            <span style={{ WebkitTextStroke: \`2px \${PRIMARY}\`, WebkitTextFillColor: "transparent", color: "transparent" }}>
              {cleanText}
            </span>
          )}
        </div>
        <HighlightRule progress={wipe} width={220} align="center" />
        {sub ? <div style={{ marginTop: 14, fontFamily: BODY_FONT, fontSize: 28, color: SECONDARY }}>{sub}</div> : null}
      </div>
    );
  }

  // 10. Multi-Zone Animated Counting Metric
  if (layout === "stat_counter") {
    const heroRaw = callout || title.split(" ").slice(0, 2).join(" ");
    const countP = interpolate(shifted, [0, 32], [0.15, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
    const animatedStat = formatAnimatedNumber(heroRaw, countP);
    return (
      <div
        style={{
          ...placement.style,
          textAlign,
          opacity,
          transform: \`translateY(\${(placement.dirY * (1 - enter) * 16).toFixed(1)}px)\`,
          filter: \`drop-shadow(\${dropShadow})\`,
          pointerEvents: "none",
        }}
      >
        <StudioPanel style={{ padding: "22px 30px", borderLeft: textAlign === "right" ? undefined : \`4px solid \${ACCENT}\`, borderRight: textAlign === "right" ? \`4px solid \${ACCENT}\` : undefined }}>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
            <span style={{ width: 9, height: 9, borderRadius: "50%", background: ACCENT }} />
            <span style={{ fontFamily: MONO_FONT, fontSize: 18, fontWeight: 700, letterSpacing: 4, color: SECONDARY, textTransform: "uppercase" }}>
              {TOPIC_TAG}
            </span>
          </div>
          <div style={{ marginTop: 8, fontFamily: MONO_FONT, fontSize: 92, fontWeight: 900, lineHeight: 0.92, letterSpacing: "-0.04em", color: ACCENT }}>
            {animatedStat}
          </div>
          <div style={{ marginTop: 10, fontFamily: DISPLAY_FONT, fontSize: 32, fontWeight: 800, color: PRIMARY, textTransform: "uppercase" }}>
            {title}
          </div>
          {sub ? <div style={{ marginTop: 8, fontFamily: BODY_FONT, fontSize: 23, color: SECONDARY }}>{sub}</div> : null}
        </StudioPanel>
      </div>
    );
  }

  // 11. Multi-Zone Documentary Evidence Excerpt Card
  if (layout === "evidence_bracket") {
    const alignRight = textAlign === "right";
    return (
      <div
        style={{
          ...placement.style,
          maxWidth: 840,
          textAlign,
          opacity,
          clipPath: \`inset(0 \${Math.round((1 - wipe) * 100)}% 0 0)\`,
          filter: \`drop-shadow(\${dropShadow})\`,
          pointerEvents: "none",
        }}
      >
        <StudioPanel
          style={{
            borderLeft: alignRight ? undefined : \`5px solid \${ACCENT}\`,
            borderRight: alignRight ? \`5px solid \${ACCENT}\` : undefined,
            padding: "24px 30px",
          }}
        >
          <div style={{ fontFamily: MONO_FONT, fontSize: 18, fontWeight: 700, letterSpacing: 4, color: ACCENT, textTransform: "uppercase", marginBottom: 10 }}>
            {\`RECORD // \${TOPIC_TAG}\`}
          </div>
          <div style={{ fontFamily: DISPLAY_FONT, fontStyle: "italic", fontSize: 44, fontWeight: 700, lineHeight: 1.1, color: PRIMARY }}>
            {renderHighlightedText(title, emphasis)}
          </div>
          {sub ? <div style={{ marginTop: 12, fontFamily: BODY_FONT, fontSize: 24, color: SECONDARY, lineHeight: 1.28 }}>{sub}</div> : null}
        </StudioPanel>
      </div>
    );
  }

  // 12. Center-Balanced Chapter / Closing Slate
  if (layout === "chapter_slate" || align === "center") {
    const posStyle = zone === "upper_left" || zone === "upper_right"
      ? { top: "14%" }
      : { top: "36%" };
    return (
      <div
        style={{
          position: "absolute",
          left: "9%",
          right: "9%",
          ...posStyle,
          textAlign: "center",
          opacity,
          transform: \`translateY(\${((1 - enter) * 18).toFixed(1)}px)\`,
          filter: \`drop-shadow(\${dropShadow})\`,
          pointerEvents: "none",
        }}
      >
        <div style={{ fontFamily: MONO_FONT, fontSize: 20, fontWeight: 700, letterSpacing: 5, color: ACCENT, textTransform: "uppercase", marginBottom: 12 }}>
          {TOPIC_TAG}
        </div>
        <div style={{ fontFamily: DISPLAY_FONT, fontSize: 74, fontWeight: 900, lineHeight: 0.96, letterSpacing: "-0.02em", color: PRIMARY, textTransform: "uppercase" }}>
          {renderHighlightedText(title, emphasis)}
        </div>
        <HighlightRule progress={wipe} width={220} align="center" />
        {sub ? (
          <div style={{ marginTop: 16, fontFamily: BODY_FONT, fontSize: 29, color: SECONDARY }}>
            {sub}
          </div>
        ) : null}
      </div>
    );
  }

  // 13. Archival Plate Matte Label
  if (layout === "framed_archival") {
    return (
      <div
        style={{
          position: "absolute",
          left: "7%",
          right: "7%",
          top: "3.2%",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "baseline",
          opacity,
          pointerEvents: "none",
        }}
      >
        <div style={{ fontFamily: DISPLAY_FONT, fontSize: 26, fontWeight: 700, color: PRIMARY, letterSpacing: 1 }}>
          {renderHighlightedText(title, emphasis)}
        </div>
        {sub ? (
          <div style={{ fontFamily: MONO_FONT, fontSize: 18, color: SECONDARY }}>
            {sub}
          </div>
        ) : null}
      </div>
    );
  }

  // 14. Quiet Directional Corner Identification
  const identZone = (zone === "center" || zone === "mid_left" || zone === "mid_right")
    ? (corner === "top_right" ? "upper_right" : corner === "bottom_right" ? "lower_right" : corner === "bottom_left" ? "lower_left" : "upper_left")
    : zone;
  const identBox = resolveZoneBox(identZone, 700);
  const slideX = identBox.dirX * (1 - enter) * 24;
  return (
    <div
      style={{
        ...identBox.style,
        textAlign: identBox.textAlign,
        opacity,
        transform: \`translateX(\${slideX.toFixed(1)}px)\`,
        filter: \`drop-shadow(\${dropShadow})\`,
        pointerEvents: "none",
      }}
    >
      <div style={{ display: "inline-flex", flexDirection: "column", alignItems: identBox.textAlign === "right" ? "flex-end" : "flex-start" }}>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
          <span style={{ width: 28, height: STYLE_RULE_H, background: ACCENT }} />
          <span style={{ fontFamily: MONO_FONT, fontSize: 18, fontWeight: 700, letterSpacing: 4, color: ACCENT, textTransform: "uppercase" }}>
            {TOPIC_TAG}
          </span>
        </div>
        <div style={{ marginTop: 8, fontFamily: DISPLAY_FONT, fontSize: 48, fontWeight: 900, lineHeight: 0.98, letterSpacing: "-0.02em", color: PRIMARY, textTransform: "uppercase" }}>
          {renderHighlightedText(title, emphasis)}
        </div>
        {sub ? (
          <div style={{ marginTop: 10, fontFamily: BODY_FONT, fontSize: 24, color: SECONDARY, lineHeight: 1.25 }}>
            {sub}
          </div>
        ) : null}
        <HighlightRule progress={wipe} width={140} align={identBox.textAlign} />
      </div>
    </div>
  );
};`
    : '';

  const shotCaptionRenderBlock = captionsEnabled
    ? `        <Caption title={title} sub={sub} callout={callout} emphasis={emphasis} compareLeft={compareLeft} compareRight={compareRight} timelineJson={timelineJson} stepsJson={stepsJson} chartJson={chartJson} mapJson={mapJson} entryDelay={entryDelay} layout={layout} zone={zone} corner={corner} beat={beat} local={local} dur={dur} align={center ? "center" : "left"} />`
    : '';

  return `import React from "react";
import {
  AbsoluteFill,
  Audio,
  Img,
  OffthreadVideo,
  Sequence,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
${directorImports ? `${directorImports}\n` : ''}
const FONT_FACE_CSS = ${tsxString(fontFaceCss)};
const FONT_FACE_RULES = ${JSON.stringify(Array.isArray(fontFaceRules) ? fontFaceRules : [])};
const RESOLVED_FONT_FACE_CSS = FONT_FACE_RULES.length
  ? FONT_FACE_RULES.map((r) => \`@font-face{font-family:'\${r.family}';font-weight:\${r.weight};font-style:\${r.style || 'normal'};src:url('\${staticFile(\`fonts/\${r.file}\`)}') format('truetype');}\`).join('\\n')
  : FONT_FACE_CSS;
const DISPLAY_FONT = ${tsxString(dna.fonts.display)};
const BODY_FONT = ${tsxString(dna.fonts.body)};
const MONO_FONT = ${tsxString(dna.fonts.mono)};
const PRIMARY = ${tsxString(dna.palette.primary)};
const SECONDARY = ${tsxString(dna.palette.secondary)};
const ACCENT = ${tsxString(dna.palette.accent)};
const ACCENT2 = ${tsxString(dna.palette.accent2 || dna.palette.secondary)};
const BACKGROUND = ${tsxString(dna.palette.background)};
const SURFACE = ${tsxString(dna.palette.surface)};
const SURFACE_RGBA = ${tsxString(hexToRgba(dna.palette.surface, styleChrome.panelOpacity || 0.88))};
const BORDER_COLOR = ${tsxString(dna.palette.border)};
const CONTRAST = ${tsxString(dna.palette.textContrast)};
const MEDIA_GRADE = ${tsxString(dna.grade)};
const STYLE_BADGE_RADIUS = ${Number(styleChrome.badgeRadius || 4)};
const STYLE_PANEL_RADIUS = ${Number(styleChrome.panelRadius || 6)};
const STYLE_RULE_H = ${Number(styleChrome.ruleHeight || 3)};

const TOPIC_TAG = ${tsxString(sanitizeTopicTag(topicTag))};
const HEADER_TEXT = ${tsxString(String(headerText || '').toUpperCase().slice(0, 48))};

${mapConstantBlock}

const cameraTransform = (motion: string, p: number, zoomIn?: boolean): string => {
  if (motion === "static" || motion === "idle" || motion === "none") {
    return "none";
  }
  const ease = 1 - Math.pow(1 - Math.max(0, Math.min(1, p)), 2.2);
  switch (motion) {
    case "pull_out_reveal":
      return \`scale(\${(1.13 - 0.12 * ease).toFixed(4)})\`;
    case "pan_left":
      return \`translateX(\${(-2.8 * ease).toFixed(3)}%) scale(1.06)\`;
    case "pan_right":
      return \`translateX(\${(2.8 * (ease - 1)).toFixed(3)}%) scale(1.06)\`;
    case "pan_vertical":
      return \`translateY(\${(1.8 - 3.6 * ease).toFixed(3)}%) scale(1.07)\`;
    case "diagonal_drift":
      return \`translate(\${(1.6 - 3.0 * ease).toFixed(3)}%, \${(1.0 - 2.0 * ease).toFixed(3)}%) scale(\${(1.04 + 0.06 * ease).toFixed(4)})\`;
    case "cinematic_parallax":
      return \`translate(\${(-2.1 * ease).toFixed(3)}%, \${(1.1 * ease).toFixed(3)}%) scale(\${(1.02 + 0.07 * ease).toFixed(4)})\`;
    case "alternate_zoom": {
      const wave = (1 - Math.cos(Math.PI * Math.min(1, p * 1.35))) / 2;
      return \`translateX(\${(1.2 * ease).toFixed(3)}%) scale(\${(1.0 + 0.1 * wave).toFixed(4)})\`;
    }
    case "ken_burns_push":
    default: {
      const scale = zoomIn === false ? 1.11 - 0.1 * ease : 1.0 + 0.11 * ease;
      return \`scale(\${scale.toFixed(4)})\`;
    }
  }
};

const transitionEnvelope = (transition: string, local: number, dur: number) => {
  const win = Math.min(12, Math.max(6, Math.floor(dur * 0.16)));
  const fadeOut = interpolate(local, [Math.max(0, dur - win), dur], [1, 0.3], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  if (transition === "cut") {
    return { opacity: 1, extraTransform: "", lightLeakOpacity: 0 };
  }
  if (transition === "slide_left") {
    const enter = spring({ frame: local, fps: 24, config: { damping: 18, stiffness: 165, mass: 0.42 } });
    const tx = interpolate(enter, [0, 1], [5, 0]);
    return { opacity: Math.min(fadeOut, interpolate(local, [0, 7], [0.25, 1], { extrapolateRight: "clamp" })), extraTransform: \`translateX(\${tx.toFixed(2)}%)\`, lightLeakOpacity: 0 };
  }
  if (transition === "slide_up") {
    const enter = spring({ frame: local, fps: 24, config: { damping: 18, stiffness: 165, mass: 0.42 } });
    const ty = interpolate(enter, [0, 1], [4.5, 0]);
    return { opacity: Math.min(fadeOut, interpolate(local, [0, 7], [0.25, 1], { extrapolateRight: "clamp" })), extraTransform: \`translateY(\${ty.toFixed(2)}%)\`, lightLeakOpacity: 0 };
  }
  if (transition === "snap_zoom") {
    const enter = spring({ frame: local, fps: 24, config: { damping: 14, stiffness: 200, mass: 0.35 } });
    const sc = interpolate(enter, [0, 1], [1.07, 1.0]);
    return { opacity: fadeOut, extraTransform: \`scale(\${sc.toFixed(4)})\`, lightLeakOpacity: 0 };
  }
  if (transition === "light_leak") {
    const flare = interpolate(local, [0, 6, 18], [0, 0.42, 0], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
    return { opacity: Math.min(fadeOut, interpolate(local, [0, 9], [0, 1], { extrapolateRight: "clamp" })), extraTransform: "", lightLeakOpacity: flare };
  }
  const fadeIn = interpolate(local, [0, win], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  return { opacity: Math.min(fadeIn, fadeOut), extraTransform: "", lightLeakOpacity: 0 };
};

const EdgeScrim: React.FC<{ layout: string; zone?: string }> = ({ layout, zone = "upper_left" }) => {
  if (layout === "media_hold") {
    return null;
  }
  if (
    layout === "chapter_slate"
    || layout === "outline_type"
    || layout === "chronology_timeline"
    || layout === "contrast_comparison"
    || layout === "process_diagram"
    || layout === "data_chart"
    || layout === "map_route"
  ) {
    return (
      <div
        style={{
          position: "absolute",
          inset: 0,
          background: "radial-gradient(ellipse at center, rgba(6,8,12,0.56) 0%, rgba(4,6,10,0.82) 100%)",
          pointerEvents: "none",
        }}
      />
    );
  }
  const grad = zone === "upper_left"
    ? "radial-gradient(ellipse at 18% 18%, rgba(0,0,0,0.72) 0%, rgba(0,0,0,0.22) 55%, rgba(0,0,0,0) 80%)"
    : zone === "upper_right"
      ? "radial-gradient(ellipse at 82% 18%, rgba(0,0,0,0.72) 0%, rgba(0,0,0,0.22) 55%, rgba(0,0,0,0) 80%)"
      : zone === "mid_left"
        ? "linear-gradient(to right, rgba(0,0,0,0.72) 0%, rgba(0,0,0,0.28) 46%, rgba(0,0,0,0) 76%)"
        : zone === "mid_right"
          ? "linear-gradient(to left, rgba(0,0,0,0.72) 0%, rgba(0,0,0,0.28) 46%, rgba(0,0,0,0) 76%)"
          : zone === "lower_right"
            ? "radial-gradient(ellipse at 82% 84%, rgba(0,0,0,0.72) 0%, rgba(0,0,0,0.22) 52%, rgba(0,0,0,0) 78%)"
            : zone === "center"
              ? "radial-gradient(ellipse at center, rgba(0,0,0,0.68) 0%, rgba(0,0,0,0.25) 62%, rgba(0,0,0,0) 85%)"
              : "radial-gradient(ellipse at 18% 84%, rgba(0,0,0,0.72) 0%, rgba(0,0,0,0.22) 52%, rgba(0,0,0,0) 78%)";
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        background: grad,
        pointerEvents: "none",
      }}
    />
  );
};
${captionHelperBlock}

const Shot: React.FC<{
  from: number;
  dur: number;
  video?: string;
  image?: string;
  title: string;
  sub?: string;
  callout?: string;
  emphasis?: string;
  compareLeft?: string;
  compareRight?: string;
  timelineJson?: string;
  stepsJson?: string;
  chartJson?: string;
  mapJson?: string;
  entryDelay?: number;
  layout?: string;
  zone?: string;
  motion?: string;
  transition?: string;
  corner?: string;
  beat?: string;
  center?: boolean;
  zoomIn?: boolean;
  graded?: boolean;
}> = ({
  from,
  dur,
  video,
  image,
  title,
  sub,
  callout,
  emphasis,
  compareLeft,
  compareRight,
  timelineJson,
  stepsJson,
  chartJson,
  mapJson,
  entryDelay = 0,
  layout = "media_hold",
  zone = "upper_left",
  motion = "static",
  transition = "cut",
  corner = "top_left",
  beat,
  center,
  zoomIn,
  graded,
}) => {
  const frame = useCurrentFrame();
  const local = frame - from;
  const p = local / Math.max(1, dur - 1);
  const cam = cameraTransform(motion, p, zoomIn);
  const env = transitionEnvelope(transition, local, dur);

  // Pre-grade (Dec 2): a still whose grade was baked into the file at
  // plan time (graded=true, image points at public/.graded/...) renders
  // with NO per-frame CSS filter — the filter was ~40% of Remotion's
  // per-frame cost and the look is already in the pixels. Any shot
  // without graded=true (video clips, ungraded stills) keeps the
  // filter, so a grade is never dropped: never render ungraded when a
  // grade is specified.
  const mediaEl = video ? (
    <OffthreadVideo
      src={staticFile(video)}
      muted
      style={{ width: "100%", height: "100%", objectFit: "cover", filter: MEDIA_GRADE }}
    />
  ) : (
    <Img
      src={staticFile(image as string)}
      style={{ width: "100%", height: "100%", objectFit: "cover", filter: graded ? "none" : MEDIA_GRADE }}
    />
  );

  if (layout === "framed_archival") {
    return (
      <Sequence from={from} durationInFrames={dur}>
        <AbsoluteFill style={{ opacity: env.opacity, background: \`radial-gradient(circle at 35% 25%, \${SURFACE}, \${BACKGROUND} 78%)\`, overflow: "hidden" }}>
          <div
            style={{
              position: "absolute",
              left: "7%",
              right: "7%",
              top: "10%",
              bottom: "8%",
              overflow: "hidden",
              border: \`1px solid \${BORDER_COLOR}\`,
              boxShadow: "0 24px 68px rgba(0,0,0,0.68)",
            }}
          >
            <div style={{ width: "100%", height: "100%", transform: cam === "none" ? (env.extraTransform || "none") : \`\${env.extraTransform} \${cam}\`.trim() }}>
              {mediaEl}
            </div>
          </div>
${shotCaptionRenderBlock}
        </AbsoluteFill>
      </Sequence>
    );
  }

  const combinedTransform = cam === "none" ? (env.extraTransform || "none") : \`\${env.extraTransform} \${cam}\`.trim();

  return (
    <Sequence from={from} durationInFrames={dur}>
      <AbsoluteFill style={{ opacity: env.opacity, overflow: "hidden", background: BACKGROUND }}>
        <div
          style={{
            width: "100%",
            height: "100%",
            transform: combinedTransform,
          }}
        >
          {mediaEl}
        </div>
        <EdgeScrim layout={layout} zone={zone} />
${shotCaptionRenderBlock}
        {env.lightLeakOpacity > 0 ? (
          <div style={{ position: "absolute", inset: 0, background: \`radial-gradient(circle at 75% 20%, \${ACCENT}, transparent 60%)\`, opacity: env.lightLeakOpacity }} />
        ) : null}
      </AbsoluteFill>
    </Sequence>
  );
};

export const Documentary: React.FC = () => {
  useVideoConfig();
  return (
    <AbsoluteFill style={{ background: BACKGROUND, fontFamily: BODY_FONT }}>
      {RESOLVED_FONT_FACE_CSS ? <style>{RESOLVED_FONT_FACE_CSS}</style> : null}
      <Audio src={staticFile("audio/voiceover.mp3")} />

${shotLines}

      <div
        style={{
          position: "absolute",
          inset: 0,
          pointerEvents: "none",
          background: \`radial-gradient(ellipse at center, rgba(0,0,0,0) 62%, rgba(0,0,0,\${${dna.vignetteStrength.toFixed(2)}}) 100%)\`,
        }}
      />
    </AbsoluteFill>
  );
};
`;
}

module.exports = {
  DISPLAY_FONTS,
  SCENE_LAYOUTS,
  LEGACY_LAYOUT_ALIASES,
  SAFE_ZONES,
  OPENER_GRAMMARS,
  STYLE_GRAMMARS,
  CAMERA_MOTIONS,
  ANIMATED_CAMERA_MOTIONS,
  TRANSITIONS,
  GRADE_PROFILES,
  synthesizeUniqueDesignSystem,
  resolveVisualDNA,
  readRecentDesignSignatures,
  recordDesignSignature,
  normalizeLayoutName,
  normalizeZone,
  planEditorialShots,
  extractNumericCallout,
  extractEmphasisPhrase,
  extractChartData,
  extractMapSpec,
  parseNumericAnimationTarget,
  contrastRatio,
  hueDistanceDeg,
  generateEditorialCompositionTsx,
};
