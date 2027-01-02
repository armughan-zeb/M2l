'use strict';

// Clip-supply fix helpers (Dec 31 diagnosis, HEAD 665a116): pure,
// deterministic budget/telemetry/research helpers. The elephant
// harness landed 1/6 not from IP throttling (Commons zero 429/403,
// CirrusSearch busy load-shedding; YouTube zero 403/429/bot) but
// from budget architecture: one shared zone deadline, Commons
// serial searches eating it, YouTube starved, vision/pool outside
// the deadline. These helpers encode the per-rung reserves so the
// ladder in adapters/documentary.js cannot re-starve a rung.

// Per-rung budget plan for one shot. Commons is capped ABSOLUTELY
// (measured costs, Dec 31 harness) so a researched YouTube slice
// is GUARANTEED even if Commons burns its whole cap:
//   YouTube path = extraction 35s + section download 15s +
//   probe/trim/gate 8s + vision 25s + finalize 8s = 91s.
//   Commons cap  = searches (12s each) + derivative download
//   (~25s) + trim/gate 8s; vision for a landed Commons clip is
//   charged to the remaining SHOT budget, not this cap (a landed
//   clip ends the ladder — it must not be squeezed unverified).
// With researched URLs: intro cap 75s (2 searches+download+trim,
// reserve 105s >= 91s path), mid cap 55s (reserve 95s), end cap
// 30s (1 search + small derivative; reserve 80s — end shots with
// researched URLs normally skip Commons entirely, so the actual
// YouTube slice is the full 110s). Without researched URLs
// Commons is the only clip source: cap intro 120 / mid 100 /
// end 70, leaving pool/generic/still a slice. Soundbites keep
// the whole budget (speech evidence has no generic fallback).
// Caps scale down proportionally if an operator sets a smaller
// zone budget than the measured-cost defaults.
const COMMONS_CAP_MS = {
  researched: { intro: 75000, mid: 55000, end: 30000 },
  unresearched: { intro: 120000, mid: 100000, end: 70000 },
};
const ZONE_DEFAULT_MS = { intro: 180000, mid: 150000, end: 110000 };
function rungBudgetPlan({ zone = 'mid', totalMs = 0, hasResearchedUrls = false, soundbite = false } = {}) {
  const total = Math.max(0, Number(totalMs) || 0);
  if (!total) return { commonsMs: 0, youtubeReserveMs: 0, commonsShare: 0 };
  if (soundbite) return { commonsMs: total, youtubeReserveMs: 0, commonsShare: 1 };
  const z = COMMONS_CAP_MS.researched[zone] ? zone : 'mid';
  const capTable = hasResearchedUrls ? COMMONS_CAP_MS.researched : COMMONS_CAP_MS.unresearched;
  const scale = Math.min(1, total / ZONE_DEFAULT_MS[z]);
  const commonsMs = Math.min(total, Math.floor(capTable[z] * scale));
  return {
    commonsMs,
    youtubeReserveMs: total - commonsMs,
    commonsShare: total ? commonsMs / total : 0,
  };
}

// Vision timeout inside remaining budget: min(60s, remaining -
// reserve). Returns 0 when there is no honest room to look — the
// caller accepts unverified DISCLOSED instead of overshooting.
function visionTimeoutForRemaining(remainingMs, { reserveMs = 2000, capMs = 60000 } = {}) {
  const remaining = Number(remainingMs);
  if (!Number.isFinite(remaining)) return capMs;
  const usable = Math.floor(remaining - reserveMs);
  if (usable < 5000) return 0;
  return Math.min(capMs, usable);
}

