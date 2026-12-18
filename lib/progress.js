'use strict';

// Shared CMS progress reporter, modelled on the documentary engine:
// stage-prefixed true-stage messages, percent tied to real work and
// monotonic, counts done/total, throttled so the CMS is not spammed
// (stage change, percent change, or 2.5s heartbeat), advancing flag so
// keepalives/failures never masquerade as progress. jobRunner forwards
// these to the CMS progress/heartbeat/outbox path in real time.
function createProgressReporter(onProgress, {prefix = '', intervalMs = 2500} = {}) {
  let lastPct = -1, lastAt = 0, lastMessage = '';
  function emit(pct, message, advancing = true, force = false) {
    const clamped = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
    const monotonic = advancing ? Math.max(clamped, lastPct) : clamped;
    const now = Date.now();
    const full = prefix ? `${prefix} ${message}` : message;
    if (!force && full === lastMessage) return false;
    if (!force && monotonic <= lastPct && now - lastAt < intervalMs) return false;
    lastPct = Math.max(lastPct, monotonic);
    lastAt = now; lastMessage = full;
    onProgress?.(monotonic, full, advancing);
    return true;
  }
  return {
    stage(pct, message) { return emit(pct, message, true, true); },
    // Count-based progress inside a stage span: base..base+span.
    count(base, span, done, total, label, extra = '') {
      const safeTotal = Math.max(1, Number(total) || 1);
      const safeDone = Math.max(0, Math.min(safeTotal, Number(done) || 0));
      const pct = base + Math.round((safeDone / safeTotal) * span);
      return emit(pct, `${label} ${safeDone}/${safeTotal}${extra ? ' · ' + extra : ''}`,
        true, safeDone >= safeTotal);
    },
    heartbeat(pct, message) { return emit(pct, message, false); },
    fail(pct, stage, error) {
      return emit(pct, `Failed at ${stage}: ${String(error?.message || error).slice(0, 180)}`,
        false, true);
    },
    get lastPct() { return lastPct; }
  };
}

module.exports = {createProgressReporter};
