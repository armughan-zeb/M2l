'use strict';

/**
 * One-command recovery installer (reboot hardening, Dec 7, 2026).
 *
 * scripts/install-recovery.sh installs the systemd unit (from the repo
 * copy), refreshes the persistent secure copy, and installs the
 * liveness (every 2 min) + health-monitor (every 5 min) checks as root
 * cron entries in /etc/cron.d/muse-daemon. These tests drive it with a
 * fake root (--root DIR) + stubbed systemctl and assert:
 *   - dry-run writes the unit + both cron entries with the right
 *     schedules and script paths, touching nothing real;
 *   - re-running is a no-op (identical files, no duplicated cron
 *     lines, mtimes unchanged);
 *   - a missing repo unit fails the install (non-zero exit).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'install-recovery.sh');
const REPO_UNIT = fs.readFileSync(path.join(REPO_ROOT, 'systemd', 'muse-daemon.service'), 'utf8');

function makeSandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'install-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  const root = path.join(dir, 'fakeroot');
  const runtime = path.join(dir, 'runtime');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(path.join(runtime, 'secure'), { recursive: true });
  // Stub systemctl: records calls; is-enabled/is-active answer from
  // state files (persisted across invocations). Enabled + active by
  // default so a clean install reports all PASS.
  fs.writeFileSync(path.join(dir, 'systemctl-is-enabled-ok'), '', 'utf8');
  fs.writeFileSync(path.join(dir, 'systemctl-is-active-ok'), '', 'utf8');
  fs.writeFileSync(path.join(bin, 'systemctl'), `#!/usr/bin/env bash
echo "systemctl $*" >> "${dir}/systemctl.log"
case "$1" in
  is-enabled|is-active) [ -f "${dir}/systemctl-$1-ok" ] && exit 0 || exit 1 ;;
  *) exit 0 ;;
esac
`, 'utf8');
  fs.chmodSync(path.join(bin, 'systemctl'), 0o755);
  return { dir, bin, root, runtime };
}

function runInstaller(sb, args = [], extraEnv = {}) {
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      PATH: `${sb.bin}${path.delimiter}${process.env.PATH}`,
      VIDZEO_RUNTIME_ROOT: '',
      INSTALL_RECOVERY_REPO_ROOT: REPO_ROOT.replaceAll('\\', '/'),
      TMPDIR: sb.dir.replaceAll('\\', '/'),
      INSTALL_RECOVERY_ROOT: sb.root,
      INSTALL_RECOVERY_RUNTIME: sb.runtime,
      ...extraEnv
    };
    // An explicit undefined override removes the key (e.g. so a
    // dry-run test can drop INSTALL_RECOVERY_ROOT entirely).
    for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
    execFile('bash', [SCRIPT, ...args], {
      timeout: 15000,
      env
    }, (error, stdout, stderr) => {
      const systemctlLog = fs.existsSync(path.join(sb.dir, 'systemctl.log'))
        ? fs.readFileSync(path.join(sb.dir, 'systemctl.log'), 'utf8') : '';
      resolve({ code: error ? error.code : 0, stdout, stderr, systemctlLog });
    });
  });
}

function installedPaths(sb) {
  return {
    unit: path.join(sb.root, 'etc', 'systemd', 'system', 'muse-daemon.service'),
    secureUnit: path.join(sb.runtime, 'secure', 'muse-daemon.service'),
    cron: path.join(sb.root, 'etc', 'cron.d', 'muse-daemon')
  };
}

test('installs the unit + secure copy + both cron entries with the right schedules', async (t) => {
  const sb = makeSandbox(t);
  const res = await runInstaller(sb);
  assert.equal(res.code, 0, `installer must exit 0: ${res.stderr}`);
  const p = installedPaths(sb);
  assert.equal(fs.readFileSync(p.unit, 'utf8'), REPO_UNIT, 'installed unit must equal the repo copy');
  assert.equal(fs.readFileSync(p.secureUnit, 'utf8'), REPO_UNIT, 'secure copy must equal the repo copy');
  const cron = fs.readFileSync(p.cron, 'utf8');
  const liveness = path.join(REPO_ROOT, 'scripts', 'daemon-liveness.sh').replaceAll('\\', '/');
  const monitor = path.join(REPO_ROOT, 'scripts', 'vidnets-health-monitor.sh').replaceAll('\\', '/');
  assert.match(cron, new RegExp(`^\\*/2 \\* \\* \\* \\* root ${liveness.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'm'), 'liveness must run every 2 min');
  assert.match(cron, new RegExp(`^\\*/5 \\* \\* \\* \\* root ${monitor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'm'), 'health monitor must run every 5 min');
  assert.ok(!cron.includes('/home/hatch/workspace/M2l/'), 'cron must point at this repo, not the live daemon tree');
  assert.ok(res.systemctlLog.includes('daemon-reload'), 'must reload systemd');
  assert.ok(res.systemctlLog.includes('enable muse-daemon'), 'must enable the unit');
  assert.match(res.stdout, /PASS unit /);
  assert.match(res.stdout, /PASS secure-unit /);
  assert.match(res.stdout, /PASS cron-liveness /);
  assert.match(res.stdout, /PASS cron-monitor /);
  assert.match(res.stdout, /PASS unit-enabled /);
  assert.match(res.stdout, /PASS daemon-active /);
  assert.ok(!res.stdout.includes('FAIL'), 'no FAIL lines on a clean install');
});

test('re-running is a no-op: identical files, no duplicated cron lines', async (t) => {
  const sb = makeSandbox(t);
  const first = await runInstaller(sb);
  assert.equal(first.code, 0, `first run must exit 0: ${first.stderr}`);
  const p = installedPaths(sb);
  const before = {
    unit: fs.readFileSync(p.unit, 'utf8'),
    secureUnit: fs.readFileSync(p.secureUnit, 'utf8'),
    cron: fs.readFileSync(p.cron, 'utf8'),
    unitMtime: fs.statSync(p.unit).mtimeMs,
    cronMtime: fs.statSync(p.cron).mtimeMs
  };
  const second = await runInstaller(sb);
  assert.equal(second.code, 0, `second run must exit 0: ${second.stderr}`);
  assert.equal(fs.readFileSync(p.unit, 'utf8'), before.unit);
  assert.equal(fs.readFileSync(p.secureUnit, 'utf8'), before.secureUnit);
  assert.equal(fs.readFileSync(p.cron, 'utf8'), before.cron);
  assert.equal(fs.statSync(p.unit).mtimeMs, before.unitMtime, 'unit must not be rewritten when in sync');
  assert.equal(fs.statSync(p.cron).mtimeMs, before.cronMtime, 'cron file must not be rewritten when in sync');
  const cron = before.cron;
  assert.equal(cron.split('\n').filter((l) => l.includes('daemon-liveness.sh')).length, 1, 'exactly one liveness cron line');
  assert.equal(cron.split('\n').filter((l) => l.includes('vidnets-health-monitor.sh')).length, 1, 'exactly one monitor cron line');
  assert.ok(!second.systemctlLog.includes('start muse-daemon'), 'installer must never start the daemon');
  assert.ok(!second.systemctlLog.includes('restart muse-daemon'), 'installer must never restart the daemon');
});

test('dry-run writes to a temp dir and touches nothing real', async (t) => {
  const sb = makeSandbox(t);
  const res = await runInstaller(sb, ['--dry-run'], {
    INSTALL_RECOVERY_ROOT: undefined,
    INSTALL_RECOVERY_RUNTIME: undefined
  });
  assert.equal(res.code, 0, `dry-run must exit 0: ${res.stderr}`);
  const m = res.stdout.match(/dry-run: writing to (\S+)/);
  assert.ok(m, 'dry-run must print its temp root');
  // Git Bash maps its /tmp prefix to a Windows path. TMPDIR is inside
  // our sandbox, so resolve the generated basename against that directory.
  const dryRoot = path.join(sb.dir, path.basename(m[1]));
  t.after(() => fs.rmSync(dryRoot, { recursive: true, force: true }));
  assert.equal(
    fs.readFileSync(path.join(dryRoot, 'etc', 'systemd', 'system', 'muse-daemon.service'), 'utf8'),
    REPO_UNIT
  );
  const cron = fs.readFileSync(path.join(dryRoot, 'etc', 'cron.d', 'muse-daemon'), 'utf8');
  assert.match(cron, /^\*\/2 \* \* \* \* root .*daemon-liveness\.sh/m);
  assert.match(cron, /^\*\/5 \* \* \* \* root .*vidnets-health-monitor\.sh/m);
  assert.ok(!fs.existsSync(path.join(sb.root, 'etc', 'systemd', 'system', 'muse-daemon.service')),
    'dry-run must not write to the fake root either — it uses its own temp dir');
  assert.equal(res.systemctlLog, '', 'dry-run must not call systemctl');
});

test('a missing repo unit fails the install', async (t) => {
  const sb = makeSandbox(t);
  const emptyRepo = path.join(sb.dir, 'empty-repo');
  fs.mkdirSync(path.join(emptyRepo, 'scripts'), { recursive: true });
  const res = await runInstaller(sb, [], { INSTALL_RECOVERY_REPO_ROOT: emptyRepo });
  assert.notEqual(res.code, 0, 'installer must exit non-zero without a repo unit');
  assert.match(res.stdout, /FAIL unit /);
});
