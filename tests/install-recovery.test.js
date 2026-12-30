'use strict';

/**
 * One-command recovery installer (reboot hardening, Dec 7, 2026).
 *
 * scripts/install-recovery.sh installs the systemd unit (from the repo
 * copy), refreshes the persistent secure copy, and installs the
 * watchdog checks as systemd timers (Dec 30, 2026): liveness 2 min,
 * pool-selfheal-local 2 min, health-monitor 15 min — local timers cost
 * zero agent scheduled runs (the agent crons blew the daily budget).
 * These tests drive it with a fake root (--root DIR) + stubbed
 * systemctl and assert:
 *   - dry-run writes the unit + all three timers with the right
 *     intervals and script paths, touching nothing real;
 *   - re-running is a no-op (identical files, mtimes unchanged);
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
    livenessTimer: path.join(sb.root, 'etc', 'systemd', 'system', 'muse-daemon-liveness.timer'),
    poolTimer: path.join(sb.root, 'etc', 'systemd', 'system', 'muse-pool-selfheal.timer'),
    healthTimer: path.join(sb.root, 'etc', 'systemd', 'system', 'muse-health-monitor.timer'),
    livenessService: path.join(sb.root, 'etc', 'systemd', 'system', 'muse-daemon-liveness.service')
  };
}

test('installs the unit + secure copy + all three watchdog timers with the right intervals', async (t) => {
  const sb = makeSandbox(t);
  const res = await runInstaller(sb);
  assert.equal(res.code, 0, `installer must exit 0: ${res.stderr}`);
  const p = installedPaths(sb);
  assert.equal(fs.readFileSync(p.unit, 'utf8'), REPO_UNIT, 'installed unit must equal the repo copy');
  assert.equal(fs.readFileSync(p.secureUnit, 'utf8'), REPO_UNIT, 'secure copy must equal the repo copy');
  assert.match(fs.readFileSync(p.livenessTimer, 'utf8'), /^OnUnitActiveSec=2min$/m, 'liveness every 2 min');
  assert.match(fs.readFileSync(p.poolTimer, 'utf8'), /^OnUnitActiveSec=2min$/m, 'pool self-heal every 2 min');
  assert.match(fs.readFileSync(p.healthTimer, 'utf8'), /^OnUnitActiveSec=15min$/m, 'health monitor every 15 min');
  const liveness = path.join(REPO_ROOT, 'scripts', 'daemon-liveness.sh').replaceAll('\\', '/');
  assert.ok(fs.readFileSync(p.livenessService, 'utf8').includes(`ExecStart=/bin/bash ${liveness}`),
    'timer service must point at this repo script');
  assert.ok(res.systemctlLog.includes('daemon-reload'), 'must reload systemd');
  assert.ok(res.systemctlLog.includes('enable muse-daemon'), 'must enable the unit');
  assert.match(res.stdout, /PASS unit /);
  assert.match(res.stdout, /PASS secure-unit /);
  assert.match(res.stdout, /PASS timer-muse-daemon-liveness /);
  assert.match(res.stdout, /PASS timer-muse-pool-selfheal /);
  assert.match(res.stdout, /PASS timer-muse-health-monitor /);
  assert.match(res.stdout, /PASS unit-enabled /);
  assert.match(res.stdout, /PASS daemon-active /);
  assert.ok(!res.stdout.includes('FAIL'), 'no FAIL lines on a clean install');
});

test('re-running is a no-op: identical files, mtimes unchanged', async (t) => {
  const sb = makeSandbox(t);
  const first = await runInstaller(sb);
  assert.equal(first.code, 0, `first run must exit 0: ${first.stderr}`);
  const p = installedPaths(sb);
  const before = {
    unit: fs.readFileSync(p.unit, 'utf8'),
    secureUnit: fs.readFileSync(p.secureUnit, 'utf8'),
    livenessTimer: fs.readFileSync(p.livenessTimer, 'utf8'),
    unitMtime: fs.statSync(p.unit).mtimeMs,
    timerMtime: fs.statSync(p.livenessTimer).mtimeMs
  };
  const second = await runInstaller(sb);
  assert.equal(second.code, 0, `second run must exit 0: ${second.stderr}`);
  assert.equal(fs.readFileSync(p.unit, 'utf8'), before.unit);
  assert.equal(fs.readFileSync(p.secureUnit, 'utf8'), before.secureUnit);
  assert.equal(fs.readFileSync(p.livenessTimer, 'utf8'), before.livenessTimer);
  assert.equal(fs.statSync(p.unit).mtimeMs, before.unitMtime, 'unit must not be rewritten when in sync');
  assert.equal(fs.statSync(p.livenessTimer).mtimeMs, before.timerMtime, 'timer must not be rewritten when in sync');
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
  assert.match(fs.readFileSync(path.join(dryRoot, 'etc', 'systemd', 'system', 'muse-daemon-liveness.timer'), 'utf8'), /^OnUnitActiveSec=2min$/m);
  assert.match(fs.readFileSync(path.join(dryRoot, 'etc', 'systemd', 'system', 'muse-pool-selfheal.timer'), 'utf8'), /^OnUnitActiveSec=2min$/m);
  assert.match(fs.readFileSync(path.join(dryRoot, 'etc', 'systemd', 'system', 'muse-health-monitor.timer'), 'utf8'), /^OnUnitActiveSec=15min$/m);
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
