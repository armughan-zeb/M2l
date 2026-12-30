'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { planGraphicIntensity, enforceIntensity, graphicScore } = require('../lib/graphicIntensity');
const { normalizeConcept } = require('../lib/directedStudio');
const { tasteGate } = require('../lib/directedQuality');

const mk = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));
const maxRun = (arr, v) => Math.max(0, ...arr.join(' ').split(new RegExp(`[^${v} ]+`)).map((s) => s.trim().split(' ').filter((x) => x === v).length));

test('wildlife long-form rests ~40% graphic, tech denser', () => {
  const shots = mk(100, (i) => ({ title: `s${i}`, kind: i % 2 ? 'video' : 'image', narration: i % 3 ? 'story beat' : 'population 5000 record map' }));
  const wild = planGraphicIntensity(shots, { genreId: 'wildlife_nature', durationSec: 600, mode: 'long' });
  const tech = planGraphicIntensity(shots, { genreId: 'tech', durationSec: 600, mode: 'long' });
  assert.equal(wild.counts.graphic, 40);
  assert.ok(wild.counts.rest >= 20, `wildlife rest ${wild.counts.rest}`);
  assert.equal(tech.counts.graphic, 60);
  assert.ok(tech.counts.rest >= 10);
});

test('never long graphic runs; opener and closing graphic; soundbite rests', () => {
  const shots = mk(40, (i) => ({ title: `stat ${i} 9000 record map`, kind: 'image', narration: 'population 9000 compare timeline' }));
  shots[10].soundbite = true;
  const plan = planGraphicIntensity(shots, { genreId: 'wildlife_nature', durationSec: 600, mode: 'long' });
  assert.equal(plan.intensities[0], 'graphic');
  assert.equal(plan.intensities[39], 'graphic');
  assert.equal(plan.intensities[10], 'rest');
  assert.ok(maxRun(plan.intensities, 'graphic') <= 2, plan.intensities.join(','));
});

test('weakest scenes demoted: beauty/clip-led rest, stat scenes graphic', () => {
  const shots = [
    { title: 'open', narration: '26,000 bears remain', kind: 'image' },
    { title: 'dawn', narration: 'mother and cub silent dawn, vast quiet', kind: 'video' },
    { title: 'swim', narration: 'swimming alone still sea', kind: 'video' },
    { title: 'trek', narration: '687 km in nine days, a record', kind: 'video' },
    { title: 'hunt', narration: 'hunting chase waiting', kind: 'video' },
    { title: 'weight', narration: '700 grams compare weight', kind: 'image' },
    { title: 'rest', narration: 'alone waiting quiet', kind: 'video' },
    { title: 'close', narration: '30 centimetres of insulation', kind: 'image' },
  ];
  const plan = planGraphicIntensity(shots, { genreId: 'wildlife_nature', durationSec: 60, mode: 'long' });
  assert.ok(plan.counts.rest >= 2, JSON.stringify(plan.counts));
  assert.ok(plan.counts.graphic <= 4);
  assert.equal(plan.intensities[1], 'rest');
  assert.ok(graphicScore(shots[3], 3, 8) > graphicScore(shots[1], 1, 8));
});

test('shorts denser but still rest; kill-switch restores all-graphic', () => {
  const shots = mk(8, (i) => ({ title: `s${i}`, kind: 'video', narration: 'beat' }));
  const short = planGraphicIntensity(shots, { genreId: 'wildlife_nature', durationSec: 45, mode: 'short' });
  assert.ok(short.counts.graphic > 3 && short.counts.rest >= 1, JSON.stringify(short.counts));
  const off = planGraphicIntensity(shots, { genreId: 'wildlife_nature', durationSec: 600, mode: 'long', env: { MUSE_DOCUMENTARY_GRAPHIC_REST: '0' } });
  assert.equal(off.counts.graphic, 8);
});

test('enforcement: model cannot upgrade rest scenes (normalize + enforce)', () => {
  const plan = { intensities: ['graphic', 'rest', 'light'] };
  const kept = enforceIntensity([{ shotIndex: 0 }, { shotIndex: 1 }, { shotIndex: 2, intensity: 'graphic' }], plan);
  assert.deepEqual(kept.map((s) => [s.shotIndex, s.intensity]), [[0, 'graphic'], [2, 'light']]);
  const fonts = [{ id: 'playfair', display: 'Playfair Display, serif', body: 'Lora, serif', mono: 'monospace' }];
  const concept = normalizeConcept({
    concept_name: 'White Silence', surface_mode: 'light',
    palette: { background: '#EEF2F3', primary: '#16212A', accent: '#466857' },
    typography: { display_font_id: 'playfair' },
    graphic_system: { motif: 'track', label_style: 'serif plate', media_treatment: 'mist grade' },
    shots: [0, 1, 2].map((i) => ({ shotIndex: i, intensity: 'graphic', role: 'evidence', visual_grammar: `g${i}`, visual_idea: `idea ${i}`, on_screen_text: `T${i}`, focal_zone: 'upper_left' })),
  }, { directedIndices: [0, 1, 2], fonts, intensityPlan: plan });
  assert.deepEqual(concept.shots.map((s) => [s.shotIndex, s.intensity]), [[0, 'graphic'], [2, 'light']]);
});

test('light taste gate: minimal passes, fact gate still applies', () => {
  const minimal = `export const HeroScene = () => (<div style={{position:'absolute',fontFamily:'Playfair Display',color:'#16212A'}}><span>ARCTIC SEA ICE</span></div>);`;
  const ctx = { scriptText: 'arctic sea ice', heroText: 'ARCTIC SEA ICE', palette: { primary: '#16212A' }, fonts: { display: 'Playfair Display, serif' } };
  assert.equal(tasteGate(minimal, { ...ctx, intensity: 'light' }).ok, true);
  assert.equal(tasteGate(minimal, { ...ctx, intensity: 'graphic' }).ok, false);
  const invented = minimal.replace('ARCTIC SEA ICE', '99999 BEARS');
  assert.equal(tasteGate(invented, { ...ctx, intensity: 'light' }).ok, false);
});
