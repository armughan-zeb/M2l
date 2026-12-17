'use strict';

const fs = require('fs');
const path = require('path');
function saasSkillRoot(env = process.env) {
  const explicit = String(env.MUSE_SAAS_SKILL_ROOT || '').trim();
  if (explicit) return explicit;
  return path.join(__dirname, '..', 'skills', 'vidnets-saas');
}

function presenterRuntimeStatus(env = process.env) {
  const root = saasSkillRoot(env);
  const required = [
    path.join(root, 'SKILL.md'),
    path.join(root, 'JobPresenter.tsx'),
    path.join(root, 'skill.yaml'),
    path.join(root, 'INTEGRATION.md'),
    path.join(root, 'Host.tsx'),
    path.join(root, 'Panels.tsx'),
    path.join(root, 'scripts', 'narrate.py'),
    path.join(root, 'brand', 'vidnets-logo.png'),
    path.join(root, 'vidnets-explainer', 'package.json'),
    path.join(root, 'vidnets-explainer', 'src', 'Root.tsx'),
    path.join(root, 'vidnets-explainer-portrait', 'package.json'),
    path.join(root, 'vidnets-explainer-portrait', 'src', 'Root.tsx'),
    ...['fonts/PlusJakartaSans-Bold.ttf','fonts/JetBrainsMono-Bold.ttf','audio/modern_cinematic.mp3',
      'audio/data_tick.wav','audio/whoosh_soft.wav','audio/reveal_chime.wav'].map(file =>
        path.join(root, 'vidnets-saas-ui-kit', 'assets', file)),
  ];
  const missing = required.filter((file) => !fs.existsSync(file));
  return { available: missing.length === 0, root, missing };
}

module.exports = { saasSkillRoot, presenterRuntimeStatus };
