'use strict';

/** Authenticated transport for the CMS Muse worker API. */

const { jsonRequest, uploadFile } = require('./httpClient');
const { isTransientCmsError, retryDelayMs, cmsRetryOptions } = require('./cmsRetry');
const { sleep } = require('./sleep');
const { createCircuitBreaker, circuitBreakerBudgets } = require('./circuitBreaker');

// CMS circuit breaker (hierarchy P0, Nov 30, 2026): the CMS flaps
// (502/530/524, tunnel down for hours) and the daemon polls it every
// few seconds — without a breaker, every poll hammers a dead tunnel
// for the full 30s fetch timeout. After 3 consecutive transport/5xx
// failures the breaker opens and calls fail fast with a clear message
// instead of waiting out the timeout; one trial call per window tests
// the water. A 4xx is an ANSWER from a live CMS, not a host failure,
// so it never counts. The open error reads as a transient transport
// failure ("Could not reach the CMS: ...") so the retry policy treats
// a down CMS as transient — never fatal, never a job killer. Shared
// across clients in this process: the daemon is one process talking to
// one CMS, and the breaker is the process's view of that host.
// Keep recovery probes on the bridge short enough to regain a claim slot
// after an outage. Media hosts use their own circuit-breaker budgets.
// Dec 30, 2026: the old 5s/15s window re-tripped ~341 times in one
// tunnel outage — a real network trial every 15s for hours, plus a
// breaker-bypassing health probe every 10s. 10s doubling to a 60s cap
// still notices recovery within a minute while cutting trial traffic
// ~4x; env overrides still win.
const cmsBreaker = createCircuitBreaker(circuitBreakerBudgets({
  MUSE_CIRCUIT_BREAKER_OPEN_MS: 10000,
  MUSE_CIRCUIT_BREAKER_MAX_OPEN_MS: 60000,
  ...process.env
}));

function cmsHost(baseUrl) {
  try {
    return new URL(String(baseUrl)).hostname || 'cms';
  } catch {
    return 'cms';
  }
}

function resetCmsBreaker() {
  cmsBreaker.reset();
}

