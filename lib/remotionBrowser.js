'use strict';

/**
 * Shared Chromium discovery & Hatch WebGL policy fallback helper for
 * Remotion renders (documentary, director heroes, presenter).
 *
 * Root cause (Dec 25-31, 2026): Hatch's patched chrome-headless-shell
 * exits immediately at chrome_main_delegate.cc:1292 with
 * "Hatch WebGL domain policy is required for browser startup" on VMs
 * where that policy is required. Retrying the same binary wastes all
 * chunk retries and Supabase attempts.
 *
 * Policy:
 *   1. Keep explicit env overrides first (operator/test contract).
 *   2. Prefer unpatched stock Chrome / Chromium / Remotion / Playwright
 *      headless shells over Hatch binaries.
 *   3. When a binary throws a browser policy startup error, blacklist
 *      it for the lifetime of the process and switch immediately to
 *      the next candidate, ending with '' (undefined -> Remotion uses
 *      or downloads its own stock chrome-headless-shell).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BROWSER_POLICY_RE = /Hatch WebGL domain policy|chrome_main_delegate\.cc:\d+.*domain policy/i;
const rejectedPaths = new Set();

function isBrowserPolicyError(err) {
  return BROWSER_POLICY_RE.test(String(err?.message || err || ''));
}

function isUsableBinary(candidate) {
  if (!candidate) return '';
  try {
    const resolved = fs.realpathSync(candidate);
    if (!fs.statSync(resolved).isFile()) return '';
    if (process.platform !== 'win32') fs.accessSync(resolved, fs.constants.X_OK);
    return resolved;
  } catch {
    return '';
  }
}

function scanPlaywrightShells(roots, maxDepth = 5) {
  const names = process.platform === 'win32'
    ? new Set(['chrome-headless-shell.exe', 'chrome.exe'])
    : new Set(['chrome-headless-shell', 'chrome', 'chromium']);
  const stack = roots.filter(Boolean).map((dir) => ({ dir, depth: 0 }));
  const seen = new Set();
  const hits = [];
  while (stack.length && hits.length < 6) {
    const { dir, depth } = stack.pop();
    if (depth > maxDepth || seen.has(dir)) continue;
    seen.add(dir);
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && names.has(entry.name)) {
        const hit = isUsableBinary(full);
        if (hit) hits.push(hit);
      } else if (entry.isDirectory() && depth < maxDepth && entry.name !== '.git') {
        stack.push({ dir: full, depth: depth + 1 });
      }
    }
  }
  return hits;
}

function browserExecutableCandidates({ env = process.env, projectDir = '', excludePaths = null } = {}) {
  const home = env.HOME || os.homedir() || '';
  const repoRoot = path.resolve(__dirname, '..');
  const excluded = new Set([...rejectedPaths, ...(excludePaths || [])].filter(Boolean));
  const strict = env.MUSE_STRICT_BROWSER_EXECUTABLE === '1';

  const explicit = [
    env.REMOTION_BROWSER_EXECUTABLE,
    env.MUSE_REMOTION_CHROME,
    env.CHROME_PATH,
    env.PUPPETEER_EXECUTABLE_PATH,
  ].filter(Boolean);

  const stock = [
    projectDir ? path.join(projectDir, 'node_modules', '.remotion', 'chrome-headless-shell', 'linux64', 'chrome-headless-shell-linux64', 'chrome-headless-shell') : '',
    path.join(repoRoot, 'node_modules', '.remotion', 'chrome-headless-shell', 'linux64', 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
    home ? path.join(home, '.remotion', 'chrome-headless-shell', 'linux64', 'chrome-headless-shell-linux64', 'chrome-headless-shell') : '',
    '/root/.remotion/chrome-headless-shell/linux64/chrome-headless-shell-linux64/chrome-headless-shell',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ].filter(Boolean);

  const hatch = [
    '/opt/chrome-headless-shell-linux64/chrome-headless-shell',
    home ? path.join(home, 'chrome-headless-shell-linux64', 'chrome-headless-shell') : '',
    '/home/hatch/chrome-headless-shell-linux64/chrome-headless-shell',
  ].filter(Boolean);

  const ordered = [];
  const seen = new Set();
  const add = (raw) => {
    const resolved = isUsableBinary(raw);
    if (!resolved || seen.has(resolved) || excluded.has(resolved)) return;
    seen.add(resolved);
    ordered.push(resolved);
  };

  for (const c of explicit) add(c);
  if (strict && ordered.length) return ordered;

  for (const c of stock) add(c);
  if (process.platform === 'linux') {
    const scanRoots = [
      projectDir ? path.join(projectDir, 'node_modules', '.remotion') : '',
      path.join(repoRoot, 'node_modules', '.remotion'),
      home ? path.join(home, '.remotion') : '',
      home ? path.join(home, '.cache', 'ms-playwright') : '',
      '/root/.cache/ms-playwright',
    ].filter(Boolean);
    for (const c of scanPlaywrightShells(scanRoots, 5)) add(c);
  }
  for (const c of hatch) add(c);
  return ordered;
}

function browserExecutablePath(env = process.env, opts = {}) {
  return browserExecutableCandidates({ env, projectDir: opts.projectDir || '', excludePaths: opts.excludePaths })[0] || '';
}

function markBrowserRejected(binPath) {
  if (!binPath) return;
  const resolved = isUsableBinary(binPath);
  rejectedPaths.add(resolved || String(binPath));
}

function clearRejectedBrowsers() {
  rejectedPaths.clear();
}

function isBrowserRejected(binPath) {
  if (!binPath) return false;
  if (rejectedPaths.has(String(binPath))) return true;
  const resolved = isUsableBinary(binPath);
  return Boolean(resolved && rejectedPaths.has(resolved));
}

/**
 * Given a failing browserExec on a policy startup error, return the
 * next candidate to try, or null when all candidates (including '' /
 * Remotion's own bundled default) have been exhausted.
 */
function pickNextBrowserExecutable({ current = '', triedUndefined = false, env = process.env, projectDir = '' } = {}) {
  if (current) markBrowserRejected(current);
  const remaining = browserExecutableCandidates({ env, projectDir });
  if (remaining.length > 0) {
    return { browserExec: remaining[0], triedUndefined, label: remaining[0] };
  }
  if (!triedUndefined && current !== '') {
    return { browserExec: '', triedUndefined: true, label: 'Remotion default browser' };
  }
  return null;
}

module.exports = {
  isBrowserPolicyError,
  browserExecutableCandidates,
  browserExecutablePath,
  markBrowserRejected,
  clearRejectedBrowsers,
  isBrowserRejected,
  pickNextBrowserExecutable,
};
