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
 * Timeout/latency (Dec 31 elephant harness: 1-2/7 landed, all
 * unverified, every vision call timed out at 16-25s): measured
 * pool claim->answer for documentary_clip_vision is 22-33s even
 * when claimed promptly (worker.log Dec 31 07:21-07:38 UTC), so a
 * 16-25s caller budget is structurally impossible — the verdict
 * cannot arrive before the deadline however healthy the pool is.
 * Vision therefore runs on a bounded fast lane: priority 'high' /
 * lane 'vision-fast' on the request (pool claims it ahead of
 * ordinary text work), a smaller 3x320px contact sheet, a budget
 * FLOOR (default 45s, cap 90s) under the caller's remaining-shot
 * timeout, and ONE retry on timeout only (never on a verdict,
 * never on other errors). Still a gate, not generation: worst
 * case ~75s, then fail-open unverified disclosed. Env:
 * MUSE_DOCUMENTARY_CLIP_VISION_TIMEOUT_MS (default budget 60s),
 * _MIN_MS (floor, 0 disables), _MAX_MS (cap),
 * _RETRY_TIMEOUT_MS (retry budget, 0 disables retry).
 *
 * Phase 3 (Dec 31, 2026 media-speed plan §4): role-aware tiers.
 * Reject ONLY completely wrong (wrong/impersonating entity, bad
 * content, unrelated scene). Support beats (role from the Phase 2
 * smart-query engine, deterministic stockOk/generic fallback)
 * accept honest scene-class footage at once — aerial/city/
 * atmosphere with no named entity is a valid SUPPORT clip,
 * disclosed, never exact, no deferral burn. Anchor/evidence beats
 * keep subject+setting+action discipline: right entity in the
 * wrong setting defers as subject-only (cap 2 in the ladder),
 * city-only footage for an anchor is never exact.
 * Kill-switch MUSE_DOCUMENTARY_VISION_SUPPORT_TIER=0 reverts to
 * the binary exact/generic parsing without a code rollback.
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
        // Phase 3 role-aware fields. Optional in the schema so a
        // legacy-shape answer still parses (parseVisionVerdict
        // derives them); the prompt asks for them explicitly.
        relevanceTier: { type: 'string', enum: ['exact', 'support', 'subject-only', 'reject', 'uncertain'] },
        entityVisible: { type: 'boolean' },
        sceneClassVisible: { type: 'boolean' },
        impersonationRisk: { type: 'boolean' },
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
  return Number.isFinite(n) && n >= 5000 ? Math.min(n, 600000) : 60000;
}

// Smaller contact sheet (was 3x480px q4 = 1440px wide): the pool
// worker reads/views this file every verdict, so tile size is
// latency. 3x320px q6 keeps entity/setting/action legible.
const CONTACT_SHEET = { frames: 3, tileWidth: 320, jpegQuality: 6 };

// Bounded vision budget: caller timeout (remaining shot/rung
// budget) is honoured when it is realistic, floored when it is
// below measured claim->answer latency, and always capped so the
// gate can never stall the media lane unboundedly.
function visionBudgetMs(callerTimeoutMs = 0, env = process.env) {
  const minRaw = Number(env.MUSE_DOCUMENTARY_CLIP_VISION_MIN_MS);
  const floorMs = Number.isFinite(minRaw) && minRaw >= 0 ? minRaw : 45000;
  const maxRaw = Number(env.MUSE_DOCUMENTARY_CLIP_VISION_MAX_MS);
  const capMs = Number.isFinite(maxRaw) && maxRaw >= 5000 ? maxRaw : 90000;
  const caller = Number(callerTimeoutMs) || 0;
  const wanted = caller > 0 ? Math.max(caller, floorMs) : visionTimeoutMs(env);
  return Math.max(1000, Math.min(capMs, Math.floor(wanted)));
}

