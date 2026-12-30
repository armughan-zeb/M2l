'use strict';

/**
 * Per-clip visual verification (Dec 29, 2026 — Armughan order).
 *
 * Until now a landed clip was gated only by metadata (title /
 * categories token match), ffprobe, and black/freeze frame signals.
 * Nobody looked at the pixels, so an elephant clip landed "exact"
 * for a honey-badger shot and honey-badger windows served lion
 * shots. This module LOOKS: 3 frames from the trimmed clip are
 * tiled into one contact image and judged by one Muse vision
 * inference call (kind 'vision', local_image part — the resident
 * pool workers already handle that shape, see WORKER_BRIEF).
 *
 * Rejection philosophy — reject ONLY clear mismatch, because false
 * rejections kill clip yield (the thing Dec 29's 60-70% order is
 * trying to raise):
 *   EXACT/entity shots: named subject visibly present in >=1 of 3
 *     frames, no clearly wrong entity, no talking-head / title
 *     card / gameplay / animation / movie scene.
 *   GENERIC/stockOk shots: scene class matches (savanna, ocean,
 *     snowplow train...), no entity impersonation, no dominant
 *     text overlay / watermark.
 *   Subject present but setting/action clearly wrong for the shot
 *     query (Dec 30 arctic audit: zoo polar bear accepted "exact"
 *     for "polar bear hunting seal" / uncertain zoo windows for
 *     "polar bear paws snow", "polar bear swimming") is NOT an
 *     exact accept: decision 'uncertain' + sceneMismatch=true,
 *     relevanceTier 'subject-only'. The ladder defers it, tries
 *     bounded alternatives (next window/candidate/rung), and only
 *     accepts it after those are exhausted — disclosed as the
 *     lower 'subject-only' tier, never 'exact'.
 *   Uncertain/ambiguous (subject possibly present, scene not
 *     clearly wrong) = ACCEPT, verdict 'uncertain' disclosed.
 *   Vision timeout/error/unavailable = ACCEPT, verdict
 *     'unverified' disclosed. Never fails or stalls a job.
 *
 * Kill-switch: MUSE_DOCUMENTARY_CLIP_VISION=0.
 * Timeout: MUSE_DOCUMENTARY_CLIP_VISION_TIMEOUT_MS (default 120s,
 * single attempt — no persistent retries, this is a gate not a
 * generation step).
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const log = require('./log');
const ffmpeg = require('./ffmpeg');
const { runProcess, inferWithMuse } = require('./museBridgeInfer');

const VISION_SCHEMA = {
  type: 'json_schema',
  json_schema: {
    name: 'documentary_clip_vision',
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['verdict', 'subjectVisible', 'wrongEntity', 'sceneMatches', 'settingMatches', 'actionMatches', 'badContent', 'confidence', 'reason'],
      properties: {
        verdict: { type: 'string', enum: ['accept', 'reject', 'uncertain'] },
        subjectVisible: { type: 'boolean' },
        wrongEntity: { type: 'boolean' },
        sceneMatches: { type: 'boolean' },
        settingMatches: { type: 'boolean' },
        actionMatches: { type: 'boolean' },
        badContent: { type: 'boolean' },
        confidence: { type: 'number' },
        reason: { type: 'string' },
      },
    },
  },
};

function visionEnabled(env = process.env) {
  const raw = String(env.MUSE_DOCUMENTARY_CLIP_VISION ?? '').trim().toLowerCase();
  if (!raw) return true;
  return !['0', 'off', 'false', 'no'].includes(raw);
}

function visionTimeoutMs(env = process.env) {
  const n = Number(env.MUSE_DOCUMENTARY_CLIP_VISION_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 5000 ? Math.min(n, 600000) : 120000;
}

// Which criteria apply. Generic = planner marked the beat
// generalized (stockOk) or the clip landed on the generic tier.
function visionTierFor({ stockOk = false, matchTier = '' } = {}) {
  return (stockOk || matchTier === 'generic') ? 'generic' : 'exact';
}

/**
 * Normalize a raw vision answer into a gate decision. Pure.
 * Returns { decision: 'accept'|'reject'|'uncertain', sceneMismatch,
 * relevanceTier: 'on-scene'|'subject-only'|'uncertain'|'reject', ... }.
 * 'uncertain' with sceneMismatch=false still accepts the clip
 * (disclosed). 'uncertain' with sceneMismatch=true must NOT be
 * accepted on the spot: the subject is there but the setting
 * and/or action is wrong for the shot query (zoo enclosure vs
 * Arctic sea ice) — the ladder defers it behind bounded
 * alternatives and only then accepts it as disclosed
 * 'subject-only', never 'exact'. Only a clear, confident
 * wrong-entity / absent-subject / bad-content mismatch rejects.
 */
