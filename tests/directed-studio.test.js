'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const directed = require('../lib/directedStudio');
const directorEdit = require('../lib/directorEdit');
const { DISPLAY_FONTS, extractMapSpec } = require('../lib/documentaryEditor');
const { resolveGenreStyle } = require('../lib/genreStyle');

const wildlife = resolveGenreStyle({ title: 'Snow Leopard', channel: { name: 'Wild Earth', niche: 'wildlife' } }, {});

function conceptRaw(grammarPrefix = 'alpine') {
  return {
    concept_name: 'Alpine Field Monograph',
    mood: 'quiet altitude',
    surface_mode: 'light',
    palette: { background: '#EAF0F3', surface: '#FFFFFF', primary: '#16212A', secondary: '#466857', accent: '#78A7BA', accent2: '#466857' },
    typography: { display_font_id: 'cinzel', body_font_id: 'dm_sans', mono_font_id: 'dm_sans' },
    motion_personality: 'slow breath drift',
    transition_language: 'mist dissolve',
    shots: [0, 1, 2].map((i) => ({
      shotIndex: i,
      visual_grammar: `${grammarPrefix} grammar ${i}`,
      visual_idea: `Mist plate treatment ${i} for the leopard`,
      on_screen_text: `Beat ${i}`,
      sub_text: '',
      focal_zone: 'center', mask_mode: 'soft edge', camera_motion: 'slow push',
      transition_in: 'dissolve', animation_choreography: 'fade in, hold',
    })),
  };
}

test('normalizeConcept accepts genre-valid concept, rejects cross-genre font', () => {
  const ok = directed.normalizeConcept(conceptRaw(), { directedIndices: [0, 1, 2], genreStyle: wildlife, fonts: DISPLAY_FONTS });
  assert.ok(ok);
  assert.equal(ok.surfaceMode, 'light');
  assert.equal(ok.shots.length, 3);
  const bad = conceptRaw();
  bad.typography.display_font_id = 'bebas'; // not in wildlife font pool if constrained
  const rejected = directed.normalizeConcept(bad, { directedIndices: [0, 1, 2], genreStyle: wildlife, fonts: DISPLAY_FONTS });
  if (wildlife.fontIds?.length && !wildlife.fontIds.includes('bebas')) assert.equal(rejected, null);
});

test('planDirectedFilm replans on originality collision then reserves', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'directed-'));
  const historyPath = path.join(dir, 'edit-history.json');
  const shots = [0, 1, 2].map((i) => ({ title: `S${i}` }));
  let call = 0;
  const infer = async () => {
    call += 1;
    // First film reserves alpine grammars; second job first attempt
    // repeats them (collision), replan returns different grammars.
    if (call === 1) return { data: conceptRaw('alpine') };
    if (call === 2) return { data: conceptRaw('alpine') };
    return { data: conceptRaw('glacier ledger') };
  };
  const first = await directed.planDirectedFilm({
    infer, title: 'Snow Leopard', shots, directedIndices: [0, 1, 2],
    genreStyle: wildlife, fonts: DISPLAY_FONTS, historyPath, jobId: 'job-a',
  });
  assert.ok(first.signature);
  const second = await directed.planDirectedFilm({
    infer, title: 'Snow Leopard Returns', shots, directedIndices: [0, 1, 2],
    genreStyle: wildlife, fonts: DISPLAY_FONTS, historyPath, jobId: 'job-b',
  });
  assert.equal(second.replans, 1);
  assert.ok(second.signature);
  assert.notEqual(second.signature, first.signature);
});

test('planDirectedFilm falls back disclosed, never throws', async () => {
  const planned = await directed.planDirectedFilm({
    infer: async () => { throw new Error('bridge down'); },
    title: 'X', shots: [{ title: 'A' }], directedIndices: [0],
    genreStyle: wildlife, fonts: DISPLAY_FONTS, historyPath: '', jobId: 'j',
  });
  assert.equal(planned.concept.fallback, true);
  assert.ok(planned.error.includes('bridge down'));
});

test('static scan rejects Math.random/Date.now/dynamic import, allows primitives', () => {
  const base = `import React from "react";\nimport { AbsoluteFill } from "remotion";\nimport { clamp } from "../directed/primitives";\nexport const HeroScene = () => <AbsoluteFill>{clamp(1,0,2)}</AbsoluteFill>;` + ' '.repeat(220);
  assert.equal(directorEdit.staticScanComponent(base, wildlife).ok, true);
  assert.equal(directorEdit.staticScanComponent(base + ' Math.random()', wildlife).ok, false);
  assert.equal(directorEdit.staticScanComponent(base + ' Date.now()', wildlife).ok, false);
  assert.equal(directorEdit.staticScanComponent(base + ' import("x")', wildlife).ok, false);
});

