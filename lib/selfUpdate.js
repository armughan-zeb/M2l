'use strict';

/**
 * Startup self-update: pull the latest branch onto disk with a cherry-pick
 * when the working tree is clean.
 *
 * The daemon process keeps running the code it loaded at start; an update
 * only lands files on disk and takes effect on the next daemon restart.
 * Nothing here ever throws, restarts, or re-execs the daemon, and the
 * whole update is bounded to ~90s so startup is never delayed long.
 *
 *   const { selfUpdateRepo } = require('./selfUpdate');
 *   const result = await selfUpdateRepo({ repoRoot: __dirname, logger: log });
 *   // { updated: true, commits: ['abc1234'] }
 *   // { updated: false, skipped: 'disabled' | 'dirty' | 'up-to-date' | 'conflict' | 'error', ... }
 *
 * Env:
 *   MUSE_AUTO_UPDATE=0  disables the update entirely.
 *
 * `execFn(command, args, { cwd, timeoutMs })` defaults to a real `git`
 * spawn and returns a promise of `{ stdout, stderr }`. Tests inject a
 * fake; the shipped tests use the real git binary against temp repos
 * with local-path remotes (hermetic, no network).
 *
 * "Incoming" is not the plain `git log HEAD..origin/<branch>`: a
 * cherry-picked commit gets a NEW sha, so it would show up forever and
 * the next start would re-pick it into a false conflict. Instead
 * `git cherry` marks commits whose patch is already in HEAD (`-`), and
 * a failed pick is arbitrated with `git merge-tree --write-tree`
 * (a clean merge that yields HEAD's exact tree proves the change is
 * already applied). Mode-only snapshot commits are skipped outright —
 * picking one would only strip the scripts' +x bits.
 */

const { execFile } = require('node:child_process');

const DEFAULT_TIMEOUT_MS = 60000; // per git call (fetch is the long pole)
const MAX_TOTAL_MS = 90000; // whole update, so startup is never delayed long
const DEFAULT_BRANCH = 'fix/media-round14';

