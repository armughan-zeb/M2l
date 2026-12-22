'use strict';

/**
 * Startup self-update tests.
 *
 * Hermetic: temp repos, local-path remotes, the real git binary, no
 * network. Each test builds a fake origin repo, clones it as the work
 * repo, advances the origin, then asserts what selfUpdateRepo does.
 */

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { selfUpdateRepo, readGitMeta, applyRemoteRepoUpdate, checkRemoteAhead, createRepoUpdateCoordinator } = require('../lib/selfUpdate');

const BRANCH = 'fix/media-round14';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
}

function writeFile(dir, name, content) {
  fs.writeFileSync(path.join(dir, name), content);
}

function makeOrigin(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'self-update-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin');
  fs.mkdirSync(origin);
  git(origin, 'init');
  git(origin, 'checkout', '-b', BRANCH);
  git(origin, 'config', 'user.email', 'test@example.com');
  git(origin, 'config', 'user.name', 'Self Update Test');
  writeFile(origin, 'a.txt', '1\n2\n3\n');
  git(origin, 'add', 'a.txt');
  git(origin, 'commit', '-m', 'base commit');
  return { root, origin };
}

function cloneWork(origin, root) {
  const work = path.join(root, 'work');
  git(root, '-c', 'core.autocrlf=false', 'clone', origin, work);
  git(work, 'config', 'core.autocrlf', 'false');
  git(work, 'config', 'user.email', 'test@example.com');
  git(work, 'config', 'user.name', 'Self Update Test');
  return work;
}

function commitIn(dir, name, content, message) {
  writeFile(dir, name, content);
  git(dir, 'add', name);
  git(dir, 'commit', '-m', message);
  return git(dir, 'rev-parse', 'HEAD').trim();
}

test('cherry-picks incoming commits from origin onto a clean tree; untracked files do not block it', async (t) => {
  delete process.env.MUSE_AUTO_UPDATE;
  const { root, origin } = makeOrigin(t);
  const work = cloneWork(origin, root);
  fs.mkdirSync(path.join(work, 'vidnets'));
  writeFile(work, path.join('vidnets', 'keep.txt'), 'untracked residue\n');
  commitIn(origin, 'b.txt', 'beta\n', 'add b.txt');

  const lines = [];
  const result = await selfUpdateRepo({ repoRoot: work, logger: (message) => lines.push(message) });

  assert.equal(result.updated, true);
  assert.equal(result.commits.length, 1);
  assert.equal(fs.readFileSync(path.join(work, 'b.txt'), 'utf8'), 'beta\n');
  assert.ok(lines.length >= 1, 'expected at least one log line');
  // The untracked vidnets/ residue is still there (the update must not
  // touch it) and nothing tracked is modified.
  const statusLines = git(work, 'status', '--porcelain=v1').trim().split('\n').filter(Boolean);
  assert.ok(statusLines.length >= 1, 'expected the untracked dir to still show up');
  assert.ok(statusLines.every((line) => line.startsWith('??')), 'only untracked entries should remain');

  const again = await selfUpdateRepo({ repoRoot: work, logger: () => {} });
  assert.deepEqual(again, { updated: false, skipped: 'up-to-date' });
});

test('skips when the working tree has tracked modifications', async (t) => {
  delete process.env.MUSE_AUTO_UPDATE;
  const { root, origin } = makeOrigin(t);
  const work = cloneWork(origin, root);
  commitIn(origin, 'b.txt', 'beta\n', 'add b.txt');
  writeFile(work, 'a.txt', 'alpha-dirty\n');

  const result = await selfUpdateRepo({ repoRoot: work, logger: () => {} });

  assert.deepEqual(result, { updated: false, skipped: 'dirty' });
  assert.equal(fs.existsSync(path.join(work, 'b.txt')), false);
});

