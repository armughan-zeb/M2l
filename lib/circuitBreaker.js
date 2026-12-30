'use strict';

/**
 * Per-host circuit breakers — hierarchy P0 (Nov 30, 2026).
 *
 * The old media lane already had ad-hoc host cool-downs: one throttle
 * rested a host for 30s, doubling to 120s. What it did NOT have was a
 * breaker: nothing counted repeated failures, nothing named a host as
 * DOWN, and nothing stopped the third, fourth, fifth call into a wall. A host
 * that fails 3 times in a row is not "cooling down" — it is open, and
 * every further call into it is wasted budget. This module is that
 * breaker, as a first-class state machine:
 *
 *   closed    — calls flow; consecutive failures are counted.
 *   open      — 3 consecutive failures tripped it; calls fail fast
 *               (no network call is made) until the open window ends.
 *               The open window doubles per trip, capped.
 *   half-open — the window ended; exactly ONE trial call is allowed.
 *               It succeeds -> closed; it fails -> open again (longer).
 *
 * The breaker is the routing decision, not the rest: a tripped breaker
 * routes traffic to the next lane instead of retrying into a wall (the
 * adapter checks allow() before every engine call and skips a host
 * whose breaker is open). It never invents data and never disguises a
 * request — a bot check still cools the host down and switches source;
 * the breaker only counts the failure and, after 3 of them, stops
 * calling.
 *
 * State is visible: state(host) / snapshot() report closed/open/
 * half-open, failure count, trip count, and remaining open time, so
 * the health view (P4) and the log can name a dead host instead of
 * guessing. The breaker holds no network state and no timers of its
 * own — time is read from the injected `now` (default Date.now), so
 * tests drive it exactly.
 *
 * VM-only, no impersonation: the breaker changes WHEN a host is
 * called, never HOW — no --impersonate, no --extractor-args, no
 * curl-cffi anywhere.
 */

const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_OPEN_MS = 30000;
const DEFAULT_MAX_OPEN_MS = 120000;

