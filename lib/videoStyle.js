'use strict';

/**
 * Single source of truth for video style / production engine routing in Muse.
 *
 * Styles are strictly isolated:
 *   - documentary (engine: 'documentary') -> One-Minute Documentary (Remotion + yt-dlp + TTS)
 *   - 2d_stickman (engine: 'stickman')    -> 2D Stickman Cartoon Studio (Canvas + Chrome CDP)
 *   - saas-presenter                      -> Vidnets SaaS presenter (Remotion + neural speech)
 *
 * Fail closed on conflicting, removed (doodle), or unknown explicit styles so one
 * engine's payload can never silently render under another engine.
 */

const STANDARD_FPS = 24;

const ENGINES = Object.freeze({
  DOCUMENTARY: 'documentary',
  STICKMAN: 'stickman',
  ADAPTIVE: 'adaptive-explainer',
  SAAS_PRESENTER: 'saas-presenter',
  EXPLAINER: 'explainer-video',
});

const STYLES = Object.freeze({
  DOCUMENTARY: 'documentary',
  STICKMAN: '2d_stickman',
  ADAPTIVE: 'adaptive-explainer',
  SAAS_PRESENTER: 'saas-presenter',
  EXPLAINER: 'explainer-video',
});

const STYLE_META = Object.freeze({
  [ENGINES.DOCUMENTARY]: Object.freeze({
    engine: ENGINES.DOCUMENTARY,
    style: STYLES.DOCUMENTARY,
    label: 'Documentary (Remotion)',
  }),
  [ENGINES.STICKMAN]: Object.freeze({
    engine: ENGINES.STICKMAN,
    style: STYLES.STICKMAN,
    label: '2D Stickman',
  }),
  [ENGINES.ADAPTIVE]: Object.freeze({
    engine: ENGINES.ADAPTIVE, style: STYLES.ADAPTIVE, label: 'Adaptive Explainer',
  }),
  [ENGINES.SAAS_PRESENTER]: Object.freeze({
    engine: ENGINES.SAAS_PRESENTER,
    style: STYLES.SAAS_PRESENTER,
    label: 'Vidnets SaaS Presenter',
  }),
  [ENGINES.EXPLAINER]: Object.freeze({
    engine: ENGINES.EXPLAINER, style: STYLES.EXPLAINER, label: 'Explainer Video (132 styles)',
  }),
});

const ALIAS_TO_ENGINE = new Map([
  ['documentary', ENGINES.DOCUMENTARY],
  ['one_minute_documentary', ENGINES.DOCUMENTARY],
  ['one-minute-documentary', ENGINES.DOCUMENTARY],
  ['remotion-documentary', ENGINES.DOCUMENTARY],
  ['remotion_documentary', ENGINES.DOCUMENTARY],
  ['vidzeo', ENGINES.DOCUMENTARY],
  ['vidnets', ENGINES.DOCUMENTARY],
  ['vidnets_documentary', ENGINES.DOCUMENTARY],
  ['vidnets-documentary', ENGINES.DOCUMENTARY],
  ['stickman', ENGINES.STICKMAN],
  ['2d-stickman', ENGINES.STICKMAN],
  ['2d_stickman', ENGINES.STICKMAN],
  ['2d stickman', ENGINES.STICKMAN],
  ['stickman-cartoon-studio', ENGINES.STICKMAN],
  ['stickman_cartoon', ENGINES.STICKMAN],
  ['adaptive-explainer', ENGINES.ADAPTIVE],
  ['adaptive_explainer', ENGINES.ADAPTIVE],
  ['adaptive explainer', ENGINES.ADAPTIVE],
  ['saas-presenter', ENGINES.SAAS_PRESENTER],
  ['saas_presenter', ENGINES.SAAS_PRESENTER],
  ['saas', ENGINES.SAAS_PRESENTER],
  ['vidnets-saas', ENGINES.SAAS_PRESENTER],
  ['vidnets_saas', ENGINES.SAAS_PRESENTER],
  ['presenter', ENGINES.SAAS_PRESENTER],
  ['explainer-video', ENGINES.EXPLAINER],
  ['explainer_video', ENGINES.EXPLAINER],
  ['explainer_studio', ENGINES.EXPLAINER],
  ['explainer-studio', ENGINES.EXPLAINER],
  ['explainer', ENGINES.EXPLAINER],
]);

