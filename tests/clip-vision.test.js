'use strict';

// Dec 29 per-clip visual verification: landed clips are LOOKED at
// (3-frame contact sheet, one vision call). Reject only clear
// mismatch; uncertain/unavailable accept disclosed (fail-open).
// Regression cases from production: elephant clip landed "exact"
// for a honey-badger shot; honey-badger pool windows for lion
// shots; generic savanna must still accept for a savanna beat.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);

const clipVision = require('../lib/clipVision');
const documentary = require('../adapters/documentary');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'clip-vision-'));

test('parseVisionVerdict: elephant for honey badger exact shot rejects', () => {
  const v = clipVision.parseVisionVerdict({
    verdict: 'reject', subjectVisible: false, wrongEntity: true,
    sceneMatches: true, badContent: false, confidence: 0.95,
    reason: 'Frames show a savanna elephant, no honey badger',
  }, 'exact');
  assert.equal(v.decision, 'reject');
});

test('parseVisionVerdict: honey badger window for lion exact shot rejects', () => {
  const v = clipVision.parseVisionVerdict({
    verdict: 'reject', subjectVisible: false, wrongEntity: true,
    sceneMatches: true, badContent: false, confidence: 0.9,
    reason: 'Frames show a honey badger, no lion',
  }, 'exact');
  assert.equal(v.decision, 'reject');
});

test('parseVisionVerdict: generic savanna accepts for savanna beat', () => {
  const v = clipVision.parseVisionVerdict({
    verdict: 'accept', subjectVisible: false, wrongEntity: false,
    sceneMatches: true, badContent: false, confidence: 0.9,
    reason: 'Open savanna grassland with acacia trees',
  }, 'generic');
  assert.equal(v.decision, 'accept');
});

test('parseVisionVerdict: uncertain and low-confidence soft reject accept disclosed', () => {
  assert.equal(clipVision.parseVisionVerdict({
    verdict: 'uncertain', subjectVisible: false, wrongEntity: false,
    sceneMatches: false, badContent: false, confidence: 0.4, reason: 'small animal unclear',
  }, 'exact').decision, 'uncertain');
  // Subject not visible but model unsure: camouflage / between
  // frames must not kill yield.
  assert.equal(clipVision.parseVisionVerdict({
    verdict: 'reject', subjectVisible: false, wrongEntity: false,
    sceneMatches: true, badContent: false, confidence: 0.5, reason: 'cannot see it',
  }, 'exact').decision, 'uncertain');
  // Confident absence rejects.
  assert.equal(clipVision.parseVisionVerdict({
    verdict: 'reject', subjectVisible: false, wrongEntity: false,
    sceneMatches: false, badContent: false, confidence: 0.85, reason: 'empty city street',
  }, 'exact').decision, 'reject');
});

test('parseVisionVerdict: talking head / title card rejects even if verdict accept', () => {
  assert.equal(clipVision.parseVisionVerdict({
    verdict: 'accept', subjectVisible: true, wrongEntity: false,
    sceneMatches: true, badContent: true, confidence: 0.9, reason: 'presenter talking to camera',
  }, 'exact').decision, 'reject');
});

test('visionTierFor: stockOk or generic tier is generic, else exact', () => {
  assert.equal(clipVision.visionTierFor({ stockOk: true }), 'generic');
  assert.equal(clipVision.visionTierFor({ matchTier: 'generic' }), 'generic');
  assert.equal(clipVision.visionTierFor({ matchTier: 'exact' }), 'exact');
  assert.equal(clipVision.visionTierFor({}), 'exact');
});

function stubCtx(inferFn, extra = {}) {
  return {
    env: {}, workDir: os.tmpdir(), job: { jobId: 'test-vision' },
    visionVerdictCache: new Map(),
    overrides: {
      visionContactFn: async () => '/tmp/fake-contact.jpg',
      keepVisionFrames: true,
      visionInferFn: inferFn,
      ...extra,
    },
  };
}

test('verifyLandedClipVision: stub vision reject + cache hit does not re-call', async () => {
  let calls = 0;
  const ctx = stubCtx(async () => {
    calls += 1;
    return { content: JSON.stringify({
      verdict: 'reject', subjectVisible: false, wrongEntity: true,
      sceneMatches: true, badContent: false, confidence: 0.95, reason: 'elephant',
    }) };
  });
  const args = {
    clipFile: '/tmp/shot.mp4', clipQuery: 'honey badger', query: 'honey badger scent',
    title: 'Savanna Elephant', source: 'https://commons.example/elephant', windowStartSec: 0, ctx,
  };
  const first = await clipVision.verifyLandedClipVision(args);
  assert.equal(first.decision, 'reject');
  assert.equal(first.framesChecked, 3);
  const second = await clipVision.verifyLandedClipVision(args);
  assert.equal(second.decision, 'reject');
  assert.equal(second.cached, true);
  assert.equal(calls, 1, 'same source+window+subject must not re-verify');
});

