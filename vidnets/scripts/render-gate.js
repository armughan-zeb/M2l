/* Render gate: let a render in progress own the machine.
 *
 * Root cause (Berlin Wall, Nov 15): the render held its own slot — but
 * NOTHING ELSE ever checked it. A test suite, the resident inference
 * pool, or a hook-woken worker could start mid-render and starve it
 * for its whole duration. This module is the single shared "is a render
 * running?" check.
 *
 * Dec 1 RESTORATION: the file was deleted in 92ab202 with the Vidnets
 * server, and the hook + supervisor kept calling it — both fail OPEN
 * to idle when the script is missing, so the pool respawned workers
 * mid-render. The old signals are NOT restored: the TCP lease port
 * (47639) and the ~/Vidnets Studio/render.lock flock were held by the
 * deleted Vidnets server, and nothing in the current pipeline holds
 * them — restoring them verbatim would report idle forever. The
 * current pipeline's render signals are process-based instead:
 *
 *   1. `remotion render` in a process command line — the Remotion CLI
 *      (`node .../.bin/remotion render` / `npm exec remotion render`),
 *      which owns the machine for a whole Remotion section.
 *   2. ffmpeg with `render-chunks` in its args — the hybrid ffmpeg
 *      sections and the chunk concat, which run while no Remotion
 *      process exists (sections render one at a time, alternating).
 *   3. `chrome-headless-shell` — Remotion's browser (also the stickman
 *      renderer); present only while a render owns Chrome.
 *
 * Deliberately NOT a signal: the job driver (`node work/<job>/run.js`).
 * It runs through the media stage too, and the pool must stay live
 * during media — agent recovery needs it. A gate that fires during
 * media would starve recovery. Plain ffmpeg is not a signal either:
 * the media stage trims clips with ffmpeg.
 *
 * Any signal firing means a render is active. All signals are held by
 * the render itself and die with it, so there is no stale status file
 * to clean up. Probes never throw and never block a caller: an
 * unprovable signal (no `ps` binary, timeout) is reported as unknown
 * and treated as inactive, so a broken probe degrades to "rely on the
 * other signals", never to a hung test run — but the failure IS
 * reported in `errors`, so it is not silent.
 *
 * Callers (same contract as the original):
 *   - the resident inference pool supervisor checks `status` each tick
 *     and parks workers while a render is active
 *     (scripts/resident-inference-worker/pool_supervisor.py — it parses
 *     the output for "NO RENDER ACTIVE" / "ACTIVE" and falls back to
 *     the exit code).
 *   - the inbox-watch / pool-supervisor-watch hook: only exit code 2
 *     from `status` means ACTIVE; anything else fails open
 *     (scripts/resident-inference-worker/pool_supervisor_check.py).
 *   - `npm test` / heavy work runs `render-gate.js wait` first.
 *
 * Env:
 *   VIDZEO_RENDER_GATE_WAIT_SECONDS  default wait bound (default 1200 = 20 min)
 *   VIDZEO_RENDER_GATE=off        `wait` (and the test gates) skip
 *                                 waiting entirely; `status` still
 *                                 reports the truth.
 *
 * CLI:
 *   node render-gate.js status [--json]   exit 0 idle, 2 render active
 *   node render-gate.js wait [--wait-ms N | --wait-seconds N] [--strict] [--json]
 *       exit 0 when idle; on timeout prints a warning and exits 0,
 *       unless --strict (exit 3). A timed-out wait NEVER fails the
 *       caller by default: the render is long, the work still has to
 *       run somewhere — but it runs warned, not blind.
 */
'use strict';

const { execFile } = require('child_process');

const DEFAULT_WAIT_MS = 20 * 60 * 1000;
const PS_TIMEOUT_MS = 5000;
const WAIT_POLL_MS = 2000;

function renderGateWaitMs(env = process.env) {
  const raw = Number(String(env.VIDZEO_RENDER_GATE_WAIT_SECONDS || '').trim());
  if (Number.isFinite(raw) && raw > 0) return Math.floor(raw * 1000);
  return DEFAULT_WAIT_MS;
}

