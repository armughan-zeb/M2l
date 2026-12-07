/**
 * Hybrid ffmpeg + Remotion renderer for the documentary adapter.
 *
 * Clear split requested by production workflow:
 * - Remotion renders ALL motion graphics AND ALL animations on VIDEO clips
 *   (including animated Ken Burns / pan / parallax clips, animated
 *   transitions, and every motion-graphic/caption layout).
 * - FFmpeg renders idle video clips, un-animated still images, AND still
 *   images with a slow camera move (layout === 'media_hold', slow-zoom
 *   motion, plain cut/cross_dissolve, zero overlays or ASS hacks).
 *   cameraZoompanExpr mirrors the Composition's cameraTransform with the
 *   same easing and amplitudes, and a media_hold still shows no caption
 *   in either path. The grade is translated exactly from the video's own
 *   MEDIA_GRADE (cssGradeToFfmpeg: lutrgb + colorchannelmixer, same
 *   maths in sRGB — the hardcoded crisp_natural eq it replaced made
 *   ffmpeg sections visibly brighter/more saturated), there is no
 *   vignette overlay (the Composition has none), and the pan amplitude
 *   is 1% of the unscaled frame. A/B proof on attempt-10 section 1
 *   (static still, 210 frames): PSNR 34.95 dB vs Remotion, mean pixel
 *   error ~3.5/255 — vs 25.73 dB for the old path. Known remaining
 *   difference: the fade endpoint — Remotion fades to 0.3 opacity at
 *   shot end, ffmpeg fades to black (12 frames per boundary).
 *   ffmpeg runs these shots at ~7 fps instead of Remotion's ~3.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
// NO-TEMPLATE (Nov 30 2026): the beat-label guard and per-shot caption
// jitter live in lib/variation.js and are applied in buildAssDocument —
// a beat/section label must never reach the screen, and caption position,
// size and fade must vary per shot.
const { sanitizeFrameText, sanitizeTopicTag, captionJitter } = require('./variation');

const FPS = 30;
const WIDTH = 1920;
const HEIGHT = 1080;

// Colours from the generated Composition (visualDNA theme).
const COLORS = {
  PRIMARY: '#F4F6F3',
  SECONDARY: '#CED2C1',
  ACCENT: '#5977EE',
  ACCENT2: '#BDEB52',
  BACKGROUND: '#12140B',
  SURFACE: '#1D1F14',
  BORDER: '#5977EE',
  CONTRAST: '#0B0C0E',
};

// Every motion-graphic, chart, map, diagram, and caption layout is rendered
// cleanly in Remotion (never approximated via FFmpeg ASS hacks).
const ANIMATED_LAYOUTS = new Set([
  'stat_counter',
  'chronology_timeline',
  'process_diagram',
  'process_flow',
  'data_chart',
  'map_route',
  'kinetic_title',
  'word_highlight_marker',
  'chapter_slate',
  'impact_slab',
  'outline_type',
  'contrast_comparison',
  'evidence_bracket',
  'corner_ident',
  'framed_archival',
]);

// Only pure idle holds belong on the FFmpeg fast path.
const PLAIN_LAYOUTS = new Set(['media_hold']);

const IDLE_MOTIONS = new Set(['static', 'idle', 'none']);

const IDLE_TRANSITIONS = new Set(['cut', 'cross_dissolve']);

// Slow camera moves a STILL can take through ffmpeg zoompan (Dec 1
// ffmpeg-routing fix). cameraZoompanExpr implements every one of these
// with the same easing and amplitudes as the Composition's
// cameraTransform — ken_burns_push and pull_out_reveal are
// mathematically identical (pure scale); the pans use 1% of the
// unscaled frame, exactly as CSS translate % does. Video clips with
// camera motion stay on Remotion: zoompan on a playing clip is a
// heavier path and needs its own visual proof.
const SLOW_CAMERA_MOTIONS = new Set([
  'ken_burns_push',
  'pull_out_reveal',
  'pan_left',
  'pan_right',
  'pan_vertical',
  'diagonal_drift',
  'cinematic_parallax',
  'alternate_zoom',
]);

const ALL_MOTIONS = new Set([
  'static',
  'idle',
  'none',
  'ken_burns_push',
  'pull_out_reveal',
  'pan_left',
  'pan_right',
  'pan_vertical',
  'diagonal_drift',
  'cinematic_parallax',
  'alternate_zoom',
]);

const ALL_TRANSITIONS = new Set([
  'cut',
  'cross_dissolve',
  'ink_bleed',
  'push_blur',
  'slide_left',
  'slide_up',
  'snap_zoom',
  'light_leak',
]);

function assColor(hex) {
  const h = String(hex || '#FFFFFF').replace('#', '');
  const r = h.slice(0, 2);
  const g = h.slice(2, 4);
  const b = h.slice(4, 6);
  return `&H00${b}${g}${r}`;
}

function assEscape(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/{/g, '\\{')
    .replace(/}/g, '\\}')
    .replace(/\r?\n/g, ' ');
}

function assTime(seconds) {
  const totalCs = Math.max(0, Math.round((Number(seconds) || 0) * 100));
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const hh = String(Math.floor(totalSec / 3600)).padStart(1, '0');
  const mm = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
  const ss = String(totalSec % 60).padStart(2, '0');
  return `${hh}:${mm}:${ss}.${String(cs).padStart(2, '0')}`;
}

/**
 * Is the shot's resolved asset a still image? Trusts the media stage's
 * assetType first: a shot planned as 'video' routinely resolves to a still
 * image (PNG graphic or JPG) when no clip is found, and the plan kind then
 * lies about the file. Falls back to the file extension for shots with no
 * assetType (older checkpoints, hand-built sections).
 *
 * This matters because a still fed to ffmpeg as a clip input (no -loop)
 * yields exactly one frame: the image2 demuxer ends the stream after a
 * single frame, so the whole section truncates to 0.03s and fails
 * verification (drv_tc030_18 lost 10 of 33 sections this way).
 */
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif']);
function isStillAsset(shot, assetPath) {
  if (shot && (shot.assetType === 'image' || shot.assetType === 'video')) {
    return shot.assetType === 'image';
  }
  const ext = String(assetPath || '').toLowerCase().match(/\.[a-z0-9]+$/)?.[0] || '';
  return IMAGE_EXTENSIONS.has(ext);
}

/**
 * Classify one editorial shot. Returns { mode: 'ffmpeg' | 'remotion', reason }.
 *
 * FFmpeg renders idle video clips, un-animated still images, AND still
 * images with a slow camera move (layout === 'media_hold', slow-zoom
 * motion, plain cut/cross_dissolve). Remotion renders ALL motion
 * graphics, ALL animated transitions, and ALL camera motion on VIDEO
 * clips. The derived shot.animated flag is NOT consulted: it is set
 * from the motion itself (planEditorialShots), so it would send every
 * slow-zoom still back to Remotion — and the Composition never reads
 * the flag anyway, it renders layout + motion + transition + asset,
 * which is exactly what this classifier checks.
 */
function classifyShot(shot, { captionsEnabled = true } = {}) {
  if (!shot || typeof shot !== 'object') return { mode: 'remotion', reason: 'no shot' };
  if (!shot.assetPath) return { mode: 'remotion', reason: 'no asset' };
  if (shot.kind !== 'video' && shot.kind !== 'image') return { mode: 'remotion', reason: `unknown kind ${shot.kind}` };

  const layout = String(shot.layout || 'media_hold');
  if (ANIMATED_LAYOUTS.has(layout) || !PLAIN_LAYOUTS.has(layout)) {
    return { mode: 'remotion', reason: `motion graphic layout ${layout}` };
  }

  const transition = String(shot.transition || 'cut').trim() || 'cut';
  if (!IDLE_TRANSITIONS.has(transition)) {
    return { mode: 'remotion', reason: `animated transition (${transition})` };
  }

  const rawMotion = shot.motion != null ? String(shot.motion).trim() : '';
  const motion = rawMotion || 'static';
  // The reason names the asset ffmpeg will actually render, not the plan
  // kind: a shot planned as 'video' whose asset is a still is a still.
  const still = isStillAsset(shot, shot.assetPath);
  const effKind = still ? 'image' : 'video';
  if (IDLE_MOTIONS.has(motion)) {
    if (captionsEnabled === false) {
      return { mode: 'ffmpeg', reason: effKind === 'image' ? 'idle still image (captions off)' : 'idle clip (captions off)' };
    }
    return { mode: 'ffmpeg', reason: effKind === 'image' ? 'idle still image' : 'idle clip' };
  }
  if (SLOW_CAMERA_MOTIONS.has(motion)) {
    // A still with a slow camera move goes through ffmpeg zoompan (the
    // expressions mirror the Composition's cameraTransform). A clip
    // with camera motion stays on Remotion — its own motion plus a
    // camera move is not a still + slow zoom.
    if (!still) return { mode: 'remotion', reason: `animated clip (${motion})` };
    return { mode: 'ffmpeg', reason: `slow-zoom still (${motion})` };
  }
  return { mode: 'remotion', reason: `animated ${shot.kind} (${motion})` };
}