// Explainer sub-styles: the 132 catalog ids under explainer-video/styles/.
// CMS naming: videoStyle='explainer-video' + explainerOptions.styleId='<id>',
// or a single prefixed value 'explainer:<id>' / 'explainer/<id>'.
// Unknown sub-style fails closed; no sub-style = agent picks at authoring time.
const fs = require('fs');
const path = require('path');
let explainerStyleCache = null;
function explainerStyleIds() {
  if (explainerStyleCache) return explainerStyleCache;
  try {
    const dir = path.join(__dirname, '..', 'explainer-video', 'styles');
    explainerStyleCache = new Set(fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory()).map((e) => e.name));
  } catch { explainerStyleCache = new Set(); }
  return explainerStyleCache;
}
function resolveExplainerStyleId(job = {}, styleValue = '') {
  const prefixed = String(styleValue || '').trim().toLowerCase().match(/^explainer[:\/]([a-z0-9][a-z0-9-]*)$/);
  const raw = prefixed ? prefixed[1]
    : String(job.explainerOptions?.styleId || job.explainerStyleId || job.explainerStyle
      || job.videoOptions?.explainerStyleId || job.channel?.explainerOptions?.styleId || '').trim().toLowerCase();
  if (!raw) return null;
  if (!explainerStyleIds().has(raw)) {
    throw new Error(`Unsupported explainer style "${raw}"; use one of the 132 catalog ids under explainer-video/styles/.`);
  }
  return raw;
}

function normalizeStyleValue(raw) {
  const value = String(raw || '').trim().toLowerCase();
  if (!value) return '';
  if (/^explainer[:\/]([a-z0-9][a-z0-9-]*)$/.test(value)) return ENGINES.EXPLAINER;
  return ALIAS_TO_ENGINE.get(value) || null;
}

function collectStyleSignals(job) {
  if (!job || typeof job !== 'object') return [];
  const candidates = [
    ['job.productionEngine', job.productionEngine],
    ['job.videoStyle', job.videoStyle],
    ['job.adaptiveOptions.engine', job.adaptiveOptions?.engine],
    ['job.adaptiveOptions.style', job.adaptiveOptions?.style],
    ['job.styleProfile.productionEngine', job.styleProfile && job.styleProfile.productionEngine],
    ['job.styleProfile.engine', job.styleProfile && job.styleProfile.engine],
    ['job.styleProfile.videoStyle', job.styleProfile && job.styleProfile.videoStyle],
    ['job.styleProfile.style', job.styleProfile && job.styleProfile.style],
    ['job.channel.productionEngine', job.channel && job.channel.productionEngine],
    ['job.channel.videoStyle', job.channel && job.channel.videoStyle],
    ['job.channel.styleProfile.productionEngine', job.channel?.styleProfile?.productionEngine],
    ['job.channel.styleProfile.engine', job.channel?.styleProfile?.engine],
    ['job.channel.styleProfile.videoStyle', job.channel?.styleProfile?.videoStyle],
    ['job.channel.styleProfile.style', job.channel?.styleProfile?.style],
    ['job.channel.videoOptions.productionEngine', job.channel?.videoOptions?.productionEngine],
    ['job.channel.videoOptions.videoStyle', job.channel?.videoOptions?.videoStyle],
    ['job.channel.videoOptions.style', job.channel?.videoOptions?.style],
    ['job.videoOptions.productionEngine', job.videoOptions && job.videoOptions.productionEngine],
    ['job.videoOptions.videoStyle', job.videoOptions && job.videoOptions.videoStyle],
    ['job.videoOptions.style', job.videoOptions && job.videoOptions.style],
  ];
  return candidates.filter(([, value]) => String(value || '').trim() !== '');
}