function envInt(name, fallback, env = process.env) {
  const raw = Number(env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

function circuitBreakerBudgets(env = process.env) {
  return {
    failureThreshold: envInt('MUSE_CIRCUIT_BREAKER_FAILURES', DEFAULT_FAILURE_THRESHOLD, env),
    openMs: envInt('MUSE_CIRCUIT_BREAKER_OPEN_MS', DEFAULT_OPEN_MS, env),
    maxOpenMs: envInt('MUSE_CIRCUIT_BREAKER_MAX_OPEN_MS', DEFAULT_MAX_OPEN_MS, env),
  };
}

function createCircuitBreaker({
  failureThreshold = DEFAULT_FAILURE_THRESHOLD,
  openMs = DEFAULT_OPEN_MS,
  maxOpenMs = DEFAULT_MAX_OPEN_MS,
  now = () => Date.now(),
} = {}) {
  const threshold = Math.max(1, Math.floor(Number(failureThreshold) || DEFAULT_FAILURE_THRESHOLD));
  const baseOpenMs = Math.max(1000, Number(openMs) || DEFAULT_OPEN_MS);
  const capOpenMs = Math.max(baseOpenMs, Number(maxOpenMs) || DEFAULT_MAX_OPEN_MS);
  const hosts = new Map();

  function record(host) {
    const name = String(host || 'unknown');
    let rec = hosts.get(name);
    if (!rec) {
      rec = {
        host: name,
        failures: 0,
        trips: 0,
        state: 'closed',
        openedAtMs: 0,
        openMs: baseOpenMs,
        lastReason: '',
        trialInFlight: false,
      };
      hosts.set(name, rec);
    }
    return rec;
  }

  // The open window for the Nth trip (1-based): doubles per trip,
  // capped. The first trip rests the host for openMs; the second for
  // 2x; the third for 4x — a host that keeps failing stays out
  // longer, but never forever.
  function openMsForTrip(trips) {
    return Math.min(capOpenMs, baseOpenMs * (2 ** Math.max(0, trips - 1)));
  }

  function trip(rec, atMs, reason) {
    rec.trips += 1;
    rec.state = 'open';
    rec.openedAtMs = atMs;
    rec.openMs = openMsForTrip(rec.trips);
    rec.lastReason = String(reason || '').slice(0, 200);
    rec.trialInFlight = false;
  }

  function noteFailure(host, reason, atMs = now()) {
    const rec = record(host);
    if (rec.state === 'open') {
      // Calls are blocked while open, so a failure here can only come
      // from a trial that was already in flight when the trip landed
      // — it does not count and does not extend the window.
      return state(host, atMs);
    }
    if (rec.state === 'half-open') {
      // The trial failed: back to open, longer this time. The trial
      // is over either way.
      rec.trialInFlight = false;
      trip(rec, atMs, reason);
      return state(host, atMs);
    }
    rec.failures += 1;
    rec.lastReason = String(reason || '').slice(0, 200);
    if (rec.failures >= threshold) trip(rec, atMs, reason);
    return state(host, atMs);
  }

  function noteSuccess(host) {
    const rec = record(host);
    // A success closes the breaker from any state: the trial worked,
    // or a closed host answered. The failure count resets — a host
    // that answers is healthy, whatever it did before. The trip count
    // resets too (Dec 30, 2026): trips only ever grew, so after one
    // long outage (341 trips) every later flap jumped straight to the
    // max open window and the log named a stale lifetime trip count
    // instead of this outage's. Escalation is per-outage, not forever.
    rec.failures = 0;
    rec.trips = 0;
    rec.state = 'closed';
    rec.trialInFlight = false;
    return state(host);
  }

  // Is a call to this host allowed right now? Asking also advances
  // the state machine: an expired open window becomes half-open and
  // the caller holds the single trial slot until it reports back.
  function allow(host, atMs = now()) {
    const rec = record(host);
    if (rec.state === 'closed') return true;
    if (rec.state === 'open') {
      if (atMs - rec.openedAtMs >= rec.openMs) {
        rec.state = 'half-open';
        rec.trialInFlight = true;
        return true;
      }
      return false;
    }
    // half-open: exactly one trial at a time.
    if (rec.trialInFlight) return false;
    rec.trialInFlight = true;
    return true;
  }

  function state(host, atMs = now()) {
    const rec = record(host);
    // Report an expired open window as half-open — the next allow()
    // will promote it and take the trial slot.
    const effective = rec.state === 'open' && atMs - rec.openedAtMs >= rec.openMs
      ? 'half-open'
      : rec.state;
    return {
      host: rec.host,
      state: effective,
      failures: rec.failures,
      trips: rec.trips,
      remainingMs: rec.state === 'open'
        ? Math.max(0, rec.openMs - (atMs - rec.openedAtMs))
        : 0,
      openMs: rec.openMs,
      lastReason: rec.lastReason,
      openedAtMs: rec.openedAtMs,
    };
  }

  function snapshot(atMs = now()) {
    const out = {};
    for (const name of hosts.keys()) out[name] = state(name, atMs);
    return out;
  }

  function reset() {
    hosts.clear();
  }

  // The error a caller throws (or logs) when the breaker is open: it
  // names the host, the trip count, and the remaining window — and,
  // for the CMS, it reads as a transient transport failure so the
  // retry policy treats a down CMS as transient (never fatal).
  // Pass a displayName when the host's public name differs from its
  // key (the CMS breaker is keyed by hostname but must read as
  // "the CMS" so the transient classifier matches it).
  function openError(host, displayName, atMs = now()) {
    const st = state(host, atMs);
    const name = String(displayName || host || 'unknown');
    const error = new Error(
      `Could not reach ${name}: circuit open after ${st.trips} trip(s)` +
      `${st.lastReason ? ` (last failure: ${st.lastReason})` : ''} — ` +
      `${Math.ceil(st.remainingMs / 1000)}s left; not hammering a down host`,
    );
    error.code = 'CIRCUIT_OPEN';
    error.host = String(host || 'unknown');
    error.remainingMs = st.remainingMs;
    return error;
  }

  return { noteFailure, noteSuccess, allow, state, snapshot, reset, openError };
}

module.exports = {
  createCircuitBreaker,
  circuitBreakerBudgets,
  DEFAULT_FAILURE_THRESHOLD,
  DEFAULT_OPEN_MS,
  DEFAULT_MAX_OPEN_MS,
};
