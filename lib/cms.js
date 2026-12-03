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
const cmsBreaker = createCircuitBreaker(circuitBreakerBudgets());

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

function createClient({ baseUrl, token }) {
  if (!baseUrl) throw new Error('CMS URL is required');
  if (!token) throw new Error('Muse worker token is required');

  const host = cmsHost(baseUrl);
  const call = async (pathname, options = {}) => {
    if (!cmsBreaker.allow(host)) {
      // Reads as "Could not reach the CMS" so the retry policy
      // classifies a tripped breaker as TRANSIENT (never fatal):
      // a down CMS defers the job, it never kills it.
      throw cmsBreaker.openError(host, 'the CMS');
    }
    try {
      const result = await jsonRequest(baseUrl, pathname, { ...options, token });
      cmsBreaker.noteSuccess(host);
      return result;
    } catch (error) {
      // A 4xx is the CMS answering — a live host with an opinion,
      // not a failure. Transport errors and 5xx count toward the
      // trip: three in a row opens the breaker.
      if (!(typeof error?.status === 'number' && error.status < 500)) {
        cmsBreaker.noteFailure(host, error?.message || String(error));
      }
      throw error;
    }
  };
  const jobPath = (jobId, suffix) => `/api/muse/agent/jobs/${encodeURIComponent(jobId)}${suffix || ''}`;

  const cmsReqTimeoutMs = Math.max(15000, Number(process.env.MUSE_CMS_TIMEOUT_MS) || 45000);
  const hbTimeoutMs = Math.max(15000, Number(process.env.MUSE_HEARTBEAT_TIMEOUT_MS) || cmsReqTimeoutMs);

  return {
    baseUrl,
    heartbeat(info = {}) {
      return call('/api/muse/agent/heartbeat', { method: 'POST', body: info, timeoutMs: hbTimeoutMs });
    },
    driveCredentials() {
      return call('/api/muse/agent/drive-credentials', { timeoutMs: cmsReqTimeoutMs });
    },
    nextJob({ recoverClaim = false } = {}) {
      return call('/api/muse/agent/jobs/next' + (recoverClaim ? '?recoverClaim=1' : ''), { timeoutMs: cmsReqTimeoutMs });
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
      // Fix 3(a): the upload goes through the circuit breaker like
      // call() does. It used to call uploadFile directly, so a dead CMS
      // got 3 full file re-sends per failed upload (httpClient retries)
      // instead of failing fast. An open breaker throws immediately
      // with no file bytes sent; a 4xx is an answer from a live CMS
      // and never counts, same as call().
      if (!cmsBreaker.allow(host)) {
        throw cmsBreaker.openError(host, 'the CMS');
      }
      return uploadFile(baseUrl, jobPath(jobId, `/artifacts/${kind}`), filePath, {
        token,
        contentType: kind === 'video' ? 'video/mp4' : contentTypeFor(filePath),
        timeoutMs: Number(process.env.MUSE_UPLOAD_TIMEOUT_MS) || 30 * 60 * 1000
      }).then(
        result => {
          cmsBreaker.noteSuccess(host);
          return result;
        },
        error => {
          if (!(typeof error?.status === 'number' && error.status < 500)) {
            cmsBreaker.noteFailure(host, error?.message || String(error));
          }
          throw error;
        }
      );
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
