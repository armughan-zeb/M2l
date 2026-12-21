'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { resolveVideoStyle, resolveVideoMode, explainerStyleIds, isExplainerJob } = require('../lib/videoStyle');
const { resolveExplainerDuration, resolveSceneTarget } = require('../adapters/explainerVideo');

const ROOT = path.join(__dirname, '..', 'explainer-video');

test('catalog: 132 styles each with STYLE.md, style.json, demo and preview card', () => {
  const ids = [...explainerStyleIds()];
  assert.equal(ids.length, 132);
  for (const id of ids) {
    assert.ok(fs.existsSync(path.join(ROOT, 'styles', id, 'STYLE.md')), `${id} STYLE.md`);
    assert.ok(fs.existsSync(path.join(ROOT, 'styles', id, 'style.json')), `${id} style.json`);
    assert.ok(fs.existsSync(path.join(ROOT, 'styles', id, 'demo', 'index.html')), `${id} demo`);
    const preview = path.join(ROOT, 'previews', `${id}.webp`);
    assert.ok(fs.existsSync(preview) && fs.statSync(preview).size > 1000, `${id} preview`);
  }
});

test('previews stay slim (multi-frame cards, total well under raw docs)', () => {
  const total = fs.readdirSync(path.join(ROOT, 'previews'))
    .reduce((sum, f) => sum + fs.statSync(path.join(ROOT, 'previews', f)).size, 0);
  assert.ok(total < 20 * 1024 * 1024, `previews total ${total}`);
});

test('CMS naming: explainer:<style-id> and explainerOptions.styleId resolve', () => {
  const a = resolveVideoStyle({ videoStyle: 'explainer:vox-halftone' });
  assert.equal(a.engine, 'explainer-video');
  assert.equal(a.explainerStyleId, 'vox-halftone');
  const b = resolveVideoStyle({ videoStyle: 'explainer-video', explainerOptions: { styleId: 'macmave-3d-mystery' } });
  assert.equal(b.explainerStyleId, 'macmave-3d-mystery');
  assert.equal(isExplainerJob({ productionEngine: 'explainer' }), true);
});

test('unknown explainer sub-style fails closed; other engines untouched', () => {
  assert.throws(() => resolveVideoStyle({ videoStyle: 'explainer:no-such-style' }), /Unsupported explainer style/);
  assert.throws(() => resolveVideoStyle({ videoStyle: 'explainer-video', explainerOptions: { styleId: 'nope' } }),
    /Unsupported explainer style/);
  assert.equal(resolveVideoStyle({}).engine, 'documentary');
  assert.equal(resolveVideoStyle({ videoStyle: 'adaptive-explainer' }).engine, 'adaptive-explainer');
  assert.throws(() => resolveVideoStyle({ videoStyle: 'explainer:vox-halftone', productionEngine: 'documentary' }),
    /Conflicting video styles/);
});

test('long landscape and short portrait modes both resolve for explainer', () => {
  const long = resolveVideoMode({ videoStyle: 'explainer:vox-halftone', mode: 'long' });
  assert.deepEqual([long.width, long.height, long.aspect], [1920, 1080, '16:9']);
  const shorts = resolveVideoMode({ videoStyle: 'explainer:vox-halftone', explainerOptions: { mode: 'shorts' } });
  assert.deepEqual([shorts.width, shorts.height, shorts.aspect], [1080, 1920, '9:16']);
  assert.throws(() => resolveVideoMode({ videoStyle: 'explainer', mode: 'square' }), /Unsupported video mode/);
});

test('duration parameterised: 30s default, long durations allowed, junk rejected', () => {
  assert.equal(resolveExplainerDuration({}), 30);
  assert.equal(resolveExplainerDuration({ explainerOptions: { durationSeconds: 90 } }), 90);
  assert.equal(resolveExplainerDuration({ targetDurationMinutes: 2 }), 120);
  assert.throws(() => resolveExplainerDuration({ explainerOptions: { durationSeconds: 1 } }), /5\.\.3600/);
});

test('scene target: authored scene wins, catalog demo fallback, else loud error', () => {
  assert.equal(resolveSceneTarget({}, '/tmp/none', 'vox-halftone'), 'vox-halftone');
  assert.throws(() => resolveSceneTarget({}, '/tmp/none', null), /authored scene/);
});

test('quality rules encoded in skill; no affiliate upsells vendored', () => {
  const skill = fs.readFileSync(path.join(__dirname, '..', 'skills', 'explainer-video', 'SKILL.md'), 'utf8');
  for (const phrase of ['8-frame', '5–8', 'Match materials, not just markers', 'contact sheet', '-14 LUFS', 'Muse TTS']) {
    assert.ok(skill.includes(phrase), phrase);
  }
  assert.ok(!/renoise\.ai|openspeaker\.ai/i.test(skill));
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts', 'extract-reference-frames.mjs')));
  assert.ok(fs.existsSync(path.join(ROOT, 'LICENSE')));
});
