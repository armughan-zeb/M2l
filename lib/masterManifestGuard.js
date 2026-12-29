'use strict';

/**
 * Provenance sidecar guard for rendered Muse masters.
 *
 * Strictly separates One-Minute Documentary (`documentary-manifest.json`)
 * and 2D Stickman (`stickman-manifest.json`) masters so one engine's video
 * can never be delivered for another job or style.
 */

const fs = require('node:fs');
const path = require('node:path');

function readManifest(manifestPath) {
  try {
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return null;
  }
}

function findSidecar(videoPath, suffix, fallbackName) {
  const video = path.resolve(String(videoPath || ''));
  const dir = path.dirname(video);
  const stem = video.replace(/\.[^.]+$/, '');
  for (const candidate of [`${stem}.${suffix}`, path.join(dir, fallbackName)]) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* not there */ }
  }
  return '';
}

function findStickmanManifest(videoPath) {
  return findSidecar(videoPath, 'stickman-manifest.json', 'stickman-manifest.json');
}

function findDocumentaryManifest(videoPath) {
  return findSidecar(videoPath, 'documentary-manifest.json', 'documentary-manifest.json');
}

function stampStickmanManifest(videoPath, {
  jobId = '',
  profile = 'wide',
  format = 'wide',
  mode = '',
  orientation = '',
  aspect = '',
  width = 0,
  height = 0,
  voice = '',
  soundBed = '',
  durationSeconds = 0,
  lineCount = 0,
  cueCount = 0,
  inferRequests = [],
} = {}) {
  const video = path.resolve(String(videoPath || ''));
  const manifestPath = `${video.replace(/\.[^.]+$/, '')}.stickman-manifest.json`;
  const payload = {
    engine: 'stickman',
    style: '2d_stickman',
    job_id: String(jobId || ''),
    profile: String(profile || 'wide'),
    format: String(format || 'wide'),
    mode: String(mode || (format === 'vertical' ? 'shorts' : 'long')),
    orientation: String(orientation || mode || (format === 'vertical' ? 'shorts' : 'long')),
    aspect: String(aspect || (format === 'vertical' ? '9:16' : '16:9')),
    width: Number(width) || (format === 'vertical' ? 1080 : 1920),
    height: Number(height) || (format === 'vertical' ? 1920 : 1080),
    voice: String(voice || ''),
    sound_bed: String(soundBed || ''),
    duration_seconds: Number(durationSeconds) || 0,
    line_count: Number(lineCount) || 0,
    cue_count: Number(cueCount) || 0,
    infer_requests: Array.isArray(inferRequests) ? inferRequests : [],
    created_at: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify(payload, null, 2), 'utf8');
  return manifestPath;
}

