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

test('driveQueue.buildOfflineDriveJob preserves explainer-video engine and styleId (never falls back to documentary)', () => {
  const { buildOfflineDriveJob } = require('../lib/driveQueue');
  const { validateMasterManifest } = require('../lib/masterManifestGuard');
  const os = require('os');
  const baseTarget = {
    channelFolder: { id: 'fld_vs_0001', name: 'Vidnets Studios' },
    videosFolder: { id: 'fld_vs_shorts_01', name: 'Shorts' },
    sheetFile: { id: 'sht_vs_shorts_01', name: 'Shorts Titles & Production Queue' },
    videoMode: 'shorts',
  };

  for (const rawEngine of ['explainer-video', 'explainer_studio', 'explainer:macbook-3d-showcase']) {
    const job = buildOfflineDriveJob({
      target: baseTarget,
      channelName: 'Vidnets Studios',
      rootFolderId: 'root_0001',
      videoMode: 'shorts',
      channelDefaults: rawEngine === 'explainer-video'
        ? [{ channelName: 'Vidnets Studios', driveFolderId: 'fld_vs_0001', productionEngine: 'explainer-video', explainerStyleId: 'macbook-3d-showcase' }]
        : [],
      row: { rowNumber: 2, taskId: 'VSS901', title: 'Explainer Test', productionEngine: rawEngine, status: 'QUEUED' },
    });
    assert.equal(job.productionEngine, 'explainer-video', rawEngine);
    assert.equal(job.explainerOptions.fps, 24, rawEngine);
    assert.notEqual(job.videoStyle, 'documentary', rawEngine);
    const resolved = resolveVideoStyle(job);
    assert.equal(resolved.engine, 'explainer-video', rawEngine);
    if (rawEngine !== 'explainer_studio') {
      assert.equal(resolved.explainerStyleId, 'macbook-3d-showcase', rawEngine);
      assert.equal(job.explainerOptions.styleId, 'macbook-3d-showcase', rawEngine);
    }
    const mode = resolveVideoMode(job, resolved);
    assert.equal(mode.mode, 'shorts');
    assert.equal(mode.width, 1080);
    assert.equal(mode.height, 1920);
  }

  assert.throws(() => buildOfflineDriveJob({
    target: baseTarget,
    channelName: 'Vidnets Studios',
    row: { rowNumber: 2, taskId: 'VSS902', title: 'Bad Engine', productionEngine: 'definitely-unknown-engine', status: 'QUEUED' },
  }), /Unsupported production engine/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'exp-manifest-'));
  try {
    const video = path.join(tmp, 'video.mp4');
    fs.writeFileSync(video, 'fake');
    fs.writeFileSync(path.join(tmp, 'video.explainer-video-manifest.json'), JSON.stringify({
      engine: 'explainer-video',
      style: 'explainer-video',
      style_id: 'macbook-3d-showcase',
      job_id: 'drv_vss901_2',
      mode: 'shorts',
      width: 1080,
      height: 1920,
      duration_seconds: 60,
    }));
    const ok = validateMasterManifest(video, { jobId: 'drv_vss901_2', engine: 'explainer-video' });
    assert.equal(ok.ok, true, ok.reason);
    const conflict = validateMasterManifest(video, { jobId: 'drv_vss901_2', engine: 'documentary' });
    assert.equal(conflict.ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
