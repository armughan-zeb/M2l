'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  ENGINES,
  resolveVideoStyle,
  resolveSaasOrientation,
  isPresenterEnabled,
  assertPresenterAllowed,
  defaultVoiceForStyle,
} = require('../lib/videoStyle');
const videoRouter = require('../adapters/video');
const { buildScriptMessages } = require('../adapters/script');

test('saas-presenter style and aliases resolve to the SaaS engine', () => {
  for (const value of ['saas-presenter', 'saas', 'vidnets-saas', 'presenter']) {
    const style = resolveVideoStyle({ videoStyle: value });
    assert.equal(style.engine, ENGINES.SAAS_PRESENTER, value);
    assert.equal(style.style, 'saas-presenter', value);
  }
  assert.equal(resolveVideoStyle({ channel: { videoOptions: { style: 'saas' } } }).engine, ENGINES.SAAS_PRESENTER);
  assert.equal(resolveVideoStyle({ styleProfile: { productionEngine: 'vidnets-saas' } }).engine, ENGINES.SAAS_PRESENTER);
});

test('documentary and stickman resolution is unchanged', () => {
  assert.deepEqual(resolveVideoStyle({}), {
    engine: 'documentary', style: 'documentary', label: 'Documentary (Remotion)', explicit: false,
  });
  assert.equal(resolveVideoStyle({ videoStyle: '2d_stickman' }).engine, ENGINES.STICKMAN);
  assert.throws(() => resolveVideoStyle({ videoStyle: 'saas', channel: { videoStyle: 'documentary' } }), /Conflicting/);
  assert.throws(() => resolveVideoStyle({ videoStyle: 'hologram' }), /Unsupported video style/);
});

test('saas orientation: long default, shorts aliases, conflicts fail closed', () => {
  assert.deepEqual(resolveSaasOrientation({ videoStyle: 'saas' }), {
    orientation: 'long', aspect: '16:9', width: 1920, height: 1080, mode: 'long', explicit: false,
  });
  assert.equal(resolveSaasOrientation({ videoStyle: 'saas', orientation: 'shorts' }).height, 1920);
  assert.equal(resolveSaasOrientation({ videoStyle: 'saas', saasOptions: { aspect: '9:16' } }).orientation, 'shorts');
  assert.equal(resolveSaasOrientation({ videoStyle: 'saas', channel: { videoOptions: { orientation: '16:9' } } }).orientation, 'long');
  assert.throws(
    () => resolveSaasOrientation({ videoStyle: 'saas', orientation: 'shorts', saasOptions: { aspect: '16:9' } }),
    /Conflicting video modes/
  );
  assert.throws(() => resolveSaasOrientation({ videoStyle: 'saas', orientation: 'square' }), /Unsupported video mode/);
  // resolveSaasOrientation stays SaaS-only; other styles use resolveVideoMode.
  assert.equal(resolveSaasOrientation({ videoStyle: 'documentary', orientation: 'shorts' }), null);
});

test('presenter is SaaS-only under every field spelling', () => {
  assert.equal(isPresenterEnabled({ videoStyle: 'saas' }), true);
  assert.equal(assertPresenterAllowed({ videoStyle: 'saas' }), true);
  assert.throws(() => assertPresenterAllowed({ videoStyle: 'saas', presenter: false }), /always use the presenter/);
  for (const job of [
    { productionEngine: 'documentary', presenter: true },
    { productionEngine: 'documentary', videoOptions: { usePresenter: 'yes' } },
    { productionEngine: '2d_stickman', channel: { saasOptions: { presenterEnabled: true } } },
    { productionEngine: '2d_stickman', styleProfile: { presenterMode: 'presenter' } },
  ]) {
    assert.equal(isPresenterEnabled(job), true);
    assert.throws(() => assertPresenterAllowed(job), /Presenter is Vidnets SaaS only/);
  }
  assert.equal(assertPresenterAllowed({ productionEngine: 'documentary' }), false);
  assert.equal(assertPresenterAllowed({ productionEngine: '2d_stickman', presenter: false }), false);
});

test('router refuses presenter on documentary/stickman before rendering', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saas-router-'));
  await assert.rejects(
    videoRouter.render({ jobId: 't1', productionEngine: 'documentary', presenter: true }, 'script', workDir),
    /Presenter is Vidnets SaaS only/
  );
  await assert.rejects(
    videoRouter.render({ jobId: 't2', productionEngine: '2d_stickman', presenterEnabled: true }, 'script', workDir),
    /Presenter is Vidnets SaaS only/
  );
});

test('SaaS uses the saved neural voice and migrates clip-only jobs', () => {
  assert.equal(defaultVoiceForStyle({videoStyle:'saas'}), 'en-US-ChristopherNeural');
  assert.equal(defaultVoiceForStyle({videoStyle:'saas',voice:'presenter-clips',channel:{videoOptions:{voice:'en-GB-RyanNeural'}}}), 'en-GB-RyanNeural');
  assert.throws(() => defaultVoiceForStyle({videoStyle:'saas',voice:'unavailable'}), /neural channel voice/);
});

test('SaaS prompt follows runtime and requires grounded narration', () => {
  const messages = buildScriptMessages({jobId:'t3',videoStyle:'saas',title:'Queue explainer',targetDurationMinutes:10});
  const text = messages.map(message => message.content).join('\n');
  assert.match(text, /1500 words/);
  assert.match(text, /Never invent metrics/);
  assert.match(text, /neural narration/);
  assert.doesNotMatch(text, /85-140|presenter clips/);
  assert.throws(
    () => buildScriptMessages({ jobId: 't4', productionEngine: 'documentary', presenter: true, title: 'x' }),
    /Presenter is Vidnets SaaS only/
  );
});

test('skills hierarchy holds the three engines', () => {
  const root = path.join(__dirname, '..', 'skills');
  for (const file of [
    'README.md',
    'documentary/SKILL.md',
    'stickman/SKILL.md',
    'vidnets-saas/SKILL.md',
    'vidnets-saas/INTEGRATION.md',
    'vidnets-saas/skill.yaml',
    'vidnets-saas/presenter/vidnets-presenter.png',
    'vidnets-saas/vidnets-explainer/src/Root.tsx',
    'vidnets-saas/vidnets-explainer-portrait/src/Root.tsx',
    'vidnets-saas/vidnets-saas-ui-kit/src/index.ts',
  ]) {
    assert.ok(fs.existsSync(path.join(root, file)), file);
  }
});
