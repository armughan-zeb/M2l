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
const path = require('node:path');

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
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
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

async function selfUpdateRepo({ repoRoot, branch: requestedBranch, timeoutMs, execFn, logger } = {}) {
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

    // 2. Current branch (explicit override when provided, else local branch / default).
    let branch = String(requestedBranch || '').trim() || DEFAULT_BRANCH;
    if (!requestedBranch) {
      try {
        const out = await run('git', ['branch', '--show-current'], { cwd: repoRoot, timeoutMs: callTimeoutMs() });
        const current = String(out.stdout || '').trim();
        if (current) branch = current;
      } catch { /* keep the default branch */ }
    }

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

async function readGitMeta({ repoRoot, timeoutMs = 5000, execFn } = {}) {
  const run = execFn || defaultExecFn;
  if (!repoRoot || typeof repoRoot !== 'string') return { branch: '', commit: '' };
  let branch = '';
  let commit = '';
  try {
    const out = await run('git', ['branch', '--show-current'], { cwd: repoRoot, timeoutMs });
    branch = String(out.stdout || '').trim();
  } catch { /* ignore */ }
  try {
    const out = await run('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, timeoutMs });
    commit = String(out.stdout || '').trim();
  } catch { /* ignore */ }
  return { branch, commit };
}

function repoSlug(url) {
  const m = String(url || '').trim().match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/i);
  return m ? m[1].toLowerCase() : '';
}

async function hasUniqueLocalPatches(run, repoRoot, targetBranch, timeoutMs) {
  try {
    await run('git', ['diff', '--quiet', 'HEAD', `origin/${targetBranch}`], { cwd: repoRoot, timeoutMs });
    return false;
  } catch { /* trees differ; check commit patches via git cherry */ }
  try {
    const cherry = await run('git', ['cherry', `origin/${targetBranch}`, 'HEAD'], { cwd: repoRoot, timeoutMs });
    return splitLines(cherry.stdout).some((line) => line.startsWith('+'));
  } catch {
    return true;
  }
}

async function applyRemoteRepoUpdate({ repoRoot, branch = '', repoUrl = '', exactMain = false, timeoutMs, execFn, logger } = {}) {
  const logLine = (message) => {
    try {
      if (typeof logger === 'function') logger(message);
      else if (logger && typeof logger.info === 'function') logger.info(message);
      else console.log(message);
    } catch { /* ignore */ }
  };
  const run = execFn || defaultExecFn;
  const perCallTimeout = Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
  const previous = await readGitMeta({ repoRoot, timeoutMs: 5000, execFn: run });
  const targetBranch = String(branch || previous.branch || 'main').trim();

  if (process.env.MUSE_AUTO_UPDATE === '0') {
    return { ok: false, updated: false, status: 'failed', skipped: 'disabled', branch: targetBranch, commit: previous.commit, previousCommit: previous.commit, message: 'Auto-update disabled (MUSE_AUTO_UPDATE=0).' };
  }
  if (!repoRoot || typeof repoRoot !== 'string') {
    return { ok: false, updated: false, status: 'failed', skipped: 'error', branch: targetBranch, commit: '', previousCommit: '', message: 'repoRoot is required' };
  }

  try {
    const status = await run('git', ['status', '--porcelain=v1'], { cwd: repoRoot, timeoutMs: perCallTimeout });
    const dirty = splitLines(status.stdout).filter((line) => !line.startsWith('??'));
    if (dirty.length) {
      return {
        ok: false, updated: false, status: 'failed', skipped: 'dirty',
        branch: previous.branch || targetBranch, commit: previous.commit, previousCommit: previous.commit,
        message: `Dirty working tree (${dirty.length} tracked change(s)); cannot auto-pull cleanly.`
      };
    }

    let remoteRef = 'origin';
    const wantedSlug = repoSlug(repoUrl);
    if (repoUrl && wantedSlug) {
      try {
        const curRemote = String((await run('git', ['remote', 'get-url', 'origin'], { cwd: repoRoot, timeoutMs: 5000 })).stdout || '').trim();
        if (repoSlug(curRemote) !== wantedSlug) remoteRef = String(repoUrl).trim();
      } catch {
        remoteRef = String(repoUrl).trim();
      }
    }

    const fetchTimeout = Math.max(perCallTimeout, Number(timeoutMs) || 300000);
    await run('git', ['fetch', remoteRef, `refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`],
      { cwd: repoRoot, timeoutMs: fetchTimeout });

    const targetSha = String((await run('git', ['rev-parse', `origin/${targetBranch}`], { cwd: repoRoot, timeoutMs: 5000 })).stdout || '').trim();
    const exact = exactMain && targetBranch === 'main';
    if (exact && (!/^[a-f0-9]{40}$/.test(targetSha) || !/^[a-f0-9]{40}$/.test(previous.commit))) {
      throw new Error('Cannot verify the current and fetched Git commits.');
    }
    if (previous.commit && targetSha && previous.commit === targetSha && (!exact || previous.branch === targetBranch)) {
      return {
        ok: true, updated: false, status: 'up_to_date',
        branch: targetBranch, commit: targetSha, previousCommit: previous.commit,
        message: `Already up to date on ${targetBranch} (${targetSha.slice(0, 7)}).`
      };
    }

    let isAncestor = false;
    try {
      await run('git', ['merge-base', '--is-ancestor', 'HEAD', `origin/${targetBranch}`], { cwd: repoRoot, timeoutMs: 5000 });
      isAncestor = true;
    } catch { isAncestor = false; }

    if (exact) {
      // Keep local-only commits reachable before aligning a clean worker. Never
      // discard edited files, ignored runtime data or untracked files.
      const git = (args) => run('git', args, {cwd:repoRoot,timeoutMs:perCallTimeout});
      const localMain = await git(['rev-parse','--verify','refs/heads/main']).catch(()=>null);
      const oldMain = String(localMain?.stdout || '').trim();
      const preserve = new Set();
      if (!isAncestor) preserve.add(previous.commit);
      if (oldMain && oldMain !== previous.commit && oldMain !== targetSha) preserve.add(oldMain);
      for (const sha of preserve) {
        if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Invalid local branch revision');
        await git(['update-ref','refs/heads/muse-backup/'+sha,sha]);
        logLine('[cms-update] Preserved local history at muse-backup/'+sha);
      }
      await git(['checkout','--no-overwrite-ignore','-B','main',targetSha]);
    } else if (isAncestor) {
      await run('git', ['checkout', '-B', targetBranch, `origin/${targetBranch}`], { cwd: repoRoot, timeoutMs: perCallTimeout });
      logLine(`[cms-update] fast-forwarded ${targetBranch} to ${targetSha.slice(0, 7)}`);
    } else {
      const picked = await selfUpdateRepo({ repoRoot, branch: targetBranch, timeoutMs: perCallTimeout, execFn: run, logger });
      if (!picked.updated) {
        if (picked.skipped === 'up-to-date') {
          const uniqueLocal = await hasUniqueLocalPatches(run, repoRoot, targetBranch, perCallTimeout);
          if (!uniqueLocal) {
            await run('git', ['checkout', '-B', targetBranch, `origin/${targetBranch}`], { cwd: repoRoot, timeoutMs: perCallTimeout });
            logLine(`[cms-update] realigned diverged ${targetBranch} (patch-equivalent) to ${targetSha.slice(0, 7)}`);
          } else {
            return {
              ok: true, updated: false, status: 'up_to_date',
              branch: previous.branch || targetBranch, commit: previous.commit, previousCommit: previous.commit,
              message: `Already contains all commits from ${targetBranch} (${previous.commit.slice(0, 7)}).`
            };
          }
        } else {
          return {
            ok: false, updated: false, status: 'failed', skipped: picked.skipped,
            branch: previous.branch || targetBranch, commit: previous.commit, previousCommit: previous.commit,
            message: picked.error || `Could not apply commits from ${targetBranch} (${picked.skipped}).`
          };
        }
      }
    }

    const after = await readGitMeta({ repoRoot, timeoutMs: 5000, execFn: run });
    if (exact && (after.commit !== targetSha || after.branch !== 'main')) {
      throw new Error('Checkout differs from the fetched GitHub main commit.');
    }
    if (!execFn && previous.commit && after.commit && previous.commit !== after.commit && fs.existsSync(path.join(repoRoot, 'node_modules'))) {
      try {
        const diffNames = String((await run('git', ['diff', '--name-only', previous.commit, after.commit], { cwd: repoRoot, timeoutMs: 5000 })).stdout || '');
        if (/^package(?:-lock)?\.json$/m.test(diffNames)) {
          logLine('[cms-update] package manifest changed; running npm install --omit=dev');
          await run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: repoRoot, timeoutMs: 120000 });
        }
        const explainerDir = path.join(repoRoot, 'explainer-video');
        if (fs.existsSync(path.join(explainerDir, 'package.json'))
            && (!fs.existsSync(path.join(explainerDir, 'node_modules', 'playwright-core'))
              || !fs.existsSync(path.join(explainerDir, 'node_modules', 'three')))) {
          logLine('[cms-update] explainer-video deps missing; running npm install --omit=dev');
          await run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: explainerDir, timeoutMs: 300000 });
        }
      } catch (depErr) {
        logLine(`[cms-update] dependency refresh warning: ${depErr.message}`);
      }
    }

    return {
      ok: true, updated: true, status: 'updated',
      branch: after.branch || targetBranch,
      commit: after.commit || targetSha,
      previousCommit: previous.commit,
      message: `Pulled ${after.branch || targetBranch} (${(after.commit || targetSha).slice(0, 7)})`
    };
  } catch (error) {
    const message = String((error && error.message) || error);
    logLine(`[cms-update] failed: ${message}`);
    return {
      ok: false, updated: false, status: 'failed', skipped: 'error',
      branch: previous.branch || targetBranch, commit: previous.commit, previousCommit: previous.commit,
      message
    };
  }
}

