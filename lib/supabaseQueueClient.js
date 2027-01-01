'use strict';

/**
 * Direct Supabase production queue client for Muse workers (`M2l`).
 *
 * Uses built-in Node fetch (zero external deps) and its OWN circuit breaker so
 * a down/offline CMS laptop or tunnel never blocks workers from claiming jobs,
 * sending heartbeats, uploading finished MP4s to Google Drive, and completing
 * jobs directly against Supabase.
 *
 * When a Muse VM cannot reach `*.supabase.co` directly (egress block / DNS),
 * automatically falls back to the CMS relay (`/api/muse/agent/supabase-queue`)
 * with a 5-minute cooldown before re-probing direct mode — still using atomic
 * Postgres SKIP LOCKED claiming and ZERO Google Sheets reads.
 *
 * Config precedence:
 *   1. Env vars: MUSE_SUPABASE_URL, MUSE_SUPABASE_QUEUE_URL, MUSE_SUPABASE_ANON_KEY
 *   2. Saved .muse-agent.json `supabaseQueue` (auto-synced from CMS heartbeat)
 */

const { createCircuitBreaker, circuitBreakerBudgets } = require('./circuitBreaker');
const log = require('./log');

const DEFAULT_TIMEOUT_MS = 30000;
const DIRECT_PROBE_TIMEOUT_MS = 8000;
const DIRECT_COOLDOWN_MS = 5 * 60 * 1000;

const supabaseBreaker = createCircuitBreaker(circuitBreakerBudgets({
  MUSE_CIRCUIT_BREAKER_OPEN_MS: 10000,
  MUSE_CIRCUIT_BREAKER_MAX_OPEN_MS: 60000,
  ...process.env
}));

// The CMS relay leg gets its OWN breaker (Dec 30, 2026): when direct
// Supabase egress is blocked and the CMS tunnel is down too, every
// claim used to pay a full relay timeout with nothing counting the
// failures. Keyed by relay hostname inside this breaker.
const relayBreaker = createCircuitBreaker(circuitBreakerBudgets({
  MUSE_CIRCUIT_BREAKER_OPEN_MS: 10000,
  MUSE_CIRCUIT_BREAKER_MAX_OPEN_MS: 60000,
  ...process.env
}));

// Remember when direct Supabase egress timed out on this VM so we go straight
// to the relay without paying an 8s timeout penalty on every single poll tick.
const directCooldownUntilByUrl = new Map();

