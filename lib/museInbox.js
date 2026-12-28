'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { writeJsonAtomic } = require('./config');
const { bridgeRoot } = require('./museInference');
const { sleep } = require('./sleep');
const { retryDelayMs } = require('./cmsRetry');
const { repairJsonText } = require('./jsonRepair');

const REQUEST_ID = /^[a-f0-9]{32}$/;
const PROBE_OPERATION = 'muse.inbox_probe';
const RECOVERY_CHECK = 'muse.inference_check';
const isDiagnostic = op => op === PROBE_OPERATION || op === RECOVERY_CHECK;
const REPORT_INTERVAL_MS = 60000;
const PROBE_WALL_MS = 120000;
// Real inference requests get a much longer transport wait than probes.
// The 2-minute probe wall was applied to ALL requests, and it failed large
// requests terminally: a grounded 12-scene query plan takes a resident
// worker ~10 minutes to compose, so the daemon recorded "Muse inference
// failed" while the worker's good answer was still being written. The
// request wall is a deadline, never a delay — a fast answer still ends the
// wait early, and it never exceeds the request's own expiry. Env
// MUSE_INBOX_REQUEST_WALL_MS overrides; default 900000 (15 min).
const REQUEST_WALL_MS = (() => {
  const raw = Number(process.env.MUSE_INBOX_REQUEST_WALL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 900000;
})();
// Marker the spool transport (scripts/muse-inference-spool.cjs) prints when
// the resident worker is not running. A request that fails this way must
// stay pending for the host hook — it is not a failed answer.
const TRANSPORT_UNAVAILABLE = 'MUSE_TRANSPORT_UNAVAILABLE';
// Cooldown after a transport-unavailable failure: stop picking up new
// requests for this long instead of spawn-looping a dead transport.
const TRANSPORT_UNAVAILABLE_COOLDOWN_MS = 30000;
// A worker heartbeat older than this means the pool is not live (same
// threshold the spool transport uses to report MUSE_TRANSPORT_UNAVAILABLE).
const POOL_HEARTBEAT_MAX_AGE_MS = 90000;
// After the spool reports the pool dead, a fresh heartbeat alone does not
// reopen the readiness gate for this long: the report came from an actual
// transport attempt, so it outranks a heartbeat file (which a stale
// writer can keep fresh). A real answer reopens the gate immediately.
const TRANSPORT_DEAD_MEMORY_MS = 5 * 60000;

// Live state shared by the resident inbox and the readiness gate (same
// module, so the gate the daemon consults before claiming can see it
// without a caller change). Real-request answers are the liveness proof:
// workers refuse inbox probes (token echo) and a probe is NOT a liveness
// signal, so the gate must not depend on one. The inbox records the last
// real answer it delivered and the last time the spool transport reported
// the pool dead (exit 3).
const residentLiveness = {
  inboxStarted: false,
  lastRealAnswerAt: 0,
  transportDeadAt: 0,
};

function spoolDirFor(env = process.env) {
  // Same resolution rule as scripts/muse-inference-spool.cjs, so the
  // inbox and the transport agree on where the pool lives.
  const explicit = String(env.MUSE_INFERENCE_SPOOL_DIR || '').trim();
  if (explicit) return explicit;
  try { return path.join(bridgeRoot(env), '..', 'inference-spool'); }
  catch { return path.join(process.cwd(), 'inference-spool'); }
}

function poolHeartbeatStatus(dir, now = Date.now()) {
  // Youngest heartbeat across all pool workers (worker-alive-<id>.json,
  // plus the legacy single-worker file). Infinity when no heartbeat
  // exists or none parses — the pool is not provably live.
  let youngest = Infinity;
  let newestUpdatedAt = 0;
  let found = false;
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return { ageMs: Infinity, updatedAt: 0 }; }
  for (const entry of entries) {
    if (entry !== 'worker-alive.json' && !/^worker-alive-[A-Za-z0-9._-]+\.json$/.test(entry)) continue;
    try {
      const updatedAt = Number(JSON.parse(fs.readFileSync(path.join(dir, entry), 'utf8'))?.updatedAt);
      if (!Number.isFinite(updatedAt)) continue;
      found = true;
      if (updatedAt > newestUpdatedAt) newestUpdatedAt = updatedAt;
      youngest = Math.min(youngest, now - updatedAt);
    } catch { /* unreadable heartbeat — ignore it */ }
  }
  return { ageMs: found ? youngest : Infinity, updatedAt: found ? newestUpdatedAt : 0 };
}

