'use strict';

/**
 * Shared Muse inference bridge & subprocess helpers.
 *
 * Used by both Documentary (one_minute_documentary) and 2D Stickman
 * (2d-stickman) adapters so every LLM planning/script/repair step goes
 * through compulsory Muse inference — never OpenRouter.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const log = require('./log');
const { runCommand } = require('./command');
const { writeJsonAtomic } = require('./config');
const { assertNoOpenRouterKey, bridgeRoot } = require('./museInference');
const museInbox = require('./museInbox');
const { repairJsonText } = require('./jsonRepair');
const { sleep } = require('./sleep');

const MAX_WALL_MS = 3600000;
const BRIDGE_POLL_MS = 250;
const REQUEST_ID_RE = /^[a-f0-9]{32}$/;

function cleanGeneratedCode(code) {
  const text = String(code || '').trim();
  const match = text.match(/^```(?:javascript|js|mjs|json|tsx|ts)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/);
  return match ? match[1].trim() : text;
}

function parseJsonAnswer(rawContent, operation) {
  let content = rawContent;
  if (content && typeof content === 'object') return content;
  const text = String(content || '').trim();
  if (!text) {
    throw Object.assign(
      new Error(`Muse ${operation} returned an empty response`),
      { code: 'INFERENCE_EMPTY', inferenceClass: true, retryable: true }
    );
  }
  try {
    return JSON.parse(text);
  } catch { /* fall through to repair */ }
  const repaired = repairJsonText(text);
  if (repaired) {
    try {
      const parsed = JSON.parse(repaired);
      log.warn(`Muse ${operation} returned malformed JSON; repaired deterministically (${text.length} chars)`);
      return parsed;
    } catch { /* re-ask with correction below */ }
  }
  throw Object.assign(
    new Error(`Muse ${operation} returned invalid JSON (${text.length} chars, unrepairable)`),
    { code: 'INFERENCE_INVALID_JSON', inferenceClass: true, retryable: true }
  );
}

function cleanProcessLine(line) {
  return String(line || '')
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function terminateChildTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      return;
    }
    try { process.kill(-child.pid, 'SIGTERM'); } catch { /* ignore */ }
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* ignore */ }
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, 3000).unref?.();
  } catch { /* ignore */ }
}

/**
 * Adaptive Remotion Chromium worker count based on live free RAM, CPU count,
 * and retry attempt. Prevents memory starvation and steps down to 1 on retry.
 */
function adaptiveRemotionConcurrency({ attempt = 0, freeMemBytes, cpuCount, envConcurrency } = {}) {
  const retry = Math.max(0, Math.floor(Number(attempt) || 0));
  const explicitRaw = envConcurrency !== undefined ? envConcurrency : process.env.MUSE_REMOTION_CONCURRENCY;
  const explicit = Math.max(0, Math.min(8, Math.floor(Number(explicitRaw) || 0)));
  if (explicit > 0) {
    if (retry === 0) return explicit;
    if (retry === 1) return Math.max(1, Math.floor(explicit / 2));
    return 1;
  }
  const free = Number.isFinite(Number(freeMemBytes)) && Number(freeMemBytes) > 0
    ? Number(freeMemBytes)
    : os.freemem();
  const cpus = Math.max(1, Math.floor(Number(cpuCount) || (os.cpus() || []).length || 2));
  const GB = 1024 * 1024 * 1024;
  // Reserve ~1.2 GB for OS/ffmpeg/Node and budget ~1.4 GB per Chromium render tab.
  const memWorkers = Math.max(1, Math.floor(Math.max(0, free - 1.2 * GB) / (1.4 * GB)));
  const base = Math.max(1, Math.min(8, cpus, memWorkers));
  if (retry === 0) return base;
  if (retry === 1) return Math.max(1, Math.floor(base / 2));
  return 1;
}