function stampDocumentaryManifest(videoPath, {
  jobId = '',
  topicTag = '',
  headerText = '',
  voice = '',
  durationSeconds = 0,
  shotCount = 0,
  videoShotCount = 0,
  imageShotCount = 0,
  mediaSources = [],
  mediaReport = [],
  mediaMisses = [],
  soundbites = [],
  inferRequests = [],
  mode = '',
  orientation = '',
  aspect = '',
  width = 0,
  height = 0,
  director = null,
  genreId = '',
  themeId = '',
  fontId = '',
  styleGrammar = '',
  openerGrammar = '',
} = {}) {
  const video = path.resolve(String(videoPath || ''));
  const manifestPath = `${video.replace(/\.[^.]+$/, '')}.documentary-manifest.json`;
  const payload = {
    engine: 'documentary',
    style: 'documentary',
    skill: 'one_minute_documentary',
    job_id: String(jobId || ''),
    topic_tag: String(topicTag || ''),
    header_text: String(headerText || ''),
    mode: String(mode || orientation || 'long'),
    orientation: String(orientation || mode || 'long'),
    aspect: String(aspect || (mode === 'shorts' ? '9:16' : '16:9')),
    width: Number(width) || (mode === 'shorts' ? 1080 : 1920),
    height: Number(height) || (mode === 'shorts' ? 1920 : 1080),
    voice: String(voice || ''),
    duration_seconds: Number(durationSeconds) || 0,
    shot_count: Number(shotCount) || 0,
    video_shot_count: Number(videoShotCount) || 0,
    image_shot_count: Number(imageShotCount) || 0,
    media_sources: Array.isArray(mediaSources) ? mediaSources : [],
    // PDF media pipeline (Dec 1): per-shot provenance — one entry per
    // shot (asset or honest miss, reuse disclosed) — and the ladder
    // misses. A build that cannot list where each shot came from is
    // not finished.
    media_report: Array.isArray(mediaReport) ? mediaReport : [],
    media_misses: Array.isArray(mediaMisses) ? mediaMisses : [],
    // Landed soundbites: speaker, source, insertion point — the
    // provenance for audio that is not the narration.
    soundbites: Array.isArray(soundbites) ? soundbites : [],
    infer_requests: Array.isArray(inferRequests) ? inferRequests : [],
    // Director edit (Dec 27): blueprint heroes attempted/validated/
    // fallback with reasons + stage timings. Null when flag off.
    genre_id: String(genreId || ''),
    theme_id: String(themeId || ''),
    font_id: String(fontId || ''),
    style_grammar: String(styleGrammar || ''),
    opener_grammar: String(openerGrammar || ''),
    director: director && typeof director === 'object' ? director : null,
    created_at: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify(payload, null, 2), 'utf8');
  return manifestPath;
}

function failResult(manifestPath, reason) {
  return {
    ok: false,
    manifestPath,
    assetCount: 0,
    realCount: 0,
    graphicCount: 0,
    stockCount: 0,
    retrievedCount: 0,
    stockIndices: [],
    foreignJobs: [],
    reason,
  };
}

function validateStickmanManifest(videoPath, { jobId = '' } = {}) {
  const docConflict = findDocumentaryManifest(videoPath);
  if (docConflict) {
    return failResult(docConflict, `Documentary manifest (${docConflict}) found beside 2D Stickman video — refusing mixed-engine master`);
  }
  const manifestPath = findStickmanManifest(videoPath);
  if (!manifestPath) {
    return failResult('', '2D Stickman master is missing its stickman-manifest.json provenance sidecar');
  }
  const manifest = readManifest(manifestPath);
  if (!manifest || typeof manifest !== 'object') {
    return failResult(manifestPath, `2D Stickman manifest at ${manifestPath} is invalid JSON`);
  }
  if (String(manifest.engine || '').trim().toLowerCase() !== 'stickman' ||
      String(manifest.style || '').trim().toLowerCase() !== '2d_stickman') {
    return failResult(manifestPath, `2D Stickman manifest at ${manifestPath} has wrong engine/style (${manifest.engine}/${manifest.style})`);
  }
  const stampedJobId = String(manifest.job_id || '').trim();
  const expectedJobId = String(jobId || '').trim();
  if (stampedJobId && expectedJobId && stampedJobId !== expectedJobId) {
    return failResult(manifestPath, `2D Stickman manifest belongs to job ${stampedJobId}, not ${expectedJobId}`);
  }
  const lineCount = Number(manifest.line_count) || 0;
  const durationSeconds = Number(manifest.duration_seconds) || 0;
  if (lineCount <= 0 || durationSeconds <= 0) {
    return failResult(manifestPath, `2D Stickman manifest is incomplete (lines=${lineCount}, duration=${durationSeconds}s)`);
  }
  return {
    ok: true,
    manifestPath,
    assetCount: lineCount,
    realCount: lineCount,
    graphicCount: 0,
    stockCount: 0,
    retrievedCount: 0,
    stockIndices: [],
    foreignJobs: [],
    reason: '',
  };
}