/**
 * Group editorial shots (each with numeric from/dur in frames) into sections
 * aligned to shot boundaries, at most maxFrames each. Contiguous same-mode
 * shots batch cleanly into one section so Remotion renders contiguous animated/
 * graphic spans in one Chrome invocation and FFmpeg renders contiguous idle
 * spans in one fast pass.
 */
function buildHybridSections(editorialShots, { maxFrames = 900, fps = FPS, captionsEnabled = true } = {}) {
  const shots = (Array.isArray(editorialShots) ? editorialShots : [])
    .filter((s) => s && Number.isFinite(Number(s.dur)) && Number(s.dur) > 0)
    .slice()
    .sort((a, b) => Number(a.from) - Number(b.from));
  const sections = [];
  let cur = null;
  const flush = () => {
    if (!cur) return;
    cur.end = cur.start + cur.frameCount - 1;
    cur.mode = cur.shots.every((s) => classifyShot(s, { captionsEnabled }).mode === 'ffmpeg')
      ? 'ffmpeg' : 'remotion';
    cur.reasons = cur.shots.map((s) => classifyShot(s, { captionsEnabled }).reason);
    sections.push(cur);
    cur = null;
  };
  const startSection = (shot, mode) => {
    cur = { index: sections.length, start: Math.round(Number(shot.from)), frameCount: 0, mode, shots: [] };
  };
  for (const shot of shots) {
    const dur = Math.round(Number(shot.dur));
    const mode = classifyShot(shot, { captionsEnabled }).mode;
    if (cur && (cur.mode !== mode || (cur.frameCount > 0 && cur.frameCount + dur > maxFrames))) {
      flush();
    }
    if (!cur) startSection(shot, mode);
    cur.shots.push(shot);
    cur.frameCount += dur;
  }
  flush();
  return sections;
}

/**
 * Camera transform for one shot as zoompan z/x/y expressions.
 * Idle shots ('static' / 'idle' / 'none') report isStatic: true so ffmpeg
 * skips expensive zoompan completely and passes raw cover-scaled pixels.
 */
function cameraZoompanExpr(motion, zoomIn, durFrames, workW, workH, outW, outH) {
  const d = Math.max(2, Math.round(Number(durFrames) || 2));
  const E = `(1-pow(1-on/${d - 1},2.2))`;
  // zoompan samples x/y in the UNZOOMED (input) image: its window is
  // (ow/zoom) x (oh/zoom) of the input, so the centred window is
  // (iw-ow/zoom)/2 — NOT (iw*zoom-ow)/2, which is the position in the
  // zoomed image. Passing zoomed coordinates shifted every slow-zoom
  // still ~8px at E=0.77 growing to ~11px at E=1 (section 8, 5-min
  // job: PSNR 38.4 -> 19.4 dB across the shot; a PIL CSS reference
  // matches Remotion to ~1px while zoompan did not). The translate
  // terms are output-space pixels (CSS translate % of the 1920x1080
  // box, applied after the scale), so they are divided by zoom too:
  // the whole x/y expression is the zoomed-coordinate value / zoom.
  // (Proven with a synthetic grid: z=1.5, (iw-ow/zoom)/2 centres the
  // frame exactly; (iw*zoom-ow)/2 lands 240px off-centre.)
  const xc = `(iw-ow/zoom)/2`;
  const yc = `(ih-oh/zoom)/2`;
  // Pixel offsets: CSS translate % is of the element's own 1920x1080
  // box, and the translate is applied in output space AFTER the scale,
  // so the scale never multiplies it — 1% is exactly outW/100 px.
  // (The old 1.07 factor assumed the translate was of the scaled size
  // and made every ffmpeg pan ~7% too far, ~4px at max amplitude.)
  const pxW = outW / 100;
  const pxH = outH / 100;
  const normalizedMotion = String(motion || 'static').trim() || 'static';
  if (IDLE_MOTIONS.has(normalizedMotion)) {
    return { z: '1.0', x: xc, y: yc, isStatic: true };
  }
  const centered = { z: '1.0', x: xc, y: yc };
  switch (normalizedMotion) {
    case 'ken_burns_push': {
      const z = zoomIn === false ? `1.11-0.10*${E}` : `1.0+0.11*${E}`;
      return { z, x: xc, y: yc };
    }
    case 'pull_out_reveal':
      return { z: `1.13-0.12*${E}`, x: xc, y: yc };
    case 'pan_left':
      return { z: '1.06', x: `${xc}+${(2.8 * pxW).toFixed(1)}*${E}/zoom`, y: yc };
    case 'pan_right':
      return { z: '1.06', x: `${xc}+${(2.8 * pxW).toFixed(1)}*(1-${E})/zoom`, y: yc };
    case 'pan_vertical': {
      // translateY(+1.8% -> -1.8%): image down -> window up.
      const amp = (1.8 * pxH).toFixed(1);
      return { z: '1.07', x: xc, y: `${yc}-${amp}/zoom+${(2 * 1.8 * pxH).toFixed(1)}*${E}/zoom` };
    }
    case 'diagonal_drift': {
      const tx = `((1.6-3.0*${E})*${pxW.toFixed(1)})`;
      const ty = `((1.0-2.0*${E})*${pxH.toFixed(1)})`;
      return { z: `1.04+0.06*${E}`, x: `${xc}-${tx}/zoom`, y: `${yc}-${ty}/zoom` };
    }
    case 'cinematic_parallax': {
      const tx = `(2.1*${E}*${pxW.toFixed(1)})`;
      const ty = `(1.1*${E}*${pxH.toFixed(1)})`;
      return { z: `1.02+0.07*${E}`, x: `${xc}+${tx}/zoom`, y: `${yc}-${ty}/zoom` };
    }
    case 'alternate_zoom': {
      const wave = `(1-cos(PI*min(1,on/${d - 1}*1.35)))/2`;
      return { z: `1.0+0.1*${wave}`, x: `${xc}-${(1.2 * pxW).toFixed(1)}*${E}/zoom`, y: yc };
    }
    default:
      return centered;
  }
}

/**
 * Fade envelope for one shot, mirroring transitionEnvelope() in the
 * Composition. Returns { fadeInFrames, fadeOutFrames, slide, snapZoom, lightLeak }.
 * win = min(12, max(6, floor(dur*0.16))) frames. cut has no fades.
 * ink_bleed / push_blur fall through to the default fade branch in the
 * generated code, so they are plain cross-dissolves here too.
 */
function transitionEnvelopeSpec(transition, durFrames) {
  const dur = Math.max(1, Math.round(Number(durFrames) || 1));
  const win = Math.min(12, Math.max(6, Math.floor(dur * 0.16)));
  const spec = { fadeInFrames: win, fadeOutFrames: win, slide: null, snapZoom: false, lightLeak: false };
  switch (String(transition || 'cut')) {
    case 'cut':
      spec.fadeInFrames = 0;
      spec.fadeOutFrames = 0;
      return spec;
    case 'slide_left':
      spec.fadeInFrames = 7;
      spec.slide = { axis: 'x', fromPct: 5 };
      return spec;
    case 'slide_up':
      spec.fadeInFrames = 7;
      spec.slide = { axis: 'y', fromPct: 4.5 };
      return spec;
    case 'snap_zoom':
      spec.snapZoom = true;
      return spec;
    case 'light_leak':
      spec.fadeInFrames = 9;
      spec.lightLeak = true;
      return spec;
    default:
      return spec;
  }
}

module.exports = {
  FPS,
  WIDTH,
  HEIGHT,
  COLORS,
  ANIMATED_LAYOUTS,
  PLAIN_LAYOUTS,
  IDLE_MOTIONS,
  IDLE_TRANSITIONS,
  SLOW_CAMERA_MOTIONS,
  ALL_MOTIONS,
  ALL_TRANSITIONS,
  assColor,
  assEscape,
  assTime,
  classifyShot,
  buildHybridSections,
  isStillAsset,
  cameraZoompanExpr,
  transitionEnvelopeSpec,
};

