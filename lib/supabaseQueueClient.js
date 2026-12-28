'use strict';

/**
 * Direct Supabase production queue client for Muse workers (`M2l`).
 *
 * Uses built-in Node fetch (zero external deps) and its OWN circuit breaker so
 * a down/offline CMS laptop or tunnel never blocks workers from claiming jobs,
 * sending heartbeats, uploading finished MP4s to Google Drive, and completing
 * jobs directly against Supabase.
 *
 * Config precedence:
 *   1. Env vars: MUSE_SUPABASE_URL, MUSE_SUPABASE_QUEUE_URL, MUSE_SUPABASE_ANON_KEY
 *   2. Saved .muse-agent.json `supabaseQueue` (auto-synced from CMS heartbeat)
 */

const { createCircuitBreaker, circuitBreakerBudgets } = require('./circuitBreaker');
const log = require('./log');

const DEFAULT_TIMEOUT_MS = 30000;
const supabaseBreaker = createCircuitBreaker(circuitBreakerBudgets({
  MUSE_CIRCUIT_BREAKER_OPEN_MS: 5000,
  MUSE_CIRCUIT_BREAKER_MAX_OPEN_MS: 30000,
  ...process.env
}));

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
  const enabledFlag = envEnabled === '0' || envEnabled === 'false'
    ? false
    : (envEnabled === '1' || envEnabled === 'true' ? true : saved.enabled === true);
  return {
    enabled: Boolean(enabledFlag && functionUrl && publishableKey),
    url,
    functionUrl,
    publishableKey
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
        publishableKey: String(incoming.publishableKey || '').trim()
      }
    : { enabled: false };

  const changed = current.enabled !== next.enabled
    || current.functionUrl !== next.functionUrl
    || current.publishableKey !== next.publishableKey
    || current.url !== next.url;

  if (changed) {
    configMod.saveConfig({ supabaseQueue: next });
    if (next.enabled) {
      log.info(`[SupabaseQueue] Auto-configured direct queue at ${next.functionUrl} (0 Sheets reads, laptop-off ready)`);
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
  breaker = supabaseBreaker,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS
} = {}) {
  if (!functionUrl) throw new Error('Supabase queue functionUrl is required');
  if (!publishableKey) throw new Error('Supabase publishableKey is required');
  if (!token) throw new Error('Muse worker token is required');
  const host = hostKey(functionUrl);

  async function call(op, body = {}, reqTimeoutMs = timeoutMs) {
    if (breaker && !breaker.allow(host)) {
      throw breaker.openError(host, 'Supabase queue');
    }
    try {
      const response = await fetchImpl(functionUrl, {
        method: 'POST',
        headers: {
          apikey: publishableKey,
          'Content-Type': 'application/json',
          'X-Muse-Token': token
        },
        body: JSON.stringify({ op, ...body }),
        signal: AbortSignal.timeout(Math.max(5000, Number(reqTimeoutMs) || DEFAULT_TIMEOUT_MS))
      });
      const data = await response.json().catch(() => ({}));
      if (response.status >= 500 || response.status === 408 || response.status === 429) {
        breaker?.noteFailure(host, data?.error || `HTTP ${response.status}`);
      } else {
        breaker?.noteSuccess(host);
      }
      if (!response.ok) {
        const err = new Error(redactSecrets(data?.error || `Supabase queue ${op} failed (${response.status})`));
        err.status = response.status;
        err.code = data?.code || '';
        err.reason = data?.reason || '';
        throw err;
      }
      return data;
    } catch (err) {
      if (typeof err?.status !== 'number') {
        breaker?.noteFailure(host, redactSecrets(err?.message || err));
      }
      throw err;
    }
  }

  return {
    functionUrl,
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
