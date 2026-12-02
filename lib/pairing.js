'use strict';

/**
 * CMS worker pairing (Nov 30, 2026 — multi-VM onboarding).
 *
 * One VM = one worker. A fresh VM pairs by claiming the pairing code the
 * user generated in the CMS for its intended worker (AG2, AG3, ...):
 *
 *   POST /api/muse/pair/claim  { code, name, deviceId, platform, version, capabilities }
 *     -> { token, agent: { id, name, deviceId } }
 *
 * Rules this module enforces (the CLI in muse-agent.js calls it):
 * - Transient CMS failures (network down, timeout, 5xx) are retried with
 *   backoff, then fail LOUD with what to do next — never a silent hang,
 *   never a half-saved pairing.
 * - A wrong/expired/used code is terminal (4xx): fail fast, no retry,
 *   and say plainly that a fresh code is needed. Nothing is saved.
 * - The token is never logged or printed anywhere in this module; error
 *   messages carry only the CMS URL, the HTTP status, and the server's
 *   error text — never the code or the token.
 */

const { jsonRequest } = require('./httpClient');
const { createClient } = require('./cms');
const { isTransientCmsError, retryDelayMs } = require('./cmsRetry');
const { sleep } = require('./sleep');

const PAIR_CLAIM_PATH = '/api/muse/pair/claim';
const CODE_PATTERN = /^MUSE-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}$/;

/** Retry tunables, overridable from the environment (see .env.example). */
function pairRetryOptions(env = process.env) {
  const baseMs = Math.max(1, Math.floor(Number(env.MUSE_PAIR_RETRY_BASE_MS) || 2000));
  const maxMs = Math.max(baseMs, Math.floor(Number(env.MUSE_PAIR_RETRY_MAX_MS) || 30000));
  const maxAttempts = Math.max(1, Math.min(10, Math.floor(Number(env.MUSE_PAIR_RETRY_ATTEMPTS) || 3)));
  return { baseMs, maxMs, maxAttempts };
}

/** The code the CMS issues looks like MUSE-XXXX-XXXX. Anything else is almost certainly a paste error. */
function codeLooksValid(code) {
  return CODE_PATTERN.test(String(code || '').trim());
}

/**
 * Does the claimed agent match the worker the user named? Matches on the
 * agent id or the agent name, case-insensitive, ignoring spaces and
 * punctuation — so `--expect "Muse Agent 2"`, `--expect muse_ag2…` and the
 * short form `--expect AG2` all work when that is the worker the code
 * belongs to. (AG<N> is shorthand for the CMS worker named "Muse Agent
 * <N>".) An empty expectation always matches (no check requested).
 */
function normalizeWorkerRef(value) {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

function matchesExpected(agent, expected) {
  const want = normalizeWorkerRef(expected);
  if (!want) return true;
  if (!agent || typeof agent !== 'object') return false;
  const candidates = new Set([normalizeWorkerRef(agent.id), normalizeWorkerRef(agent.name)]);
  // The CMS worker named "Muse Agent <N>" is also "AG<N>".
  const nameMatch = normalizeWorkerRef(agent.name).match(/^museagent(\d+)$/);
  if (nameMatch) candidates.add(`ag${nameMatch[1]}`);
  return candidates.has(want);
}

function describeClaimFailure(error, baseUrl, attempts) {
  const message = String(error?.message || error || 'unknown error');
  const status = typeof error?.status === 'number' ? error.status : null;
  const suffix = 'Nothing was saved — this VM is still unpaired.';
  if (typeof status === 'number' && status >= 500) {
    return new Error(
      `The CMS answered with HTTP ${status} on every attempt (${attempts} attempts): ${message}. ` +
      `The CMS side is down or overloaded — wait a few minutes and re-run the pair command. ${suffix}`
    );
  }
  if (isTransientCmsError(error)) {
    return new Error(
      `Could not reach the CMS at ${baseUrl} after ${attempts} attempt(s): ${message}. ` +
      `Check the CMS URL and that this VM can reach the internet, then re-run the pair command. ${suffix}`
    );
  }
  if (/expir/i.test(message) || String(error?.code || '') === 'code_expired') {
    return new Error(
      `Pairing failed: the pairing code is expired (${message}). Codes last 24 hours. ` +
      `Generate a fresh pairing code in the CMS (Muse agents → the intended worker) and re-run the pair command with the new code. ${suffix}`
    );
  }
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return new Error(
      `Pairing failed: ${message}. The code is wrong, expired, or already used. ` +
      `Generate a fresh pairing code in the CMS (Muse agents → the intended worker) and re-run the pair command with the new code. ${suffix}`
    );
  }
  return new Error(`Pairing failed: ${message}. ${suffix}`);
}

