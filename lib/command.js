'use strict';

const { spawn } = require('child_process');

const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 2 * 1024 * 1024;

function quoteArg(value) {
  const text = String(value);
  if (!text) return '""';
  if (process.platform === 'win32') {
    if (!/[\s"&|<>^]/.test(text)) return text;
    return '"' + text.replace(/"/g, '""') + '"';
  }
  if (!/[\s"'$`\\!*?[\]{}()<>|&;#~]/.test(text)) return text;
  return "'" + text.replace(/'/g, "'\\''") + "'";
}

function commandLine(executable, args = []) {
  return [executable, ...args].map(quoteArg).join(' ');
}

function stopTree(child) {
  if (!child || child.killed) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else if (child.pid) {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        try { child.kill('SIGTERM'); } catch { /* already gone */ }
      }
      try {
        spawn('pkill', ['-TERM', '-P', String(child.pid)], { stdio: 'ignore' });
        spawn('pkill', ['-TERM', '-g', String(child.pid)], { stdio: 'ignore' });
      } catch { /* best effort */ }
      setTimeout(() => {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {
          try { child.kill('SIGKILL'); } catch { /* already gone */ }
        }
        try {
          spawn('pkill', ['-KILL', '-P', String(child.pid)], { stdio: 'ignore' });
          spawn('pkill', ['-KILL', '-g', String(child.pid)], { stdio: 'ignore' });
        } catch { /* best effort */ }
      }, 5000).unref?.();
    }
  } catch { /* best effort */ }
}

function runCommand(command, { input, env, cwd, timeoutMs = 30 * 60 * 1000, inactivityTimeoutMs = null, touchActivityOnOutput = false, signal, label = 'command', onStderrLine, onStdoutLine, onSpawn } = {}) {
  if (signal?.aborted) return Promise.reject(new Error(`${label} was cancelled`));
  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let streamError = null;
    let inactivityTimer = null;
    const effectiveInactivityMs = inactivityTimeoutMs !== null && inactivityTimeoutMs !== undefined && Number(inactivityTimeoutMs) > 0
      ? Math.max(1000, Number(inactivityTimeoutMs))
      : 0;
    const resetInactivity = () => {
      if (!effectiveInactivityMs || settled) return;
      if (inactivityTimer) clearTimeout(inactivityTimer);
      inactivityTimer = setTimeout(() => {
        stopTree(child);
        finish(Object.assign(
          new Error(`${label} stalled: no advancing progress for ${Math.round(effectiveInactivityMs / 1000)}s`),
          { retryable: true, code: 'INACTIVITY_TIMEOUT' }
        ));
      }, effectiveInactivityMs);
      inactivityTimer.unref?.();
    };
    const touchActivity = () => resetInactivity();
    // Line-streamed stderr: long commands (the Vidnets render wrapper)
    // report progress on stderr for minutes, and buffering it until exit
    // used to hide every poll update from the daemon — the CMS only ever
    // saw the stale "Starting the render" line re-sent by the keepalive.
    // A line callback must never break the run: a throw is captured and
    // reported at close instead of escaping the stream handler.
    let stderrLineBuffer = '';
    const emitStderrLines = (final = false) => {
      if (!onStderrLine) {
        if (touchActivityOnOutput && stderrLineBuffer.trim()) touchActivity();
        stderrLineBuffer = '';
        return;
      }
      const parts = stderrLineBuffer.split(/[\r\n]+/);
      // Keep the last (possibly incomplete) line buffered, except on the
      // final flush, where it is a real line too.
      stderrLineBuffer = final ? '' : parts.pop();
      for (const raw of parts) {
        const line = raw.replace(/\r$/, '');
        if (!line.trim()) continue;
        if (touchActivityOnOutput) touchActivity();
        try { onStderrLine(line, { touchActivity }); }
        catch (error) { if (!streamError) streamError = error; }
      }
    };
    let child;
    let pgid = null;
    let startedAtMs = 0;
    try {
      child = spawn(command, {
        shell: true,
        cwd,
        env: { ...process.env, ...(env || {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32'
      });
      // On Linux a detached child leads its own process group, so its PID
      // is the group ID stage cleanup reaps by (lib/stageCleanup.js).
      startedAtMs = Date.now();
      pgid = process.platform === 'win32' ? null : child.pid;
      if (typeof onSpawn === 'function') {
        try { onSpawn({ pid: child.pid, pgid, startedAtMs }); } catch { /* a tracking callback must not break the command */ }
      }
    } catch (error) {
      reject(new Error(`Could not start ${label}: ${error.message}`));
      return;
    }

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (inactivityTimer) clearTimeout(inactivityTimer);
      signal?.removeEventListener?.('abort', abort);
      if (error) reject(error instanceof Error ? error : new Error(String(error)));
      else resolve(value);
    };

    const abort = () => {
      stopTree(child);
      finish(new Error(`${label} was cancelled`));
    };
    const timer = (timeoutMs === null || timeoutMs === 0 || timeoutMs === Infinity) ? null : setTimeout(() => {
      stopTree(child);
      finish(Object.assign(
        new Error(`${label} exceeded its ${Math.round(timeoutMs / 1000)}s budget`),
        { retryable: true, code: 'WALL_TIMEOUT' }
      ));
    }, Math.max(1000, Number(timeoutMs) || 0));
    resetInactivity();
    signal?.addEventListener?.('abort', abort, { once: true });

    let stdoutLineBuffer = '';
    child.stdout.on('data', chunk => {
      // Stream stdout lines too (Remotion frame progress lives there);
      // split on \r as well as \n for progress-bar style output.
      if (onStdoutLine) {
        stdoutLineBuffer = (stdoutLineBuffer + chunk.toString('utf8')).slice(-MAX_STDERR_BYTES);
        const parts = stdoutLineBuffer.split(/[\r\n]+/);
        stdoutLineBuffer = parts.pop();
        for (const line of parts) {
          if (!line.trim()) continue;
          try { onStdoutLine(line, { touchActivity }); }
          catch (error) { if (!streamError) streamError = error; }
        }
      }
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        stopTree(child);
        finish(new Error(`${label} produced more than ${Math.round(MAX_STDOUT_BYTES / 1024 / 1024)} MB of output`));
        return;
      }
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', chunk => {
      if (settled) return;
      const text = chunk.toString('utf8');
      // Progress logs are diagnostic. Bound the retained tail without
      // terminating a healthy render that produces a lot of updates.
      stderr = (stderr + text).slice(-MAX_STDERR_BYTES);
      if (onStderrLine) {
        stderrLineBuffer = (stderrLineBuffer + text).slice(-MAX_STDERR_BYTES);
        emitStderrLines();
      }
    });
    child.on('error', error => finish(new Error(`${label} could not run: ${error.message}`)));
    child.on('close', code => {
      if (settled) return;
      emitStderrLines(true);
      if (streamError) {
        finish(new Error(`${label} progress callback failed: ${streamError.message}`));
        return;
      }
      if (code === 0) finish(null, { stdout: stdout.trim(), stderr: stderr.trim(), code, pgid, startedAtMs });
      else finish(Object.assign(new Error(
        `${label} exited with code ${code}${stderr.trim() ? ': ' + stderr.trim().slice(-1200) : ''}`
      ), { code, stdout, stderr }));
    });

    child.stdin?.on('error', () => { /* prevent unhandled EPIPE on Linux */ });
    if (input !== undefined && input !== null) child.stdin.end(input, 'utf8');
    else child.stdin.end();
    if (signal?.aborted) abort();
  });
}

function parseJsonOutput(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const candidates = [];
  candidates.push(raw);
  // Commands often print a log line before their JSON result.
  for (let index = raw.lastIndexOf('\n{'); index !== -1; index = raw.lastIndexOf('\n{', index - 1)) {
    candidates.push(raw.slice(index + 1).trim());
  }
  for (let index = raw.lastIndexOf('\n['); index !== -1; index = raw.lastIndexOf('\n[', index - 1)) {
    candidates.push(raw.slice(index + 1).trim());
  }
  const firstObject = raw.indexOf('{');
  if (firstObject !== -1) candidates.push(raw.slice(firstObject).trim());
  const firstArray = raw.indexOf('[');
  if (firstArray !== -1) candidates.push(raw.slice(firstArray).trim());
  for (const candidate of candidates) {
    try { return JSON.parse(candidate); } catch { /* try the next candidate */ }
  }
  return null;
}

async function runJsonCommand(command, options = {}) {
  const result = await runCommand(command, options);
  const parsed = parseJsonOutput(result.stdout);
  if (parsed === null) {
    throw new Error(`${options.label || 'command'} returned no JSON result${result.stderr ? ': ' + result.stderr.slice(-800) : ''}`);
  }
  if (parsed && typeof parsed === 'object' && parsed.error) throw new Error(String(parsed.error));
  return parsed;
}

module.exports = { runCommand, runJsonCommand, parseJsonOutput, quoteArg, commandLine, stopTree };
