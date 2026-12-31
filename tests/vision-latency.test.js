'use strict';

// Dec 31 vision-latency fix: elephant harness landed 1-2/7, all
// unverified — every documentary_clip_vision call timed out at
// 16-25s while measured pool claim->answer is 22-33s. Fixes under
// test: budget floor/cap, retry-once on timeout only (never on a
// verdict or other error), priority/fast-lane flag reaching the
// transport request, smaller contact sheet, pool-health snapshot,
// verdict cache intact across a retried success.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);

const clipVision = require('../lib/clipVision');

const ACCEPT = { content: JSON.stringify({
  verdict: 'accept', subjectVisible: true, wrongEntity: false,
  sceneMatches: true, settingMatches: true, actionMatches: true,
  badContent: false, confidence: 0.9, reason: 'elephant herd on savanna',
  relevanceTier: 'exact', entityVisible: true, sceneClassVisible: true,
  impersonationRisk: false,
}) };

function stubCtx(inferFn, extra = {}) {
  return {
    env: {}, workDir: os.tmpdir(), job: { jobId: 'test-vision-latency' },
    visionVerdictCache: new Map(),
    overrides: {
      visionContactFn: async () => '/tmp/fake-contact.jpg',
      keepVisionFrames: true,
      visionInferFn: inferFn,
      ...extra,
    },
  };
}

test('visionBudgetMs: floor under impossible caller budget, cap, env overrides', () => {
  // Harness budgets (16-25s) floor to 45s; realistic budgets pass.
  assert.equal(clipVision.visionBudgetMs(16000, {}), 45000);
  assert.equal(clipVision.visionBudgetMs(25000, {}), 45000);
  assert.equal(clipVision.visionBudgetMs(60000, {}), 60000);
  assert.equal(clipVision.visionBudgetMs(600000, {}), 90000, 'capped');
  assert.equal(clipVision.visionBudgetMs(0, {}), 60000, 'no caller bound = default');
  assert.equal(clipVision.visionBudgetMs(16000, { MUSE_DOCUMENTARY_CLIP_VISION_MIN_MS: '0' }), 16000, 'floor kill-switch');
  assert.equal(clipVision.visionRetryTimeoutMs({}), 30000);
  assert.equal(clipVision.visionRetryTimeoutMs({ MUSE_DOCUMENTARY_CLIP_VISION_RETRY_TIMEOUT_MS: '0' }), 0);
});

test('isVisionTimeoutError: timeouts only', () => {
  assert.equal(clipVision.isVisionTimeoutError(new Error('Muse documentary_clip_vision timed out after 25s')), true);
  assert.equal(clipVision.isVisionTimeoutError(new Error('request expired while waiting for the resident worker')), true);
  assert.equal(clipVision.isVisionTimeoutError(Object.assign(new Error('x'), { code: 'WALL_TIMEOUT' })), true);
  assert.equal(clipVision.isVisionTimeoutError(new Error('pool down')), false);
  assert.equal(clipVision.isVisionTimeoutError(new Error('returned invalid JSON')), false);
  assert.equal(clipVision.isVisionTimeoutError(null), false);
});

test('verify: timeout retries once, priority flag on both requests, cache intact', async () => {
  const requests = [];
  let calls = 0;
  const ctx = stubCtx(async (request) => {
    calls += 1;
    requests.push(request);
    if (calls === 1) throw new Error('Muse documentary_clip_vision timed out after 45s');
    return ACCEPT;
  });
  const args = {
    clipFile: '/tmp/shot.mp4', clipQuery: 'elephant herd', query: 'elephant herd savanna',
    title: 'Elephants', source: 'https://commons.example/elephant',
    windowStartSec: 0, timeoutMs: 20000, ctx,
  };
  const first = await clipVision.verifyLandedClipVision(args);
  assert.equal(first.decision, 'accept');
  assert.equal(first.visionAttempts, 2);
  assert.equal(first.visionBudgetMs, 45000, 'caller 20s floored');
  assert.equal(calls, 2, 'exactly one retry');
  for (const r of requests) {
    assert.equal(r.priority, 'high', 'priority flag passed to transport');
    assert.equal(r.lane, 'vision-fast');
    assert.equal(r.kind, 'vision');
  }
  const second = await clipVision.verifyLandedClipVision(args);
  assert.equal(second.cached, true);
  assert.equal(calls, 2, 'retried verdict cached, not re-asked');
});