/**
 * Claim a pairing code. Retries transient CMS failures only; a wrong or
 * expired code fails on the first attempt. Returns the CMS response
 * ({ token, agent }) on success. Throws a loud, actionable error otherwise.
 */
async function claimPairing({ baseUrl, code, name, deviceId, platform, version, capabilities }) {
  const { baseMs, maxMs, maxAttempts } = pairRetryOptions();
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const claimed = await jsonRequest(baseUrl, PAIR_CLAIM_PATH, {
        method: 'POST',
        body: { code, name, deviceId, platform, version, capabilities, endpoint: '' },
        timeoutMs: 30000
      });
      if (!claimed || typeof claimed !== 'object') {
        throw new Error('The CMS returned an unusable pairing response.');
      }
      if (claimed.error) {
        throw Object.assign(new Error(String(claimed.error)), {
          status: typeof claimed.status === 'number' ? claimed.status : 400,
          code: claimed.code
        });
      }
      if (!claimed.token || !claimed.agent) {
        throw new Error('The CMS did not return a worker credential.');
      }
      return claimed;
    } catch (error) {
      lastError = error;
      if (!isTransientCmsError(error) || attempt + 1 >= maxAttempts) break;
      await sleep(retryDelayMs(attempt, { baseMs, maxMs }));
    }
  }
  throw describeClaimFailure(lastError, baseUrl, maxAttempts);
}

/**
 * Prove a stored pairing against the CMS: heartbeat with the stored token
 * and compare the worker the CMS sees with the worker recorded locally.
 * Returns { level, detail, agentId, agentName, active, mode } where level
 * is 'pass' | 'warn' | 'fail'. Never throws for a CMS-side problem — the
 * caller (doctor) reports the level. The worker id is deliberately NOT
 * included in `detail`: doctor prints details through log.redact, which
 * masks muse_* values, so the detail proves the match by name instead
 * (the full id is reported by `pair` and `status`, which do not redact).
 */
async function checkPairedWorker({ baseUrl, token, storedAgentId = '', storedAgentName = '', heartbeat = null }) {
  const client = createClient({ baseUrl, token });
  let live;
  try {
    live = heartbeat || await client.heartbeat({ status: 'idle', currentJobId: '' });
  } catch (error) {
    if (error?.status === 401) {
      return {
        level: 'fail', agentId: '', agentName: '', active: false, mode: '',
        detail: 'The stored credential was rejected by the CMS (HTTP 401). Re-pair this VM with a fresh code.'
      };
    }
    return {
      level: 'warn', agentId: '', agentName: '', active: false, mode: '',
      detail: `CMS did not answer the verification heartbeat: ${error?.message || error}. Pairing could not be proven right now — run doctor again when the CMS is reachable.`
    };
  }
  const liveId = String(live?.agentId || '').trim();
  const liveName = String(live?.agentName || storedAgentName || '').trim();
  const storedId = String(storedAgentId || '').trim();
  if (!liveId) {
    return {
      level: 'warn', agentId: '', agentName: liveName, active: live?.active === true, mode: live?.mode || '',
      detail: 'CMS answered the heartbeat but did not return the worker id — pairing could not be verified from the CMS side.'
    };
  }
  if (storedId && liveId !== storedId) {
    return {
      level: 'fail', agentId: liveId, agentName: liveName, active: live?.active === true, mode: live?.mode || '',
      detail: `CMS reports this token belongs to "${liveName || 'a different worker'}" but this VM is recorded as "${storedAgentName || 'another worker'}". The stored pairing does not match the credential — re-pair this VM with a fresh code.`
    };
  }
  return {
    level: 'pass', agentId: liveId, agentName: liveName, active: live?.active === true, mode: live?.mode || '',
    detail: `"${liveName || liveId}" — CMS confirms this token belongs to the worker recorded locally${live?.active === true ? ' (Active Worker)' : ' (paired, not the Active Worker)'}`
  };
}

module.exports = {
  PAIR_CLAIM_PATH,
  CODE_PATTERN,
  pairRetryOptions,
  codeLooksValid,
  matchesExpected,
  claimPairing,
  checkPairedWorker
};
