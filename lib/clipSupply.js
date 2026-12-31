'use strict';

// Clip-supply fix helpers (Dec 31 diagnosis, HEAD 665a116): pure,
// deterministic budget/telemetry/research helpers. The elephant
// harness landed 1/6 not from IP throttling (Commons zero 429/403,
// CirrusSearch busy load-shedding; YouTube zero 403/429/bot) but
// from budget architecture: one shared zone deadline, Commons
// serial searches eating it, YouTube starved, vision/pool outside
// the deadline. These helpers encode the per-rung reserves so the
// ladder in adapters/documentary.js cannot re-starve a rung.

// Per-rung budget plan for one shot. Commons is capped so a
// researched YouTube slice is GUARANTEED: with researched URLs,
// Commons gets at most 50% of the zone budget (intro/mid) or 40%
// (end); YouTube keeps the rest. Without researched URLs Commons
// may use 75% (pool/still still get a slice). Soundbites keep the
// whole budget (speech evidence has no generic fallback).
function rungBudgetPlan({ zone = 'mid', totalMs = 0, hasResearchedUrls = false, soundbite = false } = {}) {
  const total = Math.max(0, Number(totalMs) || 0);
  if (!total) return { commonsMs: 0, youtubeReserveMs: 0, commonsShare: 0 };
  if (soundbite) return { commonsMs: total, youtubeReserveMs: 0, commonsShare: 1 };
  const share = hasResearchedUrls
    ? (zone === 'end' ? 0.40 : 0.50)
    : 0.75;
  const commonsMs = Math.floor(total * share);
  return { commonsMs, youtubeReserveMs: total - commonsMs, commonsShare: share };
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
  // Harness Dec 31: full download is mandatory (no sections),
  // so a 481s video is a 149MiB download that cannot land in a
  // zone budget. Short supply (<=300s) ranks first.
  if (dur > 0 && dur <= 300) return 'short';
  if (dur > 0 && dur <= 600) return 'preferred';
  if (dur > 600) return 'long';
  return 'unknown';
}
function orderResearchUrls(entries) {
  const rank = { short: 0, preferred: 1, long: 2, unknown: 3, drop: 4 };
  return (Array.isArray(entries) ? entries : [])
    .map((entry, index) => ({ entry, index, tier: researchDurationTier(entry) }))
    .filter((x) => x.tier !== 'drop')
    .sort((a, b) => (rank[a.tier] - rank[b.tier]) || (a.index - b.index))
    .map((x) => x.entry);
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

module.exports = {
  rungBudgetPlan,
  visionTimeoutForRemaining,
  isAbortClassError,
  isBudgetAbortSignal,
  researchDurationTier,
  orderResearchUrls,
  rotateForShot,
  classifyAttemptOutcome,
  summarizeRungAttempts,
  classifyCommonsApiError,
};