async function checkRemoteAhead({ repoRoot, branch: requestedBranch = '', timeoutMs = 15000, execFn } = {}) {
  if (process.env.MUSE_AUTO_UPDATE === '0' || !repoRoot || typeof repoRoot !== 'string') {
    return { ahead: false, aheadCount: 0, branch: requestedBranch || 'main', skipped: 'disabled' };
  }
  const run = execFn || defaultExecFn;
  try {
    const status = await run('git', ['status', '--porcelain=v1'], { cwd: repoRoot, timeoutMs });
    const dirty = splitLines(status.stdout).filter((line) => !line.startsWith('??'));
    if (dirty.length) return { ahead: false, aheadCount: 0, branch: requestedBranch || 'main', skipped: 'dirty' };
    const meta = await readGitMeta({ repoRoot, timeoutMs: Math.min(5000, timeoutMs), execFn: run });
    const branch = String(requestedBranch || meta.branch || 'main').trim();
    await run('git', ['fetch', 'origin', branch], { cwd: repoRoot, timeoutMs });
    const countOut = await run('git', ['rev-list', '--count', `HEAD..origin/${branch}`], { cwd: repoRoot, timeoutMs });
    let aheadCount = parseInt(String(countOut.stdout || '0').trim(), 10) || 0;
    const remoteOut = await run('git', ['rev-parse', `origin/${branch}`], { cwd: repoRoot, timeoutMs: Math.min(5000, timeoutMs) });
    const remoteCommit = String(remoteOut.stdout || '').trim();
    if (aheadCount > 0) {
      const incoming = await incomingCommits(run, repoRoot, branch, timeoutMs, () => {}).catch(() => null);
      if (Array.isArray(incoming) && incoming.length === 0) {
        const uniqueLocal = await hasUniqueLocalPatches(run, repoRoot, branch, timeoutMs);
        if (uniqueLocal) aheadCount = 0;
      }
    }
    return { ahead: aheadCount > 0, aheadCount, branch, headCommit: meta.commit, remoteCommit };
  } catch (error) {
    return { ahead: false, aheadCount: 0, branch: requestedBranch || 'main', error: String(error?.message || error) };
  }
}

