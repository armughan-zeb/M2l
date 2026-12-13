'use strict';

/**
 * Single source of truth for video style / production engine routing in Muse.
 *
 * Styles are strictly isolated:
 *   - documentary (engine: 'documentary') -> One-Minute Documentary (Remotion + yt-dlp + TTS)
 *   - 2d_stickman (engine: 'stickman')    -> 2D Stickman Cartoon Studio (Canvas + Chrome CDP)
 *   - saas-presenter (engine: 'saas-presenter') -> Vidnets SaaS presenter (Remotion + generated
 *     speaking presenter clips + motion graphics, vidnets-saas/)
 *
 * Orientation is separate from style and applies to every engine:
 *   - long   (aspect '16:9',  1920x1080)
 *   - shorts (aspect '9:16',  1080x1920)
 *
 * The Vidnets presenter is available in every engine, not only in
 * saas-presenter: set presenter: true (or videoOptions.presenter) on a
 * documentary or stickman job and the presenter hook / mid / CTA segments
 * (with the presenter-clip voiceover) are added to that engine's render.
 * In Shorts the presenter clips must be AI-generated vertical 9:16
 * full-bleed framing — never a landscape presenter in a vertical frame.
 *
 * Fail closed on conflicting, removed (doodle), or unknown explicit styles so one
 * engine's payload can never silently render under another engine.
 */

const ENGINES = Object.freeze({
  DOCUMENTARY: 'documentary',
  STICKMAN: 'stickman',
  SAAS_PRESENTER: 'saas-presenter',
});

const STYLES = Object.freeze({
  DOCUMENTARY: 'documentary',
  STICKMAN: '2d_stickman',
  SAAS_PRESENTER: 'saas-presenter',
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
  [ENGINES.SAAS_PRESENTER]: Object.freeze({
    engine: ENGINES.SAAS_PRESENTER,
    style: STYLES.SAAS_PRESENTER,
    label: 'SaaS Presenter (Vidnets)',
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
  ['saas-presenter', ENGINES.SAAS_PRESENTER],
  ['saas_presenter', ENGINES.SAAS_PRESENTER],
  ['saas presenter', ENGINES.SAAS_PRESENTER],
  ['saas', ENGINES.SAAS_PRESENTER],
  ['vidnets-saas', ENGINES.SAAS_PRESENTER],
  ['vidnets_saas', ENGINES.SAAS_PRESENTER],
  ['vidnets saas', ENGINES.SAAS_PRESENTER],
  ['vidnets-presenter', ENGINES.SAAS_PRESENTER],
  ['vidnets_presenter', ENGINES.SAAS_PRESENTER],
  ['presenter', ENGINES.SAAS_PRESENTER],
]);

function normalizeStyleValue(raw) {
  const value = String(raw || '').trim().toLowerCase();
  if (!value) return '';
  return ALIAS_TO_ENGINE.get(value) || null;
}

function collectStyleSignals(job) {
  if (!job || typeof job !== 'object') return [];
  const candidates = [
    ['job.productionEngine', job.productionEngine],
    ['job.videoStyle', job.videoStyle],
    ['job.styleProfile.engine', job.styleProfile && job.styleProfile.engine],
    ['job.styleProfile.style', job.styleProfile && job.styleProfile.style],
    ['job.channel.productionEngine', job.channel && job.channel.productionEngine],
    ['job.channel.videoStyle', job.channel && job.channel.videoStyle],
    ['job.videoOptions.productionEngine', job.videoOptions && job.videoOptions.productionEngine],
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
        `Unsupported video style/engine "${raw}" at ${field}; Muse worker supports documentary (one_minute_documentary), 2d_stickman (stickman) and saas-presenter (vidnets-saas).`
      );
    }
    resolved.push({ field, raw: String(raw), engine: normalized });
  }

  const distinctEngines = [...new Set(resolved.map((item) => item.engine))];
  if (distinctEngines.length > 1) {
    const summary = resolved.map((item) => `${item.field}=${item.raw}`).join(', ');
    throw new Error(`Conflicting video styles in Muse job payload (${summary}); refusing to mix engines.`);
  }

  return { ...STYLE_META[distinctEngines[0]], explicit: true };
}

function isStickmanJob(job = {}) {
  return resolveVideoStyle(job).engine === ENGINES.STICKMAN;
}

function isDocumentaryJob(job = {}) {
  return resolveVideoStyle(job).engine === ENGINES.DOCUMENTARY;
}

function isSaasPresenterJob(job = {}) {
  return resolveVideoStyle(job).engine === ENGINES.SAAS_PRESENTER;
}

const ORIENTATION_ALIASES = new Map([
  ['long', 'long'],
  ['landscape', 'long'],
  ['wide', 'long'],
  ['horizontal', 'long'],
  ['16:9', 'long'],
  ['16x9', 'long'],
  ['shorts', 'shorts'],
  ['short', 'shorts'],
  ['portrait', 'shorts'],
  ['vertical', 'shorts'],
  ['reel', 'shorts'],
  ['9:16', 'shorts'],
  ['9x16', 'shorts'],
]);

