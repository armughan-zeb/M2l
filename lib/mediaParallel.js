'use strict';

// Phase 4 (Dec 31 media-speed plan §5.1/5.3/5.10): parallel shot
// lanes + speculative still. Pure helpers only — the ladder in
// adapters/documentary.js owns all I/O. Bounds are sized for the
// 1.5-shared-core VM: 3 network/inference-bound shot lanes, and
// per-resource semaphores (ffmpeg 2, Commons search 2, vision 2,
// still search 2) so CPU and rate-limited backends never see the
// full lane width. YouTube extraction pacing stays global (10s)
// in paceYoutubeExtraction. Kill-switch:
// MUSE_DOCUMENTARY_MEDIA_LANES=1 restores sequential resolution.

const { mapLimit } = require('./parallel');

const MAX_MEDIA_LANES = 3;
const SEMAPHORE_CAPS = { ffmpeg: 2, commons: 2, vision: 2, still: 2 };
// Speculative-still start delays by zone (plan §5.3): the still
// search overlaps the clip ladder so a deadline expiry already has
// a still ready instead of paying search+download serially after
// the ladder. Delays re-scaled to the measured-cost zone budgets
// (intro 180s / mid 150s / end 110s): start halfway through the
// ladder, leaving >=55s of overlap for still search+download
// while not wasting a still search on shots whose clip lands in
// the first half. Ladder exhaustion starts the still immediately
// regardless of the timer, so early misses never wait it out.
const SPECULATIVE_STILL_DELAY_MS = { intro: 90000, mid: 60000, end: 30000 };

function envFlagOff(value) {
  return ['0', 'off', 'false', 'no'].includes(String(value ?? '').trim().toLowerCase());
}

// Lane count: default 3, clamped 1..3 (VM CPU/memory safety — a
// larger env value never widens past the proven bound), 1 =
// sequential kill-switch behaviour.
function mediaLanes(env = process.env) {
  const raw = env?.MUSE_DOCUMENTARY_MEDIA_LANES;
  if (raw === undefined || raw === '') return MAX_MEDIA_LANES;
  if (envFlagOff(raw)) return 1;
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(MAX_MEDIA_LANES, n);
}

// Semaphore cap for one resource: env may only lower it (tests /
// emergency), never raise past the plan bound.
function semaphoreCap(name, env = process.env) {
  const bound = SEMAPHORE_CAPS[name] || 1;
  const raw = env?.[`MUSE_DOCUMENTARY_${String(name).toUpperCase()}_LANES`];
  if (raw === undefined || raw === '') return bound;
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(bound, n);
}