test('single-country filler map suppressed, two places allowed', () => {
  assert.equal(extractMapSpec({ title: 'America today', layout: 'map_route' }, { allowTextFallback: true }), null);
  assert.ok(extractMapSpec({ mapRoute: { origin: 'London', destination: 'Paris' } }));
  assert.ok(extractMapSpec({ mapRoute: { origin: 'London' }, explicitMap: true }));
});

test('directed budget and selection spread', () => {
  assert.equal(directed.directedBudget(60, 8), 8);
  assert.equal(directed.directedBudget(900, 140), 64);
  const picks = directed.selectDirectedShots(Array.from({ length: 100 }, () => ({})), 10);
  assert.equal(picks.length, 10);
  assert.equal(picks[0], 0);
  assert.equal(picks[picks.length - 1], 99);
});

test('editHistory hashes camelCase directed fields and catches buried 3-shot window repeats', () => {
  const history = require('../lib/editHistory');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'directed-win-'));
  const historyPath = path.join(dir, 'edit-history.json');
  const a = {
    surfaceMode: 'light',
    shots: [
      { visualGrammar: 'g_a', focalZone: 'upper_left', maskMode: 'iris', cameraMotion: 'push', transitionIn: 'cut' },
      { visualGrammar: 'g_b', focalZone: 'mid_right', maskMode: 'rect_frame', cameraMotion: 'pan', transitionIn: 'wipe' },
      { visualGrammar: 'g_c', focalZone: 'center', maskMode: 'none', cameraMotion: 'hold', transitionIn: 'cut' },
      { visualGrammar: 'g_d', focalZone: 'lower_left', maskMode: 'none', cameraMotion: 'drift', transitionIn: 'cut' },
    ],
  };
  const b = {
    surfaceMode: 'dark',
    shots: [
      { visualGrammar: 'g_a', focalZone: 'upper_left', maskMode: 'iris', cameraMotion: 'push', transitionIn: 'cut' },
      { visualGrammar: 'g_b', focalZone: 'mid_right', maskMode: 'rect_frame', cameraMotion: 'pan', transitionIn: 'wipe' },
      { visualGrammar: 'g_c', focalZone: 'center', maskMode: 'none', cameraMotion: 'hold', transitionIn: 'cut' },
      { visualGrammar: 'g_d', focalZone: 'lower_left', maskMode: 'none', cameraMotion: 'drift', transitionIn: 'cut' },
    ],
  };
  assert.notEqual(history.structuralSignature(a).hash, history.structuralSignature(b).hash);

  // Reserve film with a 3-shot window [g_b, g_c, g_d]
  assert.equal(history.checkAndReserve({ jobId: 'win-1', historyPath, blueprint: a }).ok, true);
  // Different opening, SAME 3-shot window buried at positions 1..3 -> MUST collide!
  const buried = {
    surfaceMode: 'light',
    shots: [
      { visualGrammar: 'fresh_open', focalZone: 'upper_right', maskMode: 'none', cameraMotion: 'pull', transitionIn: 'cut' },
      ...a.shots.slice(1),
    ],
  };
  const res = history.checkAndReserve({ jobId: 'win-2', historyPath, blueprint: buried });
  assert.equal(res.ok, false);
  assert.ok(['window', 'similarity'].includes(res.collision.type));
});

test('installFontRules includes Lora italic and emits staticFile-safe descriptors', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'directed-fonts-'));
  const concept = directed.normalizeConcept(conceptRaw(), { directedIndices: [0, 1, 2], genreStyle: wildlife, fonts: DISPLAY_FONTS });
  concept.typography.body = DISPLAY_FONTS.find((f) => f.id === 'lora');
  const rules = directed.installFontRules(dir, concept);
  assert.ok(rules.some((r) => r.family === 'Lora' && r.style === 'italic' && r.file === 'Lora-400-italic.ttf'));
  assert.ok(fs.existsSync(path.join(dir, 'public', 'fonts', 'Lora-400-italic.ttf')));

  const { generateEditorialCompositionTsx } = require('../lib/documentaryEditor');
  const tsx = generateEditorialCompositionTsx({
    topicTag: 'TEST', headerText: 'Test',
    shots: [{ from: 0, dur: 90, assetPath: 'media/a.jpg', assetType: 'image', layout: 'media_hold', title: 'T', sub: '' }],
    fontFaceRules: rules,
  });
  assert.ok(tsx.includes('staticFile(`fonts/${r.file}`)'));
});

test('sfxCatalog preserves transientOffsetSec for onset-aligned mixing', () => {
  const { planSfxCues } = require('../lib/sfxCatalog');
  const cues = planSfxCues({
    genreId: 'tech',
    shots: [{ shotIndex: 0, role: 'stat', startSec: 1.0 }, { shotIndex: 1, role: 'reveal', startSec: 12.0 }],
  });
  assert.ok(cues.length >= 1);
  assert.equal(typeof cues[0].transientOffsetSec, 'number');
});