function validateDocumentaryManifest(videoPath, { jobId = '', requireSidecar = false } = {}) {
  const stickmanConflict = findStickmanManifest(videoPath);
  if (stickmanConflict) {
    return failResult(stickmanConflict, `2D Stickman manifest (${stickmanConflict}) found beside Documentary video — refusing mixed-engine master`);
  }
  const manifestPath = findDocumentaryManifest(videoPath);
  if (!manifestPath) {
    if (requireSidecar) {
      return failResult('', 'Documentary master is missing its documentary-manifest.json provenance sidecar');
    }
    return {
      ok: true,
      manifestPath: '',
      assetCount: 0,
      realCount: 0,
      graphicCount: 0,
      stockCount: 0,
      retrievedCount: 0,
      stockIndices: [],
      foreignJobs: [],
      reason: 'no documentary sidecar found beside manually delivered master',
    };
  }
  const manifest = readManifest(manifestPath);
  if (!manifest || typeof manifest !== 'object') {
    return failResult(manifestPath, `Documentary manifest at ${manifestPath} is invalid JSON`);
  }
  if (!['documentary', 'vidzeo'].includes(String(manifest.engine || '').trim().toLowerCase()) ||
      String(manifest.style || '').trim().toLowerCase() !== 'documentary') {
    return failResult(manifestPath, `Documentary manifest at ${manifestPath} has wrong engine/style (${manifest.engine}/${manifest.style})`);
  }
  const stampedJobId = String(manifest.job_id || '').trim();
  const expectedJobId = String(jobId || '').trim();
  if (stampedJobId && expectedJobId && stampedJobId !== expectedJobId) {
    return failResult(manifestPath, `Documentary manifest belongs to job ${stampedJobId}, not ${expectedJobId}`);
  }
  const shotCount = Number(manifest.shot_count) || 0;
  const durationSeconds = Number(manifest.duration_seconds) || 0;
  if (shotCount <= 0 || durationSeconds <= 0) {
    return failResult(manifestPath, `Documentary manifest is incomplete (shots=${shotCount}, duration=${durationSeconds}s)`);
  }
  return {
    ok: true,
    manifestPath,
    assetCount: shotCount,
    realCount: shotCount,
    graphicCount: 0,
    stockCount: 0,
    retrievedCount: shotCount,
    stockIndices: [],
    foreignJobs: [],
    reason: '',
  };
}