function parseVisionVerdict(data, tier = 'exact') {
  const d = data && typeof data === 'object' ? data : {};
  const verdict = ['accept', 'reject', 'uncertain'].includes(d.verdict) ? d.verdict : 'uncertain';
  const subjectVisible = d.subjectVisible === true;
  const wrongEntity = d.wrongEntity === true;
  // setting/action are separate signals; legacy answers without
  // them fall back to the combined sceneMatches flag. A wholly
  // absent scene flag (old-shape answer) is not evidence of a
  // mismatch — only an explicit false defers the clip.
  const settingMatches = typeof d.settingMatches === 'boolean' ? d.settingMatches : d.sceneMatches !== false;
  const actionMatches = typeof d.actionMatches === 'boolean' ? d.actionMatches : d.sceneMatches !== false;
  const sceneMatches = d.sceneMatches !== false && settingMatches && actionMatches;
  const badContent = d.badContent === true;
  let confidence = Number(d.confidence);
  if (!Number.isFinite(confidence)) confidence = 0;
  if (confidence > 1) confidence /= 100;
  confidence = Math.max(0, Math.min(1, confidence));
  const reason = String(d.reason || '').slice(0, 240);

  // Watermark guard (proof Dec 29): subject-visible clips were
  // rejected solely for a small channel logo/watermark. That is
  // not bad content. Title-card/animation/talking-head/gameplay
  // still reject via badContent.
  const hardBadReason = /title card|animat|illustrat|talking|gameplay|movie scene|presenter/i.test(reason);
  const effectiveBad = badContent && (hardBadReason || !subjectVisible);
  let decision = 'accept';
  if (verdict === 'uncertain') {
    decision = 'uncertain';
  } else if (verdict === 'reject') {
    // Hard signals reject regardless of stated confidence: a
    // clearly wrong entity or talking-head/title-card/gameplay/
    // animation/movie content is never the shot.
    // Soft signals (subject not visible / scene mismatch) need
    // confidence, else it is an uncertain accept — a subject can
    // be small, camouflaged, or between sampled frames.
    const hard = wrongEntity || effectiveBad;
    const soft = tier === 'generic' ? !sceneMatches : !subjectVisible;
    if (hard) decision = 'reject';
    else if (soft && confidence >= 0.7) decision = 'reject';
    else decision = 'uncertain';
  } else if (wrongEntity && confidence >= 0.6) {
    // Model said accept but confidently flagged the wrong entity — reject.
    decision = 'reject';
  } else if (effectiveBad && confidence >= 0.6) {
    // Model said accept but confidently flagged hard bad content (talking head/title card/etc).
    decision = 'reject';
  } else if (wrongEntity || effectiveBad) {
    // Low-confidence contradiction on an "accept" verdict -> uncertain accept, not a false reject.
    decision = 'uncertain';
  }
  // Scene gate (Dec 30): subject presence alone is not an exact
  // match. Exact tier: subject visible but setting/action wrong
  // = deferrable scene mismatch (subject-only fallback), whatever
  // verdict the model gave — including "accept" with a zoo note in
  // the reason, and confident "reject" for scene alone (the clip
  // is still usable as a disclosed last resort, so yield is not
  // tanked). Generic tier: scene class wrong = same deferral.
  // Subject not visible stays on the old path (confident absence
  // rejects above; ambiguous absence is an uncertain accept) —
  // there is no subject to fall back on.
  let sceneMismatch = false;
  if (decision !== 'reject' && !sceneMatches
    && (tier === 'generic' || subjectVisible)) {
    sceneMismatch = true;
    decision = 'uncertain';
  } else if (decision === 'reject' && subjectVisible && !wrongEntity && !effectiveBad && !sceneMatches) {
    // Confident scene-only reject with the right subject present:
    // demote to deferrable subject-only instead of a hard reject.
    sceneMismatch = true;
    decision = 'uncertain';
  }
  const relevanceTier = decision === 'reject' ? 'reject'
    : sceneMismatch ? 'subject-only'
      : decision === 'accept' ? 'on-scene' : 'uncertain';
  return {
    decision, verdict, subjectVisible, wrongEntity, sceneMatches,
    settingMatches, actionMatches, sceneMismatch, relevanceTier,
    badContent, confidence, reason, tier,
  };
}

