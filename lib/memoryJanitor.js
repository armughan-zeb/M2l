'use strict';

/**
 * Memory janitor (Nov 30, 2026 — operator order, QUEUE + RESILIENCE).
 *
 * Low memory used to BLOCK video work (the standalone re-render guard
 * refuses to start below 1500 MB available) while nothing ever reclaimed
 * anything. The janitor does the opposite: when free memory is low it
 * clears ONLY safe junk and never halts or disturbs video processing.
 *
 * SAFE SET (the only things ever deleted):
 *   - stale scratch under os.tmpdir() matching known throwaway patterns
 *     (cms-progress-outbox-work-*, daemon-progress-work-*, vidzeo-*,
 *     remotion-*, react-motion-*, *.tmp) older than MUSE_JANITOR_MAX_AGE_MIN
 *   - stale *.part.mp4 stubs under os.tmpdir() only
 * NEVER touched, by construction:
 *   - anything under the work root (config.WORK_ROOT) — active jobs,
 *     masters, media, render chunks, voiceover, checkpoints, sheets
 *   - the vidnets/ venv, ~/.npm cache, logs, or any live process
 *     (the janitor never kills anything; it only deletes files)
 *   - anything modified recently, anything not matching a safe pattern,
 *     anything outside os.tmpdir()
 * Last resort, only when still below threshold after file cleanup:
 * dropping the kernel page cache (echo 3 > /proc/sys/vm/drop_caches)
 * — reclaimable cache only, no process memory — gated by
 * MUSE_JANITOR_DROP_CACHES (default 1) and best-effort.
 *
 * The janitor never fails a job: every step is best-effort and it
 * returns a report instead of throwing.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('./config');
const log = require('./log');

const DEFAULT_MIN_FREE_MB = 1200;
const DEFAULT_MAX_AGE_MS = 60 * 60 * 1000;

const SAFE_TMP_PATTERNS = [
  /^cms-progress-outbox-work-/,
  /^daemon-progress-work-/,
  /^vidzeo-/,
  /^remotion-/,
  /^react-motion-/,
  /\.part\.mp4$/,
  /\.tmp$/
];

function janitorOptions(env = process.env) {
  const minFreeMb = Math.floor(Number(env.MUSE_JANITOR_MIN_FREE_MB) || DEFAULT_MIN_FREE_MB);
  const maxAgeMs = Math.max(
    5 * 60 * 1000,
    Math.floor(Number(env.MUSE_JANITOR_MAX_AGE_MIN) || 60) * 60 * 1000
  );
  return {
    minFreeMb: Number.isFinite(minFreeMb) && minFreeMb > 0 ? minFreeMb : DEFAULT_MIN_FREE_MB,
    maxAgeMs: Number.isFinite(maxAgeMs) ? maxAgeMs : DEFAULT_MAX_AGE_MS,
    dropCaches: String(env.MUSE_JANITOR_DROP_CACHES ?? '1').trim() !== '0'
      && String(env.MUSE_JANITOR_DROP_CACHES ?? '1').trim().toLowerCase() !== 'false'
  };
}

function availableMemoryMb({ readMeminfo } = {}) {
  try {
    const text = readMeminfo ? readMeminfo() : fs.readFileSync('/proc/meminfo', 'utf8');
    const m = String(text).match(/^MemAvailable:\s+(\d+)\s+kB/m);
    if (m) return Math.floor(Number(m[1]) / 1024);
  } catch { /* fall through to os.freemem */ }
  try {
    return Math.floor(os.freemem() / (1024 * 1024));
  } catch {
    return 0;
  }
}

function isSafeTmpEntry(name) {
  return SAFE_TMP_PATTERNS.some(re => re.test(name));
}

function dirSizeBytes(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      try {
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile()) total += fs.statSync(full).size;
      } catch { /* vanished mid-scan */ }
    }
  }
  return total;
}