test('verify: no retry on verdict or non-timeout error; double timeout unverified', async () => {
  let rejectCalls = 0;
  const rejectCtx = stubCtx(async () => {
    rejectCalls += 1;
    return { content: JSON.stringify({
      verdict: 'reject', subjectVisible: false, wrongEntity: true,
      sceneMatches: true, badContent: false, confidence: 0.95, reason: 'lion, no elephant',
    }) };
  });
  const rejected = await clipVision.verifyLandedClipVision({
    clipFile: '/tmp/shot.mp4', clipQuery: 'elephant', source: 'x1', ctx: rejectCtx,
  });
  assert.equal(rejected.decision, 'reject');
  assert.equal(rejectCalls, 1, 'verdict is final');

  let errorCalls = 0;
  const errorCtx = stubCtx(async () => { errorCalls += 1; throw new Error('pool down'); });
  const errored = await clipVision.verifyLandedClipVision({
    clipFile: '/tmp/shot.mp4', clipQuery: 'elephant', source: 'x2', ctx: errorCtx,
  });
  assert.equal(errored.decision, 'unverified');
  assert.equal(errorCalls, 1, 'non-timeout error fails open at once');

  let timeoutCalls = 0;
  const timeoutCtx = stubCtx(async () => {
    timeoutCalls += 1;
    throw new Error('Muse documentary_clip_vision timed out after 45s');
  });
  const timedOut = await clipVision.verifyLandedClipVision({
    clipFile: '/tmp/shot.mp4', clipQuery: 'elephant', source: 'x3', ctx: timeoutCtx,
  });
  assert.equal(timedOut.decision, 'unverified');
  assert.equal(timedOut.relevanceTier, 'unverified');
  assert.equal(timeoutCalls, 2, 'one retry, then fail-open');
});

test('contact sheet: smaller spec and real sheet dimensions', async (t) => {
  assert.deepEqual(clipVision.CONTACT_SHEET, { frames: 3, tileWidth: 320, jpegQuality: 6 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-latency-'));
  try {
    const clip = path.join(dir, 'clip.mp4');
    try {
      await execFileAsync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi',
        '-i', 'testsrc=duration=10:size=1920x1080:rate=24',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an', clip], { timeout: 60000 });
    } catch { t.skip('ffmpeg unavailable'); return; }
    const sheet = await clipVision.extractClipContactSheet(clip, { outDir: dir });
    assert.ok(sheet && fs.existsSync(sheet));
    const { stdout } = await execFileAsync('ffprobe', ['-v', 'error',
      '-select_streams', 'v:0', '-show_entries', 'stream=width,height',
      '-of', 'csv=p=0', sheet]);
    const [width, height] = stdout.trim().split(',').map(Number);
    assert.equal(width, 960, '3 tiles x 320px (was 1440)');
    assert.equal(height, 180);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('spoolHealth: fresh/stale heartbeats counted, missing dir safe', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-spool-'));
  try {
    const now = Date.now();
    fs.writeFileSync(path.join(dir, 'worker-alive-worker-1.json'),
      JSON.stringify({ updatedAt: now - 2000, workerId: 'worker-1', pending: 1 }));
    fs.writeFileSync(path.join(dir, 'worker-alive-worker-2.json'),
      JSON.stringify({ updatedAt: now - 3600000, workerId: 'worker-2', pending: 0 }));
    const health = clipVision.spoolHealth(dir, now);
    assert.equal(health.files, 2);
    assert.equal(health.fresh, 1);
    assert.equal(health.pending, 1);
    assert.ok(clipVision.spoolHealthText(health).includes('1/2 workers fresh'));
    assert.equal(clipVision.spoolHealth(path.join(dir, 'missing'), now).files, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