function renderGateEnabled(env = process.env) {
  return String(env.VIDZEO_RENDER_GATE || '').trim().toLowerCase() !== 'off';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Default process list: `ps -eo args`, one command line per line.
// Returns the raw output, or null when ps cannot be run.
function defaultPs() {
  return new Promise((resolve) => {
    let child;
    try {
      child = execFile('ps', ['-eo', 'args'], { timeout: PS_TIMEOUT_MS, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
        if (error) return resolve(null);
        resolve(String(stdout || ''));
      });
    } catch (_) {
      resolve(null);
      return;
    }
    child.once('error', () => resolve(null));
  });
}

// Classify one `ps` line. Returns the signal name, or null.
// The gate's own command line (`node .../render-gate.js status`)
// matches none of these — the probe never reports itself active.
function classifyProcessLine(line) {
  const text = String(line || '');
  if (/\bremotion\s+render\b/.test(text)) return 'remotion render';
  if (/(^|[\s/])ffmpeg(\s|$)/.test(text) && text.includes('render-chunks')) return 'ffmpeg render chunk';
  if (text.includes('chrome-headless-shell')) return 'chrome headless shell (render browser)';
  return null;
}

async function isRenderActive(options = {}) {
  const psFn = typeof options.psFn === 'function' ? options.psFn : defaultPs;
  const errors = [];
  let output = null;
  try {
    output = await psFn();
  } catch (error) {
    errors.push(`ps probe: ${error.message}`);
    output = null;
  }
  if (typeof output !== 'string') {
    if (!errors.length) errors.push('ps probe: no process list returned');
    return { active: false, remotionActive: false, ffmpegActive: false, chromeActive: false, signals: [], errors };
  }
  const signals = [];
  for (const line of output.split('\n')) {
    const signal = classifyProcessLine(line);
    if (signal && !signals.includes(signal)) signals.push(signal);
  }
  return {
    active: signals.length > 0,
    remotionActive: signals.includes('remotion render'),
    ffmpegActive: signals.includes('ffmpeg render chunk'),
    chromeActive: signals.includes('chrome headless shell (render browser)'),
    signals,
    errors,
  };
}

// Wait until no render is active, or the bound expires. Never throws:
// a probe failure inside the loop is reported on the returned status.
async function waitForRenderIdle(options = {}) {
  const env = options.env || process.env;
  const waitMs = options.waitMs !== undefined ? options.waitMs : renderGateWaitMs(env);
  const pollMs = options.pollMs !== undefined ? options.pollMs : WAIT_POLL_MS;
  const onWait = typeof options.onWait === 'function' ? options.onWait : null;
  const startedAt = Date.now();
  let lastStatus = await isRenderActive(options);
  while (lastStatus.active) {
    const waitedMs = Date.now() - startedAt;
    if (waitedMs >= waitMs) {
      return { idle: false, waitedMs, waitMs, status: lastStatus };
    }
    if (onWait) {
      try { onWait(lastStatus, waitedMs); } catch (_) { /* logging must not break the wait */ }
    }
    await sleep(Math.min(pollMs, Math.max(0, waitMs - waitedMs)));
    lastStatus = await isRenderActive(options);
  }
  return { idle: true, waitedMs: Date.now() - startedAt, waitMs, status: lastStatus };
}

function printStatusHuman(status) {
  if (status.active) {
    console.log(`[RenderGate] render ACTIVE: ${status.signals.join('; ')} — background work must yield or wait`);
  } else {
    console.log('[RenderGate] no render active');
  }
  for (const error of status.errors) {
    console.log(`[RenderGate] probe note: ${error}`);
  }
}

async function main(argv) {
  const args = argv.slice(2);
  const command = (args[0] || 'status').toLowerCase();
  const json = args.includes('--json');
  const strict = args.includes('--strict');
  const waitMsArg = args.find((a) => a.startsWith('--wait-ms='));
  const waitSecondsArg = args.find((a) => a.startsWith('--wait-seconds='));
  if (command === 'status') {
    const status = await isRenderActive();
    if (json) console.log(JSON.stringify(status, null, 2));
    else printStatusHuman(status);
    process.exitCode = status.active ? 2 : 0;
    return;
  }
  if (command === 'wait') {
    if (!renderGateEnabled()) {
      console.log('[RenderGate] gate disabled (VIDZEO_RENDER_GATE=off); not waiting');
      process.exitCode = 0;
      return;
    }
    let waitMs;
    if (waitMsArg) waitMs = Number(waitMsArg.split('=')[1]);
    else if (waitSecondsArg) waitMs = Number(waitSecondsArg.split('=')[1]) * 1000;
    else waitMs = renderGateWaitMs();
    if (!Number.isFinite(waitMs) || waitMs <= 0) waitMs = renderGateWaitMs();
    let lastNotice = 0;
    const result = await waitForRenderIdle({
      waitMs,
      onWait: (status, waitedMs) => {
        if (Date.now() - lastNotice >= 30000) {
          lastNotice = Date.now();
          console.log(`[RenderGate] render active (${status.signals.join('; ')}) — waiting ${Math.round(waitedMs / 1000)}s of ${Math.round(waitMs / 1000)}s`);
        }
      },
    });
    if (json) console.log(JSON.stringify(result, null, 2));
    if (result.idle) {
      console.log(`[RenderGate] render finished after ${Math.round(result.waitedMs / 1000)}s; machine is free`);
      process.exitCode = 0;
      return;
    }
    console.log(`[RenderGate] WARNING: render still active after ${Math.round(result.waitedMs / 1000)}s (${result.status.signals.join('; ')}) — proceeding anyway; the render will stay starved, re-check before heavy work`);
    process.exitCode = strict ? 3 : 0;
    return;
  }
  console.error('usage: node render-gate.js status [--json] | wait [--wait-ms N | --wait-seconds N] [--strict] [--json]');
  process.exitCode = 1;
}

if (require.main === module) {
  main(process.argv).catch((error) => {
    console.error(`[RenderGate] failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  isRenderActive,
  waitForRenderIdle,
  classifyProcessLine,
  renderGateWaitMs,
  renderGateEnabled,
  DEFAULT_WAIT_MS,
};
