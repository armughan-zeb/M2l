'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { resolveVideoMode, resolveSaasOrientation } = require('../lib/videoStyle');
const documentary = require('../adapters/documentary');
const saasPresenter = require('../adapters/saasPresenter');
const { stampDocumentaryManifest, stampStickmanManifest } = require('../lib/masterManifestGuard');
const { validateVideoMaster } = require('../lib/ffmpeg');

const STYLES = [
  ['documentary', {}],
  ['2d_stickman', { videoStyle: '2d_stickman' }],
  ['saas-presenter', { videoStyle: 'saas-presenter' }],
];

test('every style defaults to long landscape 1920x1080', () => {
  for (const [name, job] of STYLES) {
    const mode = resolveVideoMode(job);
    assert.equal(mode.mode, 'long', name);
    assert.equal(mode.width, 1920, name);
    assert.equal(mode.height, 1080, name);
    assert.equal(mode.aspect, '16:9', name);
    assert.equal(mode.explicit, false, name);
  }
});

test('every style accepts shorts spellings and field names', () => {
  for (const [name, base] of STYLES) {
    for (const value of ['shorts', 'short', 'portrait', 'vertical', 'reel', '9:16', '9/16']) {
      const mode = resolveVideoMode({ ...base, mode: value });
      assert.equal(mode.mode, 'shorts', `${name} ${value}`);
      assert.equal(mode.width, 1080);
      assert.equal(mode.height, 1920);
    }
    for (const field of ['orientation', 'mode', 'format', 'aspect', 'aspectRatio']) {
      assert.equal(resolveVideoMode({ ...base, [field]: 'shorts' }).mode, 'shorts', `${name} ${field}`);
    }
    assert.equal(resolveVideoMode({ ...base, videoOptions: { mode: 'portrait' } }).mode, 'shorts', name);
    assert.equal(resolveVideoMode({ ...base, channel: { videoOptions: { aspect: '9:16' } } }).mode, 'shorts', name);
  }
  assert.equal(resolveVideoMode({ documentaryOptions: { mode: 'shorts' } }).mode, 'shorts');
  assert.equal(resolveVideoMode({ videoStyle: '2d_stickman', stickmanOptions: { format: 'vertical' } }).mode, 'shorts');
  assert.equal(resolveVideoMode({ videoStyle: 'saas', saasOptions: { orientation: 'shorts' } }).mode, 'shorts');
});

test('long spellings and explicit dimensions resolve; saas alias agrees', () => {
  for (const value of ['long', 'landscape', 'horizontal', 'wide', '16:9']) {
    assert.equal(resolveVideoMode({ orientation: value }).mode, 'long', value);
  }
  assert.equal(resolveVideoMode({ width: 1920, height: 1080 }).mode, 'long');
  assert.equal(resolveVideoMode({ width: 1080, height: 1920 }).mode, 'shorts');
  assert.equal(resolveSaasOrientation({ videoStyle: 'saas', mode: 'shorts' }).mode, 'shorts');
  assert.equal(resolveSaasOrientation({ mode: 'shorts' }), null);
});

test('conflicting, unknown, and non-canvas modes fail closed for every style', () => {
  for (const [, base] of STYLES) {
    assert.throws(() => resolveVideoMode({ ...base, mode: 'shorts', aspect: '16:9' }), /Conflicting video modes/);
    assert.throws(() => resolveVideoMode({ ...base, mode: 'square' }), /Unsupported video mode/);
    assert.throws(() => resolveVideoMode({ ...base, width: 1080, height: 1080 }), /Unsupported video mode dimensions/);
    assert.throws(() => resolveVideoMode({ ...base, width: 1080 }), /width and height must both/);
    assert.throws(() => resolveVideoMode({ ...base, mode: 'shorts', width: 1920, height: 1080 }), /Conflicting video modes/);
  }
});