function dropPageCache() {
  try {
    fs.writeFileSync('/proc/sys/vm/drop_caches', '3', 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * Clear safe junk when free memory is below minFreeMb. Never touches the
 * work root or any active job. Returns a report; never throws.
 *
 * Options (all optional): tmpRoot, workRoot, activeJobIds (extra guard —
 * anything under workRoot/<id> is refused even if it somehow matched),
 * minFreeMb, maxAgeMs, dropCaches, availableMb (injected reading for
 * tests), nowMs.
 */
function runMemoryJanitor(options = {}) {
  const opts = { ...janitorOptions(), ...options };
  const tmpRoot = path.resolve(String(opts.tmpRoot || os.tmpdir()));
  const workRoot = path.resolve(String(opts.workRoot || config.WORK_ROOT));
  const activeJobIds = new Set((opts.activeJobIds || []).map(String));
  const nowMs = Number(opts.nowMs) || Date.now();
  const report = {
    needed: false,
    availableBeforeMb: 0,
    availableAfterMb: 0,
    freedMb: 0,
    deleted: [],
    kept: [],
    dropCachesAttempted: false,
    dropCachesOk: false
  };
  try {
    report.availableBeforeMb = Number(opts.availableMb) || availableMemoryMb();
  } catch {
    report.availableBeforeMb = 0;
  }
  if (report.availableBeforeMb >= opts.minFreeMb) return report;
  report.needed = true;

  // Refuse outright if tmpRoot IS (or is inside) the work root: the
  // janitor must never be pointed at job files, even by misconfiguration.
  const tmpInsideWork = tmpRoot === workRoot || tmpRoot.startsWith(workRoot + path.sep);
  if (tmpInsideWork) {
    log.warn(`[memory-janitor] refusing: tmp root ${tmpRoot} is inside the work root ${workRoot}`);
    return report;
  }

  let entries = [];
  try { entries = fs.readdirSync(tmpRoot, { withFileTypes: true }); } catch { return report; }
  let freedBytes = 0;
  for (const entry of entries) {
    const full = path.join(tmpRoot, entry.name);
    // Never follow symlinks out of the tmp root, never touch anything
    // whose real path lands inside the work root.
    let stat = null;
    try {
      stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        const real = fs.realpathSync(full);
        if (real === workRoot || real.startsWith(workRoot + path.sep)) { report.kept.push(entry.name); continue; }
        report.kept.push(entry.name);
        continue;
      }
      stat = fs.statSync(full);
    } catch { continue; }
    if (!isSafeTmpEntry(entry.name)) { report.kept.push(entry.name); continue; }
    if (nowMs - stat.mtimeMs < opts.maxAgeMs) { report.kept.push(entry.name); continue; }
    // Active-job guard: a tmp entry named after an active job id is
    // never deleted (defence in depth — tmp entries should never be job
    // files, but a name collision must fail closed).
    if (activeJobIds.has(entry.name)) { report.kept.push(entry.name); continue; }
    try {
      const bytes = entry.isDirectory() ? dirSizeBytes(full) : stat.size;
      fs.rmSync(full, { recursive: true, force: true });
      freedBytes += bytes;
      report.deleted.push(entry.name);
    } catch (error) {
      log.warn(`[memory-janitor] could not remove ${full}: ${error.message}`);
    }
  }
  report.freedMb = Math.round(freedBytes / (1024 * 1024));

  try {
    report.availableAfterMb = Number(opts.availableMbAfter) || availableMemoryMb();
  } catch {
    report.availableAfterMb = report.availableBeforeMb + report.freedMb;
  }

  if (report.availableAfterMb < opts.minFreeMb && opts.dropCaches) {
    report.dropCachesAttempted = true;
    report.dropCachesOk = dropPageCache();
    if (report.dropCachesOk) {
      try { report.availableAfterMb = availableMemoryMb(); } catch { /* keep previous reading */ }
    }
  }

  log.info(`[memory-janitor] free ${report.availableBeforeMb} MB -> ${report.availableAfterMb} MB `
    + `(threshold ${opts.minFreeMb} MB); removed ${report.deleted.length} stale tmp entr${report.deleted.length === 1 ? 'y' : 'ies'} `
    + `(${report.freedMb} MB)${report.dropCachesAttempted ? `; page cache drop ${report.dropCachesOk ? 'ok' : 'failed'}` : ''}`);
  return report;
}

module.exports = {
  janitorOptions,
  availableMemoryMb,
  runMemoryJanitor,
  isSafeTmpEntry,
  DEFAULT_MIN_FREE_MB,
  DEFAULT_MAX_AGE_MS
};