function resolveVideoStyle(job = {}) {
  const signals = collectStyleSignals(job);
  if (!signals.length) {
    return { ...STYLE_META[ENGINES.DOCUMENTARY], explicit: false };
  }

  const resolved = [];
  for (const [field, raw] of signals) {
    const normalized = normalizeStyleValue(raw);
    if (!normalized) {
      throw new Error(
        `Unsupported video style/engine "${raw}" at ${field}; Muse worker supports documentary (one_minute_documentary), 2d_stickman (stickman), saas-presenter (Vidnets SaaS), adaptive-explainer, and explainer-video (explainer:<style-id>).`
      );
    }
    resolved.push({ field, raw: String(raw), engine: normalized });
  }

  const distinctEngines = [...new Set(resolved.map((item) => item.engine))];
  if (distinctEngines.length > 1) {
    const summary = resolved.map((item) => `${item.field}=${item.raw}`).join(', ');
    throw new Error(`Conflicting video styles in Muse job payload (${summary}); refusing to mix engines.`);
  }

  const meta = { ...STYLE_META[distinctEngines[0]], explicit: true };
  if (meta.engine === ENGINES.EXPLAINER) {
    const prefixedSignal = signals.find(([, raw]) => /^explainer[:\/]/i.test(String(raw).trim()));
    meta.explainerStyleId = resolveExplainerStyleId(job, prefixedSignal ? prefixedSignal[1] : '');
  }
  return meta;
}


const ORIENTATIONS = Object.freeze({
  LONG: Object.freeze({ orientation: 'long', aspect: '16:9', width: 1920, height: 1080 }),
  SHORTS: Object.freeze({ orientation: 'shorts', aspect: '9:16', width: 1080, height: 1920 }),
});

const ORIENTATION_ALIASES = new Map([
  ['long', ORIENTATIONS.LONG],
  ['landscape', ORIENTATIONS.LONG],
  ['horizontal', ORIENTATIONS.LONG],
  ['16:9', ORIENTATIONS.LONG],
  ['16/9', ORIENTATIONS.LONG],
  ['wide', ORIENTATIONS.LONG],
  ['shorts', ORIENTATIONS.SHORTS],
  ['reel', ORIENTATIONS.SHORTS],
  ['reels', ORIENTATIONS.SHORTS],
  ['short', ORIENTATIONS.SHORTS],
  ['portrait', ORIENTATIONS.SHORTS],
  ['vertical', ORIENTATIONS.SHORTS],
  ['9:16', ORIENTATIONS.SHORTS],
  ['9/16', ORIENTATIONS.SHORTS],
]);

const MODE_FIELD_KEYS = ['videoMode', 'orientation', 'mode', 'format', 'aspectRatio', 'aspect_ratio', 'aspect'];
const MODE_CONTAINERS = [
  ['job', (job) => job],
  ['job.styleProfile', (job) => job.styleProfile],
  ['job.videoOptions', (job) => job.videoOptions],
  ['job.documentaryOptions', (job) => job.documentaryOptions],
  ['job.stickmanOptions', (job) => job.stickmanOptions],
  ['job.adaptiveOptions', job => job.adaptiveOptions],
  ['job.channel.adaptiveOptions', job => job.channel?.adaptiveOptions],
  ['job.saasOptions', (job) => job.saasOptions],
  ['job.explainerOptions', (job) => job.explainerOptions],
  ['job.channel.explainerOptions', (job) => job.channel?.explainerOptions],
  ['job.channel', (job) => job.channel],
  ['job.channel.styleProfile', (job) => job.channel?.styleProfile],
  ['job.channel.videoOptions', (job) => job.channel?.videoOptions],
  ['job.channel.documentaryOptions', (job) => job.channel?.documentaryOptions],
  ['job.channel.stickmanOptions', (job) => job.channel?.stickmanOptions],
  ['job.channel.saasOptions', (job) => job.channel?.saasOptions],
];

function collectOrientationSignals(job) {
  if (!job || typeof job !== 'object') return [];
  const signals = [];
  for (const [prefix, pick] of MODE_CONTAINERS) {
    const container = pick(job);
    if (!container || typeof container !== 'object') continue;
    for (const key of MODE_FIELD_KEYS) {
      if (String(container[key] ?? '').trim() !== '') {
        signals.push([`${prefix}.${key}`, container[key]]);
      }
    }
    const hasWidth = container.width !== undefined && container.width !== null && container.width !== '';
    const hasHeight = container.height !== undefined && container.height !== null && container.height !== '';
    if (hasWidth || hasHeight) {
      signals.push([`${prefix}.width/height`, { width: container.width, height: container.height }]);
    }
  }
  return signals;
}