function poolHeartbeatAgeMs(dir, now = Date.now()) {
  return poolHeartbeatStatus(dir, now).ageMs;
}

function operation(row) {
  return String(row.operation || row.kind || 'unspecified').slice(0, 100);
}

function ageMs(row, now) {
  return Math.max(0, Math.round(now - (Number(row.created_at) * 1000 || now)));
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return null; }
}

function pendingRequests(root, now = Date.now()) {
  return fs.readdirSync(root).filter(id => REQUEST_ID.test(id)).map(id => {
    const dir = path.join(root, id);
    if (fs.existsSync(path.join(dir, 'response.json'))) return null;
    const request = readJson(path.join(dir, 'request.json'));
    if (request?.id !== id || !(Number(request.expires_at) * 1000 > now)) return null;
    // A live claim means another answerer owns this request — the daemon
    // must not compose a duplicate (2026-11-21, job a42a1b7b: the daemon,
    // the pool and hook-woken agents all raced the same visual_review
    // requests and all but the fastest were refused "already answered").
    // An expired claim releases it back to the pool: the bridge resets
    // the state on read, but this direct scan must not strand it.
    if (request.state === 'claimed') {
      if (Number(request.claim_expires_at) * 1000 > now) return null;
    } else if (request.state !== 'pending') {
      return null;
    }
    return request;
  }).filter(Boolean).sort((a, b) => a.expires_at - b.expires_at);
}

async function pendingSummary(root, jobId, owner = process.env.MUSE_INBOX_OWNER || 'local-user') {
  const start = Date.now();
  const ids = (await fs.promises.readdir(root)).filter(id => REQUEST_ID.test(id));
  const rows = [];
  let next = 0;
  async function scan() {
    while (next < ids.length) {
      const id = ids[next++];
      const dir = path.join(root, id);
      try {
        await fs.promises.access(path.join(dir, 'response.json'));
        continue;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      try {
        const row = JSON.parse(await fs.promises.readFile(path.join(dir, 'request.json'), 'utf8'));
        if (row.id === id && row.owner_id === owner && row.state === 'pending' &&
            String(row.job_id || '') === String(jobId) && Number(row.expires_at) * 1000 > Date.now()) {
          rows.push(row);
        }
      } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(16, ids.length) }, scan));
  rows.sort((a, b) => Number(a.created_at) - Number(b.created_at));
  return { rows, elapsedMs: Date.now() - start };
}

const RESIDENT_CLAIMANT = 'resident-inbox';

function validateAgainstJsonSchema(value, schema, label = 'response') {
  if (!schema || typeof schema !== 'object') return;
  const type = schema.type;
  if (type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`${label} does not match the schema (expected object)`);
    }
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!(key in value)) throw new Error(`${label} does not match the schema (missing required field "${key}")`);
      }
    }
    if (schema.properties && typeof schema.properties === 'object') {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (key in value) validateAgainstJsonSchema(value[key], propSchema, `${label}.${key}`);
      }
    }
  } else if (type === 'array') {
    if (!Array.isArray(value)) throw new Error(`${label} does not match the schema (expected array)`);
    if (schema.items) {
      value.forEach((item, index) => validateAgainstJsonSchema(item, schema.items, `${label}[${index}]`));
    }
  } else if (type === 'string') {
    if (typeof value !== 'string') throw new Error(`${label} does not match the schema (expected string)`);
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
      throw new Error(`${label} does not match the schema (invalid enum value)`);
    }
  } else if (type === 'number' || type === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`${label} does not match the schema (expected ${type})`);
    }
  } else if (type === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(`${label} does not match the schema (expected boolean)`);
  }
}