function visionRetryTimeoutMs(env = process.env) {
  const n = Number(env.MUSE_DOCUMENTARY_CLIP_VISION_RETRY_TIMEOUT_MS);
  if (Number.isFinite(n) && n >= 0) return Math.min(n, 60000);
  return 30000;
}

// Retry ONLY a timeout (queue/transport/compose overran the
// budget). A verdict — accept/reject/uncertain — is final, and a
// non-timeout error (pool down, invalid JSON) fails open at once.
function isVisionTimeoutError(error) {
  if (!error) return false;
  if (['WALL_TIMEOUT', 'INACTIVITY_TIMEOUT'].includes(error.code)) return true;
  return /timed out|timeout|expired while waiting/i.test(String(error.message || error));
}

// Pool health snapshot for timeout/retry logs: fresh worker
// heartbeats in the inference spool. Best-effort, never throws —
// evidence for "pool dead vs budget too small", not a gate.
function spoolHealth(dir, nowMs = Date.now()) {
  const spool = dir || process.env.MUSE_INFERENCE_SPOOL_DIR
    || path.join(require('node:os').homedir(), 'workspace', 'vidnets-runtime', 'temp', 'inference-spool');
  let files = 0; let fresh = 0; let youngestMs = Infinity; let pending = 0;
  try {
    for (const entry of fs.readdirSync(spool)) {
      if (/^worker-alive-[A-Za-z0-9._-]+\.json$/.test(entry)) {
        files += 1;
        try {
          const raw = JSON.parse(fs.readFileSync(path.join(spool, entry), 'utf8'));
          const age = nowMs - Number(raw.updatedAt);
          if (Number.isFinite(age)) {
            youngestMs = Math.min(youngestMs, age);
            if (age <= 90000) fresh += 1;
            pending += Number(raw.pending) || 0;
          }
        } catch { /* unreadable heartbeat */ }
      }
    }
  } catch { /* spool missing */ }
  return { files, fresh, youngestMs: Number.isFinite(youngestMs) ? youngestMs : null, pending };
}

function spoolHealthText(health) {
  if (!health || !health.files) return 'pool: no heartbeats found';
  return `pool: ${health.fresh}/${health.files} workers fresh`
    + (health.youngestMs !== null ? `, youngest heartbeat ${Math.round(health.youngestMs / 1000)}s` : '')
    + `, pending ${health.pending}`;
}

// Verdict-cache version: a verdict judged under the binary
// exact/generic rules must never be served for a role-aware tier
// decision (and vice versa), and the same window can be exact for
// one shot, support for another, reject for a third.
const VISION_TIER_VERSION = 'support-v1';
const VISION_TIER_VERSION_LEGACY = 'binary-v0';

function supportTierEnabled(env = process.env) {
  const raw = String(env.MUSE_DOCUMENTARY_VISION_SUPPORT_TIER ?? '').trim().toLowerCase();
  if (!raw) return true;
  return !['0', 'off', 'false', 'no'].includes(raw);
}

// Which criteria apply (legacy binary). Generic = planner marked
// the beat generalized (stockOk) or the clip landed on the
// generic tier. An explicit support role names the Phase 3 tier.
function visionTierFor({ stockOk = false, matchTier = '', role = '' } = {}) {
  if (String(role).toLowerCase() === 'support') return 'support';
  return (stockOk || matchTier === 'generic' || matchTier === 'support') ? 'generic' : 'exact';
}

const VISION_ROLES = ['anchor', 'evidence', 'support'];

// Role resolution (Phase 3): the Phase 2 engine's role wins;
// deterministic fallback for old checkpoints / kill-switch rows —
// stockOk or a generic/support landed tier is a support beat,
// everything else is judged as an anchor/entity beat (the old
// exact criteria), never silently downgraded to support.
function visionRoleFor({ role = '', stockOk = false, matchTier = '' } = {}) {
  const hint = String(role || '').trim().toLowerCase();
  if (VISION_ROLES.includes(hint)) return hint;
  if (stockOk || matchTier === 'generic' || matchTier === 'support') return 'support';
  return 'anchor';
}

