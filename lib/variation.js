'use strict';

/**
 * No-template variation helpers (Nov 30 2026 user order: videos must NOT look
 * templated — same text, same text position, same timings, same generic
 * script, same script structure, same motion graphics, same pacing).
 *
 * Single source of truth, shared by the script writer (adapters/script.js),
 * the shot planner (adapters/documentary.js), the procedural editor
 * (lib/documentaryEditor.js) and the ffmpeg caption path
 * (lib/hybridRender.js), so the script structure, pacing and theme a title
 * gets in one stage match what the later stages assume. Everything is
 * seeded deterministically from the job title, so a video is reproducible
 * while two different titles get visibly different videos.
 *
 * HARD BAN: no beat/section label (hook, background, development, impact,
 * closing) may ever reach on-screen frame text. The guard functions below
 * are applied at every text choke point (editor composition generation and
 * the ASS caption builder) and pinned by tests/no-template-variation.test.js.
 */

const crypto = require('node:crypto');

const BEAT_LABELS = ['hook', 'background', 'development', 'impact', 'closing'];

const BEAT_LABEL_RE = new RegExp(`\\b(${BEAT_LABELS.join('|')})\\b`, 'gi');

function containsBeatLabel(text) {
  BEAT_LABEL_RE.lastIndex = 0;
  return BEAT_LABEL_RE.test(String(text || ''));
}