async function completeLocally(root, request, reply, claimant = RESIDENT_CLAIMANT) {
  const dir = path.join(root, request.id);
  const requestPath = path.join(dir, 'request.json');
  const responsePath = path.join(dir, 'response.json');
  if (fs.existsSync(responsePath)) {
    throw new Error(`Muse answer rejected: request ${request.id} is already answered`);
  }
  const current = readJson(requestPath);
  if (!current || current.id !== request.id) {
    throw new Error(`Muse answer rejected: request ${request.id} not found`);
  }
  if (current.state === 'answered') {
    throw new Error(`Muse answer rejected: request ${request.id} is already answered`);
  }
  if (current.owner_id && request.owner_id && current.owner_id !== request.owner_id) {
    throw new Error(`Muse answer rejected: owner mismatch for ${request.id}`);
  }

  let content = reply?.content;
  const errorText = String(reply?.error || '').trim();
  const format = current.response_format || request.response_format || {};
  if (!errorText && (format.type === 'json_schema' || format.type === 'json_object')) {
    let parsed = content;
    if (typeof content === 'string') {
      try { parsed = JSON.parse(content); }
      catch {
        // Same deterministic repair as the spool lane (fences, prose,
        // trailing commas, truncation) before rejecting the answer.
        const repaired = repairJsonText(content);
        try { parsed = JSON.parse(repaired); }
        catch { throw new Error('Muse answer rejected: content does not match the schema (invalid JSON)'); }
      }
    }
    const schema = format.json_schema?.schema || format.schema;
    if (schema) validateAgainstJsonSchema(parsed, schema);
    content = typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
  } else if (content !== undefined && content !== null && typeof content !== 'string') {
    content = JSON.stringify(content);
  }

  const nowSec = Date.now() / 1000;
  writeJsonAtomic(responsePath, {
    id: request.id,
    owner_id: current.owner_id || request.owner_id || 'local-user',
    claimant,
    ...(errorText ? { error: errorText } : { content: String(content ?? '') }),
    answered_at: nowSec
  }, { mode: 0o600 });
  writeJsonAtomic(requestPath, {
    ...current,
    state: errorText ? 'failed' : 'answered',
    answered_at: nowSec,
    claimant
  }, { mode: 0o600 });
}

async function claimLocally(root, request, claimant = RESIDENT_CLAIMANT, leaseSeconds = 900) {
  const dir = path.join(root, request.id);
  const requestPath = path.join(dir, 'request.json');
  if (fs.existsSync(path.join(dir, 'response.json'))) return false;
  const current = readJson(requestPath);
  if (!current || current.id !== request.id) return false;
  if (current.owner_id && request.owner_id && current.owner_id !== request.owner_id) return false;
  const nowSec = Date.now() / 1000;
  if (Number(current.expires_at) <= nowSec) return false;
  if (current.state === 'claimed' && current.claimant !== claimant && Number(current.claim_expires_at) > nowSec) {
    return false;
  }
  if (!['pending', 'claimed'].includes(current.state)) return false;
  writeJsonAtomic(requestPath, {
    ...current,
    state: 'claimed',
    claimant,
    claimed_at: nowSec,
    claim_expires_at: nowSec + Math.max(30, Number(leaseSeconds) || 900)
  }, { mode: 0o600 });
  return true;
}

async function releaseLocally(root, request, claimant = RESIDENT_CLAIMANT) {
  try {
    const requestPath = path.join(root, request.id, 'request.json');
    const current = readJson(requestPath);
    if (!current || current.state !== 'claimed') return;
    if (claimant && current.claimant && current.claimant !== claimant) return;
    const next = { ...current, state: 'pending' };
    delete next.claimant;
    delete next.claimed_at;
    delete next.claim_expires_at;
    writeJsonAtomic(requestPath, next, { mode: 0o600 });
  } catch {
    // Best-effort: the lease lapses on its own.
  }
}

