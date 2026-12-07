'use strict';

// Dec 1 restoration: render-gate.js was deleted in 92ab202 with the
// Vidnets server, and the hook + supervisor kept calling it — both
// fail OPEN to idle when the script is missing, so the pool respawned
// workers mid-render. The old signals (TCP lease port 47639, the
// ~/Vidnets Studio/render.lock flock) are NOT restored: nothing in the
// current pipeline holds them. The gate now probes the current
// pipeline's render processes (ps-based): `remotion render`, ffmpeg
// writing render chunks, chrome-headless-shell. The job driver is
// deliberately NOT a signal — it runs through media too, and the pool
// must stay live during media (agent recovery needs it).
// Run: node --test tests/render-gate.test.js

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

const gate = require('../vidnets/scripts/render-gate');

const psOf = (lines) => async () => lines.join('\n');

test('gate: a Remotion render process is ACTIVE', async () => {
  const status = await gate.isRenderActive({
    psFn: psOf([
      '  PID COMMAND',
      '857192 node work/local_gta6_5min_v4/run.js',
      '1035854 node /home/hatch/workspace/M2l/work/local_gta6_5min_v4/documentary-project/node_modules/.bin/remotion render src/index.ts Documentary --output=/home/hatch/workspace/M2l/work/local_gta6_5min_v4/documentary-project/render-chunks/chunk_0016.part.mp4 --codec=h264',
    ]),
  });
  assert.equal(status.active, true);
  assert.equal(status.remotionActive, true);
  assert.match(status.signals.join('; '), /remotion render/);
});

test('gate: the npm exec Remotion form is ACTIVE', async () => {
  const status = await gate.isRenderActive({
    psFn: psOf(['1035565 npm exec remotion render src/index.ts Documentary --output=/tmp/x/render-chunks/chunk_0001.part.mp4']),
  });
  assert.equal(status.active, true);
  assert.equal(status.remotionActive, true);
});

test('gate: an ffmpeg section render (render-chunks output) is ACTIVE', async () => {
  const status = await gate.isRenderActive({
    psFn: psOf([
      '857192 node work/local_gta6_5min_v4/run.js',
      '1040001 ffmpeg -y -i /home/hatch/workspace/M2l/work/x/documentary-project/public/images/shot-1.jpg -filter_complex [0:v]zoompan=z=1.0+0.11 -t 7 /home/hatch/workspace/M2l/work/x/documentary-project/render-chunks/chunk_0002.part.mp4',
    ]),
  });
  assert.equal(status.active, true);
  assert.equal(status.ffmpegActive, true);
});

test('gate: chrome-headless-shell alone is ACTIVE (a Remotion render owns Chrome)', async () => {
  const status = await gate.isRenderActive({
    psFn: psOf(['1036932 /home/hatch/chrome-headless-shell-linux64/chrome-headless-shell about:blank --no-sandbox']),
  });
  assert.equal(status.active, true);
  assert.equal(status.chromeActive, true);
});

test('gate: the job driver alone is IDLE — it runs through media too, and the pool must stay live for agent recovery', async () => {
  const status = await gate.isRenderActive({
    psFn: psOf([
      '  PID COMMAND',
      '857192 node work/local_gta6_5min_v4/run.js',
      ' 12345 /usr/bin/python3 /home/hatch/workspace/M2l/scripts/resident-inference-worker/pool_supervisor.py',
    ]),
  });
  assert.equal(status.active, false);
  assert.deepEqual(status.signals, []);
});

test('gate: plain media-stage ffmpeg (clip trim, no render-chunks) is IDLE', async () => {
  const status = await gate.isRenderActive({
    psFn: psOf(['1040002 ffmpeg -y -ss 12 -i /tmp/clip.mp4 -t 8 -c copy /tmp/out.mp4']),
  });
  assert.equal(status.active, false);
});

test('gate: its own invocation never reports itself ACTIVE', async () => {
  const status = await gate.isRenderActive({
    psFn: psOf([
      '  PID COMMAND',
      '1040003 node /home/hatch/workspace/M2l/vidnets/scripts/render-gate.js status',
      '1040004 ps -eo args',
    ]),
  });
  assert.equal(status.active, false);
  assert.equal(gate.classifyProcessLine('node /home/hatch/workspace/M2l/vidnets/scripts/render-gate.js status'), null);
});

test('gate: a failed ps probe is IDLE with the failure reported, never a hang or a throw', async () => {
  const status = await gate.isRenderActive({ psFn: async () => { throw new Error('ps: command not found'); } });
  assert.equal(status.active, false);
  assert.equal(status.errors.length, 1);
  assert.match(status.errors[0], /ps probe/);
  const nullStatus = await gate.isRenderActive({ psFn: async () => null });
  assert.equal(nullStatus.active, false);
  assert.equal(nullStatus.errors.length, 1);
});

test('gate: waitForRenderIdle returns at once when idle, and after the render ends when active', async () => {
  const idle = await gate.waitForRenderIdle({ psFn: psOf(['123 node work/x/run.js']), waitMs: 5000, pollMs: 10 });
  assert.equal(idle.idle, true);
  let calls = 0;
  const flipping = async () => {
    calls += 1;
    return calls <= 2 ? '1 remotion render src/index.ts Documentary' : '123 node work/x/run.js';
  };
  const waited = await gate.waitForRenderIdle({ psFn: flipping, waitMs: 5000, pollMs: 10 });
  assert.equal(waited.idle, true);
  assert.ok(calls >= 3, 'the wait polled until the render ended');
  const stuck = await gate.waitForRenderIdle({ psFn: psOf(['1 remotion render src/index.ts Documentary']), waitMs: 50, pollMs: 10 });
  assert.equal(stuck.idle, false, 'a render that never ends times out instead of hanging');
});

test('gate CLI: status exit code matches its output (0 idle / 2 active) on the live machine', async () => {
  // Environment-dependent by design: the assertion is the CONTRACT
  // (exit code and output agree), not the machine's current state.
  // The live-render check itself is the manual verification below.
  const gatePath = path.join(__dirname, '..', 'vidnets', 'scripts', 'render-gate.js');
  const { code, stdout } = await new Promise((resolve) => {
    execFile('node', [gatePath, 'status'], { timeout: 20000 }, (error, out) => {
      resolve({ code: error ? error.code : 0, stdout: String(out || '') });
    });
  });
  assert.ok(code === 0 || code === 2, `exit code is 0 or 2, got ${code}`);
  if (code === 2) assert.match(stdout.toUpperCase(), /ACTIVE/, 'exit 2 prints ACTIVE');
  else assert.match(stdout.toUpperCase(), /NO RENDER ACTIVE/, 'exit 0 prints NO RENDER ACTIVE');
});