/**
 * Map CMS heartbeat `updateRequest` dispatches to local repo updates and
 * `/api/muse/agent/update-status` receipts, deferring safely while a job runs.
 */
function createRepoUpdateCoordinator({
  repoRoot,
  client,
  isBusy = () => false,
  applyUpdateFn = applyRemoteRepoUpdate,
  checkAheadFn = checkRemoteAhead,
  readMetaFn = readGitMeta,
  onRestart = null,
  logger = null,
  priorityWhileBusy = false
} = {}) {
  let meta = { branch: '', commit: '' };
  let activeRequestId = '';
  let deferredRequestId = '';
  let pendingRequest = null;
  let lastReceipt = null;
  let lastAutoCheckAt = 0;

  const shouldPreemptBusy = (req) => {
    if (req?.deferWhileBusy === true || req?.immediate === false) return false;
    if (req?.immediate === true) return true;
    return typeof priorityWhileBusy === 'function' ? Boolean(priorityWhileBusy(req)) : Boolean(priorityWhileBusy);
  };

  const report = async (payload) => {
    if (!client || typeof client.updateStatus !== 'function') return;
    try { await client.updateStatus(payload); return true; }
    catch { return false; }
  };

  const refreshMeta = async () => {
    meta = await readMetaFn({ repoRoot }).catch(() => meta);
    return meta;
  };

  const getMeta = () => ({ ...meta });

  // Heartbeats enqueue commands. Priority-1 updates pull and restart right
  // away (retaining checkpoints/claim markers so jobs resume on restart);
  // deferred updates run in the claim loop between jobs.
  const queue = async (req) => {
    if (!req?.id || activeRequestId === req.id) return;
    if (lastReceipt?.requestId === req.id) {
      await report(lastReceipt);
      return;
    }
    if (shouldPreemptBusy(req)) {
      pendingRequest = null;
      deferredRequestId = '';
      return execute(req, { forceWhileBusy: true });
    }
    pendingRequest = req;
    if (isBusy() && deferredRequestId !== req.id) {
      deferredRequestId = req.id;
      const acknowledged = await report({ requestId: req.id, status: 'waiting_idle', branch: req.branch,
        message: 'Waiting for the current job to finish.' });
      if (!acknowledged && deferredRequestId === req.id) deferredRequestId = '';
    }
  };

  const execute = async (req, { forceWhileBusy = false } = {}) => {
    const requestId = String(req?.id || '').trim();
    if (!requestId || activeRequestId || lastReceipt?.requestId === requestId) {
      return { skipped: 'duplicate' };
    }
    const preempt = forceWhileBusy || shouldPreemptBusy(req);
    if (isBusy() && !preempt) {
      await queue(req);
      return { deferred: true, requestId };
    }
    pendingRequest = null;
    deferredRequestId = '';
    activeRequestId = requestId;
    try {
      if (!meta.commit && !meta.branch) await refreshMeta();
      const branch = String(req.branch || meta.branch || 'main').trim();
      const busyNow = isBusy();
      await report({
        requestId,
        status: 'updating',
        branch,
        commit: meta.commit,
        previousCommit: meta.commit,
        message: busyNow
          ? `Priority update: pulling ${branch} now (in-flight job saved for resume)...`
          : `Fetching and pulling ${branch}...`
      });
      const result = await applyUpdateFn({ repoRoot, branch, repoUrl: req.repoUrl, exactMain: branch === 'main', logger });
      if (result.updated || (result.status === 'up_to_date' && meta.commit && result.commit && meta.commit !== result.commit)) {
        lastReceipt = {
          requestId,
          status: 'restarting',
          branch: result.branch || branch,
          commit: result.commit || meta.commit,
          previousCommit: result.previousCommit || '',
          message: busyNow
            ? `${result.message}; restarting worker immediately (pending job resumes from checkpoint)`
            : `${result.message}; restarting worker daemon`
        };
        await report(lastReceipt);
        await onRestart?.(result);
        return { ...result, restarting: true };
      }
      lastReceipt = {
        requestId,
        status: result.status === 'up_to_date' ? 'up_to_date' : 'failed',
        branch: result.branch || branch,
        commit: result.commit || meta.commit,
        previousCommit: result.previousCommit || meta.commit,
        message: result.message
      };
      await report(lastReceipt);
      return result;
    } finally {
      if (activeRequestId === requestId) activeRequestId = '';
    }
  };

  const flushPending = async () => {
    if (!pendingRequest) return null;
    if (isBusy() && !shouldPreemptBusy(pendingRequest)) return null;
    const req = pendingRequest;
    pendingRequest = null;
    return execute(req, { forceWhileBusy: shouldPreemptBusy(req) });
  };

  const checkAndApplyAutoUpdate = async ({ branch = '', repoUrl = '', minIntervalMs = 5 * 60 * 1000, force = false } = {}) => {
    const preempt = shouldPreemptBusy({});
    if (process.env.MUSE_AUTO_UPDATE === '0' || (!preempt && isBusy()) || activeRequestId || pendingRequest) {
      return { checked: false, skipped: 'busy_or_disabled' };
    }
    const now = Date.now();
    if (!force && minIntervalMs > 0 && (now - lastAutoCheckAt) < minIntervalMs) {
      return { checked: false, skipped: 'throttled' };
    }
    lastAutoCheckAt = now;
    if (!meta.branch && !meta.commit) await refreshMeta();
    const targetBranch = String(branch || meta.branch || 'main').trim();
    const ahead = await checkAheadFn({ repoRoot, branch: targetBranch });
    const divergedMain = targetBranch === 'main' && ahead.remoteCommit && ahead.headCommit && ahead.remoteCommit !== ahead.headCommit;
    if (!ahead.ahead && !divergedMain) return { checked: true, updated: false, branch: targetBranch, ...ahead };
    logger?.info?.(`[auto-update] Detected ${ahead.aheadCount} new commit(s) on origin/${ahead.branch}; updating${isBusy() ? ' immediately (in-flight job resumes after restart)' : ' while idle'}`);
    const autoReq = {
      id: `auto_${Date.now().toString(36)}`,
      branch: ahead.branch,
      repoUrl,
      strategy: 'clone_or_reset',
      immediate: preempt
    };
    return execute(autoReq, { forceWhileBusy: preempt });
  };

  return { refreshMeta, getMeta, queue, handle: execute, flushPending, checkAndApplyAutoUpdate };
}

module.exports = { selfUpdateRepo, readGitMeta, applyRemoteRepoUpdate, checkRemoteAhead, createRepoUpdateCoordinator };