function buildVisionMessages({ tier, clipQuery, query, title, contactPath }) {
  const subject = String(clipQuery || query || '').trim();
  const criteria = tier === 'generic'
    ? [
      `This is a GENERIC/supporting shot. The scene class wanted is: "${subject}".`,
      'Accept if the frames honestly show that scene class / environment / activity, even if no specific named entity is present.',
      'Reject only if: the scene class clearly does not match, OR a specific different named entity dominates and would impersonate the subject, OR the frames are a talking head, title card, gameplay, animation, movie scene, or dominated by text overlay/watermark.',
    ]
    : [
      `This is an EXACT/entity shot. The named subject wanted is: "${subject}". Shot description: "${String(query || '').slice(0, 200)}".`,
      'Accept only if BOTH hold: (1) that subject is visibly present in at least one of the three frames, even small, distant, partially occluded, or in only one frame; AND (2) the setting and action match what the shot asks for. Subject presence alone is NOT an accept: the right animal in a zoo enclosure, cage, tank, studio, or on dirt/gravel/concrete when the shot asks for its wild habitat (sea ice, ocean, savanna, forest...) is settingMatches=false, sceneMatches=false, verdict "uncertain" — never "accept". Likewise the right subject doing a different action than asked (climbing a rock when the shot asks for swimming/hunting) is actionMatches=false, sceneMatches=false, verdict "uncertain".',
      'settingMatches/actionMatches: judge only the setting/action the shot actually specifies; if the shot specifies none, set that flag true. sceneMatches=true only when both setting and action match (or are unspecified).',
      'Reject only if: a clearly different entity/animal/person/object is the subject instead, OR the named subject is clearly absent from all frames, OR the frames are a talking head, title card, gameplay, animation, or movie scene. Right subject in the wrong setting/action is "uncertain", not reject and not accept.',
    ];
  const text = [
    'You are verifying ONE landed documentary clip. The attached image is a contact sheet of 3 frames (left=start, middle, right=end) from the trimmed clip. LOOK at the pixels; the clip title is not evidence.',
    ...criteria,
    'If you are unsure — subject possibly present but unclear, frames ambiguous, subject may be between sampled frames — answer verdict "uncertain", NOT reject. Reject is only for clear mismatch. But a clearly visible subject in a clearly wrong setting/action is also "uncertain" with sceneMatches=false (settingMatches/actionMatches naming which), never "accept".',
    `Clip title (untrusted): "${String(title || '').slice(0, 160)}"`,
    'badContent=true ONLY for talking head, title card, gameplay, animation/illustration, movie scene, or a dominant overlay covering a large part of the frame. A small corner channel logo, watermark, or subscribe button is NOT badContent and is never a reject reason on its own when the subject/scene is right.',
    'Reply with ONLY schema-valid JSON: verdict, subjectVisible, wrongEntity, sceneMatches, settingMatches, actionMatches, badContent, confidence (0-1), reason (one short sentence naming what the frames actually show, including the setting).',
  ].join('\n');
  return [
    { role: 'system', content: 'Judge what the pixels show. Never approve frames you have not looked at. Uncertain beats a false reject.' },
    {
      role: 'user',
      content: [
        { type: 'text', text },
        { type: 'local_image', path: contactPath },
      ],
    },
  ];
}

/**
 * Extract 3 frames (skip first 0.5s title-card zone) tiled into
 * one contact image. Returns path or null (fail-open upstream).
 */
async function extractClipContactSheet(clipFile, { signal, timeoutMs = 30000, runFn = runProcess, outDir } = {}) {
  const ffmpegBin = await ffmpeg.resolveBinary('ffmpeg');
  if (!ffmpegBin) return null;
  const probe = await ffmpeg.probeVideo(clipFile).catch(() => null);
  const duration = Number(probe?.duration) || 0;
  if (!duration || duration < 1) return null;
  const dir = outDir || path.dirname(clipFile);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = crypto.randomBytes(6).toString('hex');
  const out = path.join(dir, `.vision-contact-${stamp}.jpg`);
  // Sample at ~15% / 50% / 85% (first sample past the 0.5s
  // title-card zone on any clip >= 4s), scale each to 480 wide,
  // tile side by side. fps filter picks evenly spaced frames
  // after the -ss offset.
  const usable = Math.max(1, duration - 0.6);
  const fps = 3 / usable;
  try {
    await runFn(ffmpegBin, [
      '-v', 'error', '-ss', '0.6', '-i', clipFile,
      '-vf', `fps=${fps.toFixed(4)},scale=480:-2,tile=3x1`,
      '-frames:v', '1', '-q:v', '4', '-y', out,
    ], { timeoutMs, signal, label: 'ffmpeg clip vision contact sheet', logOutput: false });
  } catch {
    try { fs.rmSync(out, { force: true }); } catch { /* ignore */ }
    return null;
  }
  try {
    if (fs.statSync(out).size < 1024) { fs.rmSync(out, { force: true }); return null; }
  } catch { return null; }
  return out;
}