function validateMasterManifest(videoPath, { jobId = '', engine = '', requireDocumentarySidecar = false } = {}) {
  const normalizedEngine = String(engine || '').trim().toLowerCase();
  const saas = findSidecar(videoPath, 'saas-presenter-manifest.json', 'saas-presenter-manifest.json');
  const adaptive = findSidecar(videoPath, 'adaptive-explainer-manifest.json', 'adaptive-explainer-manifest.json');
  const explainer = findSidecar(videoPath, 'explainer-video-manifest.json', 'explainer-video-manifest.json');
  if (normalizedEngine === 'explainer-video') {
    const m = explainer && readManifest(explainer);
    const portrait = m?.mode === 'shorts';
    if (!m || saas || adaptive || findStickmanManifest(videoPath) || findDocumentaryManifest(videoPath)
        || m.engine !== 'explainer-video' || m.style !== 'explainer-video' || !m.job_id
        || (jobId && m.job_id !== String(jobId))
        || (!portrait && m.mode !== 'long')
        || m.width !== (portrait ? 1080 : 1920) || m.height !== (portrait ? 1920 : 1080)
        || !(m.duration_seconds > 0)
        || m.demo_slop === true
        || m.has_voice !== true
        || !/^[a-f0-9]{64}$/.test(String(m.voice_sha256 || ''))
        || !(Number(m.narration_seconds) > 0)
        || !(Number(m.narration_words) >= 15)) {
      return failResult(explainer, 'Missing or invalid Explainer Video voiceover/script provenance (silent demo slop blocked)');
    }
    return {
      ...failResult(explainer, ''),
      ok: true,
      assetCount: 1,
      realCount: 1,
      graphicCount: 0,
      retrievedCount: 1,
    };
  }
  if (explainer) return failResult(explainer, 'Explainer Video manifest conflicts with the requested engine');
  if (normalizedEngine === 'adaptive-explainer') {
    const m = adaptive && readManifest(adaptive);
    const portrait = m?.mode === 'shorts';
    if (!m || saas || findStickmanManifest(videoPath) || findDocumentaryManifest(videoPath) ||
        m.engine !== normalizedEngine || m.style !== normalizedEngine || !m.job_id || (jobId && m.job_id !== String(jobId)) ||
        (!portrait && m.mode !== 'long') || m.width !== (portrait ? 1080 : 1920) || m.height !== (portrait ? 1920 : 1080) ||
        !/^avocado_v2:/.test(m.voice) || !/^[a-f0-9]{64}$/.test(m.voice_sha256) ||
        !/^[a-f0-9]{64}$/.test(m.storyboard_sha256) || !(m.narration_seconds > 0) || !(m.duration_seconds > 0) ||
        Math.abs(m.duration_seconds - m.narration_seconds) > .35 || !Number.isInteger(m.beats) || m.beats < 1 ||
        !Array.isArray(m.sources) || m.sources.length > m.beats || ![24, 30].includes(m.fps) || m.decoded !== true) {
      return failResult(adaptive, 'Missing or invalid Adaptive Explainer voice, storyboard or master provenance');
    }
    return {...failResult(adaptive,''),ok:true,assetCount:m.beats,realCount:m.sources.length,
      retrievedCount:m.sources.length,graphicCount:m.beats-m.sources.length};
  }
  if (adaptive) return failResult(adaptive, 'Adaptive Explainer manifest conflicts with the requested engine');
  if (['saas-presenter', 'saas', 'vidnets-saas', 'saas_presenter'].includes(normalizedEngine)) {
    if (!saas || findStickmanManifest(videoPath) || findDocumentaryManifest(videoPath)) {
      return failResult(saas, 'SaaS master requires its own unambiguous manifest');
    }
    const m = readManifest(saas);
    const portrait = m?.orientation === 'shorts';
    if (m?.engine !== 'saas-presenter' || m.style !== m.engine || m.demo !== false || !m.job_id ||
        (jobId && m.job_id !== String(jobId)) || !(m.duration_seconds > 0) ||
        (!portrait && m.orientation !== 'long') || m.width !== (portrait ? 1080 : 1920) || m.height !== (portrait ? 1920 : 1080)) {
      return failResult(saas, 'Invalid SaaS master identity, canvas or duration');
    }
    // Pre-animation jobs can still settle an existing real, non-demo clip master.
    const legacy = !m.presenter && Array.isArray(m.presenter_clips) && m.presenter_clips.length > 0;
    if (!legacy && (m.presenter !== 'animated-vector' || !m.voice || !/^[a-f0-9]{64}$/.test(m.voice_sha256) ||
        m.timing_source !== 'edge-tts-word-boundaries' || !(m.narration_seconds > 0) ||
        Math.abs(m.duration_seconds - m.narration_seconds) > .35 || !Number.isInteger(m.scene_count) ||
        m.scene_count < 1 || !Array.isArray(m.sources) || m.sources.length > m.scene_count)) {
      return failResult(saas, 'Incomplete animated voice or scene provenance');
    }
    const count = legacy ? m.presenter_clips.length : m.scene_count;
    const real = legacy ? count : m.sources.length;
    return {...failResult(saas,''), ok:true, assetCount:count, realCount:real, graphicCount:count-real, retrievedCount:real};
  }
  if (saas) return failResult(saas, 'SaaS manifest conflicts with the requested video engine');
  if (['stickman', '2d-stickman', '2d_stickman', '2d stickman'].includes(normalizedEngine)) {
    return validateStickmanManifest(videoPath, { jobId });
  }
  return validateDocumentaryManifest(videoPath, { jobId, requireSidecar: requireDocumentarySidecar });
}

module.exports = {
  findStickmanManifest,
  findDocumentaryManifest,
  stampStickmanManifest,
  stampDocumentaryManifest,
  validateStickmanManifest,
  validateDocumentaryManifest,
  validateMasterManifest,
};
