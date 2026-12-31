'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const remotionBrowser = require('../lib/remotionBrowser');
const documentary = require('../adapters/documentary');

test('isBrowserPolicyError matches Hatch WebGL domain policy startup crash', () => {
  assert.equal(
    remotionBrowser.isBrowserPolicyError(
      new Error('[1231/003648.666428:ERROR:chrome/app/chrome_main_delegate.cc:1292] Hatch WebGL domain policy is required for browser startup')
    ),
    true
  );
  assert.equal(remotionBrowser.isBrowserPolicyError(new Error('Target closed')), false);
});

test('explicit env override wins, and rejected binary switches to next candidate then Remotion default', () => {
  remotionBrowser.clearRejectedBrowsers();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-test-'));
  const hatchBin = path.join(dir, 'hatch-chrome');
  const stockBin = path.join(dir, 'stock-chrome');
  fs.writeFileSync(hatchBin, '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(stockBin, '#!/bin/sh\n', { mode: 0o755 });
  const env = { REMOTION_BROWSER_EXECUTABLE: hatchBin, CHROME_PATH: stockBin };

  const cands = remotionBrowser.browserExecutableCandidates({ env, projectDir: dir });
  assert.equal(cands[0], fs.realpathSync(hatchBin));
  assert.equal(cands[1], fs.realpathSync(stockBin));

  const firstFallback = remotionBrowser.pickNextBrowserExecutable({ current: hatchBin, triedUndefined: false, env, projectDir: dir });
  assert.equal(firstFallback.browserExec, fs.realpathSync(stockBin));
  assert.equal(firstFallback.triedUndefined, false);

  const secondFallback = remotionBrowser.pickNextBrowserExecutable({ current: stockBin, triedUndefined: false, env, projectDir: dir });
  assert.equal(secondFallback.browserExec, '');
  assert.equal(secondFallback.triedUndefined, true);

  const exhausted = remotionBrowser.pickNextBrowserExecutable({ current: '', triedUndefined: true, env, projectDir: dir });
  assert.equal(exhausted, null);
  remotionBrowser.clearRejectedBrowsers();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('renderDocumentaryWithCheckpoints switches off Hatch binary immediately on policy error (chunked)', async () => {
  remotionBrowser.clearRejectedBrowsers();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-rb-'));
  const hatchBin = path.join(dir, 'hatch-chrome');
  fs.writeFileSync(hatchBin, '#!/bin/sh\n', { mode: 0o755 });
  const prevEnv = process.env.MUSE_REMOTION_STREAM;
  process.env.MUSE_REMOTION_STREAM = '0';
  const seenArgs = [];
  const rawVideo = path.join(dir, 'video.mp4');
  try {
    const res = await documentary.renderDocumentaryWithCheckpoints({
      jobId: 'test_policy_switch',
      projectDir: dir,
      rawVideo,
      totalFrames: 60,
      compositionDigest: 'abc',
      browserExec: hatchBin,
      options: {
        chunkFrames: 60,
        maxRenderRetries: 2,
        retryDelayFn: () => 0,
        reclaimMemoryFn: () => {},
        verifyChunkFn: async (p) => ({ ok: fs.existsSync(p) && fs.statSync(p).size > 0 }),
        concatChunksFn: async ({ outputPath }) => { fs.writeFileSync(outputPath, 'ok'); },
        runProcessFn: async (_bin, args) => {
          seenArgs.push([...args]);
          if (args.some((a) => a.startsWith('--browser-executable='))) {
            throw new Error('[1231/003648:ERROR:chrome/app/chrome_main_delegate.cc:1292] Hatch WebGL domain policy is required for browser startup');
          }
          const outArg = args.find((a) => a.startsWith('--output='));
          fs.writeFileSync(outArg.slice('--output='.length), 'mp4bytes');
        },
      },
    });
    assert.equal(res.mode, 'chunked');
    assert.ok(seenArgs.length >= 2);
    assert.ok(seenArgs[0].some((a) => a === `--browser-executable=${hatchBin}`));
    // Switched off the failing Hatch binary onto another candidate or Remotion default.
    const last = seenArgs[seenArgs.length - 1];
    assert.ok(!last.some((a) => a === `--browser-executable=${hatchBin}`));
  } finally {
    if (prevEnv === undefined) delete process.env.MUSE_REMOTION_STREAM;
    else process.env.MUSE_REMOTION_STREAM = prevEnv;
    remotionBrowser.clearRejectedBrowsers();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('withPdfDeadline aborts the linked AbortSignal when timeout fires', async () => {
  let aborted = false;
  await assert.rejects(
    () => documentary.withPdfDeadline(
      (sig) => new Promise((_resolve, reject) => {
        sig.addEventListener('abort', () => {
          aborted = true;
          reject(sig.reason);
        }, { once: true });
      }),
      40,
      'test-rung'
    ),
    (err) => Boolean(err?.pdfShotBudgetExceeded === 'test-rung')
  );
  assert.equal(aborted, true);
});