function normalizeVisionContext(tierOrOpts) {
  if (typeof tierOrOpts === 'string' || tierOrOpts == null) {
    const tier = tierOrOpts === 'generic' ? 'generic' : 'exact';
    return {
      tier, role: tier === 'generic' ? 'support' : 'anchor',
      sceneClass: '', entity: '', supportTier: true,
    };
  }
  const opts = tierOrOpts;
  const role = visionRoleFor(opts);
  return {
    tier: role === 'support' ? 'support' : 'exact',
    role,
    sceneClass: String(opts.sceneClass || ''),
    entity: String(opts.entity || ''),
    supportTier: opts.supportTier !== false,
    stockOk: Boolean(opts.stockOk),
    matchTier: String(opts.matchTier || ''),
  };
}

/**
 * Normalize a raw vision answer into a gate decision. Pure.
 * Second arg: legacy tier string ('exact'|'generic') or
 * { role, sceneClass, entity, stockOk, matchTier, supportTier }.
 * Returns { decision: 'accept'|'reject'|'uncertain', sceneMismatch,
 * relevanceTier: 'exact'|'support'|'subject-only'|'uncertain'|'reject',
 * role, entityVisible, sceneClassVisible, impersonationRisk, ... }.
 * 'uncertain' with sceneMismatch=false still accepts the clip
 * (disclosed, never exact). 'uncertain' with sceneMismatch=true
 * must NOT be accepted on the spot: the subject/class is there
 * but the setting, action, or specific claim is wrong/unverified
 * (zoo enclosure vs Arctic sea ice) — the ladder defers it behind
 * bounded alternatives and only then accepts it as disclosed
 * 'subject-only', never 'exact'. Support-role scene-class footage
 * accepts at once as disclosed 'support'. Only a clear, confident
 * wrong/impersonating-entity, absent-subject, unrelated-scene, or
 * bad-content mismatch rejects. Legacy answers without the Phase 3
 * fields parse through the same rules with derived flags; with
 * supportTier=false the pre-Phase-3 binary parsing is preserved
 * exactly (relevanceTier 'on-scene' for an exact accept).
 */