test('documentary portrait: root canvas, trim center-crop dims, digest separation', async () => {
  const root = documentary.generateRemotionRootTsx(900, { width: 1080, height: 1920 });
  assert.match(root, /width=\{1080\}/);
  assert.match(root, /height=\{1920\}/);
  assert.equal(
    documentary.trimPlan({ hasVideo: true, videoCodec: 'h264', width: 1920, height: 1080, fps: 30 }, 1080, 1920),
    'reencode',
    'landscape clip must never stream-copy into a portrait canvas'
  );
  const longDigest = documentary.documentaryInputDigest({ title: 'T' }, 'narration');
  const shortsDigest = documentary.documentaryInputDigest({ title: 'T', mode: 'shorts' }, 'narration');
  assert.notEqual(longDigest, shortsDigest);

  // Synthetic landscape source trimmed to portrait: exact 1080x1920 out.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modes-trim-'));
  try {
    const raw = path.join(dir, 'raw.mp4');
    const dest = path.join(dir, 'dest.mp4');
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=1920x1080:rate=30:duration=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', raw]);
    const ok = await documentary.trimDownloadedClip(raw, dest, 2, 1080, 1920, {});
    assert.equal(ok, true);
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height', '-of', 'json', dest], { encoding: 'utf8' }));
    assert.equal(probe.streams[0].width, 1080);
    assert.equal(probe.streams[0].height, 1920);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('manifests record mode/canvas; master validation accepts both canvases', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modes-manifest-'));
  try {
    const video = path.join(dir, 'video.mp4');
    fs.writeFileSync(video, Buffer.alloc(2048));
    const docManifest = JSON.parse(fs.readFileSync(stampDocumentaryManifest(video, {
      jobId: 'x', mode: 'shorts', orientation: 'shorts', aspect: '9:16', width: 1080, height: 1920,
    }), 'utf8'));
    assert.equal(docManifest.mode, 'shorts');
    assert.equal(docManifest.width, 1080);
    assert.equal(docManifest.height, 1920);
    const stickManifest = JSON.parse(fs.readFileSync(stampStickmanManifest(video, {
      jobId: 'x', profile: 'reel', format: 'vertical', mode: 'shorts', width: 1080, height: 1920,
    }), 'utf8'));
    assert.equal(stickManifest.mode, 'shorts');
    assert.equal(stickManifest.aspect, '9:16');

    for (const [w, h] of [[1920, 1080], [1080, 1920]]) {
      const master = path.join(dir, `master-${w}x${h}.mp4`);
      execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${w}x${h}:rate=30:duration=4`,
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-c:v', 'libx264', '-b:v', '4M', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-shortest', master]);
      const result = await validateVideoMaster(master);
      assert.equal(result.ok, true, `${w}x${h}: ${JSON.stringify(result.failures || result)}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('slim package: shared SaaS assets materialize byte-identical, never overwrite', () => {
  const skillRoot = path.join(__dirname, '..', 'skills', 'vidnets-saas');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modes-saas-'));
  try {
    const projectDir = path.join(dir, 'project');
    fs.mkdirSync(path.join(projectDir, 'public', 'presenter'), { recursive: true });
    const sentinel = path.join(projectDir, 'public', 'brand', 'vidnets-logo.png');
    fs.mkdirSync(path.dirname(sentinel), {recursive:true});
    fs.writeFileSync(sentinel, 'agent-asset');
    const materialized = saasPresenter.materializeSharedAssets({ projectDir, skillRoot });
    assert.equal(materialized.length, saasPresenter.SHARED_ASSETS.length - 1);
    assert.ok(materialized.includes('audio/modern_cinematic.mp3'));
    assert.ok(!fs.existsSync(path.join(projectDir,'public','presenter','vidnets-presenter.png')));
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'agent-asset');
    for (const [sourceRel, destRel] of saasPresenter.SHARED_ASSETS) {
      const dest = path.join(projectDir, 'public', destRel);
      assert.ok(fs.existsSync(dest), destRel);
      if (dest !== sentinel) {
        assert.deepEqual(fs.readFileSync(dest), fs.readFileSync(path.join(skillRoot, sourceRel)), destRel);
      }
    }
    // Canonical copies exist exactly once in the repo package.
    assert.ok(fs.existsSync(path.join(skillRoot, 'presenter', 'vidnets-presenter.png')));
    assert.ok(!fs.existsSync(path.join(skillRoot, 'vidnets-explainer', 'public', 'presenter', 'vidnets-presenter.png')));
    assert.ok(!fs.existsSync(path.join(skillRoot, 'vidnets-explainer-portrait', 'public', 'fonts', 'JetBrainsMono-Bold.ttf')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
