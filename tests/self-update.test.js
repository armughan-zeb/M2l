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

const { selfUpdateRepo, syncRepoFromRemote, readRepoGitInfo } = require('../lib/selfUpdate');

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
  git(root, 'clone', origin, work);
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

test('syncRepoFromRemote switches branches and recovers from diverged/reset main while keeping untracked config', async (t) => {
  const { root, origin } = makeOrigin(t);
  const work = cloneWork(origin, root);
  writeFile(work, '.muse-agent.json', '{"token":"muse_keep"}\n');
  fs.mkdirSync(path.join(work, 'work'));
  writeFile(work, path.join('work', 'state.txt'), 'keep\n');

  // Simulate force-reset remote main branch replacing fix/media-round14
  git(origin, 'checkout', '--orphan', 'main');
  git(origin, 'rm', '-rf', '.');
  const mainSha = commitIn(origin, 'fresh.txt', 'clean-main\n', 'clean orphan main');

  const res = await syncRepoFromRemote({ repoRoot: work, repoUrl: origin, branch: 'main', runNpmInstall: false, logger: () => {} });
  assert.equal(res.updated, true);
  assert.equal(res.status, 'updated');
  assert.equal(res.branch, 'main');
  assert.equal(res.commit, mainSha);
  assert.equal(fs.readFileSync(path.join(work, 'fresh.txt'), 'utf8').replace(/\r\n/g, '\n'), 'clean-main\n');
  assert.equal(fs.readFileSync(path.join(work, '.muse-agent.json'), 'utf8'), '{"token":"muse_keep"}\n');
  assert.equal(fs.readFileSync(path.join(work, 'work', 'state.txt'), 'utf8'), 'keep\n');

  const meta = await readRepoGitInfo(work);
  assert.equal(meta.branch, 'main');
  assert.equal(meta.commit, mainSha);

  const second = await syncRepoFromRemote({ repoRoot: work, repoUrl: origin, branch: 'main', runNpmInstall: false, logger: () => {} });
  assert.equal(second.updated, false);
  assert.equal(second.status, 'up_to_date');
});

test('syncRepoFromRemote clones fresh when .git is absent and preserves runtime files', async (t) => {
  const { root, origin } = makeOrigin(t);
  git(origin, 'checkout', '-B', 'main');
  const expectedSha = commitIn(origin, 'worker.txt', 'v2\n', 'main commit');

  const nonGit = path.join(root, 'zip-worker');
  fs.mkdirSync(path.join(nonGit, 'work'), { recursive: true });
  writeFile(nonGit, '.muse-agent.json', '{"token":"muse_local"}\n');
  writeFile(nonGit, path.join('work', 'job.txt'), 'saved\n');

  const res = await syncRepoFromRemote({ repoRoot: nonGit, repoUrl: origin, branch: 'main', runNpmInstall: false, logger: () => {} });
  assert.equal(res.updated, true);
  assert.equal(res.clonedFresh, true);
  assert.equal(res.status, 'updated');
  assert.equal(res.commit, expectedSha);
  assert.equal(fs.readFileSync(path.join(nonGit, 'worker.txt'), 'utf8').replace(/\r\n/g, '\n'), 'v2\n');
  assert.equal(fs.readFileSync(path.join(nonGit, '.muse-agent.json'), 'utf8'), '{"token":"muse_local"}\n');
  assert.equal(fs.readFileSync(path.join(nonGit, 'work', 'job.txt'), 'utf8'), 'saved\n');
});

test('syncRepoFromRemote refuses when tracked files have uncommitted edits', async (t) => {
  const { root, origin } = makeOrigin(t);
  const work = cloneWork(origin, root);
  writeFile(work, 'a.txt', 'dirty-change\n');

  const res = await syncRepoFromRemote({ repoRoot: work, repoUrl: origin, branch: 'main', runNpmInstall: false, logger: () => {} });
  assert.equal(res.updated, false);
  assert.equal(res.status, 'failed');
  assert.equal(res.reason, 'dirty');
  assert.equal(fs.readFileSync(path.join(work, 'a.txt'), 'utf8'), 'dirty-change\n');
});
