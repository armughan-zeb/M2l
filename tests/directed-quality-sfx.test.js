'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { tasteGate, factViolations, compositionScore } = require('../lib/directedQuality');
const { planSfxCues, sfxEntry, loadCatalog, MAX_SFX_VOLUME } = require('../lib/sfxCatalog');
const directed = require('../lib/directedStudio');

const RICH = `
import React from 'react';
import { AbsoluteFill, Img, useCurrentFrame } from 'remotion';
import { interpolateClamped, easeOutCubic } from '../directed/primitives';
export const HeroScene = (props) => {
  const frame = useCurrentFrame();
  const op = interpolateClamped(frame, [0, 18], [0, 1], easeOutCubic);
  const lineW = interpolateClamped(frame, [4, 28], [0, 100], easeOutCubic);
  const scale = interpolateClamped(frame, [0, 180], [1.08, 1.0], easeOutCubic);
  const count = Math.round(interpolateClamped(frame, [16, 70], [0, 6500], easeOutCubic));
  return (
    <AbsoluteFill style={{ background: '#0C2338', overflow: 'hidden' }}>
      <Img src={props.assetPath} style={{ width: '100%', height: '100%', objectFit: 'cover', transform: \`scale(\${scale})\`, filter: 'saturate(0.6) contrast(1.15) brightness(0.6)' }} />
      <AbsoluteFill style={{ opacity: 0.16, backgroundImage: 'linear-gradient(#56CCF2 1px, transparent 1px)', backgroundSize: '80px 80px' }} />
      <div style={{ position: 'absolute', inset: 34, border: '1.5px solid #56CCF2' }} />
      <div style={{ position: 'absolute', top: 48, left: 60, fontFamily: 'JetBrains Mono, monospace', fontSize: 14, letterSpacing: 3, color: '#56CCF2', opacity: op }}>FIELD PLATE NO. 7</div>
      <div style={{ position: 'absolute', left: 72, top: '28%', opacity: op, maxWidth: 1020 }}>
        <div style={{ fontFamily: 'Barlow Condensed, sans-serif', fontSize: 120, fontWeight: 700, color: '#F2F6F8', lineHeight: 0.9 }}>STONE GHOST</div>
        <div style={{ height: 3, width: \`\${lineW}%\`, background: '#D92B2B', marginTop: 22 }} />
        <div style={{ fontFamily: 'Plus Jakarta Sans, sans-serif', fontSize: 30, color: '#D3E5F2', marginTop: 20 }}>Fewer than {count.toLocaleString('en-US')} remain</div>
        <div style={{ marginTop: 18, height: 10, width: '60%', background: 'rgba(255,255,255,0.12)' }}>
          <div style={{ height: '100%', width: \`\${(count / 6500) * 100}%\`, background: '#56CCF2' }} />
        </div>
      </div>
      <div style={{ position: 'absolute', right: 34, bottom: 34, width: 390, borderTop: '1.5px solid #56CCF2', background: '#13314D', padding: '14px 20px', fontFamily: 'JetBrains Mono, monospace', fontSize: 12, color: '#9BC2DC' }}>RANGE: HIGH HIMALAYAS</div>
      <svg style={{ position: 'absolute', right: 80, top: 90 }} width="220" height="120"><path d="M0 110 L70 30 L130 80 L220 10" stroke="#D92B2B" fill="none" strokeWidth="3" /><circle cx="220" cy="10" r="6" fill="#D92B2B" /></svg>
    </AbsoluteFill>
  );
};
`;
const PALETTE = { background: '#0C2338', surface: '#13314D', primary: '#F2F6F8', secondary: '#9BC2DC', accent: '#D92B2B', accent2: '#56CCF2' };
const FONTS = { display: 'Barlow Condensed, sans-serif', body: 'Plus Jakarta Sans, sans-serif', mono: 'JetBrains Mono, monospace' };

test('rich layered shot passes taste gate', () => {
  const r = tasteGate(RICH, { scriptText: 'Fewer than 6500 snow leopards remain in the high Himalayas.', palette: PALETTE, fonts: FONTS });
  assert.deepStrictEqual(r.problems, []);
  assert.ok(r.score >= 5);
});

