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
  assert.equal(directed.directedBudget(900, 140), 40);
  const picks = directed.selectDirectedShots(Array.from({ length: 100 }, () => ({})), 10);
  assert.equal(picks.length, 10);
  assert.equal(picks[0], 0);
  assert.equal(picks[picks.length - 1], 99);
});