function sanitizeFrameText(text) {
  return String(text || '')
    .replace(BEAT_LABEL_RE, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim();
}

function sanitizeTopicTag(tag) {
  const clean = String(tag || 'DOCUMENTARY').trim().toUpperCase().slice(0, 32);
  if (BEAT_LABELS.includes(clean.toLowerCase())) return 'DOCUMENTARY';
  return sanitizeFrameText(clean) || 'DOCUMENTARY';
}

function seedFromString(input) {
  return crypto.createHash('sha256').update(String(input || '')).digest();
}

function seedUInt(hashBuf, byteOffset = 0) {
  return hashBuf.readUInt32BE(byteOffset % Math.max(1, hashBuf.length - 4));
}

// Script structures: same five canonical beat ids (the shot-plan schema only
// accepts those), but the ORDER, the word shares and the opening approach
// differ per structure — no more "hook 0-13%, background 13-33%..." for
// every video. The briefs are written for the narration workers, never
// rendered on screen.
const SCRIPT_STRUCTURES = [
  {
    id: 'classic_five',
    name: 'Classic five-beat arc',
    opening: 'Open on the single most gripping moment, image, or question in this story.',
    beats: [
      { id: 'hook', label: 'Hook', share: 0.13, brief: 'Open on the single most gripping moment, image, or question in this story. Pull the viewer in immediately. Do not summarize the whole video and do not give away the ending.' },
      { id: 'background', label: 'Background / Origins', share: 0.20, brief: 'Set the scene: who the key people are, where and when this happens, and how things got to this point. Give the viewer everything they need to follow what comes next.' },
      { id: 'development', label: 'Development / Turning points', share: 0.25, brief: 'Tell the core of the story: the plan, the action, the turning points, in order. This is the longest section — concrete events, real details, rising tension.' },
      { id: 'impact', label: 'Impact', share: 0.22, brief: 'Show the consequences: what changed because of what happened, who was affected, and why it matters. Raise the stakes.' },
      { id: 'closing', label: 'Closing reflection', share: 0.20, brief: 'Wrap up with the takeaway: what it all means, what happens next, and a final memorable line. Do not introduce new facts or repeat the opening.' },
    ],
  },
  {
    id: 'cold_open_scene',
    name: 'Cold open in the middle of a scene',
    opening: 'Drop straight into a scene already in progress — no setup, no summary, the viewer lands mid-action and has to keep watching to understand it.',
    beats: [
      { id: 'hook', label: 'Cold open scene', share: 0.10, brief: 'Drop straight into a scene already in progress — sounds, movement, a decision being made. No setup, no summary, no "in this video". The viewer lands mid-action and keeps watching to understand it.' },
      { id: 'background', label: 'How we got here', share: 0.24, brief: 'Now pull back and explain how this situation came to be: the people, the place, the decisions that led to the opening scene. Keep it concrete, not a lecture.' },
      { id: 'development', label: 'The story unfolds', share: 0.28, brief: 'Tell the core of the story in order: the plan, the action, the turning points. Concrete events and real details, rising tension — this is the longest section.' },
      { id: 'impact', label: 'What it cost', share: 0.20, brief: 'Show what the events cost and changed: who was affected, what broke, what was won or lost, and why it still matters.' },
      { id: 'closing', label: 'Closing reflection', share: 0.18, brief: 'End on the takeaway: what it all means, what happens next, and a final memorable line. Do not introduce new facts or repeat the opening.' },
    ],
  },
  {
    id: 'question_first',
    name: 'Open on one unanswered question',
    opening: 'Open on a single sharp question the video exists to answer — then spend the whole video earning the answer.',
    beats: [
      { id: 'hook', label: 'The question', share: 0.09, brief: 'Open on a single sharp question this story exists to answer. One question, stated plainly, with just enough of a scene around it to make it sting. Do not answer it here.' },
      { id: 'background', label: 'Why the question matters', share: 0.18, brief: 'Show why the question is worth asking: the stakes, the people involved, and the world it sits in. Short and vivid.' },
      { id: 'development', label: 'Chasing the answer', share: 0.30, brief: 'Chase the answer: the investigation, the attempts, the turning points, in order. Concrete events and real details, rising tension — the longest section by far.' },
      { id: 'impact', label: 'The answer lands', share: 0.23, brief: 'Deliver the answer and its consequences: what turned out to be true, who it changed, and what it cost. Raise the stakes.' },
      { id: 'closing', label: 'Closing reflection', share: 0.20, brief: 'End on what the answer means now: the takeaway, what happens next, and a final memorable line. Do not introduce new facts or repeat the opening question.' },
    ],
  },
  {
    id: 'flashback',
    name: 'Core action first, origins after',
    opening: 'Start with the core action itself — the event at the heart of the story — and only then flash back to how it came to be.',
    beats: [
      { id: 'hook', label: 'The event', share: 0.12, brief: 'Start with the core action itself: the event at the heart of the story, told vividly and in the present tense. No preamble, no "before we begin".' },
      { id: 'development', label: 'The action, in full', share: 0.28, brief: 'Tell the event in full: the plan, the action, the turning points, in order. Concrete events, real details, rising tension — the longest section.' },
      { id: 'background', label: 'Flashback: how it came to be', share: 0.18, brief: 'Now flash back: who these people are, where this happens, and the decisions that led to the opening event. The viewer already cares, so keep it tight.' },
      { id: 'impact', label: 'Aftermath', share: 0.22, brief: 'Show the aftermath: what changed because of what happened, who was affected, and why it matters. Raise the stakes.' },
      { id: 'closing', label: 'Closing reflection', share: 0.20, brief: 'Wrap up with the takeaway: what it all means, what happens next, and a final memorable line. Do not introduce new facts or repeat the opening.' },
    ],
  },
  {
    id: 'slow_chronicle',
    name: 'Patient chronological chronicle',
    opening: 'Open slowly on the place and the era — atmosphere and scale first — then walk forward through time.',
    beats: [
      { id: 'hook', label: 'The place and the era', share: 0.08, brief: 'Open slowly on the place and the era: atmosphere, scale, one striking image or fact that sets the world. Patient, not loud. No summary of the whole video.' },
      { id: 'background', label: 'Origins', share: 0.26, brief: 'Walk through the origins in order: who the key people are, where and when this happens, and how things got to this point. Give the viewer everything they need to follow what comes next.' },
      { id: 'development', label: 'The long build', share: 0.26, brief: 'Tell the long build in order: the plan, the work, the turning points. Concrete events and real details, steadily rising tension.' },
      { id: 'impact', label: 'What it changed', share: 0.20, brief: 'Show what changed because of it: who was affected, what it made possible or destroyed, and why it still matters.' },
      { id: 'closing', label: 'Closing reflection', share: 0.20, brief: 'End on the takeaway: what it all means, what happens next, and a final memorable line. Do not introduce new facts or repeat the opening.' },
    ],
  },
];

function resolveScriptStructure(title) {
  // Blank title (e.g. a bare plans call in tests) falls back to the
  // classic arc so the default is deterministic.
  if (!String(title || '').trim()) return SCRIPT_STRUCTURES[0];
  const buf = seedFromString(String(title).trim().toLowerCase());
  return SCRIPT_STRUCTURES[seedUInt(buf, 0) % SCRIPT_STRUCTURES.length];
}

// Pacing profiles: shot-duration ranges and motion-graphic density. Picked
// from a different hash slice than the script structure so pacing varies
// independently of structure.
const PACING_PROFILES = [
  { id: 'brisk', shotSecMin: 3, shotSecMax: 6, graphicShare: 0.50, cutNote: 'quick cuts, mostly cut with selective snap_zoom' },
  { id: 'steady', shotSecMin: 5, shotSecMax: 9, graphicShare: 0.45, cutNote: 'even rhythm, ~45% cut + cross_dissolve with selective transitions' },
  { id: 'slow_burn', shotSecMin: 7, shotSecMax: 12, graphicShare: 0.35, cutNote: 'long holds, patient pacing, cross_dissolve over cuts' },
  { id: 'staccato', shotSecMin: 2, shotSecMax: 5, graphicShare: 0.55, cutNote: 'short punchy shots, fast cuts, snap_zoom and slide transitions' },
];

function resolvePacingProfile(title) {
  // Blank title falls back to the steady profile (deterministic default).
  if (!String(title || '').trim()) return PACING_PROFILES[1];
  const buf = seedFromString(String(title).trim().toLowerCase());
  return PACING_PROFILES[seedUInt(buf, 4) % PACING_PROFILES.length];
}

// Per-shot caption jitter for the ffmpeg ASS path: text position, size and
// fade timings vary per shot instead of landing on the same percentages and
// the same \fad(500,400) every time. Deterministic per (title, shot index).
function captionJitter(title, index) {
  const buf = seedFromString(`${String(title || '')}#${Number(index) || 0}`);
  const u = seedUInt(buf, 0);
  return {
    // Vertical anchor shift in percent of frame height (-2..+2).
    vShiftPct: (u % 5) - 2,
    // Title size delta in points (-4..+4, even steps).
    sizeDelta: ((u >> 3) % 5 - 2) * 2,
    // Fade in/out in ms (400..600 / 300..500).
    fadeInMs: 400 + ((u >> 5) % 5) * 50,
    fadeOutMs: 300 + ((u >> 7) % 5) * 50,
  };
}

module.exports = {
  BEAT_LABELS,
  containsBeatLabel,
  sanitizeFrameText,
  sanitizeTopicTag,
  seedFromString,
  seedUInt,
  SCRIPT_STRUCTURES,
  resolveScriptStructure,
  PACING_PROFILES,
  resolvePacingProfile,
  captionJitter,
};