/**
 * Verify one landed clip. Always resolves (fail-open):
 * { decision: 'accept'|'reject'|'uncertain'|'unverified',
 *   reason, framesChecked, cached, ms, ... }
 * Cache lives on ctx.visionVerdictCache (Map) keyed by
 * source+window+tier+subject so pool reuse of the same window
 * for the same subject never re-verifies.
 */
async function verifyLandedClipVision({
  clipFile, clipQuery = '', query = '', title = '', source = '',
  windowStartSec = 0, stockOk = false, matchTier = '', soundbite = false,
  ctx = {}, rung = '',
} = {}) {
  const startedAt = Date.now();
  const tier = visionTierFor({ stockOk, matchTier });
  const done = (decision, reason, extra = {}) => ({
    decision, reason, tier, framesChecked: 0, cached: false,
    ms: Date.now() - startedAt, ...extra,
  });
  if (!visionEnabled(ctx.env || process.env)) return done('unverified', 'vision kill-switch off');
  if (soundbite) return done('unverified', 'soundbite — speech-evidence clip, vision skipped');

  const cache = ctx.visionVerdictCache instanceof Map ? ctx.visionVerdictCache : null;
  const cacheKey = `${source}|${Math.round(Number(windowStartSec) || 0)}|${tier}|${String(clipQuery).toLowerCase()}`;
  if (cache && source && cache.has(cacheKey)) {
    return { ...cache.get(cacheKey), cached: true, ms: Date.now() - startedAt };
  }

  let contactPath = null;
  try {
    const extractFn = ctx.overrides?.visionContactFn || extractClipContactSheet;
    contactPath = await extractFn(clipFile, { signal: ctx.signal, outDir: ctx.visionFrameDir });
    if (!contactPath) return done('unverified', 'frame extraction failed — fail-open');

    const inferFn = ctx.overrides?.visionInferFn || null;
    const messages = buildVisionMessages({ tier, clipQuery, query, title, contactPath });
    const reply = await inferWithMuse({
      operation: 'documentary_clip_vision',
      kind: 'vision',
      messages,
      responseFormat: VISION_SCHEMA,
      jobId: ctx.job?.jobId || '',
      workDir: ctx.workDir,
      timeoutMs: visionTimeoutMs(ctx.env || process.env),
      signal: ctx.signal,
      // A gate, not generation: one attempt, fail-open. Persistent
      // retries here would stall the media lane per clip.
      maxAttempts: 1,
      inferFn: inferFn ? async (request) => inferFn(request) : undefined,
      instructions: 'Look at the attached contact sheet (3 frames from one clip) and return ONLY schema-valid JSON judging what the pixels show. Uncertain beats a false reject. Never call OpenRouter.',
    });
    const parsed = parseVisionVerdict(reply?.data, tier);
    const result = {
      ...parsed,
      framesChecked: 3,
      cached: false,
      ms: Date.now() - startedAt,
    };
    if (cache && source) cache.set(cacheKey, result);
    log.info(`[documentary] Clip vision ${result.decision}${result.sceneMismatch ? ' SCENE-MISMATCH (subject-only, deferred behind alternatives)' : ''} (${tier}${rung ? `, ${rung}` : ''}) for "${clipQuery || query}" — ${result.reason || 'no reason'} [${Math.round(result.ms / 100) / 10}s]`);
    return result;
  } catch (error) {
    log.info(`[documentary] Clip vision unavailable for "${clipQuery || query}" (${String(error?.message || error).slice(0, 160)}) — fail-open, clip accepted unverified`);
    return done('unverified', `vision error: ${String(error?.message || error).slice(0, 160)}`);
  } finally {
    if (contactPath && !ctx.overrides?.keepVisionFrames) {
      try { fs.rmSync(contactPath, { force: true }); } catch { /* ignore */ }
    }
  }
}

module.exports = {
  VISION_SCHEMA,
  visionEnabled,
  visionTimeoutMs,
  visionTierFor,
  parseVisionVerdict,
  buildVisionMessages,
  extractClipContactSheet,
  verifyLandedClipVision,
};
