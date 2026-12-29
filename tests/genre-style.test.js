'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveGenreStyle, genreViolations } = require('../lib/genreStyle');
const { resolveVisualDNA, planEditorialShots } = require('../lib/documentaryEditor');
const director = require('../lib/directorEdit');

test('wildlife resolves nature even with ocean/tech words nearby', () => {
  assert.equal(resolveGenreStyle({ title: 'Ocean Wildlife: The Whale Migration', channel: { niche: 'wildlife' } }).id, 'wildlife_nature');
  assert.equal(resolveGenreStyle({ title: 'Lions of the Savanna', channel: { name: 'Wild Earth' } }).id, 'wildlife_nature');
  assert.equal(resolveGenreStyle({ title: 'How AI Chips Work', channel: { niche: 'technology' } }).id, 'tech');
});

test('wildlife DNA never draws tech/forensic pools across seeds', () => {
  for (let i = 0; i < 40; i += 1) {
    const dna = resolveVisualDNA({ job: { jobId: `w${i}`, title: `Wildlife Species ${i}`, channel: { niche: 'wildlife' } }, recentHistory: [] });
    assert.equal(dna.genreId, 'wildlife_nature');
    assert.ok(['playfair', 'merriweather', 'lora', 'caveat', 'dm_sans', 'cinzel'].includes(dna.fontId), dna.fontId);
    assert.ok(['minimal_cinema', 'archive_serif_press', 'vox_paper_editorial'].includes(dna.styleGrammar), dna.styleGrammar);
    assert.ok(['crisp_natural', 'warm_kodak', 'rich_velvet'].includes(dna.gradeId), dna.gradeId);
    assert.ok(!['stat_shock_hook', 'staggered_kinetic_reveal'].includes(dna.openerGrammar), dna.openerGrammar);
  }
});

test('tech DNA visibly differs from wildlife DNA', () => {
  const tech = resolveVisualDNA({ job: { jobId: 't1', title: 'AI Technology', channel: { niche: 'tech' } }, recentHistory: [] });
  assert.equal(tech.genreId, 'tech');
  assert.ok(['grotesk', 'jakarta', 'barlow', 'audiowide', 'dm_sans', 'archivo', 'bebas'].includes(tech.fontId));
  assert.ok(['dossier_blueprint', 'kinetic_broadcast', 'high_contrast_swiss', 'lemmino_monolith'].includes(tech.styleGrammar));
});

test('wildlife layout planning remaps forensic layouts and tech transitions', () => {
  const dna = resolveVisualDNA({ job: { jobId: 'w9', title: 'Wildlife', channel: { niche: 'wildlife' } }, recentHistory: [] });
  const shots = Array.from({ length: 12 }, (_, i) => ({
    title: `Animal fact ${i}`, sub: 'habitat', query: 'lion savanna', kind: 'image',
    layout: i % 2 ? 'evidence_bracket' : 'process_diagram', transition: 'snap_zoom',
  }));
  const planned = planEditorialShots(shots, dna, { preserveExplicitLayouts: true });
  for (const s of planned) {
    assert.ok(!['evidence_bracket', 'process_diagram'].includes(s.layout), s.layout);
    assert.notEqual(s.transition, 'snap_zoom');
  }
});

test('director blueprint prompt carries genre hard constraints and rejects cross-genre ideas', () => {
  const genre = resolveGenreStyle({ channel: { niche: 'wildlife' } });
  const msgs = director.buildBlueprintMessages({
    title: 'Lions', scriptText: 'lions hunt', shots: [{ title: 'a' }], candidateIndices: [0], budget: 1, genreStyle: genre,
  });
  assert.match(msgs[0].content, /SUBJECT WORLD/);
  assert.match(msgs[0].content, /FORBIDDEN cross-genre/);
  const { heroes, dropped } = director.normalizeBlueprint(
    { heroes: [{ shotIndex: 0, intent: 'hook', visualIdea: 'Neon HUD targeting reticle over the lion', onScreenText: 'LION' }] },
    { candidateIndices: [0], budget: 1, genreStyle: genre }
  );
  assert.equal(heroes.length, 0);
  assert.match(dropped[0].reason, /cross-genre/);
});

test('hero codegen prompt + static scan enforce genre', () => {
  const genre = resolveGenreStyle({ channel: { niche: 'wildlife' } });
  const msgs = director.buildComponentMessages({
    hero: { visualIdea: 'serif habitat plate', intent: 'place', zone: 'upper_left', onScreenText: 'SAVANNA', data: {} },
    shot: {}, visualDNA: { palette: {}, fonts: {}, genreStyle: genre }, width: 1920, height: 1080, fps: 24, genreStyle: genre,
  });
  assert.match(msgs[0].content, /Wildlife \/ Nature/);
  const code = `export const HeroScene = () => null; // neon hud scanline ${'x'.repeat(220)}`;
  const scan = director.staticScanComponent(code, genre);
  assert.equal(scan.ok, false);
  assert.match(scan.problems.join(' '), /cross-genre/);
  assert.ok(genreViolations('a forensic dossier', genre).length > 0);
});