function startResidentInbox({ root, answer, concurrency = 8, pollMs = 1000, logger = console, onExpiryLimit,
  complete = completeLocally, claim = claimLocally, release = releaseLocally,
  owner = process.env.MUSE_INBOX_OWNER || 'local-user',
  transportUnavailableCooldownMs = TRANSPORT_UNAVAILABLE_COOLDOWN_MS } = {}) {
  const running = new Map();
  const handled = new Map();
  // Requests this inbox holds a live bridge claim for (id -> row), released
  // on completion, transport failure, or shutdown.
  const claimed = new Map();
  // Requests whose claim was lost to another answerer (id -> earliest retry
  // timestamp): a lost claim means someone else owns the row, so retrying
  // every poll would spawn a claim call per second for nothing.
  const claimRetryAfter = new Map();
  let lastReport = Date.now();
  const expiredCounts = new Map();
  const activity = new Map();
  const observed = new Map();
  const statusFile = path.join(root, 'resident-status.json');
  let stopped = false;
  let lastStatus = 0;
  let refill;
  let consecutiveExpiries = 0;
  residentLiveness.inboxStarted = true;
  // The spool transport exits 3 with this marker when the resident worker
  // is not running. That is NOT a failed request: the request must stay
  // pending so the host hook can still answer it. While the transport is
  // down, stop picking up new requests for a cooldown instead of
  // spawn-looping a dead transport once a second.
  let transportUnavailableUntil = 0;
  const isTransportUnavailable = error =>
    error?.code === 3 || String(error?.message || '').includes(TRANSPORT_UNAVAILABLE);

  const tick = () => {
    if (stopped) return;
    const now = Date.now();
    for (const [id, expiry] of handled) if (expiry <= now) handled.delete(id);
    const pending = pendingRequests(root, now).filter(request => request.owner_id === owner);
    pending.sort((a, b) => Number(operation(b).startsWith('scriptit.')) - Number(operation(a).startsWith('scriptit.')) ||
      a.expires_at - b.expires_at);
    const counts = new Map();
    for (const row of pending) {
      const op = operation(row);
      const entry = counts.get(op) || { pending: 0, oldestMs: 0 };
      entry.pending += 1;
      entry.oldestMs = Math.max(entry.oldestMs, ageMs(row, now));
      counts.set(op, entry);
      const first = observed.get(row.id);
      if (!first) observed.set(row.id, {
        row: { operation: row.operation, kind: row.kind, job_id: row.job_id, expires_at: row.expires_at },
        warned: false
      });
      if (first && !first.warned && ageMs(row, now) >= 60000) {
        first.warned = true;
        logger.warn(`Muse inbox request ${row.id} (${op}) for ${row.job_id || 'diagnostics'} has waited ${ageMs(row, now)}ms`);
      }
    }
    const pendingIds = new Set(pending.map(row => row.id));
    for (const [id, { row }] of observed) {
      if (pendingIds.has(id)) continue;
      const dir = path.join(root, id);
      const state = readJson(path.join(dir, 'request.json'))?.state;
      if (state === 'answered' || fs.existsSync(path.join(dir, 'response.json'))) {
        observed.delete(id);
        continue;
      }
      if (now >= row.expires_at * 1000) {
        observed.delete(id);
        const op = operation(row);
        expiredCounts.set(op, (expiredCounts.get(op) || 0) + 1);
        logger.warn(`Muse inbox request ${id} (${op}) expired for ${row.job_id || 'diagnostics'}`);
        if (!isDiagnostic(op) && ++consecutiveExpiries === 3) onExpiryLimit?.();
        continue;
      }
      // Still inside its wall but no longer pending: it is claimed by
      // another answerer (a claim hides the row from pendingRequests).
      // Keep observing it — it returns to pending when the claim lapses,
      // or counts as expired at its wall. Deleting the entry here would
      // lose the expiry entirely.
      if (state === 'claimed') continue;
      observed.delete(id);
    }
    if (now - lastReport >= REPORT_INTERVAL_MS) {
      const operations = new Set([...counts.keys(), ...activity.keys(), ...expiredCounts.keys()]);
      const metrics = [...operations].map(op => {
        const latencies = (activity.get(op) || []).sort((a, b) => a - b);
        const percentile = p => latencies[Math.ceil(latencies.length * p) - 1] ?? null;
        return {
          operation: op, ...(counts.get(op) || { pending: 0, oldestMs: 0 }),
          answered: latencies.length, p50Ms: percentile(.5), p95Ms: percentile(.95),
          expiredTotal: expiredCounts.get(op) || 0
        };
      });
      if (metrics.length) logger.info('Muse inbox metrics: ' + JSON.stringify({ concurrency, inFlight: running.size, metrics }));
      activity.clear();
      lastReport = now;
    }
    if (now - lastStatus >= 5000) {
      lastStatus = now;
      try {
        writeJsonAtomic(statusFile, {
          updatedAt: now, pending: pending.length, inFlight: running.size, concurrency,
          operations: Object.fromEntries(counts), expired: Object.fromEntries(expiredCounts),
          oldestMs: pending.reduce((age, row) => Math.max(age, ageMs(row, now)), 0),
          lastRealAnswerAt: residentLiveness.lastRealAnswerAt || null
        }, { mode: 0o600 });
      } catch (error) {
        logger.warn('Could not write Muse inbox status: ' + error.message);
      }
    }
    for (const request of pending) {
      if (running.size >= concurrency) break;
      if (handled.has(request.id)) continue;
      // A claim lost to another answerer is retried only after the backoff
      // — the other answerer owns the row until then.
      if ((claimRetryAfter.get(request.id) || 0) > now) continue;
      // The transport is down (resident worker not running): do not pick
      // up new requests — they stay pending for the host hook instead of
      // burning a spawn per second on a dead transport.
      if (now < transportUnavailableUntil) break;
      const expiresAt = request.expires_at * 1000;
      handled.set(request.id, expiresAt);
      // Probes are a 2-minute liveness check; real requests get the full
      // request wall so a multi-scene answer can finish composing.
      const wallMs = isDiagnostic(operation(request)) ? PROBE_WALL_MS : REQUEST_WALL_MS;
      const remainingMs = Math.min(wallMs, expiresAt - now);
      const timeoutMs = Math.floor(remainingMs - Math.min(20000, remainingMs / 3));
      if (timeoutMs <= 0) continue;
      const controller = new AbortController();
      running.set(request.id, controller);
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      logger.info(`Muse inbox picked up ${request.id} (${operation(request)}) after ${ageMs(request, now)}ms`);
      void (async () => {
        try {
          // Claim the request before composing: the hook can wake an agent
          // for the same pending row, and without a claim both answerers
          // race in complete_request (first-write-wins; the loser gets
          // "already answered"). A lost claim means another answerer owns
          // it — skip it instead of composing a duplicate.
          let owned;
          try {
            owned = await claim(root, request);
          } catch (claimError) {
            logger.warn(`Muse inbox could not claim ${request.id}: ${claimError.message} — leaving it pending`);
            handled.delete(request.id);
            claimRetryAfter.set(request.id, Date.now() + 60000);
            return;
          }
          if (!owned) {
            handled.delete(request.id);
            claimRetryAfter.set(request.id, Date.now() + 60000);
            return;
          }
          claimed.set(request.id, request);
          const content = await answer(request, { timeoutMs, signal: controller.signal });
          if (stopped || Date.now() >= expiresAt) return;
          if (controller.signal.aborted) throw new Error('Muse did not answer within the request budget');
          await complete(root, request, { content });
          consecutiveExpiries = 0;
          // A delivered REAL answer is the liveness proof the readiness
          // gate uses. Probes never count: workers refuse them (token
          // echo) and a refused probe proves nothing about inference.
          if (!isDiagnostic(operation(request))) residentLiveness.lastRealAnswerAt = Date.now();
          const op = operation(request);
          const latency = ageMs(request, Date.now());
          const samples = activity.get(op) || [];
          samples.push(latency);
          activity.set(op, samples);
          logger.info(`Muse inbox answered ${request.id} (${op}) in ${latency}ms`);
          if (latency > 60000) logger.warn(`Muse inbox request ${request.id} exceeded its 60-second answer target`);
        } catch (error) {
          if (stopped || Date.now() >= expiresAt) return;
          if (String(error?.message || '').includes('claimed by another worker')) {
            // The claim lapsed mid-composition and another answerer took
            // the row (or won the race despite the claim). Do NOT record a
            // failure: the request belongs to them now.
            logger.warn(`Muse inbox request ${request.id} is claimed by another worker — leaving it alone`);
            handled.delete(request.id);
            claimRetryAfter.set(request.id, Date.now() + 60000);
            return;
          }
          if (isTransportUnavailable(error)) {
            // The resident worker is not running. Leave the request pending
            // for the host hook and back off pickup for a cooldown — do NOT
            // record a failure: nothing about this request is wrong, and
            // failing it would destroy the hook fallback. Only record
            // transportDeadAt for REAL inference requests (not cold-boot
            // diagnostic probes while workers are still starting up).
            if (!isDiagnostic(operation(request))) {
              residentLiveness.transportDeadAt = Date.now();
            }
            transportUnavailableUntil = Date.now() + transportUnavailableCooldownMs;
            handled.delete(request.id);
            logger.warn(`Muse inbox transport unavailable for ${request.id} (${operation(request)}): ` +
              'resident worker not running — request left pending for the hook; pickup paused for ' +
              `${transportUnavailableCooldownMs / 1000}s`);
            return;
          }
          logger.warn(`Muse inbox request ${request.id} failed: ${error.message}`);
          const exhausted = operation(request) === 'saas_presenter_clips' &&
            /video[_ -](?:daily[_ -])?budget|quota|(?:video|generation) limit|credits exhausted|budget (?:exhausted|exceeded)/i.test(error.message);
          try { await complete(root, request, { error: exhausted ? 'Presenter video budget exhausted' : 'Muse inference failed for ' + request.id }); }
          catch (completionError) { logger.warn(`Could not record Muse request ${request.id} failure: ${completionError.message}`); }
        } finally {
          clearTimeout(timer);
          running.delete(request.id);
          // Release the claim (fire-and-forget): on success complete()
          // already cleared it, so this is a no-op; on failure or a dead
          // transport it frees the row for the hook at once instead of
          // waiting out the 900s lease.
          if (claimed.has(request.id)) {
            claimed.delete(request.id);
            void release(root, request);
          }
          // Refill a freed slot immediately instead of waiting for the next scan.
          if (!stopped && !refill) {
            refill = setImmediate(() => {
              refill = undefined;
              safeTick();
            });
          }
        }
      })();
    }
  };
  const safeTick = () => {
    try { tick(); } catch (error) { logger.warn('Muse inbox scan failed: ' + error.message); }
  };
  safeTick();
  const interval = setInterval(safeTick, pollMs);
  interval.unref?.();
  // Watch for new request directories as a fast path. Some filesystems do not
  // support watching reliably, and request.json can arrive after its directory,
  // so the periodic scan remains the authoritative fallback.
  let watcher;
  let scheduled;
  try {
    watcher = fs.watch(root, (_event, filename) => {
      if (filename && !REQUEST_ID.test(filename)) return;
      if (scheduled || stopped) return;
      scheduled = setTimeout(() => { scheduled = undefined; safeTick(); }, 25);
    });
    watcher.on('error', error => {
      logger.warn('Muse inbox watch failed; polling remains active: ' + error.message);
      watcher.close();
      watcher = undefined;
    });
    watcher.unref?.();
  } catch (error) {
    logger.warn('Muse inbox watch unavailable; polling remains active: ' + error.message);
  }
  return () => {
    stopped = true;
    clearInterval(interval);
    clearImmediate(refill);
    clearTimeout(scheduled);
    watcher?.close();
    for (const controller of running.values()) controller.abort();
    // Release every claim this inbox holds so the next dispatcher (or the
    // hook) can take the still-live rows at once instead of waiting out
    // the 900s lease.
    for (const row of claimed.values()) void release(root, row);
    claimed.clear();
    try { fs.rmSync(statusFile, { force: true }); } catch { /* status expires by timestamp */ }
  };
}