function createClient({ baseUrl, token, breaker = cmsBreaker }) {
  if (!baseUrl) throw new Error('CMS URL is required');
  if (!token) throw new Error('Muse worker token is required');

  const host = cmsHost(baseUrl);
  const withBreaker = async (fn) => {
    if (!breaker.allow(host)) {
      // Reads as "Could not reach the CMS" so the retry policy
      // classifies a tripped breaker as TRANSIENT (never fatal):
      // a down CMS defers the job, it never kills it.
      throw breaker.openError(host, 'the CMS');
    }
    try {
      const result = await fn();
      breaker.noteSuccess(host);
      return result;
    } catch (error) {
      const status = error?.status;
      // Non-transient 4xx (400, 401, 403, 404, 409, 422) means the live
      // CMS answered; settle any half-open trial back to closed instead
      // of leaving trialInFlight wedged true forever. 408/429, 5xx, and
      // transport errors count as failures toward the breaker.
      if (typeof status === 'number' && status < 500 && status !== 408 && status !== 429) {
        breaker.noteSuccess(host);
      } else {
        breaker.noteFailure(host, error?.message || String(error));
      }
      throw error;
    }
  };
  const call = (pathname, options = {}) => withBreaker(
    () => jsonRequest(baseUrl, pathname, { ...options, token })
  );
  const jobPath = (jobId, suffix) => `/api/muse/agent/jobs/${encodeURIComponent(jobId)}${suffix || ''}`;

  const cmsReqTimeoutMs = Math.max(15000, Number(process.env.MUSE_CMS_TIMEOUT_MS) || 45000);
  const hbTimeoutMs = Math.max(15000, Number(process.env.MUSE_HEARTBEAT_TIMEOUT_MS) || cmsReqTimeoutMs);

  return {
    baseUrl,
    heartbeat(info = {}) {
      return call('/api/muse/agent/heartbeat', { method: 'POST', body: info, timeoutMs: hbTimeoutMs });
    },
    updateStatus(body = {}) {
      return call('/api/muse/agent/update-status', { method: 'POST', body, timeoutMs: cmsReqTimeoutMs });
    },
    driveCredentials() {
      return call('/api/muse/agent/drive-credentials', { timeoutMs: cmsReqTimeoutMs });
    },
    nextJob({ recoverClaim = false, resumeClaimsRequestId = '' } = {}) {
      const params = new URLSearchParams();
      if (recoverClaim) params.set('recoverClaim', '1');
      if (resumeClaimsRequestId) params.set('resumeClaimsRequestId', String(resumeClaimsRequestId));
      const qs = params.toString();
      return call('/api/muse/agent/jobs/next' + (qs ? `?${qs}` : ''), { timeoutMs: cmsReqTimeoutMs });
    },
    async probeHealth() {
      // Breaker-aware lightweight check (Dec 30, 2026): this used to
      // bypass the breaker entirely, and the watchdog called it every
      // 10s for the whole outage — hammering the dead tunnel the
      // breaker exists to rest, and never recording the failure, so
      // breaker state and reality disagreed. Now: an open breaker
      // means NO network call (the half-open trial is the probe); a
      // probe that does run settles the trial either way. Any <500
      // status (including 401 on unauthenticated /api/health) is a
      // live CMS answering and clears the breaker.
      if (!breaker.allow(host)) {
        const st = breaker.state(host);
        return { ok: false, skipped: 'circuit-open', remainingMs: st.remainingMs, trips: st.trips };
      }
      try {
        await jsonRequest(baseUrl, '/api/health', { timeoutMs: Math.min(10000, cmsReqTimeoutMs) });
        breaker.noteSuccess(host);
        return { ok: true };
      } catch (error) {
        const status = error?.status;
        if (typeof status === 'number' && status < 500 && status !== 408 && status !== 429) {
          breaker.noteSuccess(host);
          return { ok: true, status };
        }
        breaker.noteFailure(host, error?.message || String(error));
        return { ok: false, error: error?.message || String(error) };
      }
    },
    sync(jobId, snapshot) {
      return call(jobPath(jobId, '/sync'), { method: 'POST', body: snapshot, timeoutMs: cmsReqTimeoutMs });
    },
    // Live progress (Nov 10, 2026): the CMS used to show a stale stage
    // because the daemon only ever sent stage/progress/detail — the last
    // few daemon log lines travel with every progress call now, so the
    // job page shows what the worker is actually doing, not just a %.
    // `extra` is forward-compatible: unknown CMS fields are ignored by
    // the server, so a strict CMS simply drops `logs` and nothing breaks.
    progress(jobId, stage, progress, detail, advancing = true, extra = {}) {
      const body = { stage, progress, detail, advancing: advancing !== false };
      if (Array.isArray(extra.logs) && extra.logs.length) {
        body.logs = extra.logs.map(line => String(line).slice(0, 500)).slice(0, 50);
      }
      for (const [key, value] of Object.entries(extra || {})) {
        if (key !== 'logs' && value !== undefined) body[key] = value;
      }
      return call(jobPath(jobId, '/progress'), {
        method: 'POST',
        body,
        timeoutMs: Math.max(1000, Math.min(60000, Number(process.env.MUSE_PROGRESS_TIMEOUT_MS) || 45000))
      });
    },
    upload(jobId, kind, filePath) {
      if (!['video', 'thumbnail'].includes(kind)) throw new Error('Artifact kind must be video or thumbnail');
      // Fix 3(a): upload shares withBreaker() with call(), so an open
      // breaker fails fast with zero bytes sent, and a 4xx settles any
      // half-open trial cleanly back to closed.
      return withBreaker(() => uploadFile(baseUrl, jobPath(jobId, `/artifacts/${kind}`), filePath, {
        token,
        contentType: kind === 'video' ? 'video/mp4' : contentTypeFor(filePath),
        timeoutMs: Number(process.env.MUSE_UPLOAD_TIMEOUT_MS) || 30 * 60 * 1000
      }));
    },
    async complete(jobId, body) {
      const options = cmsRetryOptions();
      // CMS completion is idempotent for the same attempt. Retry its receipt
      // before falling back to resume, which may have to re-upload the master.
      for (let attempt = 0; ; attempt += 1) {
        try {
          const receipt = await call(jobPath(jobId, '/complete'), { method: 'POST', body });
          if (receipt.ok !== true) throw new Error('Could not reach the CMS API: missing completion receipt');
          return receipt;
        } catch (error) {
          if (attempt >= 2 || !isTransientCmsError(error)) throw error;
          await sleep(retryDelayMs(attempt, options));
        }
      }
    },
    fail(jobId, error, attempt) {
      return call(jobPath(jobId, '/fail'), { method: 'POST', body: { error, attempt } });
    }
  };
}

function contentTypeFor(filePath) {
  switch (String(filePath || '').toLowerCase().split('.').pop()) {
    case 'png': return 'image/png';
    case 'webp': return 'image/webp';
    default: return 'image/jpeg';
  }
}

async function publicStatus(baseUrl) {
  return jsonRequest(baseUrl, '/api/muse');
}

module.exports = { createClient, publicStatus, resetCmsBreaker, cmsBreaker };