test('verifyLandedClipVision: vision error and kill-switch fail open unverified', async () => {
  const ctx = stubCtx(async () => { throw new Error('pool down'); });
  const v = await clipVision.verifyLandedClipVision({
    clipFile: '/tmp/shot.mp4', clipQuery: 'honey badger', source: 'x', ctx,
  });
  assert.equal(v.decision, 'unverified');
  const off = await clipVision.verifyLandedClipVision({
    clipFile: '/tmp/shot.mp4', clipQuery: 'honey badger', source: 'x',
    ctx: { env: { MUSE_DOCUMENTARY_CLIP_VISION: '0' }, overrides: {} },
  });
  assert.equal(off.decision, 'unverified');
});

test('extractClipContactSheet: real clip yields a contact image', async (t) => {
  const dir = tmp();
  try {
    const clip = path.join(dir, 'clip.mp4');
    try {
      await execFileAsync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi',
        '-i', 'testsrc=duration=10:size=640x360:rate=24',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an', clip], { timeout: 60000 });
    } catch { t.skip('ffmpeg unavailable'); return; }
    const sheet = await clipVision.extractClipContactSheet(clip, { outDir: dir });
    assert.ok(sheet && fs.existsSync(sheet), 'contact sheet written');
    assert.ok(fs.statSync(sheet).size > 1024);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// --- Ladder integration via resolveDocumentaryMedia stubs ---

async function resolveOne(dir, { commons, visionInferFn }) {
  const projectDir = path.join(dir, 'project');
  fs.mkdirSync(path.join(projectDir, 'public', 'footage'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'public', 'images'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'footage-raw'), { recursive: true });
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const shots = [{
    beat: 'hook', kind: 'video', dur: 240, index: 0,
    query: 'honey badger savanna scent gland close view',
    clipQuery: 'honey badger',
  }];
  return documentary.resolveDocumentaryMedia({
    shots, projectDir, workDir,
    job: { jobId: 'test-vision', title: 'Honey Badger' },
    topicTag: 'wildlife', pythonBin: 'python3',
    renderWidth: 1920, renderHeight: 1080,
    onProgress: () => {},
    mediaCheckpointPath: path.join(dir, 'media-checkpoint.json'),
    inputDigest: 'vision-test',
    overrides: {
      mediaPlan: { youtubeUrls: [] },
      commonsClipFn: commons,
      youtubeClipFn: async () => null,
      stillFn: async (query, imgStem) => {
        const dest = `${imgStem}.jpg`;
        fs.writeFileSync(dest, Buffer.alloc(2048, 3));
        return { assetType: 'image', assetPath: `images/${path.basename(dest)}`, source: 'https://example.com/still.jpg' };
      },
      visionContactFn: async () => '/tmp/fake-contact.jpg',
      keepVisionFrames: true,
      visionInferFn,
    },
  });
}

const visionAnswer = (obj) => ({ content: JSON.stringify(obj) });
const REJECT_ELEPHANT = visionAnswer({
  verdict: 'reject', subjectVisible: false, wrongEntity: true,
  sceneMatches: true, badContent: false, confidence: 0.95, reason: 'elephant, no honey badger',
});
const ACCEPT_BADGER = visionAnswer({
  verdict: 'accept', subjectVisible: true, wrongEntity: false,
  sceneMatches: true, badContent: false, confidence: 0.9, reason: 'honey badger visible',
});

test('ladder: vision-rejected candidate falls to next candidate in same rung', async () => {
  const dir = tmp();
  try {
    let commonsCalls = 0;
    let visionCalls = 0;
    const result = await resolveOne(dir, {
      commons: async (query, clipFile) => {
        commonsCalls += 1;
        fs.writeFileSync(clipFile, Buffer.alloc(2048, 1));
        return commonsCalls === 1
          ? { source: 'https://commons.example/elephant', title: 'Savanna Elephant', matchTier: 'exact', provider: 'commons' }
          : { source: 'https://commons.example/badger', title: 'Mvula with Honey Badger', matchTier: 'exact', provider: 'commons' };
      },
      visionInferFn: async () => { visionCalls += 1; return visionCalls === 1 ? REJECT_ELEPHANT : ACCEPT_BADGER; },
    });
    assert.equal(result.videoShotCount, 1);
    assert.equal(commonsCalls, 2, 'next candidate tried after vision reject');
    const report = result.mediaReport[0];
    assert.equal(report.source, 'https://commons.example/badger');
    assert.equal(report.vision.decision, 'accept');
    assert.ok(report.clipAttempts.some((a) => a.outcome.startsWith('vision-rejected')),
      'rejection on the record');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('ladder: vision reject tries alternate window before next candidate', async (t) => {
  const dir = tmp();
  try {
    const raw = path.join(dir, 'raw.mp4');
    try {
      await execFileAsync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi',
        '-i', 'testsrc=duration=60:size=640x360:rate=24',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an', raw], { timeout: 60000 });
    } catch { t.skip('ffmpeg unavailable'); return; }
    let commonsCalls = 0;
    let visionCalls = 0;
    const result = await resolveOne(dir, {
      commons: async (query, clipFile) => {
        commonsCalls += 1;
        fs.copyFileSync(raw, clipFile);
        return {
          source: 'https://commons.example/badger-long', title: 'Honey Badger long',
          matchTier: 'exact', provider: 'commons',
          rawPath: raw, sourceDurationSec: 60, windowStartSec: 0,
        };
      },
      visionInferFn: async () => { visionCalls += 1; return visionCalls === 1 ? REJECT_ELEPHANT : ACCEPT_BADGER; },
    });
    assert.equal(result.videoShotCount, 1);
    assert.equal(commonsCalls, 1, 'alternate window saved the candidate — no next-candidate fetch');
    assert.equal(visionCalls, 2, 'alternate window re-verified');
    assert.equal(result.mediaReport[0].vision.decision, 'accept');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('ladder: vision unavailable lands clip unverified, job never fails', async () => {
  const dir = tmp();
  try {
    const result = await resolveOne(dir, {
      commons: async (query, clipFile) => {
        fs.writeFileSync(clipFile, Buffer.alloc(2048, 1));
        return { source: 'https://commons.example/badger', title: 'Honey Badger', matchTier: 'exact', provider: 'commons' };
      },
      visionInferFn: async () => { throw new Error('no worker claimed'); },
    });
    assert.equal(result.videoShotCount, 1);
    assert.equal(result.mediaReport[0].vision.decision, 'unverified');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('parseVisionVerdict: small watermark does not reject subject-visible clip', () => {
  assert.equal(clipVision.parseVisionVerdict({
    verdict: 'reject', subjectVisible: true, wrongEntity: false,
    sceneMatches: true, badContent: true, confidence: 0.94,
    reason: 'Honey badger digging in mud, circular channel watermark in corner',
  }, 'exact').decision, 'uncertain');
  assert.equal(clipVision.parseVisionVerdict({
    verdict: 'reject', subjectVisible: true, wrongEntity: false,
    sceneMatches: false, badContent: true, confidence: 0.95,
    reason: 'Title card and illustrated animated honey badger',
  }, 'exact').decision, 'reject');
});

// --- Dec 30 scene gate: subject AND setting/action (arctic audit) ---

test('parseVisionVerdict: zoo polar bear is never an exact accept (arctic replay)', () => {
  // Arctic run: "accept (exact, commons) polar bear hunting seal —
  // bear walking, though in a zoo enclosure rather than Arctic sea ice"
  const zooAccept = clipVision.parseVisionVerdict({
    verdict: 'accept', subjectVisible: true, wrongEntity: false,
    sceneMatches: false, settingMatches: false, actionMatches: false,
    badContent: false, confidence: 0.9,
    reason: 'Polar bear walking in a zoo enclosure rather than Arctic sea ice',
  }, 'exact');
  assert.notEqual(zooAccept.decision, 'accept');
  assert.equal(zooAccept.decision, 'uncertain');
  assert.equal(zooAccept.sceneMismatch, true);
  assert.equal(zooAccept.relevanceTier, 'subject-only');
  // Arctic run: uncertain zoo windows for paws-snow / swimming shots.
  for (const reason of [
    'Polar bear walking in a zoo enclosure on dirt and gravel, no snow',
    'Young polar bear climbing on a rock in a zoo enclosure, not swimming in Arctic water',
  ]) {
    const v = clipVision.parseVisionVerdict({
      verdict: 'uncertain', subjectVisible: true, wrongEntity: false,
      sceneMatches: false, badContent: false, confidence: 0.85, reason,
    }, 'exact');
    assert.equal(v.sceneMismatch, true, reason);
    assert.equal(v.relevanceTier, 'subject-only');
  }
  // Action-only mismatch defers even if sceneMatches was set true.
  const action = clipVision.parseVisionVerdict({
    verdict: 'accept', subjectVisible: true, wrongEntity: false,
    sceneMatches: true, settingMatches: true, actionMatches: false,
    badContent: false, confidence: 0.9, reason: 'bear climbing rock, not swimming',
  }, 'exact');
  assert.equal(action.sceneMismatch, true);
  // Generic scene-class mismatch is deferrable too.
  const generic = clipVision.parseVisionVerdict({
    verdict: 'uncertain', subjectVisible: false, wrongEntity: false,
    sceneMatches: false, badContent: false, confidence: 0.6, reason: 'city street, not melting ice',
  }, 'generic');
  assert.equal(generic.sceneMismatch, true);
});

test('parseVisionVerdict: on-scene subject+setting+action accepts exact', () => {
  const v = clipVision.parseVisionVerdict({
    verdict: 'accept', subjectVisible: true, wrongEntity: false,
    sceneMatches: true, settingMatches: true, actionMatches: true,
    badContent: false, confidence: 0.92,
    reason: 'Two polar bears standing on icy shore beside Arctic water',
  }, 'exact');
  assert.equal(v.decision, 'accept');
  assert.equal(v.sceneMismatch, false);
  assert.equal(v.relevanceTier, 'on-scene');
});

const ZOO_UNCERTAIN = visionAnswer({
  verdict: 'uncertain', subjectVisible: true, wrongEntity: false,
  sceneMatches: false, settingMatches: false, actionMatches: false,
  badContent: false, confidence: 0.88,
  reason: 'subject walking in a zoo enclosure on dirt, wrong setting',
});

test('ladder: scene-mismatch defers, next on-scene candidate lands exact', async () => {
  const dir = tmp();
  try {
    let commonsCalls = 0;
    let visionCalls = 0;
    const result = await resolveOne(dir, {
      commons: async (query, clipFile) => {
        commonsCalls += 1;
        fs.writeFileSync(clipFile, Buffer.alloc(2048, commonsCalls));
        return commonsCalls === 1
          ? { source: 'https://commons.example/zoo-bear', title: 'Bear at zoo', matchTier: 'exact', provider: 'commons' }
          : { source: 'https://commons.example/arctic-bear', title: 'Bear on sea ice', matchTier: 'exact', provider: 'commons' };
      },
      visionInferFn: async () => { visionCalls += 1; return visionCalls === 1 ? ZOO_UNCERTAIN : ACCEPT_BADGER; },
    });
    assert.equal(result.videoShotCount, 1);
    assert.equal(commonsCalls, 2, 'zoo clip did not stop the ladder');
    const report = result.mediaReport[0];
    assert.equal(report.source, 'https://commons.example/arctic-bear');
    assert.equal(report.matchTier, 'exact');
    assert.equal(report.vision.decision, 'accept');
    assert.ok(report.clipAttempts.some((a) => a.outcome.includes('DEFERRED')),
      'deferral on the record');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('ladder: alternatives exhausted -> disclosed subject-only, bounded, not exact', async () => {
  const dir = tmp();
  try {
    let commonsCalls = 0;
    const result = await resolveOne(dir, {
      commons: async (query, clipFile) => {
        commonsCalls += 1;
        fs.writeFileSync(clipFile, Buffer.alloc(2048, commonsCalls));
        return { source: `https://commons.example/zoo-${commonsCalls}`, title: 'Bear at zoo', matchTier: 'exact', provider: 'commons' };
      },
      visionInferFn: async () => ZOO_UNCERTAIN,
    });
    assert.equal(result.videoShotCount, 1, 'yield kept via subject-only fallback');
    assert.ok(commonsCalls <= 8, `bounded alternatives per pass incl. clip-retry (commonsCalls=${commonsCalls})`);
    const report = result.mediaReport[0];
    assert.equal(report.source, 'https://commons.example/zoo-1', 'first deferred clip restored');
    assert.equal(report.matchTier, 'subject-only', 'never labelled exact');
    assert.equal(report.vision.decision, 'subject-only');
    assert.equal(report.vision.relevanceTier, 'subject-only');
    assert.equal(report.vision.disclosed, true);
    assert.ok(report.clipAttempts.some((a) => a.outcome.includes('landed subject-only (DISCLOSED')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('ladder: nothing on-scene and no subject-only -> disclosed still fallback', async () => {
  const dir = tmp();
  try {
    const result = await resolveOne(dir, {
      commons: async (query, clipFile) => {
        fs.writeFileSync(clipFile, Buffer.alloc(2048, 1));
        return { source: 'https://commons.example/elephant', title: 'Elephant', matchTier: 'exact', provider: 'commons' };
      },
      visionInferFn: async () => REJECT_ELEPHANT,
    });
    assert.equal(result.videoShotCount, 0);
    assert.equal(result.mediaReport[0].assetType, 'image');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
