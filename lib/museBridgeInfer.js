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
  let text = String(content || '').trim();
  const fenced = text.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/);
  if (fenced) text = fenced[1].trim();
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Muse ${operation} returned invalid JSON: ${error.message}`);
  }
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
  try {
    while (true) {
      if (signal?.aborted) throw new Error(`Muse ${row.operation || 'inference'} cancelled`);
      if (fs.existsSync(replyPath)) {
        let reply = null;
        try { reply = JSON.parse(fs.readFileSync(replyPath, 'utf8')); } catch { reply = null; }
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

async function inferWithMuse({ operation, kind = 'text', messages, responseFormat, jobId = '', workDir, timeoutMs = 15 * 60 * 1000, signal, inferFn, json = true }) {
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
    messages,
    response_format: responseFormat || {},
    created_at: nowSec,
    expires_at: nowSec + wallSec,
    instructions: json
      ? 'Compose a schema-valid JSON response using your own reasoning. Never call OpenRouter.'
      : 'Compose the requested text response using your own reasoning. Never call OpenRouter.',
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
    if (!res.ok) throw new Error(`Muse inference endpoint returned HTTP ${res.status} for ${operation}`);
    const payload = await res.json();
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