function parseVisionVerdict(data, tierOrOpts = 'exact') {
  const ctx = normalizeVisionContext(tierOrOpts);
  const { role } = ctx;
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
  // Phase 3 fields, derived from legacy flags when absent.
  const entityVisible = typeof d.entityVisible === 'boolean' ? d.entityVisible : subjectVisible;
  const sceneClassVisible = typeof d.sceneClassVisible === 'boolean' ? d.sceneClassVisible : sceneMatches;
  const impersonationRisk = d.impersonationRisk === true;
  const modelRelevanceTier = ['exact', 'support', 'subject-only', 'reject', 'uncertain']
    .includes(d.relevanceTier) ? d.relevanceTier : '';

  // Watermark guard (proof Dec 29): subject-visible clips were
  // rejected solely for a small channel logo/watermark. That is
  // not bad content. Title-card/animation/talking-head/gameplay
  // still reject via badContent. Phase 3: honest support footage
  // (scene class visible, entity absent by design) gets the same
  // watermark protection as a visible subject.
  const hardBadReason = /title card|animat|illustrat|talking|gameplay|movie scene|presenter/i.test(reason);
  const effectiveBad = badContent && (hardBadReason
    || !(entityVisible || (ctx.supportTier && sceneClassVisible)));

  if (!ctx.supportTier) {
    // Pre-Phase-3 binary parsing, preserved verbatim behind the
    // kill-switch (tier exact|generic, 'on-scene' relevance).
    // Binary tier came from stockOk/matchTier only — a Phase 2
    // support role without stockOk was judged exact back then,
    // which is exactly the defect the kill-switch reverts to.
    const tier = visionTierFor({ stockOk: ctx.stockOk, matchTier: ctx.matchTier });
    let decision = 'accept';
    if (verdict === 'uncertain') {
      decision = 'uncertain';
    } else if (verdict === 'reject') {
      const hard = wrongEntity || effectiveBad;
      const soft = tier === 'generic' ? !sceneMatches : !subjectVisible;
      if (hard) decision = 'reject';
      else if (soft && confidence >= 0.7) decision = 'reject';
      else decision = 'uncertain';
    } else if (wrongEntity && confidence >= 0.6) {
      decision = 'reject';
    } else if (effectiveBad && confidence >= 0.6) {
      decision = 'reject';
    } else if (wrongEntity || effectiveBad) {
      decision = 'uncertain';
    }
    let sceneMismatch = false;
    if (decision !== 'reject' && !sceneMatches
      && (tier === 'generic' || subjectVisible)) {
      sceneMismatch = true;
      decision = 'uncertain';
    } else if (decision === 'reject' && subjectVisible && !wrongEntity && !effectiveBad && !sceneMatches) {
      sceneMismatch = true;
      decision = 'uncertain';
    }
    const relevanceTier = decision === 'reject' ? 'reject'
      : sceneMismatch ? 'subject-only'
        : decision === 'accept' ? 'on-scene' : 'uncertain';
    return {
      decision, verdict, subjectVisible, wrongEntity, sceneMatches,
      settingMatches, actionMatches, sceneMismatch, relevanceTier,
      badContent, confidence, reason, tier, role,
      sceneClass: ctx.sceneClass, entity: ctx.entity,
      entityVisible, sceneClassVisible, impersonationRisk,
      modelRelevanceTier, disclosed: relevanceTier !== 'on-scene',
    };
  }

  // --- Phase 3 role-aware tiers: reject ONLY completely wrong ---
  let decision;
  let sceneMismatch = false;
  const hardWrong = wrongEntity || impersonationRisk || effectiveBad;
  if (hardWrong) {
    // Wrong/impersonating entity or bad content: reject on a
    // reject verdict at any stated confidence, or on an
    // accept/uncertain verdict only when confidently flagged —
    // a low-confidence contradiction is an uncertain accept,
    // never a false reject.
    decision = (verdict === 'reject' || confidence >= 0.6) ? 'reject' : 'uncertain';
  } else if (role === 'support') {
    if (sceneClassVisible && sceneMatches) {
      // Honest scene-class footage (aerial/city/atmosphere, no
      // named entity needed): accept at once as support, even if
      // the model rejected for the absent entity — that is the
      // old binary defect this tier exists to fix.
      decision = 'accept';
    } else if (verdict === 'reject' && confidence >= 0.7 && !sceneClassVisible) {
      decision = 'reject'; // unrelated scene class: completely wrong
    } else {
      // Scene class/setting/action not honestly shown but not
      // confidently unrelated: defer behind bounded alternatives
      // (legacy generic-mismatch behaviour), disclosed after.
      decision = 'uncertain';
      sceneMismatch = true;
    }
  } else if (entityVisible && sceneMatches) {
    // Anchor/evidence on-scene. A model "uncertain"/"reject" with
    // every flag true is contradictory: disclosed uncertain,
    // never exact, never a false reject.
    decision = verdict === 'accept' ? 'accept' : 'uncertain';
  } else if (entityVisible && !sceneMatches) {
    // Right entity, wrong setting/action (zoo polar bear):
    // deferrable subject-only whatever the verdict — including a
    // confident scene-only reject, the clip is still a disclosed
    // last resort so yield is not tanked.
    decision = 'uncertain';
    sceneMismatch = true;
  } else if (role === 'evidence' && sceneClassVisible) {
    // Right class, specific place/object claim unverified
    // (generic aerial city for "this is Karachi"): subject-only
    // deferral, never exact, never support.
    decision = verdict === 'reject' && confidence >= 0.7 ? 'reject' : 'uncertain';
    sceneMismatch = decision === 'uncertain';
  } else if (verdict === 'reject' && confidence >= 0.7) {
    decision = 'reject'; // named subject confidently absent: completely wrong for this beat
  } else {
    // Anchor city-only / ambiguous absence: uncertain accept,
    // disclosed — explicitly never exact, never support.
    decision = 'uncertain';
  }
  const relevanceTier = decision === 'reject' ? 'reject'
    : sceneMismatch ? 'subject-only'
      : decision === 'accept' ? (role === 'support' ? 'support' : 'exact')
        : 'uncertain';
  return {
    decision, verdict, subjectVisible, wrongEntity, sceneMatches,
    settingMatches, actionMatches, sceneMismatch, relevanceTier,
    badContent, confidence, reason, tier: ctx.tier, role,
    sceneClass: ctx.sceneClass, entity: ctx.entity,
    entityVisible, sceneClassVisible, impersonationRisk,
    modelRelevanceTier, disclosed: relevanceTier !== 'exact',
    onScene: relevanceTier === 'exact',
  };
}