/**
 * Measure text widths with PIL (Liberation/DejaVu metrics, the fonts
 * libass will actually use). Falls back to a 0.60em/char estimate when
 * python/PIL is unavailable, so a missing measurement never blocks a render.
 * items: [{ text, size, font: 'display'|'body'|'mono', bold }]
 * Returns [{ width }] in the same order.
 */
function measureTextBatch(items, { pythonBin = 'python3' } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return Promise.resolve([]);
  const estimate = (it) => {
    const w = it.font === 'mono' ? 0.60 : (it.bold === false ? 0.52 : 0.60);
    return { width: Math.round(String(it.text || '').length * Number(it.size || 30) * w) };
  };
  const script = `
import json, sys
try:
    from PIL import ImageFont
except Exception:
    print(json.dumps({'ok': False})); sys.exit(0)
FONTS = {
  'display': '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
  'body': '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
  'mono': '/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf',
}
try:
    items = json.load(sys.stdin)
    out = []
    cache = {}
    for it in items:
        key = (it.get('font', 'display'), int(it.get('size', 30)))
        if key not in cache:
            cache[key] = ImageFont.truetype(FONTS.get(key[0], FONTS['display']), key[1])
        out.append({'width': round(cache[key].getlength(str(it.get('text', ''))))})
    print(json.dumps({'ok': True, 'widths': out}))
except Exception as e:
    print(json.dumps({'ok': False, 'error': str(e)}))
`;
  return new Promise((resolve) => {
    let child;
    try {
      child = execFile(pythonBin, ['-c', script], { timeout: 30000 }, (error, stdout) => {
        if (error) return resolve(list.map(estimate));
        try {
          const parsed = JSON.parse(String(stdout || '').trim());
          if (parsed && parsed.ok && Array.isArray(parsed.widths) && parsed.widths.length === list.length) {
            return resolve(parsed.widths.map((w) => ({ width: Math.round(Number(w.width) || 0) })));
          }
        } catch { /* fall through */ }
        return resolve(list.map(estimate));
      });
    } catch {
      return resolve(list.map(estimate));
    }
    try {
      child.stdin.write(JSON.stringify(list));
      child.stdin.end();
    } catch {
      resolve(list.map(estimate));
    }
  });
}

/**
 * Does this shot show a caption in the Composition? media_hold returns
 * null before the centre check, so a centred media_hold has NO caption.
 * Only corner_ident + centre converts to a chapter slate (the slate branch
 * runs before the corner_ident fallthrough).
 */
// Layouts accepted by the legacy buildAssDocument helper when invoked directly.
// Under the active hybrid routing policy (classifyShot), these layouts ALWAYS
// render on Remotion rather than through FFmpeg ASS hacks.
const ASS_CAPTION_LAYOUTS = new Set([
  'chapter_slate',
  'corner_ident',
  'outline_type',
  'contrast_comparison',
  'framed_archival',
  'word_highlight_marker',
  'impact_slab',
  'evidence_bracket',
]);

function shotHasCaption(shot) {
  const layout = String(shot?.layout || 'media_hold');
  if (layout === 'media_hold') return false;
  return ASS_CAPTION_LAYOUTS.has(layout);
}

function findEmphasis(text, emphasis) {
  const clean = String(text || '');
  const needle = String(emphasis || '').trim();
  if (!needle) return -1;
  return clean.toLowerCase().indexOf(needle.toLowerCase());
}

/** Inline-colour the emphasis phrase ACCENT, the rest PRIMARY. */
function colouredTitle(title, emphasis) {
  const idx = findEmphasis(title, emphasis);
  if (idx < 0) return assEscape(title);
  const before = String(title).slice(0, idx);
  const hit = String(title).slice(idx, idx + String(emphasis).trim().length);
  const after = String(title).slice(idx + String(emphasis).trim().length);
  return `${assEscape(before)}{\\c${assColor(COLORS.ACCENT)}}${assEscape(hit)}{\\c}${assEscape(after)}`;
}

function dialogue(startSec, endSec, style, text, overrides = '') {
  return `Dialogue: 0,${assTime(startSec)},${assTime(endSec)},${style},,0,0,0,,${overrides}${text}`;
}

function ruleEvent(startSec, endSec, x, y, w, color = COLORS.ACCENT, alphaHex = '00') {
  // A solid 3px bar drawn with ASS vector drawing. (The Composition's rule
  // is an ACCENT->ACCENT2 gradient; at 3px tall a solid ACCENT reads the same.)
  const text = `{\\p1}m 0 0 l ${w} 0 l ${w} 3 l 0 3{\\p0}`;
  return `Dialogue: 0,${assTime(startSec)},${assTime(endSec)},Rule,,0,0,0,,{\\pos(${x},${y})\\c${assColor(color)}\\1a&H${alphaHex}&}${text}`;
}

function vRuleEvent(startSec, endSec, x, y, h, color = COLORS.ACCENT) {
  // A solid 4px-wide vertical bar (evidence_bracket left border).
  const text = `{\\p1}m 0 0 l 4 0 l 4 ${h} l 0 ${h}{\\p0}`;
  return `Dialogue: 0,${assTime(startSec)},${assTime(endSec)},Rule,,0,0,0,,{\\pos(${x},${y})\\c${assColor(color)}\\1a&H00&}${text}`;
}

/**
 * Build the .ass caption document for one render section.
 * shots: editorial shots in the section, each with from/dur (frames),
 * title/sub/emphasis/layout/corner/beat/entryDelayFrames/callout/
 * compareLeft/compareRight. Times are relative to the section start.
 * visualDNA is accepted for future theme use; colours/fonts come from the
 * Composition constants above (they are the theme values for VE017's theme).
 */