async function probeInbox(env = process.env, { timeoutMs = PROBE_WALL_MS, pollMs = 250, signal, checkInference = false } = {}) {
  if (signal?.aborted) throw new Error('Muse inbox probe cancelled');
  const root = bridgeRoot(env);
  const id = crypto.randomBytes(16).toString('hex');
  const directory = path.join(root, id);
  const file = path.join(directory, 'request.json');
  const start = Date.now();
  const a = crypto.randomInt(10, 100);
  const b = crypto.randomInt(10, 100);
  const expected = checkInference ? String(a + b) : 'MUSE_READY_' + crypto.randomBytes(6).toString('hex');
  const question = checkInference ? `What is ${a} plus ${b}? Return only the number.`
    : 'Reply with this exact text and nothing else: ' + expected;
  const request = {
    id, owner_id: env.MUSE_INBOX_OWNER || 'local-user', job_id: '', attempt_id: '', kind: 'text', operation: checkInference ? RECOVERY_CHECK : PROBE_OPERATION,
    state: 'pending', created_at: start / 1000, expires_at: (start + timeoutMs) / 1000,
    messages: [{ role: 'user', content: question }],
    instructions: 'This is a diagnostic request. Reply as plain text.',
    response_format: {}, max_tokens_hint: 40
  };
  writeJsonAtomic(file, request, { mode: 0o600 });
  while (!signal?.aborted && Date.now() < start + timeoutMs) {
    const reply = readJson(path.join(directory, 'response.json'));
    if (reply) {
      if (reply.error) throw new Error(`Muse inbox probe ${id} failed: ${String(reply.error).slice(0, 200)}`);
      if (String(reply.content || '').trim() !== expected) throw new Error(`Muse inbox probe ${id} returned an invalid answer`);
      return { id, elapsedMs: Date.now() - start };
    }
    await sleep(Math.min(pollMs, Math.max(0, start + timeoutMs - Date.now())), signal);
  }
  throw new Error(`Muse inbox probe ${id} did not receive an answer within ${timeoutMs}ms`);
}

