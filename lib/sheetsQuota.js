'use strict';

/**
 * Sheets read-quota park + shared scan cache (Dec 28, 2026).
 *
 * Root cause of the daemon wedge/quota burn: receipt reconciliation
 * re-read every channel sheet (long + shorts, ~36 reads) every 60s
 * cycle, the Drive scan re-read the shared queue + channel sheets,
 * and autocontinue/fallback repeated the same reads — all against
 * one Google project's per-minute read quota, shared fleet-wide.
 * Once quota 429'd, every read still retried (3x in apiJson, plus a
 * per-channel scan retry), so the quota never recovered, scans ran
 * minutes long inside the single-threaded poll loop, no poll attempt
 * was stamped, and the watchdog restarted the daemon every ~7 min —
 * which re-ran the startup scan and burned more quota.
 *
 * Two mechanisms, process-wide so every pass shares them:
 *  1. Quota park: the first Sheets read-quota 429 parks ALL sheet
 *     reads for a backoff window (65s, doubling on consecutive
 *     parks, capped, + jitter). Parked reads fail fast locally with
 *     a typed transient error — zero network, zero quota burn — and
 *     resume automatically after the window. A successful read
 *     clears the consecutive-park count.
 *  2. Shared scan cache: scan-class reads (discovery, reconciliation)
 *     opt in with sharedScan and share one in-flight/result per
 *     spreadsheet+range for a short TTL across passes in the same
 *     cycle. Claim/lease/verification reads never opt in — they stay
 *     fresh, so claim discipline is unchanged.
 */

const DEFAULT_PARK_MS = 65_000;
const MAX_PARK_MS = 10 * 60_000;
const DEFAULT_CACHE_TTL_MS = 45_000;

let parkedUntilMs = 0;
let consecutiveParks = 0;
const scanCache = new Map(); // key -> { expiresAt, promise }

function isSheetsQuotaError(error) {
  if (!error) return false;
  if (error.code === 'SHEETS_QUOTA_PARKED') return true;
  const message = String(error.message || error);
  if (/quota exceeded/i.test(message) && /read requests|sheets\.googleapis/i.test(message)) return true;
  // Sheets API read quota surfaces as 429 RESOURCE_EXHAUSTED; a bare
  // 429 from sheets.googleapis.com is the same state. Drive-file 429s
  // (upload throttling) carry no sheets marker and are not parked here.
  if (error.status === 429 && /sheets|read requests|resource_exhausted/i.test(`${error.code || ''} ${message}`)) return true;
  return false;
}

function parkDelayMs() {
  const base = Math.max(1000, Number(process.env.MUSE_SHEETS_QUOTA_PARK_MS) || DEFAULT_PARK_MS);
  const step = Math.min(consecutiveParks, 4);
  return Math.min(MAX_PARK_MS, base * (2 ** step)) + Math.floor(Math.random() * 5000);
}

/** Record a quota 429: park sheet reads, return the typed error to throw. */
function noteSheetsQuotaError(error, nowMs = Date.now()) {
  if (error?.code === 'SHEETS_QUOTA_PARKED') return error;
  const delay = parkDelayMs();
  consecutiveParks += 1;
  parkedUntilMs = Math.max(parkedUntilMs, nowMs + delay);
  const parked = new Error(
    `Sheets read quota exhausted — sheet reads parked for ${Math.round(delay / 1000)}s (backoff, no quota burn); retry after the window`
  );
  parked.status = 429;
  parked.code = 'SHEETS_QUOTA_PARKED';
  parked.quotaParked = true;
  parked.retryAfterMs = delay;
  parked.parkedUntilMs = parkedUntilMs;
  parked.cause = error;
  return parked;
}

function sheetsQuotaParkedUntilMs() {
  return parkedUntilMs;
}

function sheetsQuotaParkRemainingMs(nowMs = Date.now()) {
  return Math.max(0, parkedUntilMs - nowMs);
}

/** Throw the typed parked error (no network) while the park is live. */
function assertSheetsReadsAllowed(nowMs = Date.now()) {
  const remaining = sheetsQuotaParkRemainingMs(nowMs);
  if (remaining <= 0) return;
  const parked = new Error(
    `Sheets read quota parked — ${Math.ceil(remaining / 1000)}s left in backoff window; read deferred, not failed`
  );
  parked.status = 429;
  parked.code = 'SHEETS_QUOTA_PARKED';
  parked.quotaParked = true;
  parked.retryAfterMs = remaining;
  parked.parkedUntilMs = parkedUntilMs;
  throw parked;
}

function noteSheetsReadSuccess() {
  consecutiveParks = 0;
}

/**
 * Shared scan read: one network read per key per TTL window, shared
 * in-flight. Only successes are cached; a failure (incl. quota park)
 * evicts immediately so the next cycle can retry after the window.
 */
async function sharedScanRead(key, fn, { ttlMs = null, nowMs = null } = {}) {
  const ttl = Math.max(0, Number(ttlMs ?? process.env.MUSE_SHEET_SCAN_CACHE_MS) || DEFAULT_CACHE_TTL_MS);
  const now = nowMs ?? Date.now();
  const hit = scanCache.get(key);
  if (hit && hit.expiresAt > now) return hit.promise;
  const promise = Promise.resolve().then(fn);
  scanCache.set(key, { expiresAt: now + ttl, promise });
  try {
    return await promise;
  } catch (error) {
    const current = scanCache.get(key);
    if (current && current.promise === promise) scanCache.delete(key);
    throw error;
  }
}

function clearSheetsQuotaState() {
  parkedUntilMs = 0;
  consecutiveParks = 0;
  scanCache.clear();
}

module.exports = {
  isSheetsQuotaError,
  noteSheetsQuotaError,
  assertSheetsReadsAllowed,
  noteSheetsReadSuccess,
  sheetsQuotaParkedUntilMs,
  sheetsQuotaParkRemainingMs,
  sharedScanRead,
  clearSheetsQuotaState,
  DEFAULT_PARK_MS,
  DEFAULT_CACHE_TTL_MS
};