function runProcess(binary, args, {
  cwd,
  env,
  timeoutMs = 15 * 60 * 1000,
  inactivityTimeoutMs = null,
  touchActivityOnOutput = false,
  signal,
  label = 'muse-step',
  onStdoutLine,
  onStderrLine,
  logOutput = true,
  logIntervalMs = 3000,
} = {}) {
  if (signal?.aborted) return Promise.reject(new Error(`${label} was cancelled`));
  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let child;
    let lastStreamLogAt = 0;
    let timer = null;
    let inactivityTimer = null;
    const maybeLogLine = (rawLine, force = false) => {
      if (!logOutput) return;
      const line = cleanProcessLine(rawLine);
      if (!line) return;
      const now = Date.now();
      if (!force && now - lastStreamLogAt < logIntervalMs) return;
      lastStreamLogAt = now;
      log.info(`[${label}] ${line.slice(0, 320)}`);
    };
    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (inactivityTimer) clearTimeout(inactivityTimer);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(result);
    };
    const onAbort = () => {
      terminateChildTree(child);
      finish(new Error(`${label} was cancelled`));
    };
    try {
      child = spawn(binary, args, {
        cwd,
        env: { ...process.env, ...env },
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(error);
      return;
    }
    const effectiveInactivityMs = inactivityTimeoutMs !== null && inactivityTimeoutMs !== undefined && Number(inactivityTimeoutMs) > 0
      ? Math.max(1000, Number(inactivityTimeoutMs))
      : 0;
    const resetInactivity = () => {
      if (!effectiveInactivityMs || settled) return;
      if (inactivityTimer) clearTimeout(inactivityTimer);
      inactivityTimer = setTimeout(() => {
        terminateChildTree(child);
        finish(Object.assign(
          new Error(`${label} stalled: no advancing progress for ${Math.round(effectiveInactivityMs / 1000)}s`),
          { retryable: true, code: 'INACTIVITY_TIMEOUT' }
        ));
      }, effectiveInactivityMs);
      inactivityTimer.unref?.();
    };
    const touchActivity = () => resetInactivity();
    timer = (timeoutMs === null || timeoutMs === 0 || timeoutMs === Infinity)
      ? null
      : setTimeout(() => {
          terminateChildTree(child);
          finish(Object.assign(
            new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s`),
            { retryable: true, code: 'WALL_TIMEOUT' }
          ));
        }, Math.max(1000, Number(timeoutMs) || 600000));
    resetInactivity();
    signal?.addEventListener('abort', onAbort, { once: true });

    let outBuf = '';
    let errBuf = '';
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdout = (stdout + text).slice(-2 * 1024 * 1024);
      outBuf += text;
      const lines = outBuf.split(/[\r\n]+/);
      outBuf = lines.pop();
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (touchActivityOnOutput) touchActivity();
        if (onStdoutLine) onStdoutLine(trimmed, { touchActivity });
        else maybeLogLine(trimmed);
      }
    });
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderr = (stderr + text).slice(-2 * 1024 * 1024);
      errBuf += text;
      const lines = errBuf.split(/[\r\n]+/);
      errBuf = lines.pop();
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (touchActivityOnOutput) touchActivity();
        if (onStderrLine) onStderrLine(trimmed, { touchActivity });
        else maybeLogLine(trimmed);
      }
    });
    child.on('error', (error) => finish(error));
    child.on('close', (code, exitSignal) => {
      if (outBuf.trim()) {
        if (touchActivityOnOutput) touchActivity();
        if (onStdoutLine) onStdoutLine(outBuf.trim(), { touchActivity });
        else maybeLogLine(outBuf.trim(), code !== 0);
      }
      if (errBuf.trim()) {
        if (touchActivityOnOutput) touchActivity();
        if (onStderrLine) onStderrLine(errBuf.trim(), { touchActivity });
        else maybeLogLine(errBuf.trim(), code !== 0);
      }
      if (code !== 0) {
        const sigText = exitSignal ? ` (signal ${exitSignal})` : '';
        finish(Object.assign(
          new Error(`${label} exited with code ${code ?? 'null'}${sigText}: ${String(stderr || stdout).trim().slice(-800)}`),
          { retryable: true, exitCode: code, exitSignal: exitSignal || null }
        ));
      } else {
        finish(null, { code, stdout, stderr });
      }
    });
  });
}

async function postBridgeInference({ request, timeoutMs, signal }) {
  const root = bridgeRoot();
  fs.mkdirSync(root, { recursive: true });
  const id = REQUEST_ID_RE.test(String(request.id || '')) ? request.id : crypto.randomBytes(16).toString('hex');
  const dir = path.join(root, id);
  const requestPath = path.join(dir, 'request.json');
  const replyPath = path.join(dir, 'response.json');
  const startedAt = Date.now();
  const wallMs = Math.max(5000, Math.min(MAX_WALL_MS, Number(timeoutMs) || 15 * 60 * 1000));
  const row = {
    ...request,
    id,
    state: 'pending',
    created_at: startedAt / 1000,
    expires_at: (startedAt + wallMs) / 1000,
  };
  writeJsonAtomic(requestPath, row, { mode: 0o600 });
  const deadline = startedAt + wallMs;
  let malformedPolls = 0;
  try {
    while (true) {
      if (signal?.aborted) throw new Error(`Muse ${row.operation || 'inference'} cancelled`);
      if (fs.existsSync(replyPath)) {
        let reply = null;
        try { reply = JSON.parse(fs.readFileSync(replyPath, 'utf8')); } catch { reply = null; }
        if (!reply) {
          // Malformed/truncated response file: fail fast into the
          // persistent retry instead of polling to the full deadline.
          malformedPolls += 1;
          if (malformedPolls >= 20) {
            throw Object.assign(
              new Error(`Muse ${row.operation} request ${id} returned invalid JSON response file`),
              { code: 'INFERENCE_INVALID_JSON', inferenceClass: true, retryable: true });
          }
        }
        if (reply) {
          if (reply.error) {
            throw new Error(`Muse ${row.operation} request ${id} failed: ${String(reply.error).slice(0, 300)}`);
          }
          const content = reply.content ?? reply.text ?? reply.answer;
          if (content === undefined || content === null || String(content).trim() === '') {
            throw new Error(`Muse ${row.operation} request ${id} returned an empty response`);
          }
          return { id, content };
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(`Muse ${row.operation} request ${id} timed out after ${Math.round(wallMs / 1000)}s`);
      }
      await sleep(Math.min(BRIDGE_POLL_MS, Math.max(10, deadline - Date.now())), signal);
    }
  } finally {
    if (!fs.existsSync(replyPath)) {
      try {
        const cur = JSON.parse(fs.readFileSync(requestPath, 'utf8'));
        if (cur && cur.state === 'pending') writeJsonAtomic(requestPath, { ...cur, state: 'expired' }, { mode: 0o600 });
      } catch { /* ignore */ }
    }
  }
}

// Default inference command for a process with no resident inbox and
// no configured transport: the resident spool (see default note at
// the call site in inferWithMuse). Returns '' when the inbox is
// running in this process (the daemon forwards bridge requests
// itself), when the operator opted out, or when the spool script is
// missing — all three keep the old bridge behaviour.
function defaultSpoolCommand() {
  try {
    if (museInbox.isResidentInboxRunning()) return '';
    if (String(process.env.MUSE_INFERENCE_SPOOL_DEFAULT || '').trim() === '0') return '';
    const script = path.join(__dirname, '..', 'scripts', 'muse-inference-spool.cjs');
    if (!fs.existsSync(script)) return '';
    return `node ${script}`;
  } catch { return ''; }
}

async function inferOnce({ operation, kind = 'text', messages, responseFormat, jobId = '', workDir, timeoutMs = 15 * 60 * 1000, signal, inferFn, json = true, instructions: instructionsOverride = '', priority = '', lane = '' }) {
  assertNoOpenRouterKey();
  const id = crypto.randomBytes(16).toString('hex');
  const nowSec = Date.now() / 1000;
  const wallSec = Math.max(30, Math.ceil((Number(timeoutMs) || 900000) / 1000));
  const request = {
    id,
    owner_id: String(process.env.MUSE_INBOX_OWNER || 'local-user').trim(),
    job_id: String(jobId || ''),
    attempt_id: '',
    kind,
    operation,
    // Priority/fast lane (Dec 31 vision latency): forwarded into
    // the spool/bridge request so pool workers claim e.g.
    // documentary_clip_vision ahead of ordinary text work.
    // Absent for normal calls — backward compatible.
    ...(priority ? { priority: String(priority) } : {}),
    ...(lane ? { lane: String(lane) } : {}),
    messages,
    response_format: responseFormat || {},
    created_at: nowSec,
    expires_at: nowSec + wallSec,
    instructions: String(instructionsOverride || '').trim() || (json
      ? 'Compose a schema-valid JSON response using your own reasoning. Never call OpenRouter.'
      : 'Compose the requested text response using your own reasoning. Never call OpenRouter.'),
  };

  const formatOutput = (raw) => (json ? parseJsonAnswer(raw, operation) : String(raw || '').trim());

  if (typeof inferFn === 'function') {
    const raw = await inferFn(request, { timeoutMs, signal });
    const content = raw && typeof raw === 'object' && 'content' in raw ? raw.content : raw;
    return { id, data: formatOutput(content) };
  }

  const url = String(process.env.MUSE_INFERENCE_URL || '').trim();
  if (url) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ type: 'inference', request, instructions: request.instructions, responseFormat: request.response_format }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: 'error',
    });
    if (!res.ok) throw Object.assign(
      new Error(`Muse inference endpoint returned HTTP ${res.status} for ${operation}`),
      { status: res.status, code: 'INFERENCE_TRANSPORT', inferenceClass: true, retryable: true });
    const payloadText = await res.text();
    let payload;
    try { payload = JSON.parse(payloadText); }
    catch { payload = { content: payloadText }; }
    if (payload?.error) throw new Error(`Muse inference endpoint failed ${operation}: ${payload.error}`);
    return { id, data: formatOutput(payload?.content ?? payload?.text ?? payload) };
  }

  // Dec 1 grand operation: a direct driver (no resident inbox in
  // this process, no MUSE_INFERENCE_COMMAND — start-daemon.sh sets it
  // for the daemon only) used to fall through to postBridgeInference,
  // whose only consumer is the inbox-watch hook (wake latency in
  // minutes) while the media lane aborts after a 20s claim grace —
  // the agent lane was structurally dead outside the daemon (Dec 1
  // proof run: 16 "no worker claimed" misses, 0 agent answers).
  // Default to the spool transport — the same command
  // start-daemon.sh uses: resident workers poll the spool every 3s
  // and claim in seconds. The spool script exits 3
  // (MUSE_TRANSPORT_UNAVAILABLE) when no worker is live, and the
  // catch below falls back to the bridge — so a dead pool behaves
  // exactly as before. Opt out with MUSE_INFERENCE_SPOOL_DEFAULT=0.
  const command = String(process.env.MUSE_INFERENCE_COMMAND || '').trim() || defaultSpoolCommand();
  if (command && !museInbox.isResidentInboxRunning()) {
    try {
      const result = await runCommand(command, {
        input: JSON.stringify({ type: 'inference', request, instructions: request.instructions, responseFormat: request.response_format }),
        cwd: workDir || process.cwd(),
        timeoutMs,
        signal,
        label: `Muse ${operation} command`,
        env: {
          MUSE_INFERENCE_REQUEST_ID: id,
          MUSE_INFERENCE_KIND: kind,
          MUSE_INFERENCE_OPERATION: operation,
          ...(priority ? { MUSE_INFERENCE_PRIORITY: String(priority) } : {}),
          ...(lane ? { MUSE_INFERENCE_LANE: String(lane) } : {}),
        },
      });
      return { id, data: formatOutput(result.stdout) };
    } catch (error) {
      if (!String(error?.message || '').includes('MUSE_TRANSPORT_UNAVAILABLE')) {
        throw error;
      }
      log.warn(`Resident inference transport unavailable for ${operation}; falling back to bridge inbox`);
    }
  }

  const reply = await postBridgeInference({ request, timeoutMs, signal });
  return { id, data: formatOutput(reply.content) };
}


/**
 * Persistent inference retries (Dec 28, 2026 — zero terminal failures).
 *
 * One bad agent answer must never fail a job. Every inferWithMuse call
 * retries with exponential backoff + jitter, escalating:
 *   re-ask -> correction prompt naming the exact error -> simplified /
 *   minimal-response prompt. Retry state is persisted in
 *   <workDir>/inference-retries.json keyed by operation+messages hash,
 *   so a daemon restart/update mid-retry resumes the attempt count and
 *   escalation level instead of starting over or failing the job.
 * When the per-call budget is exhausted the error thrown is typed
 * INFERENCE_EXHAUSTED (retryable, inferenceClass) so every job lane
 * parks/requeues it transiently with checkpoints intact — never a
 * terminal failure. Caller validation (empty script, missing shots,
 * storyboard shape) plugs in via `validate(data)`; throwing or
 * returning a string/false there is a retryable validation failure
 * whose message is fed back in the correction prompt.
 */
function inferenceRetryKey(operation, messages) {
  return crypto.createHash('sha256')
    .update(String(operation || '') + '\n' + JSON.stringify(messages || []))
    .digest('hex').slice(0, 24);
}

function readInferenceRetryState(workDir) {
  if (!workDir) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(workDir, 'inference-retries.json'), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

function writeInferenceRetryState(workDir, state) {
  if (!workDir) return;
  try { writeJsonAtomic(path.join(workDir, 'inference-retries.json'), state); } catch { /* best effort */ }
}

function correctionMessages(messages, { operation, json, attempt, lastError }) {
  const errText = String(lastError?.message || lastError || 'unknown error').slice(0, 300);
  const lines = [
    `Your previous response for ${operation} was unusable: ${errText}`,
    json
      ? 'Reply with ONLY one complete, schema-valid JSON value. No code fences, no prose before or after, no trailing commas, no truncation — close every string, array and object.'
      : 'Reply with ONLY the complete requested text. No preamble, no formatting, nothing truncated or empty.',
  ];
  if (attempt >= 4) {
    lines.push('Simplify: use the shortest valid structure that satisfies the request, plain ASCII, fewer optional fields, shorter strings. Correctness over richness.');
  }
  if (attempt >= 6) {
    lines.push('Minimal mode: produce the smallest complete valid response that satisfies the required fields. Omit everything optional.');
  }
  // Correction goes in as a leading system message: appending it as
  // the last user message would displace the caller's payload (some
  // prompts carry JSON in the final user turn).
  return [{ role: 'system', content: lines.join(' ') }, ...(Array.isArray(messages) ? messages : [])];
}

async function inferWithMuse(options = {}) {
  const {
    operation, messages, jobId = '', workDir, signal, json = true,
    validate = null, onRetry = null,
  } = options;
  const maxAttempts = Math.max(1, Math.min(30,
    Math.floor(Number(options.maxAttempts ?? process.env.MUSE_INFERENCE_MAX_ATTEMPTS) || 8)));
  const baseDelayMs = Math.max(0,
    Number(options.retryBaseMs ?? process.env.MUSE_INFERENCE_RETRY_BASE_MS) || 5000);
  const maxElapsedMs = Math.max(0,
    Number(options.maxElapsedMs ?? process.env.MUSE_INFERENCE_MAX_ELAPSED_MS) || 60 * 60 * 1000);
  const key = inferenceRetryKey(operation, messages);
  const state = readInferenceRetryState(workDir);
  const prior = state[key] && typeof state[key] === 'object' ? state[key] : null;
  // Resume escalation after a restart, but never let a stale record
  // from a long-finished phase eat the whole budget: cap the resume
  // offset so at least half the attempts remain in this process.
  let attemptOffset = prior ? Math.min(Math.floor(Number(prior.attempts) || 0), Math.floor(maxAttempts / 2)) : 0;
  if (prior && attemptOffset > 0) {
    log.warn(`Muse ${operation} resuming persistent inference retries (prior attempts ${prior.attempts}, last error: ${String(prior.lastError || '').slice(0, 160)})`);
  }
  const startedAt = Date.now();
  let lastError = null;
  for (let i = 0; i < maxAttempts; i += 1) {
    const attempt = attemptOffset + i;
    if (signal?.aborted) throw new Error(`Muse ${operation} cancelled`);
    try {
      const attemptMessages = attempt === 0
        ? messages
        : correctionMessages(messages, { operation, json, attempt, lastError: lastError || prior?.lastError });
      const reply = await inferOnce({ ...options, messages: attemptMessages });
      if (json === false && !String(reply.data || '').trim()) {
        throw Object.assign(new Error(`Muse ${operation} returned an empty response`),
          { code: 'INFERENCE_EMPTY', inferenceClass: true, retryable: true });
      }
      if (typeof validate === 'function') {
        const verdict = await validate(reply.data);
        if (verdict === false || typeof verdict === 'string') {
          throw Object.assign(
            new Error(typeof verdict === 'string' && verdict ? verdict : `Muse ${operation} response failed validation`),
            { code: 'INFERENCE_VALIDATION', inferenceClass: true, retryable: true });
        }
      }
      if (state[key]) { delete state[key]; writeInferenceRetryState(workDir, state); }
      if (attempt > 0) log.info(`Muse ${operation} succeeded on persistent retry attempt ${attempt + 1}`);
      return { ...reply, attempts: attempt + 1 };
    } catch (error) {
      if (signal?.aborted) throw error;
      // Misconfiguration is not retryable in-process; the job lanes
      // still classify it (OpenRouter stays loud/terminal by design).
      if (/OpenRouter/i.test(String(error?.message || ''))) throw error;
      lastError = error;
      const totalAttempts = attempt + 1;
      state[key] = {
        operation, jobId: String(jobId || ''), attempts: totalAttempts,
        lastError: String(error?.message || error).slice(0, 300),
        updatedAt: new Date().toISOString(),
      };
      writeInferenceRetryState(workDir, state);
      const elapsed = Date.now() - startedAt;
      if (i >= maxAttempts - 1 || (maxElapsedMs > 0 && elapsed >= maxElapsedMs)) break;
      const delay = Math.min(120000, baseDelayMs * (2 ** Math.min(i, 5)))
        + Math.floor(Math.random() * Math.max(1, baseDelayMs * 0.25));
      log.warn(`Muse ${operation} attempt ${totalAttempts} failed (${String(error?.message || error).slice(0, 200)}); persistent retry ${i + 2}/${maxAttempts} in ${Math.round(delay / 1000)}s — job checkpoint retained, not failed`);
      try { onRetry?.({ operation, attempt: totalAttempts, error, delayMs: delay }); } catch { /* progress only */ }
      await sleep(delay, signal);
    }
  }
  throw Object.assign(
    new Error(`Muse ${operation} inference exhausted ${maxAttempts} persistent retries (last: ${String(lastError?.message || lastError || 'unknown').slice(0, 240)}); park and retry from checkpoint — not a terminal failure`),
    { code: 'INFERENCE_EXHAUSTED', inferenceClass: true, retryable: true, cause: lastError });
}

function createFrameProgressReporter(onProgress, { prefix, basePct, spanPct, intervalMs = 2500, logger = log } = {}) {
  let lastReportedAt = 0;
  let lastPct = basePct;
  return (done, total) => {
    const safeTotal = Math.max(1, Number(total) || 1);
    const safeDone = Math.max(0, Math.min(safeTotal, Number(done) || 0));
    const pct = basePct + Math.min(spanPct, Math.round((safeDone / safeTotal) * spanPct));
    const now = Date.now();
    if (safeDone < safeTotal && pct <= lastPct && now - lastReportedAt < intervalMs) return false;
    lastReportedAt = now;
    lastPct = pct;
    const message = `${prefix} Rendered frame ${safeDone}/${safeTotal} (${pct}%)`;
    logger?.info?.(message);
    onProgress?.(pct, message, true);
    return true;
  };
}

function readStageCheckpoint(filePath, expectedDigest) {
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!data || data.digest !== expectedDigest || typeof data.stages !== 'object') return null;
    return data;
  } catch {
    return null;
  }
}

function writeStageCheckpoint(filePath, digest, stagePatch = {}) {
  const existing = readStageCheckpoint(filePath, digest) || { digest, stages: {} };
  const next = {
    digest,
    updatedAt: new Date().toISOString(),
    stages: { ...existing.stages, ...stagePatch },
  };
  writeJsonAtomic(filePath, next);
  return next;
}

const RETIRED_OVERRIDE_RE = /render-(?:vidnets-)?linux\.(?:js|cjs|mjs|sh)|vidnets-runner|[\\/]scriptit[\\/]/i;

function resolveOverrideCommand(rawCommand, { repoRoot = path.resolve(__dirname, '..'), envName = 'override command', warnOnStale = true } = {}) {
  const raw = String(rawCommand || '').trim();
  if (!raw) return '';
  let resolvedRelative = false;
  const resolved = raw.replace(/(^|\s|["'])(\.[\\/][^"'\s]+)/g, (match, prefix, rel) => {
    resolvedRelative = true;
    const abs = path.resolve(repoRoot, rel);
    return prefix + (/\s/.test(abs) && prefix !== '"' && prefix !== "'" ? `"${abs}"` : abs);
  });
  if (RETIRED_OVERRIDE_RE.test(resolved)) {
    if (warnOnStale) log.warn(`Ignoring retired ${envName} (${raw}); using built-in Muse adapter.`);
    return '';
  }
  // The override target is the script path itself, never the launcher
  // binary plus its arguments: an unquoted path contains no whitespace,
  // so `/usr/bin/node /abs/path/stub-render.js <arg>` must split at the
  // space (the old `[^"'\r\n]+?` group swallowed the binary, the space,
  // and the script as one "path", existsSync failed, and the override
  // was silently discarded). A quoted path may contain spaces, so the
  // quoted alternative still allows them — group 1 is the quoted path,
  // group 2 the unquoted one.
  const pathMatch = resolved.match(/(?:^|\s)(?:["']((?:[A-Za-z]:[\\/]|\/)[^"'\r\n]+?\.(?:js|cjs|mjs|sh))["']|((?:[A-Za-z]:[\\/]|\/)[^\s"'\r\n]+?\.(?:js|cjs|mjs|sh)))(?:\s|$)/);
  const overridePath = pathMatch ? (pathMatch[1] || pathMatch[2] || '') : '';
  if ((resolvedRelative || pathMatch) && overridePath && !fs.existsSync(overridePath)) {
    if (warnOnStale) log.warn(`Ignoring missing ${envName} target (${overridePath}); using built-in Muse adapter.`);
    return '';
  }
  return resolved;
}

module.exports = {
  cleanGeneratedCode,
  parseJsonAnswer,
  repairJsonText,
  inferenceRetryKey,
  runProcess,
  adaptiveRemotionConcurrency,
  postBridgeInference,
  inferWithMuse,
  defaultSpoolCommand,
  createFrameProgressReporter,
  readStageCheckpoint,
  writeStageCheckpoint,
  resolveOverrideCommand,
};