function buildVisionMessages({ tier, role = '', sceneClass = '', entity = '', supportTier = true, clipQuery, query, title, contactPath }) {
  const subject = String(clipQuery || query || '').trim();
  const resolvedRole = supportTier
    ? visionRoleFor({ role, matchTier: tier === 'generic' ? 'generic' : '' })
    : '';
  const exactCriteria = [
    `This is an EXACT/entity shot. The named subject wanted is: "${subject}". Shot description: "${String(query || '').slice(0, 200)}".`,
    'Accept only if BOTH hold: (1) that subject is visibly present in at least one of the three frames, even small, distant, partially occluded, or in only one frame; AND (2) the setting and action match what the shot asks for. Subject presence alone is NOT an accept: the right animal in a zoo enclosure, cage, tank, studio, or on dirt/gravel/concrete when the shot asks for its wild habitat (sea ice, ocean, savanna, forest...) is settingMatches=false, sceneMatches=false, verdict "uncertain" — never "accept". Likewise the right subject doing a different action than asked (climbing a rock when the shot asks for swimming/hunting) is actionMatches=false, sceneMatches=false, verdict "uncertain".',
    'settingMatches/actionMatches: judge only the setting/action the shot actually specifies; if the shot specifies none, set that flag true. sceneMatches=true only when both setting and action match (or are unspecified).',
    'Reject only if: a clearly different entity/animal/person/object is the subject instead, OR the named subject is clearly absent from all frames, OR the frames are a talking head, title card, gameplay, animation, or movie scene. Right subject in the wrong setting/action is "uncertain", not reject and not accept.',
  ];
  let criteria;
  if (!supportTier) {
    criteria = tier === 'generic'
      ? [
        `This is a GENERIC/supporting shot. The scene class wanted is: "${subject}".`,
        'Accept if the frames honestly show that scene class / environment / activity, even if no specific named entity is present.',
        'Reject only if: the scene class clearly does not match, OR a specific different named entity dominates and would impersonate the subject, OR the frames are a talking head, title card, gameplay, animation, movie scene, or the subject/scene is not visible at all under an overlay.',
      ]
      : exactCriteria;
  } else if (resolvedRole === 'support') {
    criteria = [
      `This is a SUPPORT shot (scene class: ${sceneClass || 'generic_support'}). The scene class wanted is: "${subject}". Shot description: "${String(query || '').slice(0, 200)}".`,
      'The named subject need not appear. Accept honest scene-class footage (aerial/city/crowd/machinery/habitat/atmosphere) with verdict "accept", relevanceTier "support", sceneClassVisible=true — entityVisible=false is FINE and is never a reject reason on a support shot.',
      'Reject only if: the scene class is unrelated to what was asked, OR a specific different named entity dominates and would impersonate the subject (impersonationRisk=true, wrongEntity=true — an anonymous crowd/city/machine does not impersonate), OR the frames are a talking head, title card, gameplay, animation, movie scene, or the subject/scene is not visible at all under an overlay.',
      'Right scene class in a clearly wrong setting/action is verdict "uncertain", relevanceTier "subject-only", sceneMatches=false — not accept, not reject.',
    ];
  } else if (resolvedRole === 'evidence') {
    criteria = [
      `This is an EVIDENCE shot (scene class: ${sceneClass || 'unspecified'}). The specific place/object/document the claim rests on is: "${entity || subject}". Shot description: "${String(query || '').slice(0, 200)}".`,
      'Accept (relevanceTier "exact") only if that specific place/object is visibly present AND the setting/action match. Honest footage of the right scene class that does not verifiably show the specific place/object (a generic aerial city for a named city) is verdict "uncertain", relevanceTier "subject-only", entityVisible=false, sceneClassVisible=true — never "accept", never support.',
      'settingMatches/actionMatches: judge only the setting/action the shot actually specifies; if the shot specifies none, set that flag true. sceneMatches=true only when both match (or are unspecified).',
      'Reject only if completely wrong: a clearly different entity/place dominates or impersonates the subject, the scene class is unrelated, or the frames are a talking head, title card, gameplay, animation, or movie scene.',
    ];
  } else {
    criteria = [
      `This is an ANCHOR/entity shot (scene class: ${sceneClass || 'unspecified'}). The named subject wanted is: "${entity || subject}".`,
      ...exactCriteria.slice(1),
      'City/atmosphere footage with the named subject absent is never an exact accept: entityVisible=false, relevanceTier "uncertain" (or verdict "reject" only if the subject is clearly and confidently absent from all frames).',
    ];
  }
  const replyFields = supportTier
    ? 'verdict, subjectVisible, wrongEntity, sceneMatches, settingMatches, actionMatches, badContent, confidence (0-1), relevanceTier (exact|support|subject-only|reject|uncertain), entityVisible, sceneClassVisible, impersonationRisk, reason (one short sentence naming what the frames actually show, including the setting)'
    : 'verdict, subjectVisible, wrongEntity, sceneMatches, settingMatches, actionMatches, badContent, confidence (0-1), reason (one short sentence naming what the frames actually show, including the setting)';
  const text = [
    'You are verifying ONE landed documentary clip. The attached image is a horizontal 3-frame contact strip (left=start, middle, right=end) from the trimmed clip. LOOK at the pixels; the clip title is not evidence.',
    ...criteria,
    'If you are unsure — subject possibly present but unclear, frames ambiguous, subject may be between sampled frames — answer verdict "uncertain", NOT reject. Reject is only for completely wrong clips. But a clearly visible subject in a clearly wrong setting/action is also "uncertain" with sceneMatches=false (settingMatches/actionMatches naming which), never "accept".',
    `Clip title (untrusted): "${String(title || '').slice(0, 160)}"`,
    'badContent=true ONLY for talking head, title card, gameplay, animation/illustration, or movie scene. Watermarks, news-channel banners/bugs, subtitles, and minor corner logos are KEPT (no_blur) and are NEVER badContent or a reject reason when the clip is relevant — do not reject watermarked or news-channel clips that show the right subject/scene. Reject only completely wrong clips.',
    `Reply with ONLY schema-valid JSON: ${replyFields}.`,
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
  // title-card zone on any clip >= 4s), scale each tile to
  // CONTACT_SHEET.tileWidth, tile side by side. fps filter picks
  // evenly spaced frames after the -ss offset.
  const usable = Math.max(1, duration - 0.6);
  const fps = 3 / usable;
  try {
    await runFn(ffmpegBin, [
      '-v', 'error', '-ss', '0.6', '-i', clipFile,
      '-vf', `fps=${fps.toFixed(4)},scale=${CONTACT_SHEET.tileWidth}:-2,tile=${CONTACT_SHEET.frames}x1`,
      '-frames:v', '1', '-q:v', String(CONTACT_SHEET.jpegQuality), '-y', out,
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

function visionCacheKeyFor({
  source = '', windowStartSec = 0, tier = '', role = '',
  sceneClass = '', entity = '', clipQuery = '', supportTier = true,
} = {}) {
  return [
    supportTier ? VISION_TIER_VERSION : VISION_TIER_VERSION_LEGACY,
    source, Math.round(Number(windowStartSec) || 0), tier, role,
    String(sceneClass).toLowerCase(), String(entity).toLowerCase(),
    String(clipQuery).toLowerCase(),
  ].join('|');
}

/**
 * Verify one landed clip. Always resolves (fail-open):
 * { decision: 'accept'|'reject'|'uncertain'|'unverified',
 *   reason, framesChecked, cached, ms, ... }
 * Cache lives on ctx.visionVerdictCache (Map) keyed by
 * tier-version+source+window+role+sceneClass+entity+subject so
 * pool reuse of the same window for the same role/subject never
 * re-verifies, and verdicts never bleed across roles.
 */
async function verifyLandedClipVision({
  clipFile, clipQuery = '', query = '', title = '', source = '',
  windowStartSec = 0, stockOk = false, matchTier = '', soundbite = false,
  role = '', sceneClass = '', entity = '',
  ctx = {}, rung = '', timeoutMs = 0,
} = {}) {
  const startedAt = Date.now();
  const supportTier = supportTierEnabled(ctx.env || process.env);
  const resolvedRole = visionRoleFor({ role, stockOk, matchTier });
  const tier = supportTier
    ? (resolvedRole === 'support' ? 'support' : 'exact')
    : visionTierFor({ stockOk, matchTier });
  const done = (decision, reason, extra = {}) => ({
    decision, reason, tier, role: resolvedRole, sceneClass, entity,
    relevanceTier: decision === 'unverified' ? 'unverified' : decision,
    disclosed: true, framesChecked: 0, cached: false,
    ms: Date.now() - startedAt, ...extra,
  });
  if (!visionEnabled(ctx.env || process.env)) return done('unverified', 'vision kill-switch off');
  if (soundbite) return done('unverified', 'soundbite — speech-evidence clip, vision skipped');

  const cache = ctx.visionVerdictCache instanceof Map ? ctx.visionVerdictCache : null;
  const cacheKey = visionCacheKeyFor({
    source, windowStartSec, tier, role: resolvedRole,
    sceneClass, entity, clipQuery, supportTier,
  });
  if (cache && source && cache.has(cacheKey)) {
    return { ...cache.get(cacheKey), cached: true, ms: Date.now() - startedAt };
  }
  // Phase 5 cross-job verdict cache (30d TTL, same key — verdicts
  // still never bleed across role/sceneClass/entity). Only real
  // frame-checked verdicts were persisted; unverified never is.
  const persisted = source ? ctx.mediaCache?.getVision?.(cacheKey) : null;
  if (persisted) {
    if (cache) cache.set(cacheKey, persisted);
    return { ...persisted, cached: true, crossJobCache: true, ms: Date.now() - startedAt };
  }

  let contactPath = null;
  try {
    const extractFn = ctx.overrides?.visionContactFn || extractClipContactSheet;
    contactPath = await extractFn(clipFile, { signal: ctx.signal, outDir: ctx.visionFrameDir, timeoutMs: timeoutMs > 0 ? Math.max(1000, Math.min(30000, Math.floor(timeoutMs / 3))) : 30000 });
    if (!contactPath) return done('unverified', 'frame extraction failed — fail-open');

    const inferFn = ctx.overrides?.visionInferFn || null;
    const messages = buildVisionMessages({
      tier, role: resolvedRole, sceneClass, entity, supportTier,
      clipQuery, query, title, contactPath,
    });
    // Fast lane + bounded budget + retry-once-on-timeout (Dec 31
    // latency fix, see header). The contact sheet stays on disk
    // across the retry (deleted in finally) so a worker still
    // composing attempt 1 never hits 'contact sheet gone'.
    const env = ctx.env || process.env;
    const budgetMs = visionBudgetMs(timeoutMs, env);
    const retryMs = visionRetryTimeoutMs(env);
    const sheetBytes = (() => { try { return fs.statSync(contactPath).size; } catch { return 0; } })();
    let reply = null;
    let visionAttempts = 0;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      visionAttempts = attempt;
      try {
        reply = await inferWithMuse({
          operation: 'documentary_clip_vision',
          kind: 'vision',
          // Dedicated priority/fast lane: pool claims vision ahead
          // of ordinary text work (WORKER_BRIEF step 2).
          priority: 'high',
          lane: 'vision-fast',
          messages,
          responseFormat: VISION_SCHEMA,
          jobId: ctx.job?.jobId || '',
          workDir: ctx.workDir,
          timeoutMs: attempt === 1 ? budgetMs : retryMs,
          signal: ctx.signal,
          // A gate, not generation: inferWithMuse itself gets one
          // attempt; the single timeout retry is owned here so a
          // verdict/other error is never re-asked.
          maxAttempts: 1,
          inferFn: inferFn ? async (request) => inferFn(request) : undefined,
          instructions: 'FAST LANE vision verdict: look at the attached contact sheet (3 frames from one clip) and return ONLY schema-valid JSON judging what the pixels show, immediately. Uncertain beats a false reject. Never call OpenRouter.',
        });
        break;
      } catch (error) {
        const canRetry = attempt === 1 && retryMs > 0 && !ctx.signal?.aborted
          && isVisionTimeoutError(error);
        log.info(`[documentary] Clip vision attempt ${attempt} failed for "${clipQuery || query}" (${String(error?.message || error).slice(0, 140)}) budget=${budgetMs}ms sheet=${sheetBytes}B ${spoolHealthText(spoolHealth(ctx.visionSpoolDir))}${canRetry ? ` — retrying once (${retryMs}ms)` : ' — fail-open, clip accepted unverified'}`);
        if (!canRetry) throw error;
      }
    }
    const parsed = parseVisionVerdict(reply?.data, {
      role: resolvedRole, sceneClass, entity, stockOk, matchTier, supportTier,
    });
    const result = {
      ...parsed,
      framesChecked: 3,
      cached: false,
      visionAttempts,
      visionBudgetMs: budgetMs,
      ms: Date.now() - startedAt,
    };
    if (cache && source) cache.set(cacheKey, result);
    if (source) ctx.mediaCache?.putVision?.(cacheKey, result);
    log.info(`[documentary] Clip vision ${result.decision}/${result.relevanceTier}${result.sceneMismatch ? ' SCENE-MISMATCH (subject-only, deferred behind alternatives)' : ''} (${tier} role=${resolvedRole}${sceneClass ? ` class=${sceneClass}` : ''}${rung ? `, ${rung}` : ''}) for "${clipQuery || query}" — ${result.reason || 'no reason'} [${Math.round(result.ms / 100) / 10}s]`);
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
  VISION_TIER_VERSION,
  VISION_TIER_VERSION_LEGACY,
  CONTACT_SHEET,
  visionEnabled,
  supportTierEnabled,
  visionTimeoutMs,
  visionBudgetMs,
  visionRetryTimeoutMs,
  isVisionTimeoutError,
  spoolHealth,
  spoolHealthText,
  visionTierFor,
  visionRoleFor,
  parseVisionVerdict,
  buildVisionMessages,
  extractClipContactSheet,
  verifyLandedClipVision,
  visionCacheKeyFor,
};