function orientationFromDimensions(field, raw) {
  const width = Number(raw && raw.width);
  const height = Number(raw && raw.height);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`Unsupported video mode dimensions at ${field}: width and height must both be positive integers (1920x1080 long or 1080x1920 shorts).`);
  }
  if (width === ORIENTATIONS.LONG.width && height === ORIENTATIONS.LONG.height) return ORIENTATIONS.LONG;
  if (width === ORIENTATIONS.SHORTS.width && height === ORIENTATIONS.SHORTS.height) return ORIENTATIONS.SHORTS;
  throw new Error(`Unsupported video mode dimensions ${width}x${height} at ${field}; CMS modes are long 1920x1080 or shorts 1080x1920 only.`);
}

/**
 * Unified CMS mode for EVERY style (Dec 14): longs are landscape
 * 1920x1080, shorts are portrait 1080x1920. CMS decides via
 * orientation/mode/format/aspect (long/landscape/16:9 or
 * shorts/portrait/9:16 spellings) or explicit width+height, at job,
 * videoOptions, per-style options, or channel level. No signal keeps
 * the historical default: long/landscape. Conflicting or unknown
 * values fail closed so a shorts job can never silently render wide
 * (or the reverse) under any engine.
 */
function resolveVideoMode(job = {}, style = resolveVideoStyle(job)) {
  const signals = collectOrientationSignals(job);
  if (!signals.length) return { ...ORIENTATIONS.LONG, mode: 'long', explicit: false };
  const resolved = [];
  for (const [field, raw] of signals) {
    const normalized = raw && typeof raw === 'object'
      ? orientationFromDimensions(field, raw)
      : ORIENTATION_ALIASES.get(String(raw).trim().toLowerCase());
    if (!normalized) {
      throw new Error(`Unsupported video mode "${raw}" at ${field} for ${style.style}; use long/landscape/16:9 or shorts/portrait/9:16.`);
    }
    resolved.push({
      field,
      raw: raw && typeof raw === 'object' ? `${raw.width}x${raw.height}` : String(raw),
      orientation: normalized.orientation,
    });
  }
  const distinct = [...new Set(resolved.map((item) => item.orientation))];
  if (distinct.length > 1) {
    const summary = resolved.map((item) => `${item.field}=${item.raw}`).join(', ');
    throw new Error(`Conflicting video modes in Muse job payload (${summary}); refusing to guess the canvas.`);
  }
  const meta = distinct[0] === 'shorts' ? ORIENTATIONS.SHORTS : ORIENTATIONS.LONG;
  return { ...meta, mode: meta.orientation, explicit: true };
}

/** Back-compat alias: SaaS orientation is the unified CMS mode. */
function resolveSaasOrientation(job = {}, style = resolveVideoStyle(job)) {
  if (style.engine !== ENGINES.SAAS_PRESENTER) return null;
  return resolveVideoMode(job, style);
}

function presenterFlagValue(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw !== 0;
  if (typeof raw === 'object') {
    if ('enabled' in raw) return presenterFlagValue(raw.enabled);
    return Object.keys(raw).length > 0;
  }
  const value = String(raw).trim().toLowerCase();
  if (['true', 'yes', 'on', 'enabled', 'enable', 'presenter', 'saas-presenter', 'saas', 'vidnets-saas'].includes(value)) return true;
  if (['false', 'no', 'off', 'disabled', 'disable', 'none', ''].includes(value)) return false;
  return true;
}

function collectPresenterSignals(job) {
  if (!job || typeof job !== 'object') return [];
  const containers = [
    ['job', job],
    ['job.styleProfile', job.styleProfile],
    ['job.videoOptions', job.videoOptions],
    ['job.saasOptions', job.saasOptions],
    ['job.channel', job.channel],
    ['job.channel.styleProfile', job.channel?.styleProfile],
    ['job.channel.videoOptions', job.channel?.videoOptions],
    ['job.channel.saasOptions', job.channel?.saasOptions],
  ];
  const keys = ['presenter', 'presenterEnabled', 'usePresenter', 'withPresenter', 'presenterMode'];
  const signals = [];
  for (const [prefix, container] of containers) {
    if (!container || typeof container !== 'object') continue;
    for (const key of keys) {
      if (!(key in container)) continue;
      const value = presenterFlagValue(container[key]);
      if (value !== null) signals.push({ field: `${prefix}.${key}`, value });
    }
  }
  return signals;
}

/**
 * The presenter is Vidnets SaaS only. SaaS jobs always use him;
 * documentary/stickman jobs may not opt in under any field spelling.
 */