test('skips when MUSE_AUTO_UPDATE=0', async (t) => {
  const { root, origin } = makeOrigin(t);
  const work = cloneWork(origin, root);
  commitIn(origin, 'b.txt', 'beta\n', 'add b.txt');
  const previous = process.env.MUSE_AUTO_UPDATE;
  process.env.MUSE_AUTO_UPDATE = '0';
  try {
    const result = await selfUpdateRepo({ repoRoot: work, logger: () => {} });
    assert.deepEqual(result, { updated: false, skipped: 'disabled' });
    assert.equal(fs.existsSync(path.join(work, 'b.txt')), false);
  } finally {
    if (previous === undefined) delete process.env.MUSE_AUTO_UPDATE;
    else process.env.MUSE_AUTO_UPDATE = previous;
  }
});

test('aborts a conflicting cherry-pick, keeps already-picked commits, and leaves the tree clean', async (t) => {
  delete process.env.MUSE_AUTO_UPDATE;
  const { root, origin } = makeOrigin(t);
  const work = cloneWork(origin, root);
  // Local commit that will conflict with the origin's later a.txt change.
  commitIn(work, 'a.txt', 'alpha-local\n', 'local change to a.txt');
  // Two incoming commits, oldest first: a clean one, then the conflict.
  const cleanSha = commitIn(origin, 'b.txt', 'beta\n', 'add b.txt');
  commitIn(origin, 'a.txt', 'alpha-origin\n', 'origin change to a.txt');

  const result = await selfUpdateRepo({ repoRoot: work, logger: () => {} });

  assert.equal(result.updated, false);
  assert.equal(result.skipped, 'conflict');
  assert.deepEqual(result.commits, [cleanSha]);
  assert.equal(fs.readFileSync(path.join(work, 'b.txt'), 'utf8'), 'beta\n');
  assert.equal(fs.readFileSync(path.join(work, 'a.txt'), 'utf8'), 'alpha-local\n');
  assert.equal(git(work, 'status', '--porcelain=v1').trim(), '');
});

test('skips a change already applied with a different patch shape (merge-tree arbiter)', async (t) => {
  delete process.env.MUSE_AUTO_UPDATE;
  const { root, origin } = makeOrigin(t);
  const work = cloneWork(origin, root);
  // Work already carries the origin change, applied together with an
  // extra line — so `git cherry` cannot match the patch, but the
  // three-way merge proves the candidate adds nothing.
  writeFile(work, 'a.txt', '0\n1\n2b\n3\n');
  git(work, 'add', 'a.txt');
  git(work, 'commit', '-m', 'local: add line and same change');
  commitIn(origin, 'a.txt', '1\n2b\n3\n', 'origin change');

  const result = await selfUpdateRepo({ repoRoot: work, logger: () => {} });

  assert.deepEqual(result, { updated: false, skipped: 'up-to-date' });
  assert.equal(fs.readFileSync(path.join(work, 'a.txt'), 'utf8'), '0\n1\n2b\n3\n');
  assert.equal(git(work, 'status', '--porcelain=v1').trim(), '');
});