// Abort classification: a budget-cancelled candidate is NOT a dead
// candidate. pdfShotBudgetExceeded (rung deadline), AbortError /
// TimeoutError from a linked signal, and semaphore-acquire expiry
// are all abort-class; the candidate stays alive for other shots.
function isAbortClassError(error, signal = null) {
  if (signal && signal.aborted) return true;
  if (!error) return false;
  if (error.pdfShotBudgetExceeded || error.semaphoreAcquireAborted) return true;
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return true;
  return /\baborted\b|budget exceeded/i.test(String(error.message || ''));
}
function isBudgetAbortSignal(signal) {
  return Boolean(signal && signal.aborted
    && signal.reason && signal.reason.pdfShotBudgetExceeded);
}

// Research URL duration discipline: drop >900s outright, prefer
// <=600s, unknown duration fills only after known-good supply
// (durationSec is schema-required now; an omitted duration is
// deprioritised, never preferred over a known short clip).
function researchDurationTier(entry) {
  const dur = Number(typeof entry === 'object' ? entry?.durationSec ?? entry?.duration : 0) || 0;
  if (dur > 900) return 'drop';
  // Short supply (<=300s) is focused subject footage and, even
  // with section downloads, the cheapest candidate to evaluate;
  // it ranks first in mid/end. Intro may also use 300-600s
  // sources (more windows per source for the retention opening).
  if (dur > 0 && dur <= 300) return 'short';
  if (dur > 0 && dur <= 600) return 'preferred';
  if (dur > 600) return 'long';
  return 'unknown';
}
// Zone-aware ordering. Mid/end: short (<300s) strictly first,
// then <=600s, then long, unknown last (an unknown duration can
// still be a >900s match-filter skip after a 35s extraction).
// Intro: short and preferred interleave by input order (both are
// intro-grade supply; rotation within the merged tier spreads
// shots across sources), then long, then unknown. >900s always
// dropped. Stable within tier so per-shot rotation survives.
function orderResearchUrls(entries, { zone = '' } = {}) {
  const rank = (zone === 'mid' || zone === 'end')
    ? { short: 0, preferred: 1, long: 2, unknown: 3, drop: 4 }
    : { short: 0, preferred: 0, long: 1, unknown: 2, drop: 3 };
  return (Array.isArray(entries) ? entries : [])
    .map((entry, index) => ({ entry, index, tier: researchDurationTier(entry) }))
    .filter((x) => x.tier !== 'drop')
    .sort((a, b) => (rank[a.tier] - rank[b.tier]) || (a.index - b.index))
    .map((x) => x.entry);
}

// YouTube section-download plan (his go-ahead, Dec 31): download
// only the candidate window range instead of the full file.
// Span covers the primary window plus alternate windows
// (frame-gate/vision reject) so a reject does not force a fresh
// extraction: 35-60s ranged section (Jan 2 evening spec).
// Start: chapter/subtitle-chosen start when metadata is cached,
// else deterministic intro-skip scaled by known duration
// (>=60s: 10s in, 30-60s: 5s, short/unknown: 0 — a section past
// the end of a short video would manufacture a miss). Soundbites
// never section (phrase alignment needs audio context and the
// merged audio+video section is the historical audio-only trap;
// ffprobe hasVideo gate still guards every landed file).
// Returns null for full download.
function youtubeSectionPlan({ durationSec = 0, clipDur = 8, soundbite = false, chosenStartSec = null } = {}) {
  if (soundbite) return null;
  const clip = Math.max(2, Number(clipDur) || 8);
  const dur = Number(durationSec) || 0;
  // Jan 2 evening spec: ranged section span 35-60s (primary +
  // alternate windows for vision re-tests live inside it).
  const spanSec = Math.max(35, Math.min(60, clip * 2 + 18));
  let startSec;
  if (Number.isFinite(Number(chosenStartSec)) && chosenStartSec !== null) {
    startSec = Math.max(0, Number(chosenStartSec));
  } else if (dur >= 60) startSec = 10;
  else if (dur >= 30) startSec = 5;
  else startSec = 0;
  if (dur > 0) {
    // Never start so late the primary window cannot fit.
    startSec = Math.min(startSec, Math.max(0, dur - clip - 0.5));
  }
  const endSec = dur > 0 ? Math.min(dur, startSec + spanSec) : startSec + spanSec;
  if (endSec - startSec < Math.min(clip, 2)) return null;
  return {
    startSec: Math.round(startSec * 10) / 10,
    endSec: Math.round(endSec * 10) / 10,
    spanSec: Math.round((endSec - startSec) * 10) / 10,
  };
}

