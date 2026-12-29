'use strict';
// Directed-editing foundation: pure primitives, persistent originality
// store, isolated shot compiler. No render, no network.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const history = require('../lib/editHistory');

const ROOT = path.join(__dirname, '..');
const COMPILER = path.join(ROOT, 'scripts', 'compile-directed-shot.mjs');

/** Transpile primitives.ts with the render project's esbuild and load it. */
function loadPrimitives() {
  const candidates = [
    path.join(ROOT, 'remotion-linux', 'node_modules', 'esbuild'),
    path.join(ROOT, 'node_modules', 'esbuild'),
  ];
  const esbuildPath = candidates.find((p) => fs.existsSync(p));
  assert.ok(esbuildPath, 'esbuild must be resolvable to test primitives.ts');
  const esbuild = require(esbuildPath);
  const source = fs.readFileSync(path.join(ROOT, 'lib', 'directed', 'primitives.ts'), 'utf8');
  const { code } = esbuild.transformSync(source, { loader: 'ts', format: 'cjs', target: 'es2020' });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'directed-primitives-'));
  const file = path.join(tmp, 'primitives.cjs');
  fs.writeFileSync(file, code);
  return require(file);
}

const P = loadPrimitives();
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} !~= ${b}`);

// ---------- primitives ----------

test('clamp and easings are bounded and exact at the ends', () => {
  assert.equal(P.clamp(5, 0, 3), 3);
  assert.equal(P.clamp(-1, 0, 3), 0);
  assert.equal(P.clamp(2, 3, 0), 2); // reversed bounds tolerated
  assert.equal(P.easeOutCubic(0), 0);
  assert.equal(P.easeOutCubic(1), 1);
  near(P.easeOutCubic(0.5), 0.875);
  assert.equal(P.easeOutCubic(2), 1); // clamped
  assert.equal(P.easeInOutQuad(0), 0);
  near(P.easeInOutQuad(0.5), 0.5);
  assert.equal(P.easeInOutQuad(1), 1);
});

test('interpolateClamped pins outside the range and eases segments', () => {
  assert.equal(P.interpolateClamped(-10, [0, 10], [0, 100]), 0);
  assert.equal(P.interpolateClamped(99, [0, 10], [0, 100]), 100);
  assert.equal(P.interpolateClamped(2.5, [0, 10], [0, 100]), 25);
  assert.equal(P.interpolateClamped(15, [0, 10, 20], [0, 100, 300]), 200);
  near(P.interpolateClamped(5, [0, 10], [0, 100], P.easeOutCubic), 87.5);
  assert.throws(() => P.interpolateClamped(1, [0, 1], [0]));
});

test('measureTextBox is deterministic, wraps, and hard-splits long words', () => {
  const a = P.measureTextBox('the quick brown fox jumps', { fontSize: 40, maxWidth: 300 });
  const b = P.measureTextBox('the quick brown fox jumps', { fontSize: 40, maxWidth: 300 });
  assert.deepEqual(a, b);
  assert.ok(a.lines.length >= 2);
  assert.ok(a.width <= 300);
  near(a.height, a.lineHeight * a.lines.length);
  const split = P.measureTextBox('antidisestablishmentarianism', { fontSize: 40, maxWidth: 200 });
  assert.ok(split.lines.length >= 2);
  assert.ok(split.width <= 200);
  assert.equal(P.measureTextBox('', { fontSize: 20 }).lines.length, 1);
});

test('rectMask and polygonMask produce path + clip-path + bounds', () => {
  const rect = P.rectMask({ x: 10, y: 20, width: 100, height: 50 });
  assert.equal(rect.type, 'rect');
  assert.match(rect.path, /^M 10 20 L 110 20 L 110 70 L 10 70 Z$/);
  assert.match(rect.clipPath, /^path\('/);
  assert.deepEqual(rect.bounds, { x: 10, y: 20, width: 100, height: 50 });
  assert.match(P.rectMask({ x: 0, y: 0, width: 80, height: 80, radius: 12 }).path, /A 12 12/);
  const poly = P.polygonMask([{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 50, y: 80 }]);
  assert.match(poly.clipPath, /^polygon\(0px 0px, 100px 0px, 50px 80px\)$/);
  assert.deepEqual(poly.bounds, { x: 0, y: 0, width: 100, height: 80 });
  assert.throws(() => P.polygonMask([{ x: 0, y: 0 }, { x: 1, y: 1 }]));
});

test('computeCropFrame cover-fits and clamps the focal point inside the source', () => {
  const crop = P.computeCropFrame({
    sourceWidth: 1920, sourceHeight: 1080, targetWidth: 1080, targetHeight: 1920,
  });
  near(crop.width / crop.height, 1080 / 1920, 1e-3);
  assert.equal(crop.height, 1080);
  near(crop.x, (1920 - crop.width) / 2, 1e-3);
  const corner = P.computeCropFrame({
    sourceWidth: 1920, sourceHeight: 1080, targetWidth: 800, targetHeight: 800,
    focusX: 1, focusY: 0, zoom: 2,
  });
  assert.ok(corner.x + corner.width <= 1920 + 1e-6);
  assert.ok(corner.y >= 0);
  assert.match(corner.objectPosition, /% /);
});

test('cameraMatrix composes pan/scale/rotation about a center', () => {
  const identity = P.cameraMatrix();
  assert.deepEqual(
    [identity.a, identity.b, identity.c, identity.d, identity.e, identity.f],
    [1, 0, 0, 1, 0, 0],
  );
  const zoomed = P.cameraMatrix({ scale: 2, centerX: 100, centerY: 50 });
  // Center maps to itself under pure centered scale.
  near(zoomed.a * 100 + zoomed.c * 50 + zoomed.e, 100);
  near(zoomed.b * 100 + zoomed.d * 50 + zoomed.f, 50);
  const rotated = P.cameraMatrix({ rotation: 90, x: 10 });
  near(rotated.a, 0, 1e-6);
  near(rotated.b, 1, 1e-6);
  assert.match(rotated.transform, /^matrix\(/);
});

test('pathLengthDash reveals the requested fraction', () => {
  const half = P.pathLengthDash(200, 0.5);
  assert.equal(half.strokeDasharray, '200 200');
  assert.equal(half.strokeDashoffset, 100);
  assert.equal(half.visibleLength, 100);
  assert.equal(P.pathLengthDash(200, 2).strokeDashoffset, 0); // clamped
  assert.equal(P.pathLengthDash(200, 0.25, { gap: 10 }).strokeDasharray, '50 10');
});

test('linearScale and bandScale map, clamp, and invert', () => {
  const x = P.linearScale([0, 100], [0, 1920]);
  assert.equal(x(50), 960);
  assert.equal(x(200), 1920); // clamped
  assert.equal(x.invert(960), 50);
  assert.equal(P.linearScale([0, 100], [0, 10], { clamp: false })(200), 20);
  const band = P.bandScale(['a', 'b', 'c', 'd'], [0, 400], { padding: 0.2 });
  assert.equal(band.step, 100);
  assert.equal(band.bandwidth, 80);
  assert.equal(band('a'), 10);
  assert.equal(band('d'), 310);
});

test('mercatorProject: normalized world, center, and latitude clamp', () => {
  const origin = P.mercatorProject(0, 0);
  near(origin.x, 0.5);
  near(origin.y, 0.5);
  near(P.mercatorProject(-180, 0).x, 0);
  near(P.mercatorProject(180, 0).x, 1);
  assert.ok(P.mercatorProject(0, 60).y < 0.5); // north is up
  near(P.mercatorProject(0, 90).y, P.mercatorProject(0, 85.05112878).y);
  const px = P.mercatorProject(10, 20, { width: 1000, height: 600, centerLon: 10, centerLat: 20 });
  near(px.x, 500);
  near(px.y, 300);
});

// ---------- edit history ----------

const tmpStore = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-history-'));
  return path.join(dir, 'history.json');
};

const shot = (visualGrammar, extra = {}) => ({
  visualGrammar, mask: 'none', camera: 'static', transition: 'cut', ...extra,
});
const blueprint = (grammars, extra = {}) => ({
  surfacePolarity: 'dark',
  shots: grammars.map((g) => shot(g)),
  ...extra,
});

test('signature ignores colors, names, and text; structure decides', () => {
  const a = blueprint(['map_reveal', 'data_bars', 'portrait_hold']);
  const repainted = {
    surfacePolarity: 'dark',
    title: 'A Completely Different Video',
    shots: ['map_reveal', 'data_bars', 'portrait_hold'].map((g) => ({
      visualGrammar: g, mask: 'none', camera: 'static', transition: 'cut',
      color: '#ff0000', text: 'different words entirely', name: 'someone else',
    })),
  };
  assert.equal(
    history.structuralSignature(a).hash,
    history.structuralSignature(repainted).hash,
  );
  const different = blueprint(['map_reveal', 'data_bars', 'timeline_sweep']);
  assert.notEqual(
    history.structuralSignature(a).hash,
    history.structuralSignature(different).hash,
  );
});

test('duplicate opening is rejected; a different opening is accepted', () => {
  const historyPath = tmpStore();
  const first = history.checkAndReserve({
    jobId: 'JOB1', historyPath,
    blueprint: blueprint(['map_reveal', 'data_bars', 'portrait_hold', 'quote_card', 'map_reveal']),
  });
  assert.equal(first.ok, true);
  assert.equal(first.collision, null);

  // Same first-3 grammars, different tail: still an opening collision.
  const dupe = history.checkAndReserve({
    jobId: 'JOB2', historyPath,
    blueprint: blueprint(['map_reveal', 'data_bars', 'portrait_hold', 'timeline_sweep', 'data_bars']),
  });
  assert.equal(dupe.ok, false);
  assert.equal(dupe.collision.type, 'opening');
  assert.equal(dupe.collision.jobId, 'JOB1');

  const fresh = history.checkAndReserve({
    jobId: 'JOB3', historyPath,
    blueprint: blueprint(['cold_open_face', 'archive_pan', 'data_bars', 'portrait_hold', 'map_reveal']),
  });
  assert.equal(fresh.ok, true);
});

test('full-sequence similarity >= 0.8 is rejected even with a new opening', () => {
  const historyPath = tmpStore();
  const base = ['a_one', 'b_two', 'c_three', 'd_four', 'e_five', 'f_six', 'g_seven', 'h_eight', 'i_nine', 'j_ten'];
  assert.equal(history.checkAndReserve({ jobId: 'JOB1', historyPath, blueprint: blueprint(base) }).ok, true);
  // Only the first shot differs (opening differs), 9/10 tuples identical.
  const nearCopy = ['z_new', ...base.slice(1)];
  const result = history.checkAndReserve({ jobId: 'JOB2', historyPath, blueprint: blueprint(nearCopy) });
  assert.equal(result.ok, false);
  assert.equal(result.collision.type, 'similarity');
  near(result.collision.similarity, 0.9);
});

test('same job may re-reserve; release frees the structure', () => {
  const historyPath = tmpStore();
  const bp = blueprint(['map_reveal', 'data_bars', 'portrait_hold', 'quote_card']);
  assert.equal(history.checkAndReserve({ jobId: 'JOB1', historyPath, blueprint: bp }).ok, true);
  // Resume / re-plan of the same job is never blocked by itself.
  assert.equal(history.checkAndReserve({ jobId: 'JOB1', historyPath, blueprint: bp }).ok, true);
  assert.equal(history.release('JOB1', historyPath), true);
  assert.equal(history.release('JOB1', historyPath), false);
  assert.equal(history.checkAndReserve({ jobId: 'JOB2', historyPath, blueprint: bp }).ok, true);
  // Store on disk is valid JSON with exactly the live reservation.
  const store = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
  assert.deepEqual(Object.keys(store.reservations), ['JOB2']);
  assert.equal(fs.existsSync(`${historyPath}.lock`), false);
});

// ---------- compiler ----------

function compile(input) {
  const stdout = execFileSync(process.execPath, [COMPILER], {
    input: JSON.stringify(input),
    encoding: 'utf8',
  });
  return JSON.parse(stdout);
}

const CLEAN = `
import React from 'react';
import { useCurrentFrame, AbsoluteFill } from 'remotion';
import { clamp, easeOutCubic, interpolateClamped, polygonMask } from '@vidzeo/directed-primitives';