function collectOrientationSignals(job) {
  if (!job || typeof job !== 'object') return [];
  const candidates = [
    ['job.orientation', job.orientation],
    ['job.videoOptions.orientation', job.videoOptions && job.videoOptions.orientation],
    ['job.videoOptions.aspect', job.videoOptions && job.videoOptions.aspect],
    ['job.saasOptions.orientation', job.saasOptions && job.saasOptions.orientation],
    ['job.saasOptions.aspect', job.saasOptions && job.saasOptions.aspect],
    ['job.documentaryOptions.orientation', job.documentaryOptions && job.documentaryOptions.orientation],
    ['job.documentaryOptions.aspect', job.documentaryOptions && job.documentaryOptions.aspect],
    ['job.stickmanOptions.orientation', job.stickmanOptions && job.stickmanOptions.orientation],
    ['job.stickmanOptions.aspect', job.stickmanOptions && job.stickmanOptions.aspect],
    ['job.channel.videoOptions.orientation', job.channel && job.channel.videoOptions && job.channel.videoOptions.orientation],
    ['job.channel.videoOptions.aspect', job.channel && job.channel.videoOptions && job.channel.videoOptions.aspect],
  ];
  return candidates.filter(([, value]) => String(value || '').trim() !== '');
}

/**
 * Orientation is independent of style: every engine renders both
 * long (1920x1080) and shorts (1080x1920). `aspect` ('16:9' / '9:16')
 * is the historical field; `orientation` ('long' / 'shorts') is the
 * newer one — both are accepted, and conflicting explicit values fail
 * closed instead of silently picking one.
 */
function resolveOrientation(job = {}) {
  const signals = collectOrientationSignals(job);
  const resolved = [];
  for (const [field, raw] of signals) {
    const value = String(raw || '').trim().toLowerCase();
    const orientation = ORIENTATION_ALIASES.get(value);
    if (!orientation) {
      throw new Error(
        `Unsupported orientation "${raw}" at ${field}; use long (16:9) or shorts (9:16).`
      );
    }
    resolved.push({ field, raw: String(raw), orientation });
  }
  const distinct = [...new Set(resolved.map((item) => item.orientation))];
  if (distinct.length > 1) {
    const summary = resolved.map((item) => `${item.field}=${item.raw}`).join(', ');
    throw new Error(`Conflicting orientations in Muse job payload (${summary}); refusing to mix orientations.`);
  }
  const orientation = distinct[0] || 'long';
  const isVertical = orientation === 'shorts';
  return {
    orientation,
    aspect: isVertical ? '9:16' : '16:9',
    isVertical,
    width: isVertical ? 1080 : 1920,
    height: isVertical ? 1920 : 1080,
    explicit: signals.length > 0,
  };
}

/**
 * Whether the Vidnets presenter appears in this job. True when the job
 * explicitly asks for the presenter, and always true for the
 * saas-presenter engine (the presenter is the point of that style).
 * Default false: existing documentary / stickman jobs behave exactly
 * as before unless they opt in.
 *
 * When enabled, the job's presenter clips are agent-generated per the
 * Vidnets SaaS skill (media.generate_video from
 * vidnets-saas/presenter/vidnets-presenter.png) and placed in the work
 * dir under presenter-clips/ (hook / mid / cta) with
 * presenter-timings.json. In Shorts those clips must be AI-generated
 * vertical 9:16 full-bleed framing — never a landscape presenter in a
 * vertical frame.
 */
function isPresenterEnabled(job = {}) {
  if (!job || typeof job !== 'object') return false;
  if (resolveVideoStyle(job).engine === ENGINES.SAAS_PRESENTER) return true;
  const candidates = [
    job.presenter,
    job.presenterEnabled,
    job.videoOptions && job.videoOptions.presenter,
    job.videoOptions && job.videoOptions.presenterEnabled,
    job.saasOptions && job.saasOptions.presenter,
    job.documentaryOptions && job.documentaryOptions.presenter,
    job.stickmanOptions && job.stickmanOptions.presenter,
    job.channel && job.channel.videoOptions && job.channel.videoOptions.presenter,
  ];
  return candidates.some((value) => value === true || String(value || '').trim().toLowerCase() === 'true');
}

function defaultVoiceForStyle(job = {}) {
  const style = resolveVideoStyle(job);
  if (style.engine === ENGINES.SAAS_PRESENTER) {
    // The saas-presenter voice is the presenter-clip voice itself —
    // never a TTS voice. Callers that synthesize TTS must not use this
    // value; see lib/presenter.js buildPresenterVoiceover.
    return 'vidnets-presenter-clip';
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
  ENGINES,
  STYLES,
  STYLE_META,
  normalizeStyleValue,
  resolveVideoStyle,
  resolveOrientation,
  isPresenterEnabled,
  isStickmanJob,
  isDocumentaryJob,
  isSaasPresenterJob,
  defaultVoiceForStyle,
};