// Per-shot rotation: the same research list in the same order for
// every shot meant every shot burned its candidate cap on the same
// head URLs. Rotate deterministically by shot index so distinct
// shots start at distinct candidates; ranking still applies after.
function rotateForShot(list, shotIndex) {
  const arr = Array.isArray(list) ? [...list] : [];
  if (arr.length < 2) return arr;
  const k = ((Math.floor(Number(shotIndex) || 0) % arr.length) + arr.length) % arr.length;
  return arr.slice(k).concat(arr.slice(0, k));
}

// Telemetry: ONE outcome per rung per shot. Raw attempts keep full
// provenance, but the yield summary must not double-record a rung
// (miss + error + skipped for one rung inflated miss counts).
// Priority: landed > vision-rejected > error > budget > skipped >
// miss. Classes separate budget/skipped from genuine misses.
function classifyAttemptOutcome(outcome) {
  const text = String(outcome || '').toLowerCase();
  if (text.startsWith('landed') || text.includes('tier accept')) return 'landed';
  if (text.includes('vision-rejected') || text.includes('scene-mismatch')) return 'vision-rejected';
  if (text.startsWith('error')) return 'error';
  if (text.startsWith('skipped')) return 'skipped';
  if (text.includes('budget')) return 'budget';
  if (text.includes('skipped:')) return 'skipped';
  return 'miss';
}
const OUTCOME_PRIORITY = { landed: 6, 'vision-rejected': 5, error: 4, budget: 3, skipped: 2, miss: 1 };
function summarizeRungAttempts(mediaReport) {
  const counts = {};
  for (const report of Array.isArray(mediaReport) ? mediaReport : []) {
    const bestByRung = new Map();
    for (const attempt of report?.clipAttempts || []) {
      const rung = String(attempt?.rung || '');
      if (!rung) continue;
      const cls = classifyAttemptOutcome(attempt?.outcome);
      const prev = bestByRung.get(rung);
      if (!prev || OUTCOME_PRIORITY[cls] > OUTCOME_PRIORITY[prev]) bestByRung.set(rung, cls);
    }
    for (const [rung, cls] of bestByRung) {
      const key = `${rung}:${cls}`;
      counts[key] = (counts[key] || 0) + 1;
    }
  }
  return counts;
}

// Commons API error classification BY CODE: only CirrusSearch
// busy / maxlag are busy (load-shedding, HTTP 200). Every other
// API error code is a plain failure — the old any-error->busy rule
// paused Commons build-wide for unrelated errors.
function classifyCommonsApiError(code) {
  const c = String(code || '').toLowerCase();
  if (c.includes('cirrussearch-too-busy') || c === 'maxlag' || c.includes('too-busy')) return 'busy';
  return 'failed';
}

// Pool cut plan (Jan 2 evening spec): up to 3 non-overlapping
// cuts per source INCLUDING the origin cut, skip first/last 8%
// of the raw, gap between cuts >= max(10s, clipDur*1.5), pooled
// reuse <= 1/3 of video shots film-wide.
const POOL_MAX_CUTS_PER_SOURCE = 3;
function poolGapSec(clipDur) { return Math.max(10, (Number(clipDur) || 0) * 1.5); }
function poolFirstStartSec({ durationSec = 0, clipDur = 8, originStartSec = 0 } = {}) {
  const dur = Number(durationSec) || 0;
  const originEnd = (Number(originStartSec) || 0) + (Number(clipDur) || 0);
  return Math.max(dur * 0.08, originEnd + poolGapSec(clipDur));
}
function poolWindowFits({ durationSec = 0, clipDur = 8, startSec = 0 } = {}) {
  const dur = Number(durationSec) || 0;
  return startSec >= dur * 0.08 - 0.001
    && startSec + (Number(clipDur) || 0) <= dur * 0.92 + 0.001;
}
function poolReuseCap(plannedVideoCount = 0) {
  return Math.floor((Number(plannedVideoCount) || 0) / 3);
}