function isPresenterEnabled(job = {}, style = resolveVideoStyle(job)) {
  if (style.engine === ENGINES.SAAS_PRESENTER) return true;
  return collectPresenterSignals(job).some((signal) => signal.value === true);
}

function assertPresenterAllowed(job = {}, style = resolveVideoStyle(job)) {
  const signals = collectPresenterSignals(job);
  if (style.engine !== ENGINES.SAAS_PRESENTER) {
    const enabled = signals.find((signal) => signal.value === true);
    if (enabled) {
      throw new Error(
        `Presenter is Vidnets SaaS only: ${enabled.field} requests the presenter on a ${style.style} job; refusing to mix engines.`
      );
    }
    return false;
  }
  const disabled = signals.find((signal) => signal.value === false);
  if (disabled) {
    throw new Error(
      `saas-presenter jobs always use the presenter: ${disabled.field} disables him; refusing to render without the presenter voice.`
    );
  }
  return true;
}

function isSaasPresenterJob(job = {}) {
  return resolveVideoStyle(job).engine === ENGINES.SAAS_PRESENTER;
}

function isStickmanJob(job = {}) {
  return resolveVideoStyle(job).engine === ENGINES.STICKMAN;
}

function isDocumentaryJob(job = {}) {
  return resolveVideoStyle(job).engine === ENGINES.DOCUMENTARY;
}

function isExplainerJob(job = {}) {
  return resolveVideoStyle(job).engine === ENGINES.EXPLAINER;
}

const ADAPTIVE_VOICE = 'avocado_v2:vd2_r8_rep1k_0424_v068_28k_g5k';
function defaultVoiceForStyle(job = {}) {
  if (resolveVideoStyle(job).engine === ENGINES.ADAPTIVE) {
    const voice = job.adaptiveOptions?.voice || job.voice || job.channel?.adaptiveOptions?.voice || ADAPTIVE_VOICE;
    if (!/^avocado_v2:[a-zA-Z0-9_-]+$/.test(voice)) throw new Error('Adaptive Explainer needs a Muse voice ID.');
    return voice;
  }
  const style = resolveVideoStyle(job);
  if (style.engine === ENGINES.SAAS_PRESENTER) {
    const selected = [job.voice, job.saasOptions?.voice, job.videoOptions?.voice,
      job.channel?.saasOptions?.voice, job.channel?.videoOptions?.voice,
      job.channel?.picgenVideoOptions?.voice].map(v => String(v || '').trim())
      .find(v => v && v !== 'presenter-clips') || 'en-US-ChristopherNeural';
    if (!/^[a-z]{2,3}-[A-Z]{2}-[\w-]+Neural$/.test(selected)) {
      throw new Error('Select a supported neural channel voice for the animated SaaS presenter.');
    }
    return selected;
  }
  if (style.engine === ENGINES.STICKMAN) {
    return (
      String(
        job.voice ||
        (job.stickmanOptions && job.stickmanOptions.voice) ||
        (job.picgenVideoOptions && job.picgenVideoOptions.voice) ||
        (job.channel && job.channel.picgenVideoOptions && job.channel.picgenVideoOptions.voice) ||
        (job.videoOptions && job.videoOptions.voice) ||
        (job.channel && job.channel.videoOptions && job.channel.videoOptions.voice) ||
        ''
      ).trim() || 'avocado_v2:MAI_03'
    );
  }
  return (
    String(
      job.voice ||
      (job.documentaryOptions && job.documentaryOptions.voice) ||
      (job.videoOptions && job.videoOptions.voice) ||
      (job.channel && job.channel.videoOptions && job.channel.videoOptions.voice) ||
      ''
    ).trim() || 'en-US-ChristopherNeural'
  );
}

module.exports = {
  ADAPTIVE_VOICE,
  STANDARD_FPS,
  ENGINES,
  STYLES,
  STYLE_META,
  ORIENTATIONS,
  normalizeStyleValue,
  resolveVideoStyle,
  resolveSaasOrientation,
  resolveVideoMode,
  collectPresenterSignals,
  isPresenterEnabled,
  assertPresenterAllowed,
  isSaasPresenterJob,
  isStickmanJob,
  isDocumentaryJob,
  isExplainerJob,
  explainerStyleIds,
  resolveExplainerStyleId,
  defaultVoiceForStyle,
};
