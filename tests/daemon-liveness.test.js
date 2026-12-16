'use strict';

/**
 * Daemon liveness check (Dec 5, 2026 — AUTO-RESTART HARDENED).
 *
 * scripts/daemon-liveness.sh runs every 2 min from cron. These tests
 * drive it with stubbed systemctl/pgrep on PATH and temp unit paths,
 * and assert its invariants:
 *   - never stops or restarts a running daemon;
 *   - restores a wiped unit from the secure copy and starts the daemon;
 *   - never starts when the deliberate-stop marker exists;
 *   - never starts while a render child is running;
 *   - a failed start is logged and exits 0 (next tick retries).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'daemon-liveness.sh');

function makeSandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daemon-liveness-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  const runtime = path.join(dir, 'runtime');
  const state = path.join(dir, 'state');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(runtime, 'secure'), { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  const unitPath = path.join(dir, 'muse-daemon.service');
  const secureUnit = path.join(runtime, 'secure', 'muse-daemon.service');
  fs.writeFileSync(secureUnit, '[Unit]\nDescription=test daemon\n', 'utf8');
  // Stub systemctl: records calls; is-active answers from a state file
  // (persisted across invocations), start flips it unless told to fail.
  fs.writeFileSync(path.join(bin, 'systemctl'), `#!/usr/bin/env bash
echo "systemctl $*" >> "${dir}/systemctl.log"
ACTIVE_FILE="${dir}/systemctl-active"
case "$1" in
  show) echo "\${STUB_EXEC_STATUS:-0}" ;;
  is-active) [ -f "$ACTIVE_FILE" ] && exit 0 || exit 3 ;;
  start) if [ "\${STUB_SYSTEMCTL_START_OK:-1}" = "1" ]; then touch "$ACTIVE_FILE"; exit 0; else exit 1; fi ;;
  *) exit 0 ;;
esac
`, 'utf8');
  // Stub pgrep: answers the agent / render probes from env.
  fs.writeFileSync(path.join(bin, 'pgrep'), `#!/usr/bin/env bash
echo "pgrep $*" >> "${dir}/pgrep.log"
case "$*" in
  *muse-agent*) [ -n "\${STUB_PGREP_AGENT:-}" ] && printf '%s\\n' "\$STUB_PGREP_AGENT" ;;
  *ffmpeg*) [ -n "\${STUB_PGREP_RENDER:-}" ] && printf '%s\\n' "\$STUB_PGREP_RENDER" ;;
esac
exit 0
`, 'utf8');
  fs.chmodSync(path.join(bin, 'systemctl'), 0o755);
  fs.chmodSync(path.join(bin, 'pgrep'), 0o755);
  return { dir, bin, runtime, state, unitPath, secureUnit };
}

function runScript(sb, extraEnv = {}) {
  const { STUB_SYSTEMCTL_ACTIVE, ...env } = extraEnv;
  if (STUB_SYSTEMCTL_ACTIVE === '1') fs.writeFileSync(path.join(sb.dir, 'systemctl-active'), '', 'utf8');
  return new Promise((resolve, reject) => {
    execFile('bash', [SCRIPT], {
      // Git Bash starts a separate Windows process for every shell utility.
      timeout: process.platform === 'win32' ? 45000 : 15000,
      env: {
        ...process.env,
        PATH: `${sb.bin}${path.delimiter}${process.env.PATH}`,
        VIDZEO_RUNTIME_ROOT: sb.runtime,
        DAEMON_LIVENESS_STATE_DIR: sb.state,
        DAEMON_LIVENESS_UNIT_PATH: sb.unitPath,
        DAEMON_LIVENESS_SECURE_UNIT: sb.secureUnit,
        VIDZEO_REPO: path.join(sb.dir, 'repo'),
        ...env
      }
    }, (error, stdout, stderr) => {
      if (error && error.code !== 0) return reject(new Error(`liveness script failed: ${stderr || error.message}`));
      const systemctlLog = fs.existsSync(path.join(sb.dir, 'systemctl.log'))
        ? fs.readFileSync(path.join(sb.dir, 'systemctl.log'), 'utf8') : '';
      const livenessLog = fs.existsSync(path.join(sb.state, 'liveness.log'))
        ? fs.readFileSync(path.join(sb.state, 'liveness.log'), 'utf8') : '';
      resolve({ stdout, stderr, systemctlLog, livenessLog });
    });
  });
}

test('does nothing when the daemon is alive', async (t) => {
  const sb = makeSandbox(t);
  fs.writeFileSync(sb.unitPath, '[Unit]\n', 'utf8');
  const res = await runScript(sb, { STUB_SYSTEMCTL_ACTIVE: '1' });
  assert.ok(!res.systemctlLog.includes('start muse-daemon'), 'must not start a live daemon');
  assert.equal(res.livenessLog, '', 'no log line when nothing to do');
});

test('starts a dead daemon when the unit is present', async (t) => {
  const sb = makeSandbox(t);
  fs.writeFileSync(sb.unitPath, '[Unit]\n', 'utf8');
  const res = await runScript(sb, { STUB_SYSTEMCTL_ACTIVE: '0' });
  assert.ok(res.systemctlLog.includes('start muse-daemon'), 'must start the dead daemon');
  assert.match(res.livenessLog, /started it/);
});

test('restores a wiped unit from the secure copy, then starts', async (t) => {
  const sb = makeSandbox(t);
  assert.ok(!fs.existsSync(sb.unitPath), 'unit starts missing');
  const res = await runScript(sb, { STUB_SYSTEMCTL_ACTIVE: '0' });
  assert.ok(fs.existsSync(sb.unitPath), 'unit must be restored');
  assert.equal(fs.readFileSync(sb.unitPath, 'utf8'), '[Unit]\nDescription=test daemon\n');
  assert.ok(res.systemctlLog.includes('daemon-reload'), 'must reload systemd after restore');
  assert.ok(res.systemctlLog.includes('enable muse-daemon'), 'must enable the restored unit');
  assert.ok(res.systemctlLog.includes('start muse-daemon'), 'must start after restore');
  assert.match(res.livenessLog, /restored from secure copy/);
});

test('never starts when the deliberate-stop marker exists (unit still restored)', async (t) => {
  const sb = makeSandbox(t);
  fs.writeFileSync(path.join(sb.runtime, 'secure', 'daemon-stopped-by-user'), '', 'utf8');
  const res = await runScript(sb, { STUB_SYSTEMCTL_ACTIVE: '0' });
  assert.ok(fs.existsSync(sb.unitPath), 'unit is still restored so a manual start works');
  assert.ok(!res.systemctlLog.includes('start muse-daemon'), 'must not auto-start on a deliberate stop');
  assert.match(res.livenessLog, /stopped deliberately/);
});

test('defers the start while a render child is running', async (t) => {
  const sb = makeSandbox(t);
  fs.writeFileSync(sb.unitPath, '[Unit]\n', 'utf8');
  const fakeRender = `${sb.runtime}/work/job/ffmpeg -i x`;
  const res = await runScript(sb, {
    STUB_SYSTEMCTL_ACTIVE: '0',
    STUB_PGREP_RENDER: fakeRender
  });
  assert.ok(!res.systemctlLog.includes('start muse-daemon'), 'must not start while a render runs');
  assert.match(res.livenessLog, /deferring start/);
});

test('a failed start is logged and exits 0 for the next tick', async (t) => {
  const sb = makeSandbox(t);
  fs.writeFileSync(sb.unitPath, '[Unit]\n', 'utf8');
  const res = await runScript(sb, { STUB_SYSTEMCTL_ACTIVE: '0', STUB_SYSTEMCTL_START_OK: '0' });
  assert.ok(res.systemctlLog.includes('start muse-daemon'), 'must attempt the start');
  assert.match(res.livenessLog, /start FAILED/);
});

test('liveness holds a revoked or mismatched worker until it is paired again', async t => {
  const sb = makeSandbox(t);
  const res = await runScript(sb, { STUB_EXEC_STATUS: '78' });
  assert.ok(!res.systemctlLog.includes('start muse-daemon'));
  assert.match(res.livenessLog, /wrong or revoked worker identity/);
});
