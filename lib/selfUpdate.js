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
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_TIMEOUT_MS = 60000; // per git call (fetch is the long pole)
const MAX_TOTAL_MS = 90000; // whole update, so startup is never delayed long
const DEFAULT_BRANCH = 'main';
const SAFE_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$/;
const SAFE_REPO_URL_RE = /^(?:https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?:\.git)?|git@github\.com:[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?:\.git)?|file:\/\/.+|[A-Za-z]:[\\/].+|\/.+)$/i;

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

async function readRepoGitInfo(repoRoot, { execFn, timeoutMs = 5000 } = {}) {
  const run = execFn || defaultExecFn;
  try {
    if (!repoRoot || !fs.existsSync(path.join(repoRoot, '.git'))) {
      return { isGitRepo: false, branch: '', commit: '' };
    }
    const [branchRes, commitRes] = await Promise.all([
      run('git', ['branch', '--show-current'], { cwd: repoRoot, timeoutMs }),
      run('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, timeoutMs })
    ]);
    return {
      isGitRepo: true,
      branch: String(branchRes.stdout || '').trim(),
      commit: String(commitRes.stdout || '').trim()
    };
  } catch {
    return { isGitRepo: false, branch: '', commit: '' };
  }
}

function validateRemoteSyncArgs(repoUrl, branch) {
  const cleanBranch = String(branch || DEFAULT_BRANCH).trim();
  if (!SAFE_BRANCH_RE.test(cleanBranch) || cleanBranch.includes('..')) {
    throw new Error(`Invalid repository branch "${cleanBranch}"`);
  }
  const cleanUrl = String(repoUrl || '').trim();
  if (cleanUrl && (cleanUrl.startsWith('-') || /[\r\n\0\s]/.test(cleanUrl) || !SAFE_REPO_URL_RE.test(cleanUrl))) {
    throw new Error('Invalid repository URL');
  }
  return { repoUrl: cleanUrl, branch: cleanBranch };
}

async function maybeInstallProductionDeps(run, repoRoot, changedFiles, { runNpmInstall, timeoutMs = 120000, logLine }) {
  if (runNpmInstall === false) return;
  const needsInstall = changedFiles.some(file => file === 'package.json' || file === 'package-lock.json');
  if (!needsInstall || !fs.existsSync(path.join(repoRoot, 'package.json'))) return;
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  logLine('[repo-sync] package manifest changed; installing production dependencies...');
  await run(npmBin, ['install', '--omit=dev'], { cwd: repoRoot, timeoutMs });
}

async function syncRepoFromRemote({
  repoRoot,
  repoUrl = '',
  branch = DEFAULT_BRANCH,
  timeoutMs = 120000,
  execFn,
  logger,
  runNpmInstall = true
} = {}) {
  const logLine = (message) => {
    try {
      if (typeof logger === 'function') logger(message);
      else if (logger && typeof logger.info === 'function') logger.info(message);
      else console.log(message);
    } catch { /* ignore */ }
  };
  const run = execFn || defaultExecFn;
  try {
    if (!repoRoot || typeof repoRoot !== 'string') throw new Error('repoRoot is required');
    const validated = validateRemoteSyncArgs(repoUrl, branch);
    const targetBranch = validated.branch;
    let targetUrl = validated.repoUrl;

    const info = await readRepoGitInfo(repoRoot, { execFn: run, timeoutMs: Math.min(timeoutMs, 10000) });
    if (info.isGitRepo) {
      const statusOut = await run('git', ['status', '--porcelain=v1'], { cwd: repoRoot, timeoutMs: Math.min(timeoutMs, 15000) });
      const dirty = splitLines(statusOut.stdout).filter((line) => !line.startsWith('??'));
      if (dirty.length) {
        const message = `Local tracked files have uncommitted edits (${dirty.slice(0, 4).join(', ')}); clean them before remote sync.`;
        logLine(`[repo-sync] failed: ${message}`);
        return {
          updated: false,
          status: 'failed',
          reason: 'dirty',
          branch: info.branch || targetBranch,
          commit: info.commit,
          previousCommit: info.commit,
          message
        };
      }

      if (!targetUrl) {
        try {
          const originOut = await run('git', ['remote', 'get-url', 'origin'], { cwd: repoRoot, timeoutMs: 10000 });
          targetUrl = String(originOut.stdout || '').trim();
        } catch { /* handled below */ }
      }
      if (!targetUrl) {
        return {
          updated: false,
          status: 'failed',
          reason: 'no_remote',
          branch: info.branch || targetBranch,
          commit: info.commit,
          previousCommit: info.commit,
          message: 'No git origin URL configured on worker and none was sent by CMS.'
        };
      }

      // Ensure origin points to the requested GitHub repository URL.
      try {
        const currentOrigin = (await run('git', ['remote', 'get-url', 'origin'], { cwd: repoRoot, timeoutMs: 10000 })).stdout.trim();
        if (currentOrigin !== targetUrl) {
          await run('git', ['remote', 'set-url', 'origin', targetUrl], { cwd: repoRoot, timeoutMs: 10000 });
        }
      } catch {
        await run('git', ['remote', 'add', 'origin', targetUrl], { cwd: repoRoot, timeoutMs: 10000 });
      }

      logLine(`[repo-sync] fetching ${targetUrl} (${targetBranch})...`);
      await run('git', ['fetch', '--prune', 'origin', targetBranch], { cwd: repoRoot, timeoutMs });
      const remoteCommit = (await run('git', ['rev-parse', `origin/${targetBranch}`], { cwd: repoRoot, timeoutMs: 10000 })).stdout.trim();

      if (info.commit === remoteCommit && info.branch === targetBranch) {
        const message = `Already up to date on ${targetBranch} (${remoteCommit.slice(0, 7)})`;
        logLine(`[repo-sync] ${message}`);
        return {
          updated: false,
          status: 'up_to_date',
          branch: targetBranch,
          commit: remoteCommit,
          previousCommit: info.commit,
          message
        };
      }

      let changedFiles = [];
      if (info.commit) {
        try {
          const diffOut = await run('git', ['diff', '--name-only', info.commit, `origin/${targetBranch}`], { cwd: repoRoot, timeoutMs: 15000 });
          changedFiles = splitLines(diffOut.stdout);
        } catch {
          changedFiles = [];
        }
      }

      await run('git', ['checkout', '-B', targetBranch, `origin/${targetBranch}`], { cwd: repoRoot, timeoutMs });
      const newCommit = (await run('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, timeoutMs: 10000 })).stdout.trim();
      await maybeInstallProductionDeps(run, repoRoot, changedFiles, { runNpmInstall, timeoutMs, logLine });

      const message = `Synced ${targetBranch} to ${newCommit.slice(0, 7)} (from ${info.commit ? info.commit.slice(0, 7) : 'uninitialized'})`;
      logLine(`[repo-sync] ${message}`);
      return {
        updated: true,
        status: 'updated',
        branch: targetBranch,
        commit: newCommit,
        previousCommit: info.commit,
        message
      };
    }

    // Non-git directory fallback: clone cleanly into a temp checkout and attach repo + tracked files
    // without touching existing untracked config, credentials, or work checkpoints.
    if (!targetUrl) {
      return {
        updated: false,
        status: 'failed',
        reason: 'no_remote',
        branch: targetBranch,
        commit: '',
        previousCommit: '',
        message: 'Worker directory is not a git repo and CMS provided no clone URL.'
      };
    }

    const tmpClone = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-repo-clone-'));
    try {
      logLine(`[repo-sync] cloning ${targetUrl} (${targetBranch}) into clean staging directory...`);
      await run('git', ['clone', '--branch', targetBranch, '--single-branch', targetUrl, tmpClone], { cwd: os.tmpdir(), timeoutMs });
      const remoteCommit = (await run('git', ['rev-parse', 'HEAD'], { cwd: tmpClone, timeoutMs: 10000 })).stdout.trim();
      const trackedOut = await run('git', ['ls-files'], { cwd: tmpClone, timeoutMs: 15000 });
      const trackedFiles = splitLines(trackedOut.stdout);

      fs.cpSync(path.join(tmpClone, '.git'), path.join(repoRoot, '.git'), { recursive: true, force: true });
      for (const rel of trackedFiles) {
        const srcFile = path.join(tmpClone, rel);
        const destFile = path.join(repoRoot, rel);
        fs.mkdirSync(path.dirname(destFile), { recursive: true });
        fs.copyFileSync(srcFile, destFile);
      }
      await run('git', ['reset', '--mixed', 'HEAD'], { cwd: repoRoot, timeoutMs: 15000 });
      await maybeInstallProductionDeps(run, repoRoot, trackedFiles, { runNpmInstall, timeoutMs, logLine });

      const message = `Cloned ${targetBranch} (${remoteCommit.slice(0, 7)})`;
      logLine(`[repo-sync] ${message}`);
      return {
        updated: true,
        status: 'updated',
        clonedFresh: true,
        branch: targetBranch,
        commit: remoteCommit,
        previousCommit: '',
        message
      };
    } finally {
      fs.rmSync(tmpClone, { recursive: true, force: true });
    }
  } catch (error) {
    const message = String((error && error.message) || error);
    logLine(`[repo-sync] failed: ${message}`);
    return {
      updated: false,
      status: 'failed',
      reason: 'error',
      branch: String(branch || DEFAULT_BRANCH),
      commit: '',
      previousCommit: '',
      message
    };
  }
}

module.exports = { selfUpdateRepo, syncRepoFromRemote, readRepoGitInfo };