// Speculative-still delay for a zone, or null when disabled.
// MUSE_DOCUMENTARY_SPECULATIVE_STILL=0 disables;
// MUSE_DOCUMENTARY_SPEC_STILL_DELAY_MS overrides every zone
// (tuning/tests).
function speculativeStillDelayMs(zone, env = process.env) {
  if (envFlagOff(env?.MUSE_DOCUMENTARY_SPECULATIVE_STILL)
    && String(env?.MUSE_DOCUMENTARY_SPECULATIVE_STILL ?? '').trim() !== '') return null;
  const override = env?.MUSE_DOCUMENTARY_SPEC_STILL_DELAY_MS;
  if (override !== undefined && override !== '') {
    const n = Number(override);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  return SPECULATIVE_STILL_DELAY_MS[zone] ?? SPECULATIVE_STILL_DELAY_MS.mid;
}

const ZONE_ORDER = { intro: 0, mid: 1, end: 2 };

// Scheduling order for parallel lanes: intro shots first (their
// media carries retention and the highest attempt rate), then
// mid, then end; shot index order inside each zone. Results are
// still recorded per shot index, so the manifest order is
// deterministic regardless of completion order. Sequential mode
// (lanes=1) never reorders — callers pass the original order.
function orderIndicesForLanes(indices, shots) {
  return [...indices].sort((a, b) => {
    const za = ZONE_ORDER[shots[a]?.clipZone] ?? 1;
    const zb = ZONE_ORDER[shots[b]?.clipZone] ?? 1;
    return (za - zb) || (a - b);
  });
}

// Run fn(index) over indices with bounded lanes. Deterministic:
// results align with the INPUT order (mapLimit), one failure
// settles independently and never cancels siblings. lanes=1 is a
// plain sequential loop in input order.
async function runShotLanes(indices, lanes, fn) {
  const cap = Math.max(1, Math.min(Number(lanes) || 1, MAX_MEDIA_LANES));
  if (cap === 1) {
    const results = [];
    for (const idx of indices) {
      try { results.push({ status: 'fulfilled', value: await fn(idx) }); }
      catch (reason) { results.push({ status: 'rejected', reason }); }
    }
    return { results, stats: { concurrency: 1, maxInFlight: indices.length ? 1 : 0, items: indices.length } };
  }
  return mapLimit(indices, cap, (idx) => fn(idx));
}

// Synchronous candidate claim: check-and-add with no await between,
// so parallel lanes can never both download the same candidate.
// Returns true when this caller owns the claim. Claims persist for
// the build on success/failure alike (dead/used sets carry the
// same verdict); release() exists for the frame-gate-reject path
// where the source stays available to other shots.
function claimCandidate(claimed, key) {
  if (!key || claimed.has(key)) return false;
  claimed.add(key);
  return true;
}

// --- Timing model (harness) --------------------------------------
// Honest MODEL, not a measurement: list-scheduling simulation of
// per-shot ladder durations over N lanes, floored by the shared
// resource constraints (YouTube pacing starts, ffmpeg/vision/
// Commons work over their semaphore caps). Inputs come from
// recorded/assumed per-shot timings; the harness labels output
// modelled and never presents it as a real job time.
function simulateMediaTiming({
  shotDurationsMs = [], lanes = MAX_MEDIA_LANES,
  ytExtractions = 0, ytPacingMs = 10000,
  ffmpegWorkMs = 0, visionWorkMs = 0, commonsWorkMs = 0,
} = {}) {
  const durations = shotDurationsMs.map((d) => Math.max(0, Number(d) || 0));
  const sequentialMs = durations.reduce((a, b) => a + b, 0);
  const cap = Math.max(1, Math.min(Number(lanes) || 1, MAX_MEDIA_LANES));
  const laneFreeAt = new Array(cap).fill(0);
  for (const d of durations) {
    let earliest = 0;
    for (let l = 1; l < cap; l += 1) if (laneFreeAt[l] < laneFreeAt[earliest]) earliest = l;
    laneFreeAt[earliest] += d;
  }
  const laneMakespanMs = Math.max(0, ...laneFreeAt);
  const floors = {
    laneMakespanMs,
    ytPacingFloorMs: Math.max(0, (Math.max(0, ytExtractions) - 1)) * Math.max(0, ytPacingMs),
    ffmpegFloorMs: Math.ceil(Math.max(0, ffmpegWorkMs) / SEMAPHORE_CAPS.ffmpeg),
    visionFloorMs: Math.ceil(Math.max(0, visionWorkMs) / SEMAPHORE_CAPS.vision),
    commonsFloorMs: Math.ceil(Math.max(0, commonsWorkMs) / SEMAPHORE_CAPS.commons),
  };
  const parallelMs = Math.max(...Object.values(floors));
  return {
    modelled: true,
    shots: durations.length,
    lanes: cap,
    sequentialMs,
    parallelMs,
    speedup: parallelMs > 0 ? Math.round((sequentialMs / parallelMs) * 100) / 100 : 0,
    floors,
  };
}

module.exports = {
  MAX_MEDIA_LANES,
  SEMAPHORE_CAPS,
  SPECULATIVE_STILL_DELAY_MS,
  mediaLanes,
  semaphoreCap,
  speculativeStillDelayMs,
  orderIndicesForLanes,
  runShotLanes,
  claimCandidate,
  simulateMediaTiming,
};
