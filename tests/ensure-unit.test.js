'use strict';

/**
 * Startup self-verify for the systemd unit (reboot hardening, Dec 7, 2026).
 *
 * scripts/ensure-unit.sh is sourced by start-daemon.sh on every start:
 * if the installed unit is missing or stale vs the repo-vendored copy
 * it is reinstalled + daemon-reloaded; any failure degrades to a
 * warning and the start proceeds. These tests drive the sourced
 * function with a fake unit path + stubbed systemctl and assert:
 *   (a) a missing unit gets installed in the fake root;
 *   (b) a stale unit gets refreshed;
 *   (c) an in-sync unit is untouched (mtime + no reload);
 *   (d) a simulated install failure does not block the start
 *       (function returns 0, warning on stderr);
 *   (e) a missing repo copy warns and returns 0;
 *   (f) start-daemon.sh actually sources the helper and calls it.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..');
const HELPER = path.join(REPO_ROOT, 'scripts', 'ensure-unit.sh');
const REPO_UNIT = 'repo unit v2\n';

function makeSandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ensure-unit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'systemctl'), `#!/usr/bin/env bash
echo "systemctl $*" >> "${dir}/systemctl.log"
exit 0
`, 'utf8');
  fs.chmodSync(path.join(bin, 'systemctl'), 0o755);
  const repoUnit = path.join(dir, 'repo', 'muse-daemon.service');
  fs.mkdirSync(path.dirname(repoUnit), { recursive: true });
  fs.writeFileSync(repoUnit, REPO_UNIT, 'utf8');
  const unitPath = path.join(dir, 'etc', 'systemd', 'system', 'muse-daemon.service');
  return { dir, bin, repoUnit, unitPath };
}

function runEnsure(sb, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    execFile('bash', ['-c', `. "${HELPER}"; ensure_systemd_unit; printf 'rc=%s\\n' "$?"`], {
      timeout: 15000,
      env: {
        ...process.env,
        PATH: `${sb.bin}${path.delimiter}${process.env.PATH}`,
        ENSURE_UNIT_PATH: sb.unitPath,
        ENSURE_UNIT_REPO: sb.repoUnit,
        ...extraEnv
      }
    }, (error, stdout, stderr) => {
      if (error) return reject(new Error(`ensure-unit failed: ${stderr || error.message}`));
      const systemctlLog = fs.existsSync(path.join(sb.dir, 'systemctl.log'))
        ? fs.readFileSync(path.join(sb.dir, 'systemctl.log'), 'utf8') : '';
      resolve({ stdout, stderr, systemctlLog });
    });
  });
}

test('(a) a missing unit gets installed in the fake root', async (t) => {
  const sb = makeSandbox(t);
  assert.ok(!fs.existsSync(sb.unitPath), 'unit starts missing');
  const res = await runEnsure(sb);
  assert.match(res.stdout, /rc=0/, 'function must return 0');
  assert.equal(fs.readFileSync(sb.unitPath, 'utf8'), REPO_UNIT, 'installed unit must equal the repo copy');
  assert.ok(res.systemctlLog.includes('daemon-reload'), 'must reload systemd after install');
  assert.match(res.stderr, /reinstalled from repo copy/);
});

test('(b) a stale unit gets refreshed', async (t) => {
  const sb = makeSandbox(t);
  fs.mkdirSync(path.dirname(sb.unitPath), { recursive: true });
  fs.writeFileSync(sb.unitPath, 'stale unit v1\n', 'utf8');
  const res = await runEnsure(sb);
  assert.match(res.stdout, /rc=0/);
  assert.equal(fs.readFileSync(sb.unitPath, 'utf8'), REPO_UNIT, 'stale unit must be refreshed to the repo copy');
  assert.ok(res.systemctlLog.includes('daemon-reload'), 'must reload systemd after refresh');
});

test('(c) an in-sync unit is untouched', async (t) => {
  const sb = makeSandbox(t);
  fs.mkdirSync(path.dirname(sb.unitPath), { recursive: true });
  fs.writeFileSync(sb.unitPath, REPO_UNIT, 'utf8');
  const mtime = fs.statSync(sb.unitPath).mtimeMs;
  const res = await runEnsure(sb);
  assert.match(res.stdout, /rc=0/);
  assert.equal(fs.statSync(sb.unitPath).mtimeMs, mtime, 'in-sync unit must not be rewritten');
  assert.equal(res.systemctlLog, '', 'in-sync unit must not trigger a reload');
  assert.equal(res.stderr, '', 'in-sync unit must not warn');
});

test('(d) a simulated install failure does not block the start', async (t) => {
  const sb = makeSandbox(t);
  // /proc is read-only: the copy cannot succeed, whatever the user.
  const res = await runEnsure(sb, { ENSURE_UNIT_PATH: '/proc/muse-daemon.service' });
  assert.match(res.stdout, /rc=0/, 'function must still return 0 on install failure');
  assert.match(res.stderr, /WARNING could not install/, 'must warn on stderr');
  assert.equal(res.systemctlLog, '', 'a failed install must not reload');
});

test('(e) a missing repo copy warns and returns 0', async (t) => {
  const sb = makeSandbox(t);
  const res = await runEnsure(sb, { ENSURE_UNIT_REPO: path.join(sb.dir, 'no-such-unit.service') });
  assert.match(res.stdout, /rc=0/);
  assert.match(res.stderr, /WARNING repo unit copy missing/);
  assert.ok(!fs.existsSync(sb.unitPath), 'nothing must be installed without a repo copy');
});

test('(f) start-daemon.sh sources the helper and calls it', () => {
  const start = fs.readFileSync(path.join(REPO_ROOT, 'start-daemon.sh'), 'utf8');
  assert.ok(start.includes('scripts/ensure-unit.sh'), 'start-daemon.sh must source ensure-unit.sh');
  assert.ok(start.includes('ensure_systemd_unit'), 'start-daemon.sh must call ensure_systemd_unit');
  assert.ok(start.includes('ensure_systemd_unit || true'), 'the call must never fail the start');
});
