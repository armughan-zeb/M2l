'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  resolveVideoStyle,
  resolveOrientation,
  isPresenterEnabled,
  isSaasPresenterJob,
  isDocumentaryJob,
  isStickmanJob,
  defaultVoiceForStyle,
  ENGINES,
  STYLES,
} = require('../lib/videoStyle');

test('resolveVideoStyle accepts saas-presenter aliases and keeps documentary the default', () => {
  for (const alias of ['saas-presenter', 'saas_presenter', 'saas', 'vidnets-saas', 'vidnets_saas', 'presenter']) {
    assert.deepEqual(
      resolveVideoStyle({ productionEngine: alias }),
      { engine: ENGINES.SAAS_PRESENTER, style: STYLES.SAAS_PRESENTER, label: 'SaaS Presenter (Vidnets)', explicit: true }
    );
  }
  assert.equal(isSaasPresenterJob({ videoStyle: 'vidnets-saas' }), true);
  assert.equal(isSaasPresenterJob({ productionEngine: 'documentary' }), false);
  // Unchanged behaviour: no style signals still default to documentary.
  assert.deepEqual(
    resolveVideoStyle({ title: 'Legacy payload without style fields' }),
    { engine: ENGINES.DOCUMENTARY, style: STYLES.DOCUMENTARY, label: 'Documentary (Remotion)', explicit: false }
  );
  assert.equal(isDocumentaryJob({ title: 'x' }), true);
  assert.equal(isStickmanJob({ productionEngine: 'stickman' }), true);
  // Unknown styles still fail closed, and the message names all three.
  assert.throws(
    () => resolveVideoStyle({ productionEngine: 'doodle' }),
    /documentary.*2d_stickman.*saas-presenter/
  );
  // Conflicting styles still fail closed.
  assert.throws(
    () => resolveVideoStyle({ productionEngine: 'documentary', videoStyle: 'stickman' }),
    /Conflicting video styles/
  );
});

test('resolveOrientation (saas-presenter) maps long/shorts from orientation and aspect, defaulting to long', () => {
  assert.deepEqual(resolveOrientation({}), {
    orientation: 'long', aspect: '16:9', isVertical: false, width: 1920, height: 1080, explicit: false,
  });
  for (const value of ['shorts', 'short', 'portrait', 'vertical', 'reel', '9:16']) {
    assert.equal(resolveOrientation({ orientation: value }).orientation, 'shorts');
  }
  assert.deepEqual(resolveOrientation({ videoOptions: { aspect: '9:16' } }), {
    orientation: 'shorts', aspect: '9:16', isVertical: true, width: 1080, height: 1920, explicit: true,
  });
  assert.equal(resolveOrientation({ saasOptions: { orientation: 'shorts' } }).orientation, 'shorts');
  // Documentary / stickman options do not feed saas orientation —
  // those engines keep their pre-existing aspect handling, unchanged.
  assert.equal(resolveOrientation({ documentaryOptions: { aspect: '9:16' } }).orientation, 'long');
  assert.equal(resolveOrientation({ stickmanOptions: { orientation: 'shorts' } }).orientation, 'long');
  assert.equal(resolveOrientation({ channel: { videoOptions: { aspect: '9:16' } } }).orientation, 'shorts');
  assert.throws(
    () => resolveOrientation({ orientation: 'square' }),
    /Unsupported orientation/
  );
  assert.throws(
    () => resolveOrientation({ orientation: 'shorts', videoOptions: { aspect: '16:9' } }),
    /Conflicting orientations/
  );
});

test('presenter is SaaS-only: documentary/stickman reject a presenter flag, saas-presenter implies it', () => {
  assert.equal(isPresenterEnabled({ title: 'plain documentary job' }), false);
  assert.equal(isPresenterEnabled({ productionEngine: 'documentary' }), false);
  assert.equal(isPresenterEnabled({ productionEngine: 'stickman' }), false);
  assert.equal(isPresenterEnabled({ presenter: false }), false);
  assert.equal(isPresenterEnabled({ productionEngine: 'saas-presenter' }), true);
  assert.equal(isPresenterEnabled({ videoStyle: 'vidnets-saas' }), true);
  // SaaS-presenter works in both orientations.
  assert.equal(resolveOrientation({ productionEngine: 'saas-presenter', orientation: 'long' }).width, 1920);
  assert.equal(resolveOrientation({ productionEngine: 'saas-presenter', orientation: 'shorts' }).height, 1920);
  // Fail closed: no presenter opt-in in documentary or stickman, in
  // any field spelling.
  for (const job of [
    { presenter: true },
    { presenterEnabled: true },
    { productionEngine: 'documentary', presenter: true },
    { productionEngine: 'stickman', presenter: true },
    { videoOptions: { presenter: true } },
    { videoOptions: { presenter: 'true' } },
    { documentaryOptions: { presenter: true } },
    { stickmanOptions: { presenter: true } },
    { channel: { videoOptions: { presenter: true } } },
  ]) {
    assert.throws(() => isPresenterEnabled(job), /only available in the saas-presenter/, JSON.stringify(job));
  }
});

test('defaultVoiceForStyle never returns a TTS voice for saas-presenter', () => {
  assert.equal(defaultVoiceForStyle({ productionEngine: 'saas-presenter' }), 'vidnets-presenter-clip');
  assert.equal(defaultVoiceForStyle({ productionEngine: 'documentary' }), 'en-US-ChristopherNeural');
  assert.equal(defaultVoiceForStyle({ productionEngine: 'stickman' }), 'avocado_v2:MAI_03');
});