export const HeroScene = ({ title }) => {
  const frame = useCurrentFrame();
  const t = easeOutCubic(clamp(frame / 30, 0, 1));
  const x = interpolateClamped(frame, [0, 30], [-200, 0]);
  const mask = polygonMask([{x:0,y:0},{x:1920,y:0},{x:1920,y:1080},{x:0,y:1080}]);
  return (
    <AbsoluteFill style={{ opacity: t, transform: \`translateX(\${x}px)\`, clipPath: mask.clipPath }}>
      <div>{title}</div>
    </AbsoluteFill>
  );
};
`;

test('compiler accepts a clean component using primitives (compile-checked)', () => {
  const projectDir = path.join(ROOT, 'remotion-linux');
  const result = compile({ code: CLEAN, projectDir });
  assert.deepEqual(result.problems, []);
  assert.equal(result.ok, true);
  assert.ok(result.notes.some((n) => n.includes('compile-check passed')));
});

test('compiler accepts clean code without projectDir, noting the skipped compile', () => {
  const result = compile({ code: CLEAN });
  assert.equal(result.ok, true);
  assert.ok(result.notes.some((n) => n.includes('skipped')));
});

test('compiler rejects Math.random, fetch, and disallowed imports', () => {
  const random = compile({ code: CLEAN.replace('frame / 30', 'Math.random()') });
  assert.equal(random.ok, false);
  assert.ok(random.problems.some((p) => p.includes('Math.random')));

  const fetched = compile({
    code: `export const HeroScene = () => { fetch('/api'); return null; };`,
  });
  assert.equal(fetched.ok, false);
  assert.ok(fetched.problems.some((p) => p.includes('fetch')));

  const imported = compile({
    code: `import _ from 'lodash';\nimport fs from 'node:fs';\nexport const HeroScene = () => null;`,
  });
  assert.equal(imported.ok, false);
  assert.ok(imported.problems.some((p) => p.includes('disallowed import: lodash')));
  assert.ok(imported.problems.some((p) => p.includes('fs')));
});

test('compiler rejects URLs, timers, DOM, and missing export; exit stays 0', () => {
  const cases = [
    [`export const HeroScene = () => <img src="https://example.com/x.png" />;`, 'external URL'],
    [`export const HeroScene = () => { setTimeout(() => {}, 10); return null; };`, 'setTimeout'],
    [`export const HeroScene = () => { document.title = 'x'; return null; };`, 'document'],
    [`export const HeroScene = () => <div dangerouslySetInnerHTML={{__html: 'x'}} />;`, 'dangerouslySetInnerHTML'],
    [`const HeroScene = () => null;`, 'missing export'],
    [`export const HeroScene = () => { const t = Date.now(); return null; };`, 'Date.now'],
  ];
  for (const [code, needle] of cases) {
    // execFileSync throws on non-zero exit, so reaching the assert
    // also proves the always-exit-0 contract.
    const result = compile({ code });
    assert.equal(result.ok, false, needle);
    assert.ok(result.problems.some((p) => p.includes(needle)), `${needle}: ${result.problems}`);
  }
  // Banned words inside copy/comments are not false positives.
  const copy = compile({
    code: `// the fetch of the tide\nexport const HeroScene = () => <div>through the window</div>;`,
  });
  assert.equal(copy.ok, true, JSON.stringify(copy.problems));
});