// Vision-rejected candidate identity (Jan 2 proof defect 1): a
// candidate vision already REJECTED (or scene-mismatch judged)
// for a shot must never land later in that shot via a fail-open
// path — budget-exhausted unverified accept, vision-queue expiry,
// stock skip-vision, library/pool reuse. Identity is the
// CANDIDATE (source URL / video id), not the window: the proof
// job rejected an archive temple-carving at two windows, then a
// third, never-judged window of the SAME source landed
// unverified when the budget ran out. Unverified accept is only
// for never-judged candidates.
function candidateIdentityKeys(candidate = {}) {
  const keys = [];
  const source = String(candidate.source || candidate.url || '').trim().toLowerCase()
    .replace(/\/+$/, '');
  if (source) keys.push(`src:${source}`);
  const videoId = String(candidate.videoId || '').trim();
  if (videoId) keys.push(`id:${videoId}`);
  const identifier = String(candidate.identifier || '').trim();
  if (identifier) keys.push(`id:${identifier}`);
  return keys;
}
function markVisionRejectedCandidate(set, candidate) {
  if (!set) return set;
  for (const key of candidateIdentityKeys(candidate)) set.add(key);
  return set;
}
function isVisionRejectedCandidate(set, candidate) {
  if (!set || !set.size) return false;
  return candidateIdentityKeys(candidate).some((key) => set.has(key));
}

// Archive minimum slice (Jan 2 proof defect 5): the archive rung
// repeatedly started with ~2s of shot budget left (YouTube +
// Commons + vision rejects burned it) and recorded
// miss:budget attempts=0 without ever searching. The ladder
// reserves this slice from earlier rungs; if vision rejects
// still ate it, the shot deadline extends by exactly the
// shortfall (bounded, once per shot, disclosed in attempts) so
// archive attempts actually happen. 30s = search (~5s) +
// metadata + one bounded download/trim; vision for a landed
// archive candidate is charged to the same slice by attemptRung.
const ARCHIVE_MIN_SLICE_MS = 30000;
function archiveMinSlicePlan({ remainingMs = 0, minSliceMs = ARCHIVE_MIN_SLICE_MS } = {}) {
  const min = Math.max(0, Number(minSliceMs) || 0);
  const remaining = Number(remainingMs);
  if (!min || !Number.isFinite(remaining)) return { extensionMs: 0, sliceMs: min };
  // Sub-second shortfall is rounding, not a starved rung.
  const extensionMs = remaining >= min - 999 ? 0 : Math.ceil(min - remaining);
  return { extensionMs, sliceMs: Math.max(min, remaining) };
}

module.exports = {
  candidateIdentityKeys,
  markVisionRejectedCandidate,
  isVisionRejectedCandidate,
  ARCHIVE_MIN_SLICE_MS,
  archiveMinSlicePlan,
  POOL_MAX_CUTS_PER_SOURCE,
  poolGapSec,
  poolFirstStartSec,
  poolWindowFits,
  poolReuseCap,
  rungBudgetPlan,
  visionTimeoutForRemaining,
  isAbortClassError,
  isBudgetAbortSignal,
  researchDurationTier,
  orderResearchUrls,
  youtubeSectionPlan,
  COMMONS_CAP_MS,
  rotateForShot,
  classifyAttemptOutcome,
  summarizeRungAttempts,
  classifyCommonsApiError,
};