test('never throws on a directory that is not a git repo', async () => {
  delete process.env.MUSE_AUTO_UPDATE;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-update-notrepo-'));
  try {
    const result = await selfUpdateRepo({ repoRoot: dir, logger: () => {} });
    assert.equal(result.updated, false);
    assert.equal(result.skipped, 'error');
    assert.equal(typeof result.error, 'string');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('applyRemoteRepoUpdate fast-forwards cleanly and reports up_to_date on repeat', async (t) => {
  delete process.env.MUSE_AUTO_UPDATE;
  const { root, origin } = makeOrigin(t);
  const work = cloneWork(origin, root);
  const prevMeta = await readGitMeta({ repoRoot: work });
  const incomingSha = commitIn(origin, 'c.txt', 'gamma\n', 'remote update');

  const applied = await applyRemoteRepoUpdate({ repoRoot: work, branch: BRANCH, logger: () => {} });
  assert.equal(applied.ok, true);
  assert.equal(applied.updated, true);
  assert.equal(applied.status, 'updated');
  assert.equal(applied.branch, BRANCH);
  assert.equal(applied.commit, incomingSha);
  assert.equal(applied.previousCommit, prevMeta.commit);
  assert.equal(fs.readFileSync(path.join(work, 'c.txt'), 'utf8'), 'gamma\n');

  const again = await applyRemoteRepoUpdate({ repoRoot: work, branch: BRANCH, logger: () => {} });
  assert.equal(again.ok, true);
  assert.equal(again.updated, false);
  assert.equal(again.status, 'up_to_date');
  assert.equal(again.commit, incomingSha);
});

test('createRepoUpdateCoordinator defers while busy and pulls/restarts once idle', async (t) => {
  delete process.env.MUSE_AUTO_UPDATE;
  const { root, origin } = makeOrigin(t);
  const work = cloneWork(origin, root);
  const incomingSha = commitIn(origin, 'd.txt', 'delta\n', 'cms-triggered update');

  let busy = true;
  let restarted = 0;
  const statusUpdates = [];
  const client = {
    async updateStatus(payload) {
      statusUpdates.push(payload);
      return { ok: true };
    }
  };
  const coordinator = createRepoUpdateCoordinator({
    repoRoot: work,
    client,
    isBusy: () => busy,
    onRestart: () => { restarted += 1; }
  });
  await coordinator.refreshMeta();

  const req = { id: 'upd_test_1', repoUrl: origin, branch: BRANCH, strategy: 'clone_or_reset' };
  const first = await coordinator.handle(req);
  assert.equal(first.deferred, true);
  // Duplicate heartbeat dispatch while still busy must not spam waiting_idle.
  const second = await coordinator.handle(req);
  assert.equal(second.deferred, true);
  assert.equal(restarted, 0);
  assert.deepEqual(statusUpdates.map(s => s.status), ['waiting_idle']);

  busy = false;
  const flushed = await coordinator.flushPending();
  assert.equal(flushed.restarting, true);
  assert.equal(restarted, 1);
  assert.deepEqual(statusUpdates.map(s => s.status), ['waiting_idle', 'updating', 'restarting']);
  assert.equal(statusUpdates.at(-1).commit, incomingSha);
});

test('heartbeat delivery queues updates and replays a lost completion receipt without applying twice', async () => {
  let applications = 0;
  const reports = [];
  const updater = createRepoUpdateCoordinator({
    client: { async updateStatus(payload) {
      reports.push(payload.status);
      if (reports.length === 2) throw new Error('connection lost');
    } },
    readMetaFn: async () => ({ branch: 'main', commit: 'abc1234' }),
    applyUpdateFn: async () => {
      applications++;
      return { status: 'up_to_date', commit: 'abc1234', branch: 'main' };
    }
  });
  const request = { id: 'test-command', branch: 'main' };
  await updater.queue(request);
  await updater.queue(request);
  assert.equal(applications, 0);
  await updater.flushPending();
  await updater.queue(request);
  await updater.flushPending();
  assert.equal(applications, 1);
  assert.deepEqual(reports, ['updating', 'up_to_date', 'up_to_date']);
});

test('CMS pull fetches the requested branch from a local Git bundle and repeats cleanly', async t => {
  const { root, origin } = makeOrigin(t);
  const bundle = path.join(root, 'worker.bundle');
  const work = path.join(root, 'worker');
  fs.mkdirSync(work);
  git(origin, 'bundle', 'create', bundle, BRANCH);
  git(work, 'init');
  git(work, 'remote', 'add', 'origin', bundle);
  git(work, 'fetch', 'origin', BRANCH);
  git(work, 'checkout', '-B', BRANCH, 'FETCH_HEAD');
  const sha = commitIn(origin, 'worker.js', 'worker update\n', 'advance worker');
  git(origin, 'bundle', 'create', bundle, BRANCH);
  const pull = () => applyRemoteRepoUpdate({ repoRoot: work, branch: BRANCH, logger: () => {} });
  const applied = await pull();
  assert.equal(applied.status, 'updated', applied.message);
  assert.equal(applied.commit, sha);
  assert.equal((await pull()).status, 'up_to_date');
});


test('continuous idle auto-update skips when busy and applies once idle when origin advances', async (t) => {
  delete process.env.MUSE_AUTO_UPDATE;
  const { root, origin } = makeOrigin(t);
  const work = cloneWork(origin, root);
  const sha = commitIn(origin, 'auto.txt', 'auto-content\n', 'continuous idle push');

  let busy = true;
  let restarted = 0;
  const coordinator = createRepoUpdateCoordinator({
    repoRoot: work,
    client: { async updateStatus() { return { ok: true }; } },
    isBusy: () => busy,
    onRestart: () => { restarted += 1; }
  });
  await coordinator.refreshMeta();

  const whileBusy = await coordinator.checkAndApplyAutoUpdate({ branch: BRANCH, force: true });
  assert.equal(whileBusy.checked, false);
  assert.equal(restarted, 0);

  busy = false;
  const ahead = await checkRemoteAhead({ repoRoot: work, branch: BRANCH });
  assert.equal(ahead.ahead, true);
  assert.equal(ahead.aheadCount, 1);

  const applied = await coordinator.checkAndApplyAutoUpdate({ branch: BRANCH, force: true });
  assert.equal(applied.restarting, true);
  assert.equal(restarted, 1);
  assert.equal(applied.commit, sha);
  assert.equal(fs.readFileSync(path.join(work, 'auto.txt'), 'utf8'), 'auto-content\n');
});

test('priority repo update pulls and restarts immediately even while a job is busy', async (t) => {
  delete process.env.MUSE_AUTO_UPDATE;
  const { root, origin } = makeOrigin(t);
  const work = cloneWork(origin, root);
  const sha = commitIn(origin, 'priority.txt', 'priority-1\n', 'priority push');
  const statuses = [];
  let restarted = 0;

  const coordinator = createRepoUpdateCoordinator({
    repoRoot: work,
    client: { async updateStatus(p) { statuses.push(p.status); return { ok: true }; } },
    isBusy: () => true,
    priorityWhileBusy: true,
    onRestart: () => { restarted += 1; }
  });
  await coordinator.refreshMeta();

  await coordinator.queue({ id: 'upd_prio_1', branch: BRANCH, immediate: true });
  assert.equal(restarted, 1);
  assert.deepEqual(statuses, ['updating', 'restarting']);
  assert.equal(fs.readFileSync(path.join(work, 'priority.txt'), 'utf8'), 'priority-1\n');
  assert.equal((await readGitMeta({ repoRoot: work })).commit, sha);
});


test('fleet main converges to exact upstream history after local divergence, retaining a backup and worker data',async t=>{
  const {root,origin}=makeOrigin(t);
  git(origin,'checkout','-b','main');
  const work=cloneWork(origin,root);
  const mine=commitIn(work,'a.txt','worker patch','local change');
  const upstream=commitIn(origin,'a.txt','remote change','upstream change');
  writeFile(work,'worker-state','keep me');
  const command={repoRoot:work,branch:'main',exactMain:true,logger:()=>{}};
  const result=await applyRemoteRepoUpdate(command);
  assert.equal(result.status,'updated',result.message);
  assert.equal(result.commit,upstream);
  assert.equal(git(work,'rev-parse','muse-backup/'+mine).trim(),mine);
  assert.equal(fs.readFileSync(path.join(work,'worker-state'),'utf8'),'keep me');
  assert.equal((await applyRemoteRepoUpdate(command)).status,'up_to_date');
  writeFile(work,'a.txt','unsaved');
  commitIn(origin,'a.txt','newer','push');
  assert.equal((await applyRemoteRepoUpdate(command)).skipped,'dirty');
  assert.equal(fs.readFileSync(path.join(work,'a.txt'),'utf8'),'unsaved');
});