test('invented on-screen number rejected', () => {
  const bad = RICH.replace('STONE GHOST', '144 BILLION');
  const r = tasteGate(bad, { scriptText: 'The chip holds 200 billion transistors.', palette: PALETTE, fonts: FONTS });
  assert.ok(r.problems.some((p) => p.includes('144')));
  assert.ok(factViolations(bad, '200 billion').length >= 1);
});

test('generic card rejected', () => {
  const generic = `import React from 'react';\nimport { AbsoluteFill } from 'remotion';\nexport const HeroScene = (props) => (<AbsoluteFill style={{ background: '#111111' }}><div style={{ position: 'absolute', bottom: 40, left: 60, background: '#222222', borderRadius: 16, padding: 24 }}><div style={{ fontFamily: 'Inter', fontSize: 40, color: '#FFFFFF' }}>Title Here</div></div></AbsoluteFill>);`;
  const r = tasteGate(generic, { scriptText: 'Title here', palette: PALETTE, fonts: FONTS });
  assert.ok(!r.ok);
  assert.ok(compositionScore(generic).score < 5);
});

test('sfx catalog cleared, cues sparse genre-matched capped', () => {
  assert.strictEqual(Object.keys(loadCatalog()).length, 88);
  const cues = planSfxCues({
    genreId: 'wildlife_nature',
    shots: [
      { shotIndex: 0, role: 'opener', startSec: 0 },
      { shotIndex: 1, role: 'evidence', startSec: 3 },
      { shotIndex: 2, role: 'stat', startSec: 12 },
      { shotIndex: 3, role: 'soundbite', startSec: 24 },
      { shotIndex: 4, role: 'finale', startSec: 36 },
    ],
  });
  assert.ok(cues.length >= 2 && cues.length <= 3);
  for (const c of cues) {
    assert.ok(c.volume <= MAX_SFX_VOLUME);
    assert.ok(sfxEntry(c.sfxId));
    assert.ok(!['percussive_impact', 'crisp_transient'].includes(loadCatalog()[c.sfxId].texture), 'wildlife gets no tech hits');
  }
});

test('art direction schema carries graphic system and roles; budget raised', () => {
  assert.ok(directed.CONCEPT_SCHEMA.properties.graphic_system);
  assert.ok(directed.CONCEPT_SCHEMA.properties.shots.items.properties.role);
  assert.strictEqual(directed.directedBudget(600, 140), 64);
  const msgs = directed.buildArtDirectionMessages({ title: 'X', shots: [{ title: 'a' }], directedIndices: [0], fonts: [] });
  assert.match(msgs[0].content, /graphic_system/);
  assert.match(msgs[0].content, /ANTI-GENERIC/);
});

test('normalize: zone follows focal, consecutive focal rotates, graphic system kept', () => {
  const fonts = [{ id: 'barlow', display: 'Barlow Condensed, sans-serif', body: 'Plus Jakarta Sans, sans-serif', mono: 'JetBrains Mono, monospace' }];
  const raw = {
    concept_name: 'Test World', surface_mode: 'dark',
    palette: PALETTE, typography: { display_font_id: 'barlow' },
    graphic_system: { motif: 'drafting rule', label_style: 'mono plate', media_treatment: 'cyanotype grade' },
    transition_language: ['rule wipe', 'snap'],
    shots: [0, 1].map((i) => ({
      shotIndex: i, role: 'evidence', visual_grammar: `grammar ${i}`, visual_idea: 'concrete idea',
      on_screen_text: 'TEXT', focal_zone: 'upper_left', mask_mode: 'rect_frame', camera_motion: 'push',
    })),
  };
  const c = directed.normalizeConcept(raw, { directedIndices: [0, 1], fonts });
  assert.ok(c);
  assert.strictEqual(c.shots[0].zone, 'upper_left');
  assert.notStrictEqual(c.shots[1].focalZone, 'upper_left');
  assert.strictEqual(c.graphicSystem.motif, 'drafting rule');
  assert.match(c.transitionLanguage, /rule wipe/);
});