async function buildAssDocument(shots, sectionStartFrame, { fps = FPS, width = WIDTH, height = HEIGHT, pythonBin = 'python3', topicTag = 'DOCUMENTARY' } = {}) {
  const W = Number(width) || WIDTH;
  const H = Number(height) || HEIGHT;
  const TAG = sanitizeTopicTag(topicTag);
  const events = [];
  const measureItems = [];
  const measureSlots = [];

  const needMeasure = (text, size, font) => {
    const idx = measureItems.length;
    measureItems.push({ text, size, font, bold: font !== 'body' });
    measureSlots.push(idx);
    return idx;
  };

  let shotIdx = -1;
  for (const shot of shots) {
    shotIdx += 1;
    if (!shotHasCaption(shot)) continue;
    const layout = String(shot.layout || 'media_hold');
    const startFrame = Math.round(Number(shot.from)) - sectionStartFrame;
    const durFrames = Math.round(Number(shot.dur));
    const startSec = (startFrame + Math.max(0, Math.round(Number(shot.entryDelayFrames) || 0))) / fps;
    // The caption fades out with the shot over its last 12 frames
    // (Composition exit window [dur-12, dur]); \fad(500,400) covers it,
    // so the event ends at the shot end, not 12 frames early.
    const endSec = (startFrame + durFrames) / fps;
    if (endSec <= startSec) continue;
    // NO-TEMPLATE HARD BAN: strip any beat/section label from the display
    // text, even if a planner wrote it into a title or emphasis.
    const title = sanitizeFrameText(shot.title);
    const sub = sanitizeFrameText(shot.sub);
    const emphasis = sanitizeFrameText(shot.emphasis);
    const beat = String(shot.beat || '');
    const corner = String(shot.corner || 'bottom_left');
    const isRight = corner === 'top_right' || corner === 'bottom_right';
    const isTop = corner === 'top_left' || corner === 'top_right';
    // NO-TEMPLATE: caption position, size and fade timings vary per shot
    // (seeded from the shot title + index) instead of the same percentages
    // and the same \fad(500,400) on every caption.
    const jit = captionJitter(title || String(shot.title || ''), shotIdx);
    const fadInner = `\\fad(${jit.fadeInMs},${jit.fadeOutMs})`;
    const fade = `{${fadInner}}`;
    const bottom = (pct) => Math.round(H * (1 - pct));

    if (layout === 'chapter_slate' || (shot.center && layout === 'corner_ident')) {
      // Restrained Chapter / Closing Slate. The Composition renders this
      // for chapter_slate, and for a centre-aligned corner_ident (the slate
      // branch runs before the corner_ident fallthrough).
      // `beat` is used ONLY for the closing-position decision, never
      // rendered: the kicker is the topic tag (NO-TEMPLATE hard ban).
      const closing = beat === 'closing';
      const titleSize = 78 + jit.sizeDelta;
      const titleH = Math.round(titleSize * 0.96);
      const lines = [];
      lines.push(`{\\fs21\\fnDejaVu Sans Mono\\b1\\c${assColor(COLORS.ACCENT)}}${assEscape(TAG)}`);
      lines.push(`{\\fs${titleSize}\\fnLiberation Sans\\b1}${colouredTitle(title, emphasis)}`);
      if (sub) lines.push(`{\\fs30\\fnLiberation Sans\\c${assColor(COLORS.SECONDARY)}}${assEscape(sub)}`);
      if (closing) {
        // Block top at ~38% of the frame (jittered per shot); \an8 anchors the top edge.
        const topY = Math.round(H * (0.38 + jit.vShiftPct / 100));
        events.push(dialogue(startSec, endSec, 'Caption', lines.join('\\N'), `{${fadInner}\\an8\\pos(${Math.round(W / 2)},${topY})}`));
        const ruleY = topY + 21 + 12 + titleH + 18;
        events.push(ruleEvent(startSec, endSec, Math.round(W / 2) - 110, ruleY, 220));
      } else {
        // Block bottom at ~13% (jittered per shot); \an2 anchors the bottom edge.
        const blockBottom = bottom(0.13 + jit.vShiftPct / 100);
        events.push(dialogue(startSec, endSec, 'Caption', lines.join('\\N'), `{${fadInner}\\an2\\pos(${Math.round(W / 2)},${blockBottom})}`));
        const ruleY = blockBottom - (sub ? 30 + 16 : 0) - 3;
        events.push(ruleEvent(startSec, endSec, Math.round(W / 2) - 110, ruleY, 220));
      }
    } else if (layout === 'corner_ident') {
      const x = isRight ? Math.round(W * 0.94) : Math.round(W * 0.06);
      const slideFrom = isRight ? x + 24 : x - 24;
      const titleSize = 50 + jit.sizeDelta;
      const lines = [
        `{\\fs19\\fnDejaVu Sans Mono\\b1\\c${assColor(COLORS.ACCENT)}}${assEscape(TAG)}`,
        `{\\fs${titleSize}\\fnLiberation Sans\\b1}${colouredTitle(title, emphasis)}`,
      ];
      if (sub) lines.push(`{\\fs25\\fnLiberation Sans\\c${assColor(COLORS.SECONDARY)}}${assEscape(sub)}`);
      if (isTop) {
        // Block top at ~8% (jittered per shot); \an7/\an9 anchor the top edge. Slide in +-24px
        // (\move sets the position, so no \pos alongside it).
        const align = isRight ? '\\an9' : '\\an7';
        const topY = Math.round(H * (0.08 + jit.vShiftPct / 100));
        events.push(dialogue(startSec, endSec, 'Caption', lines.join('\\N'), `{${fadInner}${align}\\move(${slideFrom},${topY},${x},${topY},0,500)}`));
        const ruleY = topY + 19 + 8 + Math.round(titleSize * 0.98) + (sub ? 10 + 25 : 0) + 14;
        events.push(ruleEvent(startSec, endSec, isRight ? Math.round(W * 0.94) - 140 : Math.round(W * 0.06), ruleY, 140));
      } else {
        // Block bottom at ~11% (jittered per shot); \an1/\an3 anchor the bottom edge.
        const align = isRight ? '\\an3' : '\\an1';
        const blockBottom = bottom(0.11 + jit.vShiftPct / 100);
        events.push(dialogue(startSec, endSec, 'Caption', lines.join('\\N'), `{${fadInner}${align}\\move(${slideFrom},${blockBottom},${x},${blockBottom},0,500)}`));
        events.push(ruleEvent(startSec, endSec, isRight ? Math.round(W * 0.94) - 140 : Math.round(W * 0.06), blockBottom - 3, 140));
      }
    } else if (layout === 'outline_type') {
      const blockBottom = bottom(0.14);
      const titleSize = 82;
      const idx = findEmphasis(title, emphasis);
      let titleText;
      if (idx >= 0) {
        const before = String(title).slice(0, idx);
        const hit = String(title).slice(idx, idx + String(emphasis).trim().length);
        const after = String(title).slice(idx + String(emphasis).trim().length);
        titleText = `{\\fs${titleSize}\\fnLiberation Sans\\b1\\bord2\\1a&HFF&\\3c${assColor(COLORS.PRIMARY)}}${assEscape(before)}{\\c${assColor(COLORS.ACCENT)}\\1a&H00&}${assEscape(hit)}{\\c\\1a&HFF&}${assEscape(after)}`;
      } else {
        titleText = `{\\fs${titleSize}\\fnLiberation Sans\\b1\\bord2\\1a&HFF&\\3c${assColor(COLORS.PRIMARY)}}${assEscape(title)}`;
      }
      const lines = [titleText];
      if (sub) lines.push(`{\\fs29\\fnLiberation Sans\\c${assColor(COLORS.SECONDARY)}\\bord0\\1a&H00&}${assEscape(sub)}`);
      events.push(dialogue(startSec, endSec, 'Caption', lines.join('\\N'), `{\\fad(500,400)\\an2\\pos(${Math.round(W / 2)},${blockBottom})}`));
      const ruleY = blockBottom - (sub ? 29 + 14 : 0) - 3;
      events.push(ruleEvent(startSec, endSec, Math.round(W / 2) - 120, ruleY, 240));
    } else if (layout === 'word_highlight_marker') {
      const titleSize = (title.length > 28 ? 58 : 74) + jit.sizeDelta;
      const leftX = Math.round(W * 0.07);
      const blockBottom = bottom(0.12 + jit.vShiftPct / 100);
      const titleTop = blockBottom - (sub ? 29 + 14 : 0) - Math.round(titleSize * 1.06);
      // NO-TEMPLATE: no label line above the highlighted word — the old
      // code rendered the beat name ("HOOK") here.
      const idx = findEmphasis(title, emphasis);
      events.push(dialogue(startSec, endSec, 'Caption',
        `${fade}{\\fs${titleSize}\\fnLiberation Sans\\b1}${assEscape(title)}`,
        `{\\pos(${leftX},${titleTop})}`));
      if (idx >= 0) {
        const prefix = String(title).slice(0, idx);
        const hit = String(title).slice(idx, idx + String(emphasis).trim().length);
        const mPrefix = needMeasure(prefix, titleSize, 'display');
        const mHit = needMeasure(hit, titleSize, 'display');
        const titleH = Math.round(titleSize * 1.06);
        const rectY = titleTop + Math.round(titleH * 0.06);
        const rectH = Math.round(titleH * 0.90);
        const wipeMs = [100, 800];
        events.push({ __marker: true, startSec, endSec, leftX, rectY, rectH, mPrefix, mHit, hit, wipeMs, marginLeft: idx > 0 ? 4 : 0, titleSize });
      }
      if (sub) {
        events.push(dialogue(startSec, endSec, 'Caption',
          `${fade}{\\fs29\\fnLiberation Sans\\c${assColor(COLORS.SECONDARY)}}${assEscape(sub)}`,
          `{\\pos(${leftX},${blockBottom - 29})}`));
      }
    } else if (layout === 'impact_slab') {
      const blockBottom = bottom(0.13);
      const focus = String(emphasis || title.split(' ').slice(-2).join(' ')).trim();
      const idx = focus ? title.toLowerCase().indexOf(focus.toLowerCase()) : -1;
      const prefixText = idx > 0 ? String(title).slice(0, idx).trim() : '';
      const slabText = idx >= 0 ? String(title).slice(idx, idx + focus.length) : title;
      const suffixText = idx >= 0 ? String(title).slice(idx + focus.length).trim() : '';
      const slabSize = 72;
      const mSlab = needMeasure(slabText, slabSize, 'display');
      const slabW = 56; // padding 28px each side, added after measuring
      const slabH = Math.round(slabSize * 0.96) + 20;
      let y = blockBottom - (sub ? 28 + 14 : 0);
      if (suffixText) y -= (50 + 8);
      const slabY = y - slabH;
      const prefixY = slabY - 8 - 54;
      if (prefixText) {
        events.push(dialogue(startSec, endSec, 'Caption',
          `{\\fs54\\fnLiberation Sans\\b1}${assEscape(prefixText)}`,
          `{\\fad(500,400)\\an8\\pos(${Math.round(W / 2)},${prefixY})}`));
      }
      events.push({ __slab: true, startSec, endSec, slabY, slabH, slabW, mSlab, slabText, slabSize });
      if (suffixText) {
        events.push(dialogue(startSec, endSec, 'Caption',
          `{\\fs50\\fnLiberation Sans\\b1}${assEscape(suffixText)}`,
          `{\\fad(500,400)\\an8\\pos(${Math.round(W / 2)},${slabY + slabH + 8})}`));
      }
      if (sub) {
        events.push(dialogue(startSec, endSec, 'Caption',
          `{\\fs28\\fnLiberation Sans\\c${assColor(COLORS.SECONDARY)}}${assEscape(sub)}`,
          `{\\fad(500,400)\\an8\\pos(${Math.round(W / 2)},${blockBottom - 28})}`));
      }
    } else if (layout === 'contrast_comparison') {
      const leftLabel = String(shot.compareLeft || title);
      const rightLabel = String(shot.compareRight || sub || 'TODAY');
      const blockBottom = bottom(0.15);
      const y = blockBottom - 48 - 24;
      const midX = Math.round(W / 2);
      events.push(dialogue(startSec, endSec, 'Caption',
        `{\\fs48\\fnLiberation Sans\\b1}${assEscape(leftLabel)}`,
        `{\\fad(500,400)\\an9\\move(${midX - 64 - 32},${y},${midX - 64},${y},100,600)}`));
      events.push(dialogue(startSec, endSec, 'Caption',
        `{\\fs24\\fnDejaVu Sans Mono\\b1\\c${assColor(COLORS.ACCENT)}}VS`,
        `{\\fad(500,400)\\an8\\pos(${midX},${y + 12})}`));
      events.push(dialogue(startSec, endSec, 'Caption',
        `{\\fs48\\fnLiberation Sans\\b1\\c${assColor(COLORS.ACCENT2)}}${assEscape(rightLabel)}`,
        `{\\fad(500,400)\\an7\\move(${midX + 64 + 32},${y},${midX + 64},${y},100,600)}`));
      events.push(ruleEvent(startSec, endSec, Math.round(W * 0.09), y - 24, Math.round(W * 0.82)));
      events.push(ruleEvent(startSec, endSec, Math.round(W * 0.09), blockBottom - 3, Math.round(W * 0.82), '#FFFFFF', 'C2'));
    } else if (layout === 'evidence_bracket') {
      const leftX = Math.round(W * 0.07);
      const blockBottom = bottom(0.13);
      const label = `RECORD // ${TAG}`;
      const titleH = Math.round(52 * 1.06);
      const subH = sub ? Math.round(27 * 1.28) + 12 : 0;
      const blockH = 19 + 10 + titleH + subH;
      const blockTop = blockBottom - blockH;
      const titleY = blockBottom - (sub ? 27 + 12 : 0) - titleH;
      // The whole block wipes in left->right (clip inset), frames 3-24.
      const wipe = `{\\clip(${leftX},${blockTop},${leftX},${blockBottom})\\t(100,800,\\clip(${leftX},${blockTop},${Math.round(W * 0.74)},${blockBottom}))}`;
      events.push(`${vRuleEvent(startSec, endSec, leftX, blockTop, blockH).replace('{\\pos', `${wipe}{\\pos`)}`);
      events.push(dialogue(startSec, endSec, 'Caption',
        `${fade}${wipe}{\\fs19\\fnDejaVu Sans Mono\\b1\\c${assColor(COLORS.ACCENT)}}${assEscape(label)}`,
        `{\\pos(${leftX + 26},${blockTop})}`));
      events.push(dialogue(startSec, endSec, 'Caption',
        `${fade}${wipe}{\\fs52\\fnLiberation Sans\\b1\\i1}${assEscape(title)}`,
        `{\\pos(${leftX + 26},${titleY})}`));
      if (sub) {
        events.push(dialogue(startSec, endSec, 'Caption',
          `${fade}${wipe}{\\fs27\\fnLiberation Sans\\c${assColor(COLORS.SECONDARY)}}${assEscape(sub)}`,
          `{\\pos(${leftX + 26},${blockBottom - 27})}`));
      }
    } else if (layout === 'framed_archival') {
      const y = Math.round(H) - 24 - 28;
      events.push(dialogue(startSec, endSec, 'Caption',
        `${fade}{\\fs28\\fnLiberation Sans\\b1}${colouredTitle(title, emphasis)}`,
        `{\\pos(${Math.round(W * 0.08)},${y})}`));
      if (sub) {
        events.push(dialogue(startSec, endSec, 'Caption',
          `{\\fs19\\fnDejaVu Sans Mono\\c${assColor(COLORS.SECONDARY)}}${assEscape(sub)}`,
          `{\\fad(500,400)\\an9\\pos(${Math.round(W * 0.92)},${y + 9})}`));
      }
    }
    void isTop;
  }

  // Resolve measured widths for marker/slab placeholders.
  const widths = await measureTextBatch(measureItems, { pythonBin });
  const resolved = [];
  for (const ev of events) {
    if (typeof ev === 'string') { resolved.push(ev); continue; }
    if (ev.__marker) {
      const prefixW = widths[ev.mPrefix] ? widths[ev.mPrefix].width : Math.round(ev.hit.length * 40);
      const hitW = widths[ev.mHit] ? widths[ev.mHit].width : Math.round(ev.hit.length * 44);
      const x1 = ev.leftX + prefixW + (ev.marginLeft || 0);
      const x2 = x1 + hitW + 28;
      const y1 = ev.rectY;
      const y2 = ev.rectY + ev.rectH;
      const [t0, t1] = ev.wipeMs;
      const fs = ev.titleSize || 74;
      // Blue box wiping in left->right over frames 3-24. The initial \clip
      // is zero-width so \t interpolates between two defined rects.
      resolved.push(`Dialogue: 0,${assTime(ev.startSec)},${assTime(ev.endSec)},Rule,,0,0,0,,{\\pos(${x1},${y1})\\c${assColor(COLORS.ACCENT)}\\clip(${x1},${y1},${x1},${y2})\\t(${t0},${t1},\\clip(${x1},${y1},${x2},${y2}))}{\\p1}m 0 0 l ${x2 - x1} 0 l ${x2 - x1} ${y2 - y1} l 0 ${y2 - y1}{\\p0}`);
      // Emphasis word in CONTRAST, revealed by the same wipe.
      resolved.push(`Dialogue: 0,${assTime(ev.startSec)},${assTime(ev.endSec)},Caption,,0,0,0,,{\\pos(${x1 + 14},${y1 + 2})\\c${assColor(COLORS.CONTRAST)}\\clip(${x1},${y1},${x1},${y2})\\t(${t0},${t1},\\clip(${x1},${y1},${x2},${y2}))}{\\fs${fs}\\fnLiberation Sans\\b1}${assEscape(ev.hit)}`);
      // Emphasis word in PRIMARY, visible only where the wipe has not reached.
      resolved.push(`Dialogue: 0,${assTime(ev.startSec)},${assTime(ev.endSec)},Caption,,0,0,0,,{\\pos(${x1 + 14},${y1 + 2})\\clip(${x1},${y1},${x2},${y2})\\t(${t0},${t1},\\clip(${x2},${y1},${x2},${y2}))}{\\fs${fs}\\fnLiberation Sans\\b1}${assEscape(ev.hit)}`);
      continue;
    }
    if (ev.__slab) {
      const textW = widths[ev.mSlab] ? widths[ev.mSlab].width : Math.round(ev.slabText.length * 43);
      const w = textW + ev.slabW;
      const x = Math.round(W / 2) - Math.round(w / 2);
      const y1 = ev.slabY;
      const y2 = ev.slabY + ev.slabH;
      resolved.push(`Dialogue: 0,${assTime(ev.startSec)},${assTime(ev.endSec)},Rule,,0,0,0,,{\\pos(${x},${y1})\\c${assColor(COLORS.ACCENT)}\\clip(${x},${y1},${x},${y2})\\t(100,800,\\clip(${x},${y1},${x + w},${y2}))}{\\p1}m 0 0 l ${w} 0 l ${w} ${ev.slabH} l 0 ${ev.slabH}{\\p0}`);
      resolved.push(`Dialogue: 0,${assTime(ev.startSec)},${assTime(ev.endSec)},Caption,,0,0,0,,{\\pos(${x + 28},${y1 + 10})\\c${assColor(COLORS.CONTRAST)}\\clip(${x},${y1},${x},${y2})\\t(100,800,\\clip(${x},${y1},${x + w},${y2}))}{\\fs${ev.slabSize}\\fnLiberation Sans\\b1}${assEscape(ev.slabText)}`);
      continue;
    }
    resolved.push(ev);
  }

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}
ScaledBorderAndShadow: yes
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Caption,Liberation Sans,30,${assColor(COLORS.PRIMARY)},${assColor(COLORS.SECONDARY)},&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,0,2,7,10,10,10,1
Style: Rule,Liberation Sans,30,${assColor(COLORS.ACCENT)},${assColor(COLORS.ACCENT)},&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,0,0,7,10,10,10,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${resolved.join('\n')}
`;
  return header;
}

module.exports.measureTextBatch = measureTextBatch;
module.exports.buildAssDocument = buildAssDocument;

const { spawn } = require('child_process');
const crypto = require('crypto');

/** Which scrim the Composition puts under a caption layout. */
function scrimKindForShot(shot) {
  const layout = String(shot.layout || 'media_hold');
  if (layout === 'framed_archival' || layout === 'media_hold') return 'none';
  if (layout === 'chapter_slate' || layout === 'impact_slab' || layout === 'outline_type' || layout === 'contrast_comparison') return 'full';
  const corner = String(shot.corner || 'bottom_left');
  return corner.startsWith('top_') ? 'top' : 'bottom';
}

function q(expr) {
  return `'${String(expr)}'`;
}

/**
 * Build one ffmpeg command (argv) that renders a whole section.
 * Returns { args, assPath, prescaleJobs } — prescaleJobs are one-frame
 * still scalings the caller runs first (cached on disk).
 */
// ---------------------------------------------------------------------------
// MEDIA_GRADE translation (CSS filter -> ffmpeg).
//
// The Composition grades every shot with MEDIA_GRADE (visualDNA.grade —
// one of GRADE_PROFILES, e.g. silver_noir's "contrast(1.20) saturate(0.68)
// sepia(0.03) brightness(1.01)"), but this path hardcoded crisp_natural's
// eq (contrast 1.11 / saturation 1.06 / brightness 0.02) for EVERY video —
// so ffmpeg sections came out visibly brighter and more saturated than
// their Remotion neighbours (attempt 10, silver_noir, shot 2: mean
// luminance +12%, mean saturation +16% on the same source frame).
//
// Every CSS filter function used by the grade profiles is a linear RGB
// matrix (saturate, sepia, hue-rotate) or a per-channel point op
// (contrast, brightness), so the translation is exact in sRGB, not a
// tuning exercise: point ops via lutrgb, matrices combined into one
// colorchannelmixer, applied in the string's own order. The chain
// converts to planar RGB and back so the fade that follows still sees
// yuv420p exactly as before. Returns null for an empty string or a
// function this cannot express (grayscale, blur, invert, drop-shadow);
// callers fall back to the legacy eq in that case.
// ---------------------------------------------------------------------------
function mat3Identity() {
  return [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
}

// Returns a∘b: apply b first, then a.
function mat3Mul(a, b) {
  const out = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      out[r][c] = a[r][0] * b[0][c] + a[r][1] * b[1][c] + a[r][2] * b[2][c];
    }
  }
  return out;
}

function mat3IsIdentity(m) {
  return m.every((row, r) => row.every((v, c) => Math.abs(v - (r === c ? 1 : 0)) < 1e-9));
}

// CSS saturate(s) matrix (luma weights 0.213 / 0.715 / 0.072).
function saturateMatrix(s) {
  const l = [0.213, 0.715, 0.072];
  return [
    [l[0] + (1 - l[0]) * s, l[1] * (1 - s), l[2] * (1 - s)],
    [l[0] * (1 - s), l[1] + (1 - l[1]) * s, l[2] * (1 - s)],
    [l[0] * (1 - s), l[1] * (1 - s), l[2] + (1 - l[2]) * s],
  ];
}

// CSS sepia(s): lerp(identity, sepia(1), s).
const SEPIA_FULL = [[0.393, 0.769, 0.189], [0.349, 0.686, 0.168], [0.272, 0.534, 0.131]];
function sepiaMatrix(s) {
  return SEPIA_FULL.map((row, r) => row.map((v, c) => (1 - s) * (r === c ? 1 : 0) + s * v));
}

// CSS hue-rotate(angle) matrix (Filter Effects spec).
function hueRotateMatrix(deg) {
  const a = Number(deg) * Math.PI / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  return [
    [0.213 + 0.787 * cos - 0.213 * sin, 0.715 - 0.715 * cos - 0.715 * sin, 0.072 - 0.072 * cos + 0.928 * sin],
    [0.213 - 0.213 * cos + 0.143 * sin, 0.715 + 0.285 * cos + 0.140 * sin, 0.072 - 0.072 * cos - 0.283 * sin],
    [0.213 - 0.213 * cos - 0.787 * sin, 0.715 - 0.715 * cos + 0.715 * sin, 0.072 + 0.928 * cos + 0.072 * sin],
  ];
}

const fmtNum = (n) => {
  const s = Number(n).toFixed(5).replace(/\.?0+$/, '');
  return s === '' || s === '-' ? '0' : s;
};

function cssGradeToFfmpeg(grade) {
  const str = String(grade || '').trim();
  if (!str) return null;
  const ops = [];
  const tokenRe = /([a-z-]+)\(\s*(-?[0-9.]+)(deg|%)?\s*\)/g;
  let m;
  while ((m = tokenRe.exec(str))) {
    const fn = m[1];
    const v = Number(m[2]);
    if (!Number.isFinite(v)) return null;
    if (fn === 'contrast' || fn === 'brightness') ops.push({ kind: 'point', fn, v });
    else if (fn === 'saturate' || fn === 'sepia' || fn === 'hue-rotate') ops.push({ kind: 'matrix', fn, v });
    else return null;
  }
  if (!ops.length) return null;
  // Anything left over after removing recognised tokens is junk or an
  // unparseable function — refuse rather than grade half the string.
  if (str.replace(/([a-z-]+)\(\s*(-?[0-9.]+)(deg|%)?\s*\)/g, '').trim()) return null;
  const parts = ['format=gbrp'];
  let emitted = false;
  let pending = mat3Identity();
  const flushMatrix = () => {
    if (mat3IsIdentity(pending)) return;
    parts.push(`colorchannelmixer=rr=${fmtNum(pending[0][0])}:rg=${fmtNum(pending[0][1])}:rb=${fmtNum(pending[0][2])}:gr=${fmtNum(pending[1][0])}:gg=${fmtNum(pending[1][1])}:gb=${fmtNum(pending[1][2])}:br=${fmtNum(pending[2][0])}:bg=${fmtNum(pending[2][1])}:bb=${fmtNum(pending[2][2])}`);
    emitted = true;
    pending = mat3Identity();
  };
  const lutrgb = (expr) => `lutrgb=r='${expr}':g='${expr}':b='${expr}'`;
  for (const op of ops) {
    if (op.kind === 'matrix') {
      const mat = op.fn === 'saturate' ? saturateMatrix(op.v)
        : op.fn === 'sepia' ? sepiaMatrix(op.v) : hueRotateMatrix(op.v);
      pending = mat3Mul(mat, pending);
    } else {
      flushMatrix();
      if (op.fn === 'contrast') {
        if (op.v !== 1) { parts.push(lutrgb(`clip((val-127.5)*${fmtNum(op.v)}+127.5,0,255)`)); emitted = true; }
      } else if (op.v !== 1) { parts.push(lutrgb(`clip(val*${fmtNum(op.v)},0,255)`)); emitted = true; }
    }
  }
  flushMatrix();
  if (!emitted) return null;
  parts.push('format=yuv420p');
  return parts.join(',');
}

function buildSectionCommand(section, { projectDir, chunksDir, assetsDir, assPath, ffmpegBin = 'ffmpeg', width = WIDTH, height = HEIGHT, fps = FPS, grade = '' } = {}) {
  const W = Number(width) || WIDTH;
  const H = Number(height) || HEIGHT;
  const shots = section.shots || [];
  const inputs = [];
  const filters = [];
  const prescaleJobs = [];
  const extraInputs = new Map(); // name -> input stream reference ("3:v")
  const extra = (name, filePath) => {
    if (extraInputs.has(name)) return extraInputs.get(name);
    const idx = inputs.length;
    inputs.push(['-i', filePath]);
    const label = `${idx}:v`;
    extraInputs.set(name, label);
    return label;
  };

  const shotLabels = [];
  shots.forEach((shot, i) => {
    const durFrames = Math.max(1, Math.round(Number(shot.dur) || 1));
    const durSec = durFrames / fps;
    const assetPath = path.join(projectDir, 'public', String(shot.assetPath || ''));
    const env = transitionEnvelopeSpec(shot.transition, durFrames);
    const cam = cameraZoompanExpr(shot.motion, shot.zoomIn !== false, durFrames, W, H, W, H);
    let zExpr = cam.z;
    let xExpr = cam.x;
    let yExpr = cam.y;
    if (env.snapZoom) zExpr = `(${zExpr})*(1+0.07*pow(max(0,1-on/15),2))`;
    // Slide-in offsets are output-space pixels (the Composition's
    // translateX/Y % of the 1920x1080 box), so — like the camera
    // translates — they are divided by zoom: zoompan samples x/y in
    // the unzoomed image.
    if (env.slide && env.slide.axis === 'x') xExpr = `(${xExpr})+${(0.05 * W).toFixed(1)}*pow(max(0,1-on/15),2)/zoom`;
    if (env.slide && env.slide.axis === 'y') yExpr = `(${yExpr})+${(0.045 * H).toFixed(1)}*pow(max(0,1-on/15),2)/zoom`;

    // The ffmpeg input treatment follows the RESOLVED asset, not the plan
    // kind: a shot planned as 'video' that resolved to a still image must
    // take the looped-still path, or ffmpeg reads one frame and the whole
    // section truncates to 0.03s (drv_tc030_18 sections 4/8/10/14/16/18/20/
    // 22/26/30). A real clip keeps the -ss/-t clip input either way.
    const effKind = isStillAsset(shot, assetPath) ? 'image' : 'video';
    let inputIdx;
    if (effKind === 'image') {
      const hash = crypto.createHash('sha1').update(assetPath).digest('hex').slice(0, 16);
      const scaled = path.join(chunksDir, 'prescale', `${hash}.jpg`);
      prescaleJobs.push({ src: assetPath, dest: scaled });
      inputIdx = inputs.length;
      inputs.push(['-loop', '1', '-framerate', String(fps), '-t', durSec.toFixed(3), '-i', scaled]);
    } else {
      inputIdx = inputs.length;
      inputs.push(['-ss', '0', '-i', assetPath, '-t', durSec.toFixed(3)]);
    }
    let cur = `[${inputIdx}:v]`;
    const out = `v${i}`;
    const chain = [];
    if (effKind === 'video') {
      chain.push(`scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`);
    }
    if (!cam.isStatic || env.snapZoom || env.slide) {
      // setsar=1: the prescale step preserves the source DAR by writing a
      // non-1:1 SAR (e.g. 21109:21104 for a 1320x1319 still), and zoompan
      // passes it through — so a section mixing a slow-zoom still with a
      // static shot or an idle clip (both SAR 1:1) fails concat with
      // EINVAL (attempt 10 sections 4 and 12, ffmpeg exit 234). Every
      // concat input must be SAR 1:1; this changes metadata only.
      //
      // +0.5 on x/y: zoompan truncates its window origin to an integer
      // in INPUT (unzoomed) coordinates — a floor, not a round — so the
      // window sits up to 1px high/left of the intended position and the
      // frame's content up to 1px low/right. The error is systematic
      // (section 8 shot 15: a constant ~1px vertical offset, central
      // MSE 115 -> 41 once aligned) and varies with the fractional part
      // of x/y, so it cannot be fixed by retuning one shot. Adding 0.5
      // in input coordinates turns the floor into round-to-nearest for
      // every motion and every shot (proven on a synthetic grid: the
      // centre dot moves from +1.23px to +0.23px error).
      chain.push(`zoompan=z=${q(zExpr)}:x=${q(`(${xExpr})+0.5`)}:y=${q(`(${yExpr})+0.5`)}:d=1:s=${W}x${H}:fps=${fps},setsar=1`);
    } else {
      chain.push(`setsar=1,fps=${fps}`);
    }
    // The grade is the video's own MEDIA_GRADE (visualDNA.grade, passed
    // as `grade`); the legacy eq below is crisp_natural's values and is
    // kept only as the fallback for callers that pass no grade.
    chain.push(cssGradeToFfmpeg(grade) || 'eq=contrast=1.11:saturation=1.06:brightness=0.02');
    const isFramed = String(shot.layout) === 'framed_archival';
    let fx = 0;
    let fy = 0;
    let fw = 0;
    let fh = 0;
    if (isFramed) {
      fx = Math.round(W * 0.07);
      fy = Math.round(H * 0.07);
      fw = Math.round(W * 0.86);
      fh = Math.round(H * 0.82);
      chain.push(`scale=${fw}:${fh}:force_original_aspect_ratio=increase,crop=${fw}:${fh}`);
    }
    filters.push(`${cur}${chain.join(',')}[${out}]`);
    cur = `[${out}]`;

    if (isFramed) {
      // The frame sits on a radial SURFACE->BACKGROUND gradient (the
      // Composition's AbsoluteFill background), not a flat colour.
      const bg = extra('frame-bg', path.join(assetsDir, 'frame-bg.png'));
      const next = `fb${i}`;
      filters.push(`[${bg}]${cur}overlay=${fx}:${fy}[${next}]`);
      const boxed = `fd${i}`;
      filters.push(`[${next}]drawbox=x=${fx}:y=${fy}:w=${fw}:h=${fh}:color=0x5977EE:t=1[${boxed}]`);
      cur = `[${boxed}]`;
    }
    // Fades cover the whole assembled frame (the Composition fades the
    // entire AbsoluteFill, background and border included).
    const fadeChain = [];
    if (env.fadeInFrames > 0) fadeChain.push(`fade=t=in:st=0:d=${(env.fadeInFrames / fps).toFixed(3)}`);
    if (env.fadeOutFrames > 0) fadeChain.push(`fade=t=out:st=${(durSec - env.fadeOutFrames / fps).toFixed(3)}:d=${(env.fadeOutFrames / fps).toFixed(3)}`);
    fadeChain.push('format=yuv420p');
    const faded = `f${i}`;
    filters.push(`${cur}${fadeChain.join(',')}[${faded}]`);
    cur = `[${faded}]`;

    const scrim = scrimKindForShot(shot);
    if (scrim !== 'none') {
      const label = extra(`scrim-${scrim}`, path.join(assetsDir, `scrim-${scrim}.png`));
      const next = `s${i}`;
      filters.push(`${cur}[${label}]overlay=0:0[${next}]`);
      cur = `[${next}]`;
    }
    if (env.lightLeak) {
      const label = extra('flare', path.join(assetsDir, 'flare.png'));
      const fl = `fl${i}`;
      filters.push(`[${label}]format=rgba,fade=t=in:st=0:d=0.3:alpha=1,fade=t=out:st=0.3:d=0.3:alpha=1[${fl}]`);
      const next = `l${i}`;
      filters.push(`${cur}[${fl}]overlay=0:0[${next}]`);
      cur = `[${next}]`;
    }
    shotLabels.push(cur);
  });

  const concatInputs = shotLabels.join('');
  filters.push(`${concatInputs}concat=n=${shots.length}:v=1:a=0[vcat]`);
  let cur = '[vcat]';
  if (assPath) {
    const assPosix = String(assPath).split(path.sep).join('/').replace(/\\/g, '/');
    filters.push(`${cur}subtitles=filename='${assPosix}'[vsub]`);
    cur = '[vsub]';
  }
  // No vignette overlay: the Composition has none — it grades the media
  // and draws scrims/flares, but never darkens the frame edges — so the
  // ffmpeg path overlaying vignette.png (up to 25% at the corners) made
  // every ffmpeg section visibly darker at the edges than its Remotion
  // neighbours. (The vignette PNG is no longer generated either.)
  filters.push(`${cur}format=yuv420p[vout]`);

  const args = ['-v', 'error', '-threads', '2'];
  for (const input of inputs) args.push(...input);
  args.push('-filter_complex', filters.join(';'));
  args.push('-map', '[vout]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
    '-pix_fmt', 'yuv420p', '-r', String(fps), '-an', '-t', (section.frameCount / fps).toFixed(3), '-y', '__OUTPUT__');
  return { args, prescaleJobs };
}

/** One-frame still pre-scale (cover crop to the render size), cached. */
function prescaleStill(ffmpegBin, src, dest) {
  return new Promise((resolve, reject) => {
    if (fs.existsSync(dest)) {
      try {
        if (fs.statSync(dest).mtimeMs >= fs.statSync(src).mtimeMs) return resolve({ cached: true });
      } catch { /* fall through and redo */ }
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const child = spawn(ffmpegBin, ['-v', 'error', '-y', '-threads', '1', '-i', src,
      // setsar=1: scale preserves the source DAR by writing a non-1:1 SAR
      // into the JPEG (e.g. 21109:21104 for a 1320x1319 still); the
      // zoompan still path passes it through and concat then fails with
      // EINVAL against SAR 1:1 siblings (attempt 10 sections 4 and 12).
      '-vf', 'scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,setsar=1',
      '-frames:v', '1', '-q:v', '2', dest], { windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0 && fs.existsSync(dest)) resolve({ cached: false });
      else reject(new Error(`prescale failed for ${path.basename(src)}: ${stderr.slice(-300)}`));
    });
  });
}

// Bump when any overlay geq expression changes: stale cached PNGs are
// regenerated instead of silently reused with the old maths.
const OVERLAY_VERSION = 3;

/** PNG IHDR colour type byte: 6 = RGBA (has alpha), 2 = RGB (no alpha). */
function pngHasAlpha(filePath) {
  try {
    const buf = fs.readFileSync(filePath);
    return buf.length > 26 && buf[25] === 6;
  } catch {
    return false;
  }
}

/** Generate the scrim / flare PNG overlays once (geq, 1 frame). */
function ensureOverlayAssets(ffmpegBin, assetsDir) {
  fs.mkdirSync(assetsDir, { recursive: true });
  const versionFile = path.join(assetsDir, 'overlay-version.txt');
  let cachedVersion = '';
  try { cachedVersion = fs.readFileSync(versionFile, 'utf8').trim(); } catch { /* ignore */ }
  const versionOk = cachedVersion === String(OVERLAY_VERSION);
  const jobs = [
    { name: 'scrim-full.png', geq: "r='11':g='12':b='14':a='255*0.82*Y/1080'" },
    { name: 'scrim-bottom.png', geq: "r='11':g='12':b='14':a='if(gt(Y,640),255*0.82*(Y-640)/440,0)'" },
    { name: 'scrim-top.png', geq: "r='11':g='12':b='14':a='if(lt(Y,440),255*0.82*(1-Y/440),0)'" },
    { name: 'flare.png', geq: "r='89':g='119':b='238':a='255*0.42*max(0,1-hypot(X-1440,Y-216)/1007)'" },
    // framed_archival AbsoluteFill background: radial SURFACE (29,31,20)
    // at 35%/25% fading to BACKGROUND (18,20,11) at 78% of the
    // farthest-corner ray (~1488px -> 1161px).
    { name: 'frame-bg.png', geq: "r='29+(18-29)*min(1,hypot(X-672,Y-270)/1161)':g='31+(20-31)*min(1,hypot(X-672,Y-270)/1161)':b='20+(11-20)*min(1,hypot(X-672,Y-270)/1161)':a='255'" },
  ];
  const runOne = ({ name, geq }) => new Promise((resolve, reject) => {
    const dest = path.join(assetsDir, name);
    // A cached overlay without an alpha channel is opaque and would black
    // out the frame — regenerate it. (This caught a real bug: nullsrc feeds
    // geq a format with no alpha, so the a= expression was silently lost
    // and every overlay came out solid rgb24.)
    if (versionOk && fs.existsSync(dest) && fs.statSync(dest).size > 100 && pngHasAlpha(dest)) return resolve(dest);
    const child = spawn(ffmpegBin, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'nullsrc=s=1920x1080',
      '-vf', `format=rgba,geq=${geq}`, '-frames:v', '1', dest], { windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0 && fs.existsSync(dest) && pngHasAlpha(dest)) resolve(dest);
      else reject(new Error(`overlay ${name} failed (no alpha in output): ${stderr.slice(-300)}`));
    });
  });
  return Promise.all(jobs.map(runOne)).then((made) => {
    try { fs.writeFileSync(versionFile, String(OVERLAY_VERSION), 'utf8'); } catch { /* ignore */ }
    return made;
  });
}

function runFfmpegWithProgress(ffmpegBin, args, { timeoutMs = 30 * 60 * 1000, inactivityTimeoutMs = 20 * 60 * 1000, signal, onFrame = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(ffmpegBin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    let lastActivity = Date.now();
    let maxFrame = 0;
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearInterval(watchdog);
      clearTimeout(hardTimer);
      if (error) reject(error);
      else resolve({ maxFrame, ms: Date.now() - started, stderr: stderr.slice(-2000) });
    };
    const watchdog = setInterval(() => {
      if (signal?.aborted) { try { child.kill('SIGKILL'); } catch { /* ignore */ } finish(new Error('ffmpeg section render aborted')); return; }
      if (Date.now() - lastActivity > inactivityTimeoutMs) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        finish(new Error(`ffmpeg section render stalled (${Math.round(inactivityTimeoutMs / 1000)}s without a frame)`));
      }
    }, 5000);
    const hardTimer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(new Error(`ffmpeg section render exceeded ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    let buf = '';
    const onData = (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-8192);
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r|\n/);
      buf = lines.pop();
      for (const line of lines) {
        const m = line.match(/frame=\s*(\d+)/);
        if (m) {
          lastActivity = Date.now();
          const n = Number(m[1]) || 0;
          if (n > maxFrame) { maxFrame = n; onFrame(n); }
        }
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (error) => finish(error));
    child.on('close', (code) => {
      if (code === 0) finish(null);
      else finish(new Error(`ffmpeg exited ${code}: ${stderr.slice(-500)}`));
    });
  });
}