function redactSecrets(msg) {
  return String(msg || '')
    .replace(/muse_[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .slice(0, 400);
}

function resolveSupabaseQueueConfig(configMod) {
  const saved = (configMod && typeof configMod.loadConfig === 'function') ? (configMod.loadConfig().supabaseQueue || {}) : {};
  const envEnabled = process.env.MUSE_SUPABASE_QUEUE_ENABLED;
  const url = String(process.env.MUSE_SUPABASE_URL || saved.url || '').trim().replace(/\/+$/, '');
  const publishableKey = String(process.env.MUSE_SUPABASE_ANON_KEY || process.env.MUSE_SUPABASE_PUBLISHABLE_KEY || saved.publishableKey || '').trim();
  const functionUrl = String(
    process.env.MUSE_SUPABASE_QUEUE_URL || saved.functionUrl || (url ? `${url}/functions/v1/muse-queue` : '')
  ).trim();
  const relayPath = String(saved.relayPath || '/api/muse/agent/supabase-queue').trim() || '/api/muse/agent/supabase-queue';
  const enabledFlag = envEnabled === '0' || envEnabled === 'false'
    ? false
    : (envEnabled === '1' || envEnabled === 'true' ? true : saved.enabled === true);
  return {
    enabled: Boolean(enabledFlag && functionUrl && publishableKey),
    url,
    functionUrl,
    publishableKey,
    relayPath
  };
}

function isConfigured(configMod) {
  return resolveSupabaseQueueConfig(configMod).enabled;
}

function syncFromHeartbeat(configMod, incoming) {
  if (!incoming || typeof incoming !== 'object' || !configMod || typeof configMod.saveConfig !== 'function') {
    return { changed: false };
  }
  const current = configMod.loadConfig().supabaseQueue || {};
  const next = incoming.enabled === true && incoming.functionUrl && incoming.publishableKey
    ? {
        enabled: true,
        url: String(incoming.url || '').trim().replace(/\/+$/, ''),
        functionUrl: String(incoming.functionUrl || '').trim(),
        publishableKey: String(incoming.publishableKey || '').trim(),
        relayPath: String(incoming.relayPath || '/api/muse/agent/supabase-queue').trim() || '/api/muse/agent/supabase-queue'
      }
    : { enabled: false };

  const changed = current.enabled !== next.enabled
    || current.functionUrl !== next.functionUrl
    || current.publishableKey !== next.publishableKey
    || current.url !== next.url
    || current.relayPath !== next.relayPath;

  if (changed) {
    directCooldownUntilByUrl.delete(current.functionUrl);
    directCooldownUntilByUrl.delete(next.functionUrl);
    configMod.saveConfig({ supabaseQueue: next });
    if (next.enabled) {
      log.info(`[SupabaseQueue] Auto-configured queue at ${next.functionUrl} (0 Sheets reads, laptop-off ready)`);
    } else if (current.enabled) {
      log.info('[SupabaseQueue] Direct queue disabled by CMS heartbeat');
    }
  }
  return { changed, config: next };
}

function hostKey(url) {
  try { return new URL(String(url)).hostname || 'supabase-queue'; }
  catch { return 'supabase-queue'; }
}

function createSupabaseQueueClient({
  functionUrl,
  publishableKey,
  token,
  relayUrl = '',
  breaker = supabaseBreaker,
  relayBreaker: relayBrk = relayBreaker,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  directProbeTimeoutMs = DIRECT_PROBE_TIMEOUT_MS,
  directCooldownMs = DIRECT_COOLDOWN_MS,
  cooldownMap = directCooldownUntilByUrl
} = {}) {
  if (!functionUrl) throw new Error('Supabase queue functionUrl is required');
  if (!publishableKey) throw new Error('Supabase publishableKey is required');
  if (!token) throw new Error('Muse worker token is required');
  const host = hostKey(functionUrl);
  let lastTransport = '';

  async function postOnce(targetUrl, headers, payload, reqTimeoutMs) {
    const response = await fetchImpl(targetUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(Math.max(2000, Number(reqTimeoutMs) || DEFAULT_TIMEOUT_MS))
    });
    const data = await response.json().catch(() => ({}));
    return { response, data };
  }

  function toHttpError(op, response, data) {
    const err = new Error(redactSecrets(data?.error || `Supabase queue ${op} failed (${response.status})`));
    err.status = response.status;
    err.code = data?.code || '';
    err.reason = data?.reason || '';
    return err;
  }

  async function call(op, body = {}, reqTimeoutMs = timeoutMs) {
    const payload = { op, ...body };
    const directCooldownUntil = cooldownMap.get(functionUrl) || 0;
    const directAllowed = !relayUrl || Date.now() >= directCooldownUntil;

    if (directAllowed && (!breaker || breaker.allow(host))) {
      try {
        const directTimeout = relayUrl ? Math.min(Number(reqTimeoutMs) || timeoutMs, directProbeTimeoutMs) : reqTimeoutMs;
        const { response, data } = await postOnce(
          functionUrl,
          {
            apikey: publishableKey,
            'Content-Type': 'application/json',
            Connection: 'close',
            'X-Muse-Token': token
          },
          payload,
          directTimeout
        );
        cooldownMap.delete(functionUrl);
        lastTransport = 'direct';
        if (!response.ok) throw toHttpError(op, response, data);
        breaker?.noteSuccess(host);
        return data;
      } catch (err) {
        // Real HTTP 4xx answers came from Supabase itself — never mask them behind relay.
        if (typeof err?.status === 'number' && err.status < 500 && err.status !== 408 && err.status !== 429) {
          breaker?.noteSuccess(host);
          throw err;
        }
        // Exactly ONE failure note per call (Dec 30, 2026): a direct
        // 5xx used to noteFailure in the try AND again here, tripping
        // the breaker after 2 calls instead of the configured 3.
        breaker?.noteFailure(host, redactSecrets(err?.message || err));
        if (!relayUrl) throw err;
        cooldownMap.set(functionUrl, Date.now() + directCooldownMs);
      }
    } else if (!relayUrl) {
      throw breaker.openError(host, 'Supabase queue');
    }

    // Fallback relay through CMS domain (still atomic Postgres SKIP LOCKED, 0 Sheets reads).
    // Relay breaker (Dec 30, 2026): a down CMS tunnel fails fast here
    // instead of paying a full timeout per claim. The error says the
    // queue is INVISIBLE, not empty — a claim failure must never read
    // as "no work queued".
    const relayHost = hostKey(relayUrl);
    if (relayBrk && !relayBrk.allow(relayHost)) {
      const open = relayBrk.openError(relayHost, 'the CMS relay');
      open.message += ' — backend queue is invisible (not empty); claiming resumes when a transport answers';
      throw open;
    }
    try {
      const { response, data } = await postOnce(
        relayUrl,
        {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Connection: 'close',
          'X-Muse-Agent-Key': token
        },
        payload,
        reqTimeoutMs
      );
      lastTransport = 'relay';
      if (!response.ok) throw toHttpError(op, response, data);
      relayBrk?.noteSuccess(relayHost);
      return data;
    } catch (err) {
      if (typeof err?.status === 'number' && err.status < 500 && err.status !== 408 && err.status !== 429) {
        relayBrk?.noteSuccess(relayHost);
      } else {
        relayBrk?.noteFailure(relayHost, redactSecrets(err?.message || err));
      }
      throw err;
    }
  }

  return {
    functionUrl,
    relayUrl,
    getLastTransport: () => lastTransport,
    claimNext({ leaseSeconds = 600, videoMode = null, preferJobId = null, pollState = null } = {}) {
      return call('claim', { leaseSeconds, videoMode, preferJobId, pollState });
    },
    heartbeat({ jobId, leaseToken, stage = '', progress = null, detail = '', leaseSeconds = 600 } = {}) {
      return call('heartbeat', { jobId, leaseToken, stage, progress, detail, leaseSeconds });
    },
    complete({ jobId, leaseToken, result = {} } = {}) {
      return call('complete', { jobId, leaseToken, result });
    },
    fail({ jobId, leaseToken, error = 'Worker execution failed', transient = true, retryAfterSeconds = null } = {}) {
      return call('fail', { jobId, leaseToken, error: redactSecrets(error), transient, retryAfterSeconds });
    },
    workerHeartbeat(meta = {}) {
      return call('worker-heartbeat', { meta });
    },
    fetchStockKeys() {
      return call('stock-keys', {});
    }
  };
}

module.exports = {
  resolveSupabaseQueueConfig,
  isConfigured,
  syncFromHeartbeat,
  createSupabaseQueueClient,
  supabaseBreaker
};