function createInboxReadiness({ probe, onReady, onFailure, now = Date.now, spoolDir } = {}) {
  const refreshMs = 4 * 60000;
  const validMs = 5 * 60000;
  let readyUntil = 0;
  let checkAfter = 0;
  let failures = 0;
  let pending;
  let generation = 0;
  // Set by invalidate() (three consecutive real expiries): the gate must
  // not reopen on transport optimism alone — only a fresh real answer or
  // a passing probe clears it. A real answer clears it inline below.
  let needsFreshProof = false;
  let invalidatedAt = 0;

  function grantReadiness(current) {
    failures = 0;
    needsFreshProof = false;
    readyUntil = current + validMs;
    checkAfter = current + refreshMs;
  }

  async function isReady() {
    const current = now();
    // 1. A recent REAL answer is the liveness proof. Probes are refused
    // by workers (they will not echo tokens) and are NOT a liveness
    // signal, so a refused probe must never keep claims paused while
    // real inference is demonstrably working. No probe is filed here:
    // filing one only burns a worker turn on a refusal.
    if (residentLiveness.lastRealAnswerAt > invalidatedAt &&
        current - residentLiveness.lastRealAnswerAt < validMs) {
      grantReadiness(current);
      return true;
    }
    // 2. A live resident pool (fresh worker heartbeat) with no recent
    // transport-death report means inference is available: the first
    // real request is the proof, and a dead pool is detected within
    // seconds by the spool's own heartbeat check (exit 3), which closes
    // the gate again. Skipped after invalidate() until fresh proof, and
    // skipped when no inbox is running (unit tests, hook-only hosts).
    if (!needsFreshProof && residentLiveness.inboxStarted) {
      let dir = spoolDir;
      if (!dir) { try { dir = spoolDirFor(); } catch { dir = ''; } }
      const hb = dir ? poolHeartbeatStatus(dir, current) : { ageMs: Infinity, updatedAt: 0 };
      // If a newer worker heartbeat arrived AFTER transportDeadAt, workers
      // have restarted/recovered and the pool is live again; otherwise hold
      // the dead-transport memory window for stale heartbeats.
      const deadRecently = residentLiveness.transportDeadAt &&
        current - residentLiveness.transportDeadAt < TRANSPORT_DEAD_MEMORY_MS &&
        (!hb.updatedAt || hb.updatedAt <= residentLiveness.transportDeadAt);
      if (!deadRecently && hb.ageMs <= POOL_HEARTBEAT_MAX_AGE_MS) {
        grantReadiness(current);
        return true;
      }
    }
    // 3. Otherwise fall back to the probe: the hook path may still
    // answer it. This is the only path that files a probe, so a live
    // pool is never spammed with probes it will refuse.
    if (!pending && current >= checkAfter) {
      const started = generation;
      pending = Promise.resolve().then(() => probe({ needsFreshProof })).then(proof => {
        if (started !== generation) return false;
        grantReadiness(now());
        onReady(proof);
        return true;
      }, error => {
        if (started !== generation) return false;
        readyUntil = 0;
        failures += 1;
        checkAfter = now() + retryDelayMs(failures - 1, { baseMs: 5000, maxMs: 15000 });
        onFailure(error);
        return false;
      }).finally(() => { pending = undefined; });
    }
    if (current < readyUntil) return true;
    return pending ? await pending : false;
  }
  isReady.invalidate = () => {
    generation += 1;
    readyUntil = 0;
    checkAfter = 0;
    needsFreshProof = true;
    invalidatedAt = now();
  };
  return isReady;
}

module.exports = { startResidentInbox, probeInbox, pendingRequests, pendingSummary, completeLocally, claimLocally, releaseLocally, createInboxReadiness, poolHeartbeatAgeMs, spoolDirFor, POOL_HEARTBEAT_MAX_AGE_MS, PROBE_WALL_MS, REQUEST_WALL_MS,
  isResidentInboxRunning() {
    return Boolean(residentLiveness.inboxStarted);
  },
  // Test-only: reset the shared liveness state between readiness scenarios
  // in one process. Production never calls this.
  resetResidentLivenessForTests() {
    residentLiveness.inboxStarted = false;
    residentLiveness.lastRealAnswerAt = 0;
    residentLiveness.transportDeadAt = 0;
  } };