function defaultExecFn(command, args, options = {}) {
  const timeout = Math.max(1000, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS);
  return new Promise((resolve, reject) => {
    execFile(command, args, {
      cwd: options.cwd,
      timeout,
      maxBuffer: 1024 * 1024,
      encoding: 'utf8'
    }, (error, stdout, stderr) => {
      if (error) {
        const wrapped = new Error(`command failed: ${command} ${args.join(' ')}: ${String(error.message || error)}`);
        wrapped.stdout = stdout;
        wrapped.stderr = stderr;
        wrapped.code = error.code;
        reject(wrapped);
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function splitLines(text) {
  return String(text || '').split('\n').map((line) => line.trim()).filter(Boolean);
}

// Commits on origin/<branch> that carry content HEAD does not have yet,
// oldest first. Uses `git cherry` patch equivalence (a cherry-picked
// commit has a new sha, so the plain log can never call it applied),
// drops mode-only/empty commits, and falls back to the plain log when
// `git cherry` is unavailable.
async function incomingCommits(run, repoRoot, branch, timeoutMs, logLine) {
  let fresh = null;
  try {
    const cherry = await run('git', ['cherry', 'HEAD', `origin/${branch}`], { cwd: repoRoot, timeoutMs });
    fresh = new Set(
      splitLines(cherry.stdout)
        .filter((line) => line.startsWith('+'))
        .map((line) => line.slice(1).trim().split(/\s+/)[0])
        .filter(Boolean)
    );
  } catch {
    fresh = null; // fall back to the plain log below
  }
  const logOut = await run('git', ['log', '--reverse', '--format=%H', `HEAD..origin/${branch}`], { cwd: repoRoot, timeoutMs });
  const ordered = splitLines(logOut.stdout);
  const candidates = fresh ? ordered.filter((sha) => fresh.has(sha)) : ordered;
  const withContent = [];
  for (const sha of candidates) {
    let hasContent = true;
    try {
      const stat = await run('git', ['show', '--numstat', '--format=', sha], { cwd: repoRoot, timeoutMs });
      const lines = splitLines(stat.stdout);
      hasContent = lines.some((line) => {
        const [added, deleted] = line.split('\t');
        if (added === '-' || deleted === '-') return true; // binary change
        return (Number(added) || 0) + (Number(deleted) || 0) > 0;
      });
    } catch {
      // If the stat check fails, try the pick and let git decide.
    }
    if (!hasContent) {
      logLine(`[self-update] skipping ${sha}: no content change (mode-only or empty)`);
      continue;
    }
    withContent.push(sha);
  }
  return withContent;
}

// True when the candidate's change is already in HEAD even though its
// patch shape differs (e.g. a snapshot commit whose diff was squashed):
// a real three-way merge of HEAD and the candidate that comes out clean
// with HEAD's exact tree proves the candidate adds nothing.
async function alreadyApplied(run, repoRoot, sha, timeoutMs) {
  try {
    const headTree = (await run('git', ['rev-parse', 'HEAD^{tree}'], { cwd: repoRoot, timeoutMs })).stdout.trim();
    const merged = await run('git', ['merge-tree', '--write-tree', 'HEAD', sha], { cwd: repoRoot, timeoutMs });
    const mergedTree = splitLines(merged.stdout)[0];
    return Boolean(mergedTree) && mergedTree === headTree;
  } catch {
    return false;
  }
}

async function selfUpdateRepo({ repoRoot, timeoutMs, execFn, logger } = {}) {
  const logLine = (message) => {
    try {
      if (typeof logger === 'function') logger(message);
      else if (logger && typeof logger.info === 'function') logger.info(message);
      else console.log(message);
    } catch { /* logging must never break the update */ }
  };
  const run = execFn || defaultExecFn;
  const startedAt = Date.now();
  const perCallTimeout = Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
  const remainingMs = () => MAX_TOTAL_MS - (Date.now() - startedAt);
  const callTimeoutMs = () => Math.max(1000, Math.min(perCallTimeout, remainingMs()));
  const budgetExceeded = () => remainingMs() <= 0;

  try {
    if (process.env.MUSE_AUTO_UPDATE === '0') {
      logLine('[self-update] skipped: disabled (MUSE_AUTO_UPDATE=0)');
      return { updated: false, skipped: 'disabled' };
    }
    if (!repoRoot || typeof repoRoot !== 'string') {
      throw new Error('repoRoot is required');
    }

    // 1. Dirty tree? Any tracked modification or staged change blocks the
    // update (an operator or another session may be mid-edit). Untracked
    // files (e.g. vidnets/) are fine — only '??' lines are ignored.
    const status = await run('git', ['status', '--porcelain=v1'], { cwd: repoRoot, timeoutMs: callTimeoutMs() });
    const dirty = splitLines(status.stdout).filter((line) => !line.startsWith('??'));
    if (dirty.length) {
      logLine(`[self-update] skipped: dirty working tree (${dirty.length} tracked change(s))`);
      return { updated: false, skipped: 'dirty' };
    }

    // 2. Current branch (default when detached or undetectable).
    let branch = DEFAULT_BRANCH;
    try {
      const out = await run('git', ['branch', '--show-current'], { cwd: repoRoot, timeoutMs: callTimeoutMs() });
      const current = String(out.stdout || '').trim();
      if (current) branch = current;
    } catch { /* keep the default branch */ }

    // 3. Fetch, then list incoming commits (oldest first).
    if (budgetExceeded()) throw new Error('startup time budget exceeded');
    logLine(`[self-update] fetching origin (branch ${branch})`);
    await run('git', ['fetch', 'origin'], { cwd: repoRoot, timeoutMs: callTimeoutMs() });
    const oldestFirst = await incomingCommits(run, repoRoot, branch, callTimeoutMs(), logLine);
    if (!oldestFirst.length) {
      logLine('[self-update] up-to-date: no incoming commits');
      return { updated: false, skipped: 'up-to-date' };
    }

    // 4. Cherry-pick oldest-first. A failure aborts the in-progress pick
    // and leaves the tree exactly as it was before this commit — unless
    // the change is already applied, in which case it is skipped.
    logLine(`[self-update] ${oldestFirst.length} incoming commit(s): ${oldestFirst.join(', ')}`);
    const picked = [];
    for (const sha of oldestFirst) {
      if (budgetExceeded()) {
        logLine('[self-update] stopped: startup time budget reached before finishing picks');
        return { updated: false, skipped: 'error', error: 'startup time budget exceeded', commits: picked };
      }
      try {
        await run('git', ['cherry-pick', sha], { cwd: repoRoot, timeoutMs: callTimeoutMs() });
        picked.push(sha);
        logLine(`[self-update] cherry-picked ${sha}`);
      } catch (error) {
        try {
          await run('git', ['cherry-pick', '--abort'], { cwd: repoRoot, timeoutMs: callTimeoutMs() });
        } catch { /* no pick in progress — nothing to abort */ }
        if (await alreadyApplied(run, repoRoot, sha, callTimeoutMs())) {
          logLine(`[self-update] skipping ${sha}: change already applied`);
          continue;
        }
        logLine(`[self-update] conflict picking ${sha}: ${String(error.message || error)}`);
        return { updated: false, skipped: 'conflict', commits: picked };
      }
    }
    logLine(`[self-update] updated: ${picked.length} commit(s) cherry-picked`);
    if (!picked.length) {
      // Every candidate turned out to be already applied.
      return { updated: false, skipped: 'up-to-date' };
    }
    return { updated: true, commits: picked };
  } catch (error) {
    const message = String((error && error.message) || error);
    logLine(`[self-update] error: ${message}`);
    return { updated: false, skipped: 'error', error: message };
  }
}

module.exports = { selfUpdateRepo };
