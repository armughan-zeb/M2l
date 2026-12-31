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
  // Phase 3: legacy generic shape maps to disclosed support, never exact.
  assert.equal(v.relevanceTier, 'support');
  assert.equal(v.disclosed, true);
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

async function resolveOne(dir, { commons, visionInferFn, shot: shotOverride = {}, env = undefined }) {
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
    ...shotOverride,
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
      ...(env ? { env } : {}),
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
  // Phase 3 tier name is 'exact' ('on-scene' was the binary name;
  // it survives only behind the support-tier kill-switch).
  assert.equal(v.relevanceTier, 'exact');
  assert.equal(v.onScene, true);
  assert.equal(v.disclosed, false);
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

// --- Phase 3 (Dec 31): role-aware support tier ---

test('phase3 parse: support aerial/city accepts at once, entity absent, never exact', () => {
  // Even a model "reject" for the absent named subject is a
  // support accept when the scene class is honestly shown — the
  // old binary defect (support footage forced into reject/defer).
  for (const verdict of ['accept', 'uncertain', 'reject']) {
    const v = clipVision.parseVisionVerdict({
      verdict, subjectVisible: false, wrongEntity: false,
      sceneMatches: true, settingMatches: true, actionMatches: true,
      badContent: false, confidence: 0.9,
      reason: 'Aerial city skyline and streets at dusk, no named person',
      relevanceTier: 'support', entityVisible: false,
      sceneClassVisible: true, impersonationRisk: false,
    }, { role: 'support', sceneClass: 'city_place', entity: 'Karachi' });
    assert.equal(v.decision, 'accept', verdict);
    assert.equal(v.relevanceTier, 'support', verdict);
    assert.equal(v.sceneMismatch, false, 'no deferral burn for support');
    assert.equal(v.disclosed, true);
    assert.notEqual(v.relevanceTier, 'exact');
  }
  // Deterministic fallback: stockOk/generic without an engine role
  // is support; no hint at all stays anchor (never downgraded).
  assert.equal(clipVision.visionRoleFor({ stockOk: true }), 'support');
  assert.equal(clipVision.visionRoleFor({ matchTier: 'generic' }), 'support');
  assert.equal(clipVision.visionRoleFor({ role: 'evidence', stockOk: true }), 'evidence');
  assert.equal(clipVision.visionRoleFor({}), 'anchor');
});

test('phase3 parse: anchor city-only is never exact; confident absence rejects', () => {
  const cityOnly = clipVision.parseVisionVerdict({
    verdict: 'uncertain', subjectVisible: false, wrongEntity: false,
    sceneMatches: true, badContent: false, confidence: 0.6,
    reason: 'City streets and skyline, singer not visible',
    entityVisible: false, sceneClassVisible: true, impersonationRisk: false,
  }, { role: 'anchor', sceneClass: 'person_performance', entity: 'Rihanna' });
  assert.equal(cityOnly.decision, 'uncertain');
  assert.equal(cityOnly.relevanceTier, 'uncertain');
  assert.notEqual(cityOnly.relevanceTier, 'exact');
  assert.notEqual(cityOnly.relevanceTier, 'support');
  const confidentAbsent = clipVision.parseVisionVerdict({
    verdict: 'reject', subjectVisible: false, wrongEntity: false,
    sceneMatches: true, badContent: false, confidence: 0.9,
    reason: 'Empty city street, no singer in any frame',
    entityVisible: false, sceneClassVisible: true,
  }, { role: 'anchor', sceneClass: 'person_performance', entity: 'Rihanna' });
  assert.equal(confidentAbsent.decision, 'reject');
  assert.equal(confidentAbsent.relevanceTier, 'reject');
});

test('phase3 parse: wrong/impersonating entity and unrelated scene reject; bad content rejects', () => {
  const impersonating = clipVision.parseVisionVerdict({
    verdict: 'accept', subjectVisible: true, wrongEntity: true,
    sceneMatches: true, badContent: false, confidence: 0.9,
    reason: 'A different named singer dominates every frame',
    entityVisible: false, sceneClassVisible: true, impersonationRisk: true,
  }, { role: 'support', sceneClass: 'city_place', entity: 'Rihanna' });
  assert.equal(impersonating.decision, 'reject');
  const unrelated = clipVision.parseVisionVerdict({
    verdict: 'reject', subjectVisible: false, wrongEntity: false,
    sceneMatches: false, badContent: false, confidence: 0.9,
    reason: 'Underwater coral reef, no city at all',
    entityVisible: false, sceneClassVisible: false,
  }, { role: 'support', sceneClass: 'city_place' });
  assert.equal(unrelated.decision, 'reject');
  const titleCard = clipVision.parseVisionVerdict({
    verdict: 'accept', subjectVisible: false, wrongEntity: false,
    sceneMatches: true, badContent: true, confidence: 0.9,
    reason: 'Title card over a city photo',
    entityVisible: false, sceneClassVisible: true,
  }, { role: 'support', sceneClass: 'city_place' });
  assert.equal(titleCard.decision, 'reject');
  // Small watermark on honest support footage is not bad content.
  const watermark = clipVision.parseVisionVerdict({
    verdict: 'reject', subjectVisible: false, wrongEntity: false,
    sceneMatches: true, badContent: true, confidence: 0.9,
    reason: 'Aerial Karachi streets, small channel watermark in corner',
    entityVisible: false, sceneClassVisible: true,
  }, { role: 'support', sceneClass: 'city_place' });
  assert.equal(watermark.decision, 'accept');
  assert.equal(watermark.relevanceTier, 'support');
});

test('phase3 parse: zoo subject-only, evidence aerial subject-only, uncertain disclosed', () => {
  const zoo = clipVision.parseVisionVerdict({
    verdict: 'accept', subjectVisible: true, wrongEntity: false,
    sceneMatches: false, settingMatches: false, actionMatches: false,
    badContent: false, confidence: 0.9,
    reason: 'Polar bear in a zoo enclosure on dirt, not Arctic sea ice',
    entityVisible: true, sceneClassVisible: false,
  }, { role: 'anchor', sceneClass: 'wildlife', entity: 'polar bear' });
  assert.equal(zoo.decision, 'uncertain');
  assert.equal(zoo.sceneMismatch, true);
  assert.equal(zoo.relevanceTier, 'subject-only');
  // Evidence: generic aerial city does not verify "this is Karachi".
  const evidence = clipVision.parseVisionVerdict({
    verdict: 'accept', subjectVisible: false, wrongEntity: false,
    sceneMatches: true, badContent: false, confidence: 0.8,
    reason: 'Generic aerial city, not verifiably Karachi',
    entityVisible: false, sceneClassVisible: true,
  }, { role: 'evidence', sceneClass: 'city_place', entity: 'Karachi' });
  assert.equal(evidence.decision, 'uncertain');
  assert.equal(evidence.sceneMismatch, true);
  assert.equal(evidence.relevanceTier, 'subject-only');
  const ambiguous = clipVision.parseVisionVerdict({
    verdict: 'uncertain', subjectVisible: false, wrongEntity: false,
    sceneMatches: false, badContent: false, confidence: 0.4,
    reason: 'Small animal unclear between frames',
  }, { role: 'anchor', sceneClass: 'wildlife', entity: 'honey badger' });
  assert.equal(ambiguous.decision, 'uncertain');
  assert.equal(ambiguous.relevanceTier, 'uncertain');
  assert.equal(ambiguous.disclosed, true);
});

test('phase3 parse: legacy verdict shape preserved; kill-switch restores binary', () => {
  // Old-shape answers (no Phase 3 fields) parse with derived flags.
  const legacyExact = clipVision.parseVisionVerdict({
    verdict: 'accept', subjectVisible: true, wrongEntity: false,
    sceneMatches: true, badContent: false, confidence: 0.9, reason: 'badger digging',
  }, 'exact');
  assert.equal(legacyExact.decision, 'accept');
  assert.equal(legacyExact.relevanceTier, 'exact');
  const legacyReject = clipVision.parseVisionVerdict({
    verdict: 'reject', subjectVisible: false, wrongEntity: true,
    sceneMatches: true, badContent: false, confidence: 0.95, reason: 'elephant',
  }, 'exact');
  assert.equal(legacyReject.decision, 'reject');
  // Kill-switch: binary exact/generic, 'on-scene' relevance.
  const off = clipVision.parseVisionVerdict({
    verdict: 'accept', subjectVisible: false, wrongEntity: false,
    sceneMatches: true, badContent: false, confidence: 0.9, reason: 'savanna',
  }, { role: 'support', sceneClass: 'nature_landscape', stockOk: true, supportTier: false });
  assert.equal(off.decision, 'accept');
  assert.equal(off.tier, 'generic');
  assert.equal(off.relevanceTier, 'on-scene');
  assert.equal(clipVision.supportTierEnabled({ MUSE_DOCUMENTARY_VISION_SUPPORT_TIER: '0' }), false);
  assert.equal(clipVision.supportTierEnabled({}), true);
});

test('phase3 prompt+schema: role criteria blocks and new fields', () => {
  const textOf = (msgs) => msgs[1].content[0].text;
  const support = textOf(clipVision.buildVisionMessages({
    tier: 'support', role: 'support', sceneClass: 'city_place', entity: 'Karachi',
    clipQuery: 'Karachi aerial', query: 'aerial view of Karachi', title: 'x', contactPath: '/tmp/c.jpg',
  }));
  assert.ok(support.includes('need not appear'));
  assert.ok(support.includes('relevanceTier "support"'));
  assert.ok(support.includes('impersonationRisk'));
  const anchor = textOf(clipVision.buildVisionMessages({
    tier: 'exact', role: 'anchor', sceneClass: 'wildlife', entity: 'polar bear',
    clipQuery: 'polar bear hunting', query: 'polar bear hunting seal', title: 'x', contactPath: '/tmp/c.jpg',
  }));
  assert.ok(anchor.includes('zoo enclosure'));
  assert.ok(anchor.includes('never an exact accept'));
  const evidence = textOf(clipVision.buildVisionMessages({
    tier: 'exact', role: 'evidence', sceneClass: 'city_place', entity: 'Karachi',
    clipQuery: 'Karachi', query: 'Karachi skyline', title: 'x', contactPath: '/tmp/c.jpg',
  }));
  assert.ok(evidence.includes('EVIDENCE'));
  assert.ok(evidence.includes('subject-only'));
  const props = clipVision.VISION_SCHEMA.json_schema.schema.properties;
  for (const f of ['relevanceTier', 'entityVisible', 'sceneClassVisible', 'impersonationRisk']) {
    assert.ok(props[f], `schema field ${f}`);
  }
});

test('phase3 verify: timeout unverified disclosed; cache key separates roles', async () => {
  const timeoutCtx = stubCtx(async () => { throw new Error('vision inference timed out after 60000ms'); });
  const timedOut = await clipVision.verifyLandedClipVision({
    clipFile: '/tmp/shot.mp4', clipQuery: 'Karachi aerial', source: 'x',
    role: 'support', sceneClass: 'city_place', entity: 'Karachi', ctx: timeoutCtx,
  });
  assert.equal(timedOut.decision, 'unverified');
  assert.equal(timedOut.relevanceTier, 'unverified');
  assert.equal(timedOut.disclosed, true);

  let calls = 0;
  const ctx = stubCtx(async () => {
    calls += 1;
    return visionAnswer({
      verdict: 'accept', subjectVisible: false, wrongEntity: false,
      sceneMatches: true, badContent: false, confidence: 0.9,
      reason: 'aerial city', relevanceTier: 'support',
      entityVisible: false, sceneClassVisible: true, impersonationRisk: false,
    });
  });
  const base = {
    clipFile: '/tmp/shot.mp4', clipQuery: 'Karachi aerial',
    source: 'https://commons.example/karachi-aerial', windowStartSec: 0, ctx,
  };
  const asSupport = await clipVision.verifyLandedClipVision({ ...base, role: 'support', sceneClass: 'city_place', entity: 'Karachi' });
  assert.equal(asSupport.relevanceTier, 'support');
  const asAnchor = await clipVision.verifyLandedClipVision({ ...base, role: 'anchor', sceneClass: 'person_performance', entity: 'Rihanna' });
  assert.equal(calls, 2, 'same window, different role must not serve the cached support verdict');
  assert.notEqual(asAnchor.relevanceTier, 'support');
  const again = await clipVision.verifyLandedClipVision({ ...base, role: 'support', sceneClass: 'city_place', entity: 'Karachi' });
  assert.equal(again.cached, true);
  assert.equal(calls, 2);
});

const SUPPORT_AERIAL = visionAnswer({
  verdict: 'reject', subjectVisible: false, wrongEntity: false,
  sceneMatches: true, settingMatches: true, actionMatches: true,
  badContent: false, confidence: 0.9,
  reason: 'Aerial city skyline and streets, named subject absent',
  relevanceTier: 'support', entityVisible: false,
  sceneClassVisible: true, impersonationRisk: false,
});

test('phase3 ladder: support city clip accepts at once disclosed, not exact, no deferral', async () => {
  const dir = tmp();
  try {
    let commonsCalls = 0;
    const result = await resolveOne(dir, {
      shot: {
        query: 'aerial view of Karachi city skyline', clipQuery: 'Karachi aerial',
        stockOk: true, role: 'support', sceneClass: 'city_place', entity: 'Karachi',
      },
      commons: async (query, clipFile) => {
        commonsCalls += 1;
        fs.writeFileSync(clipFile, Buffer.alloc(2048, 1));
        // Fetched at the exact rung — vision tier must still win.
        return { source: 'https://commons.example/karachi-aerial', title: 'Karachi aerial', matchTier: 'exact', provider: 'commons' };
      },
      visionInferFn: async () => SUPPORT_AERIAL,
    });
    assert.equal(result.videoShotCount, 1);
    assert.equal(commonsCalls, 1, 'support accepts at once — no next-candidate/deferral burn');
    const report = result.mediaReport[0];
    assert.equal(report.matchTier, 'support', 'never labelled exact');
    assert.equal(report.visionTier, 'support');
    assert.equal(report.vision.relevanceTier, 'support');
    assert.equal(report.role, 'support');
    assert.ok(report.clipAttempts.some((a) => a.outcome.includes('support tier accept (DISCLOSED')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('phase3 ladder: anchor city-only lands uncertain disclosed, never exact/support', async () => {
  const dir = tmp();
  try {
    const result = await resolveOne(dir, {
      shot: {
        query: 'Rihanna concert performance stage', clipQuery: 'Rihanna concert',
        role: 'anchor', sceneClass: 'person_performance', entity: 'Rihanna',
      },
      commons: async (query, clipFile) => {
        fs.writeFileSync(clipFile, Buffer.alloc(2048, 1));
        return { source: 'https://commons.example/city', title: 'City streets', matchTier: 'exact', provider: 'commons' };
      },
      visionInferFn: async () => visionAnswer({
        verdict: 'uncertain', subjectVisible: false, wrongEntity: false,
        sceneMatches: true, badContent: false, confidence: 0.6,
        reason: 'City streets, singer not visible',
        entityVisible: false, sceneClassVisible: true, impersonationRisk: false,
      }),
    });
    assert.equal(result.videoShotCount, 1);
    const report = result.mediaReport[0];
    assert.equal(report.matchTier, 'uncertain');
    assert.equal(report.vision.relevanceTier, 'uncertain');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