/**
 * Render one ffmpeg section to partPath. Throws on failure — the caller
 * (renderDocumentaryWithCheckpoints) retries or falls back to Remotion.
 */
async function renderFfmpegSection(section, {
  projectDir,
  chunksDir,
  partPath,
  ffmpegBin = 'ffmpeg',
  verifyChunkFn = null,
  onProgress = () => {},
  signal,
  pythonBin = 'python3',
  topicTag = 'DOCUMENTARY',
  captionsEnabled = true,
  width = WIDTH,
  height = HEIGHT,
  fps = FPS,
  grade = '',
  inactivityTimeoutMs = 20 * 60 * 1000,
} = {}) {
  const started = Date.now();
  const shots = section.shots || [];
  if (!shots.length) throw new Error('ffmpeg section has no shots');
  for (const shot of shots) {
    const assetPath = path.join(projectDir, 'public', String(shot.assetPath || ''));
    if (!shot.assetPath || !fs.existsSync(assetPath)) {
      throw new Error(`ffmpeg section missing asset ${shot.assetPath || '(none)'} for shot ${shot.index ?? '?'}`);
    }
  }
  const assetsDir = path.join(chunksDir, 'hybrid-assets');
  await ensureOverlayAssets(ffmpegBin, assetsDir);

  let assPath = null;
  if (captionsEnabled) {
    const hasCaption = shots.some((s) => shotHasCaption(s));
    if (hasCaption) {
      const ass = await buildAssDocument(shots, section.start, { fps, width, height, pythonBin, topicTag });
      assPath = path.join(chunksDir, `section_${String(section.index).padStart(4, '0')}.ass`);
      fs.writeFileSync(assPath, ass, 'utf8');
    }
  }

  const { args, prescaleJobs } = buildSectionCommand(section, { projectDir, chunksDir, assetsDir, assPath, ffmpegBin, width, height, fps, grade });
  for (const job of prescaleJobs) await prescaleStill(ffmpegBin, job.src, job.dest);

  const outIdx = args.lastIndexOf('__OUTPUT__');
  args[outIdx] = partPath;
  const onFrame = (n) => {
    onProgress(Math.min(section.frameCount, section.start + n), section.frameCount);
  };
  const result = await runFfmpegWithProgress(ffmpegBin, args, { signal, onFrame, inactivityTimeoutMs });
  if (verifyChunkFn) {
    const check = await verifyChunkFn(partPath, section.frameCount, fps);
    if (!check?.ok) {
      // Include ffmpeg's own stderr tail: without it a verification failure
      // is undiagnosable (ffmpeg exits 0 on a truncated still-as-clip
      // input, so the cause is invisible unless the command is rebuilt).
      const tail = String(result.stderr || '').slice(-500).trim();
      throw new Error(`ffmpeg section ${section.index} failed verification (${check?.reason || 'invalid chunk'}; ffmpeg stderr: ${tail || '(empty)'})`);
    }
  }
  return { mode: 'ffmpeg', frames: section.frameCount, ms: Date.now() - started, ffmpegMs: result.ms, maxFrame: result.maxFrame };
}

module.exports.buildSectionCommand = buildSectionCommand;
module.exports.cssGradeToFfmpeg = cssGradeToFfmpeg;
module.exports.isStillAsset = isStillAsset;
module.exports.renderFfmpegSection = renderFfmpegSection;
module.exports.ensureOverlayAssets = ensureOverlayAssets;
module.exports.prescaleStill = prescaleStill;
module.exports.scrimKindForShot = scrimKindForShot;
module.exports.shotHasCaption = shotHasCaption;
module.exports.pngHasAlpha = pngHasAlpha;
