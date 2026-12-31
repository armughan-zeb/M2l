'use strict';

// Dec 11 2026 deep fixes — regression tests for the field reports
// from other worker VMs: franchise mis-tagging (query poisoning),
// media checkpoint resume, checkpoint re-gating, finished-master
// reuse on the CMS path, Drive delivery independence from CMS,
// and Commons search timeout discipline.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Point worker state at a scratch dir BEFORE requiring anything that
// loads lib/config.js (it reads MUSE_WORK_DIR at load time).
const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deep-fixes-work-'));
process.env.MUSE_WORK_DIR = workRoot;
process.env.MUSE_CMS_RETRY_BASE_MS = '10';
process.env.MUSE_CMS_RETRY_MAX_MS = '50';

const documentary = require('../adapters/documentary');
const jobRunner = require('../lib/jobRunner');
const ffmpeg = require('../lib/ffmpeg');

// --- Bug 1: franchise / niche mis-tagging -------------------------

test('bug1: "Dongtao Wang" coal-train script is NOT tagged GTA', () => {
  const coal = { title: 'Coal Trains of Shanxi', topicTag: 'TRAINS', channel: { niche: 'railways', name: 'Train Crew' } };
  const narration = 'The line was surveyed by Dongtao Wang in 1987. Coal trains climb the grade out of Datong, '
    + 'and Dongtao Wang\'s bridges still carry them today.';
  assert.equal(documentary.detectFranchise('Dongtao Wang'), '');
  assert.equal(documentary.franchiseInSignal('dongtao-wang-coal-train.jpg'), '');
  assert.equal(documentary.deriveNicheAnchors(coal, narration), null);
  // Queries stay clean — no "GTA coal train ..." poisoning.
  assert.equal(documentary.anchorQuery('coal train climbing grade', null), 'coal train climbing grade');
});

test('bug1: a real GTA VI job still tags, from identity and from queries', () => {
  assert.equal(documentary.detectFranchise('GTA VI: Inside Leonida'), 'gta');
  assert.equal(documentary.detectFranchise('gta6 trailer breakdown'), 'gta');
  assert.equal(documentary.detectFranchise('Grand Theft Auto VI map leak'), 'gta');
  assert.equal(documentary.franchiseInSignal('gta_vi_trailer_still.jpg'), 'gta');
  const ve023 = documentary.deriveNicheAnchors(
    { title: 'Can You Rob a Bank Without Getting Caught?', topicTag: 'BANK HEIST' },
    'GTA 6 Vice City bank vault door closing',
  );
  assert.equal(ve023.franchise, 'gta');
  assert.equal(ve023.label, 'GTA VI');
});

test('bug1: common-word franchises and bare GTA in narration do not tag a documentary', () => {
  // One passing mention in narration is not a niche.
  assert.equal(documentary.deriveNicheAnchors(
    { title: 'Cathedrals of Light' }, 'a halo of light above the altar',
  ), null);
  assert.equal(documentary.deriveNicheAnchors(
    { title: 'After the Blast' }, 'the fallout drifted east over the steppe',
  ), null);
  // Bare "GTA" once in narration: Greater Toronto Area, not the game.
  assert.equal(documentary.deriveNicheAnchors(
    { title: 'Toronto Housing Crisis' }, 'the GTA housing market keeps rising',
  ), null);
  // Repeated mentions do tag — that is a video about the franchise.
  const fallout = documentary.deriveNicheAnchors(
    { title: 'Wasteland Stories' }, 'Fallout changed RPGs. Fallout 4 shipped in 2015.',
  );
  assert.equal(fallout.franchise, 'fallout');
  // Identity fields still tag on one mention.
  assert.equal(documentary.deriveNicheAnchors({ title: 'Halo: Combat Evolved Retrospective' }, '').franchise, 'halo');
});

test('bug1: wrong-game title gate sees underscore/hyphen forms', () => {
  const gtaJob = { title: 'GTA VI Map Guide', topicTag: 'GTA VI' };
  assert.equal(documentary.isRelatedClipCandidate({ title: 'GTA_V_gameplay_montage' }, gtaJob), false);
  assert.equal(documentary.isRelatedClipCandidate({ title: 'san-andreas remastered' }, gtaJob), false);
  assert.equal(documentary.isRelatedClipCandidate({ title: 'GTA VI official trailer 2' }, gtaJob), true);
});

// --- Bugs 2+3: checkpoint resume ----------------------------------

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'deep-fixes-'));
const shot = (i, query, beat = 'hook', dur = 8) => ({ beat, query, dur, index: i, kind: 'image' });
function makeProject(dir) {
  const projectDir = path.join(dir, 'documentary-project');
  fs.mkdirSync(path.join(projectDir, 'public', 'footage'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'public', 'images'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'footage-raw'), { recursive: true });
  return projectDir;
}
function writeCheckpointAsset(projectDir, name, fill = 7) {
  const dest = path.join(projectDir, 'public', 'images', name);
  fs.writeFileSync(dest, Buffer.alloc(4096, fill));
  return `images/${name}`;
}
const boomLadder = (counter) => ({
  commonsClipFn: async () => { counter.calls += 1; return null; },
  youtubeClipFn: async () => { counter.calls += 1; return null; },
  stillFn: async (query, imgStem) => {
    counter.calls += 1;
    const dest = `${imgStem}.jpg`;
    fs.writeFileSync(dest, Buffer.alloc(4096, 9));
    return { assetType: 'image', assetPath: `images/${path.basename(dest)}`, source: 'https://example.com/fresh.jpg' };
  },
});

test('bug3: checkpoint still is reused as-is, never re-gated by relatedness', async () => {
  const dir = tmp();
  try {
    const projectDir = makeProject(dir);
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    // GTA job; the checkpoint still's source URL carries NO niche
    // signal — the old resume path rejected it via the relatedness
    // gate and re-fetched. It was accepted when fetched; reuse it.
    const assetPath = writeCheckpointAsset(projectDir, 'shot-1-pass1.jpg');
    const shots = [shot(0, 'gta vi leonida map', 'hook')];
    const counter = { calls: 0 };
    const result = await documentary.resolveDocumentaryMedia({
      shots, projectDir, workDir,
      job: { jobId: 'test-bug3', title: 'GTA VI: Inside Leonida' },
      topicTag: 'gta-vi', pythonBin: 'python3',
      renderWidth: 1920, renderHeight: 1080, onProgress: () => {},
      mediaCheckpoints: {
        0: { query: 'gta vi leonida map', beat: 'hook', assetType: 'image', assetPath, source: 'https://example.com/generic-map.jpg' },
      },
      savedCheckpointMeta: { digest: 'old', niche: { franchise: 'gta', label: 'GTA VI' }, shotCount: 1 },
      mediaCheckpointPath: path.join(dir, 'media-checkpoint.json'), inputDigest: 'new-digest',
      overrides: boomLadder(counter),
    });
    assert.equal(counter.calls, 0, 'ladder must not run for a checkpoint shot');
    assert.equal(result.resolvedShots[0].assetPath, assetPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bug2: drifted query wording still reuses checkpoint media when niche is recorded', async () => {
  const dir = tmp();
  try {
    const projectDir = makeProject(dir);
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const assetPath = writeCheckpointAsset(projectDir, 'shot-1-pass1.jpg');
    // Plan regenerated after restart: same beat, reworded query.
    const shots = [shot(0, 'coal train climbing steep grade', 'hook')];
    const counter = { calls: 0 };
    const result = await documentary.resolveDocumentaryMedia({
      shots, projectDir, workDir,
      job: { jobId: 'test-bug2', title: 'Coal Trains of Shanxi' },
      topicTag: 'trains', pythonBin: 'python3',
      renderWidth: 1920, renderHeight: 1080, onProgress: () => {},
      mediaCheckpoints: {
        0: { query: 'coal train climbing grade', beat: 'hook', assetType: 'image', assetPath, source: 'https://example.com/coal.jpg' },
      },
      savedCheckpointMeta: { digest: 'old-digest', niche: null, shotCount: 1 },
      mediaCheckpointPath: path.join(dir, 'media-checkpoint.json'), inputDigest: 'different-digest',
      overrides: boomLadder(counter),
    });
    assert.equal(counter.calls, 0, 'digest change + query drift must not restart fetching');
    assert.equal(result.resolvedShots[0].assetPath, assetPath);
    // The rewritten checkpoint records niche + shotCount for the next resume.
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'media-checkpoint.json'), 'utf8'));
    assert.equal(saved.niche, null);
    assert.equal(saved.shotCount, 1);
    assert.ok(saved.shots['0']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bug2: legacy checkpoint without recorded niche stays exact-match only', async () => {
  const dir = tmp();
  try {
    const projectDir = makeProject(dir);
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const assetPath = writeCheckpointAsset(projectDir, 'shot-1-pass1.jpg');
    const shots = [shot(0, 'coal train climbing grade', 'hook')];
    const counter = { calls: 0 };
    // Poisoned legacy checkpoint: fetched as "GTA coal train ..." —
    // exact-match fails against the clean query, so it re-fetches.
    await documentary.resolveDocumentaryMedia({
      shots, projectDir, workDir,
      job: { jobId: 'test-bug2-legacy', title: 'Coal Trains of Shanxi' },
      topicTag: 'trains', pythonBin: 'python3',
      renderWidth: 1920, renderHeight: 1080, onProgress: () => {},
      mediaCheckpoints: {
        0: { query: 'GTA coal train climbing grade', beat: 'hook', assetType: 'image', assetPath, source: 'https://example.com/gta.jpg' },
      },
      mediaCheckpointPath: path.join(dir, 'media-checkpoint.json'), inputDigest: 'd',
      overrides: boomLadder(counter),
    });
    assert.ok(counter.calls > 0, 'poisoned legacy checkpoint must not be reused');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bug2: checkpoint gated for a different niche is discarded wholesale', async () => {
  const dir = tmp();
  try {
    const projectDir = makeProject(dir);
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const assetPath = writeCheckpointAsset(projectDir, 'shot-1-pass1.jpg');
    const shots = [shot(0, 'coal train climbing grade', 'hook')];
    const counter = { calls: 0 };
    const result = await documentary.resolveDocumentaryMedia({
      shots, projectDir, workDir,
      job: { jobId: 'test-bug2-niche', title: 'Coal Trains of Shanxi' },
      topicTag: 'trains', pythonBin: 'python3',
      renderWidth: 1920, renderHeight: 1080, onProgress: () => {},
      mediaCheckpoints: {
        0: { query: 'coal train climbing grade', beat: 'hook', assetType: 'image', assetPath, source: 'https://example.com/gta.jpg' },
      },
      // Recorded as gated for GTA (the mis-tag); the job is not GTA.
      savedCheckpointMeta: { digest: 'old', niche: { franchise: 'gta', label: 'GTA' }, shotCount: 1 },
      mediaCheckpointPath: path.join(dir, 'media-checkpoint.json'), inputDigest: 'd',
      overrides: boomLadder(counter),
    });
    assert.ok(counter.calls > 0, 'wrong-niche checkpoint media must be re-fetched clean');
    assert.equal(result.resolvedShots[0].source, 'https://example.com/fresh.jpg');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- Bug 4: finished master reuse on the CMS path -----------------

function patchMasterValidation(duration = 66) {
  const original = ffmpeg.validateVideoMaster;
  ffmpeg.validateVideoMaster = async () => ({
    ok: true, failures: [],
    master: { duration, width: 1920, height: 1080, hasVideo: true, hasAudio: true },
  });
  return () => { ffmpeg.validateVideoMaster = original; };
}

test('bug4: materialDigest ignores claim/queue bookkeeping re-stamps', () => {
  const base = { jobId: 'r_x', title: 'Coal Trains', targetDurationMinutes: 10, channel: { id: 'c1', name: 'Train Crew' } };
  const restamped = {
    ...base, status: 'processing', progress: 45, workerId: 'AG2', assignedWorker: 'AG2',
    leaseExpiry: '2026-12-11T20:00:00Z', attempts: 3, heartbeatAt: '2026-12-11T19:00:00Z',
    queuePosition: 2,
  };
  assert.equal(jobRunner.materialDigest(base), jobRunner.materialDigest(restamped));
  assert.notEqual(
    jobRunner.materialDigest(base),
    jobRunner.materialDigest({ ...base, title: 'Different Video' }),
    'a changed title must still change the digest',
  );
});

test('bug4: master without video-meta.json still counts, digest drift still delivers', () => {
  const job = { jobId: 'r_bug4a', title: 'Coal Trains of Shanxi', targetDurationMinutes: 1 };
  const dir = path.join(workRoot, job.jobId);
  fs.mkdirSync(dir, { recursive: true });
  // Drive-path style master: video.mp4 only, NO video-meta.json.
  fs.writeFileSync(path.join(dir, 'video.mp4'), Buffer.alloc(1024 * 1024 + 512));
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({
    digest: 'old', materialDigest: 'old', job, savedAt: new Date().toISOString(),
  }));
  const existing = jobRunner.findExistingWork(job.jobId);
  assert.equal(existing.hasMaster, true, 'video.mp4 on disk is a master even without video-meta.json');
  // Re-dispatch with drifted bookkeeping + a field nobody listed yet.
  const redispatched = { ...job, status: 'processing', progress: 90, someNewCmsField: 'x' };
  assert.equal(jobRunner.decideClaim(existing, redispatched).decision, 'deliver');
  // A different title never delivers the old master.
  assert.equal(jobRunner.decideClaim(existing, { ...job, title: 'A Totally Different Video' }).decision, 'fresh');
});

test('bug4: findValidMasterOnDisk validates without digest/meta gates', async () => {
  const job = { jobId: 'r_bug4b', title: 'Coal Trains', targetDurationMinutes: 1 };
  const dir = path.join(workRoot, 'bug4b-dir');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'video.mp4'), Buffer.alloc(1024 * 1024 + 512));
  const restore = patchMasterValidation(66);
  try {
    assert.equal(await jobRunner.findValidMasterOnDisk(dir, job, 'documentary'), path.join(dir, 'video.mp4'));
    // Re-spec'd to 10 minutes: the 66s master must NOT be reused.
    assert.equal(await jobRunner.findValidMasterOnDisk(dir, { ...job, targetDurationMinutes: 10 }, 'documentary'), null);
  } finally { restore(); }
});

// --- Bugs 6+8: Commons search timeout discipline ------------------

test('bug6: empty Commons results are cached per query for the build', async () => {
  const dir = tmp();
  try {
    const projectDir = makeProject(dir);
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    let searches = 0;
    const shots = [
      shot(0, 'coal train climbing grade', 'hook'),
      shot(1, 'coal train climbing grade', 'context'),
      shot(2, 'coal train climbing grade', 'beat'),
    ].map((sh) => ({ ...sh, kind: 'video', clipZone: 'intro', clipQuery: 'coal train' }));
    await documentary.resolveDocumentaryMedia({
      shots, projectDir, workDir,
      job: { jobId: 'test-bug6-cache', title: 'Coal Trains' },
      topicTag: 'trains', pythonBin: 'python3',
      renderWidth: 1920, renderHeight: 1080, onProgress: () => {},
      mediaCheckpointPath: path.join(dir, 'media-checkpoint.json'), inputDigest: 'd',
      overrides: {
        searchCommonsFn: async () => { searches += 1; return []; },
        youtubeClipFn: async () => null,
        stillFn: async (query, imgStem) => {
          const dest = `${imgStem}.jpg`;
          fs.writeFileSync(dest, Buffer.alloc(4096, Math.floor(Math.random() * 200) + 1));
          return { assetType: 'image', assetPath: `images/${path.basename(dest)}`, source: `https://example.com/${path.basename(dest)}` };
        },
      },
    });
    // Full query + simplified + single word once each, then cached:
    // 3 shots must not mean 9 searches.
    assert.ok(searches <= 3, `expected <=3 Commons searches for 3 identical shots, got ${searches}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bug8: search timeout skips variants; 3 in a row pause the rung', async () => {
  const dir = tmp();
  try {
    const projectDir = makeProject(dir);
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    let searches = 0;
    const timeoutError = () => {
      const e = new Error('Commons search timed out');
      e.commonsSearchTimeout = true;
      return e;
    };
    const shots = Array.from({ length: 8 }, (_, i) => ({ ...shot(i, `coal train scene number ${i} climbing`, i === 0 ? 'hook' : 'beat'), kind: 'video', clipZone: 'intro', clipQuery: 'coal train' }));
    const started = Date.now();
    const result = await documentary.resolveDocumentaryMedia({
      shots, projectDir, workDir,
      job: { jobId: 'test-bug8', title: 'Coal Trains' },
      topicTag: 'trains', pythonBin: 'python3',
      renderWidth: 1920, renderHeight: 1080, onProgress: () => {},
      mediaCheckpointPath: path.join(dir, 'media-checkpoint.json'), inputDigest: 'd',
      overrides: {
        searchCommonsFn: async () => { searches += 1; throw timeoutError(); },
        youtubeClipFn: async () => null,
        stillFn: async (query, imgStem) => {
          const dest = `${imgStem}.jpg`;
          fs.writeFileSync(dest, Buffer.alloc(4096, Math.floor(Math.random() * 200) + 1));
          return { assetType: 'image', assetPath: `images/${path.basename(dest)}`, source: `https://example.com/${path.basename(dest)}` };
        },
      },
    });
    // One search per shot until the streak pauses the rung at 3;
    // variants never stack, later shots skip Commons entirely.
    assert.equal(searches, 3, `expected exactly 3 Commons searches before pause, got ${searches}`);
    assert.equal(result.imageShotCount, 8, 'shots still resolve via stills');
    assert.ok(Date.now() - started < 30000, 'build must not stall on a hanging Commons');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bug8: searchCommonsVideos throws a typed timeout, cancels error bodies', async () => {
  const hangingFetch = async (url, opts) => new Promise((resolve, reject) => {
    opts.signal.addEventListener('abort', () => {
      const e = new Error('The operation was aborted due to timeout');
      e.name = 'TimeoutError';
      reject(e);
    });
  });
  await assert.rejects(
    () => documentary.searchCommonsVideos('coal train', { timeoutMs: 1000, fetchFn: hangingFetch }),
    (e) => e.commonsSearchTimeout === true,
  );
  let cancelled = false;
  const fetch500 = async () => ({
    ok: false, status: 500,
    body: { cancel: async () => { cancelled = true; } },
  });
  assert.deepEqual(await documentary.searchCommonsVideos('coal train', { fetchFn: fetch500 }), []);
  assert.equal(cancelled, true, 'error response body must be cancelled to release the socket');
});

// --- Bug 5: Drive delivery independent of CMS ----------------------

const driveClient = require('../lib/driveClient');

test('bug5: CMS-fetched Drive credentials persist; CMS outage then cannot block delivery', async () => {
  const dir = tmp();
  const prevDriveFile = process.env.MUSE_DRIVE_FILE;
  const prevEnv = {};
  for (const k of ['MUSE_DRIVE_CLIENT_ID', 'MUSE_DRIVE_CLIENT_SECRET', 'MUSE_DRIVE_REFRESH_TOKEN']) {
    prevEnv[k] = process.env[k];
    delete process.env[k];
  }
  process.env.MUSE_DRIVE_FILE = path.join(dir, '.muse-drive.json');
  try {
    driveClient.clearDriveCaches();
    const cmsUp = {
      driveCredentials: async () => ({
        drive: {
          enabled: true, clientId: 'cid', clientSecret: 'secret', refreshToken: 'refresh',
          rootFolderId: 'rootfolder1234', connectedEmail: 'a@example.com',
        },
      }),
    };
    const first = await driveClient.resolveDriveCredentials({ cmsClient: cmsUp });
    assert.equal(first.enabled, true);
    assert.equal(first.source, 'cms');
    assert.ok(fs.existsSync(process.env.MUSE_DRIVE_FILE), 'credentials must persist locally on first fetch');

    // CMS dies (502/530/fetch failed): delivery must still resolve.
    driveClient.clearDriveCaches();
    const cmsDown = {
      driveCredentials: async () => { const e = new Error('fetch failed'); e.status = 530; throw e; },
    };
    const second = await driveClient.resolveDriveCredentials({ cmsClient: cmsDown });
    assert.equal(second.enabled, true, 'local credentials must carry delivery while CMS is down');
    assert.equal(second.source, 'local');
  } finally {
    driveClient.clearDriveCaches();
    if (prevDriveFile === undefined) delete process.env.MUSE_DRIVE_FILE;
    else process.env.MUSE_DRIVE_FILE = prevDriveFile;
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bug5: Drive delivery succeeds with CMS throwing on every call', async () => {
  const jobId = 'r_bug5_delivery';
  const jobDir = path.join(workRoot, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const videoFile = path.join(jobDir, 'video.mp4');
  fs.writeFileSync(videoFile, Buffer.alloc(1024 * 1024 + 512, 3));
  const job = {
    jobId, taskId: 'CZ999', title: 'Coal Trains of Shanxi',
    saveToDrive: true, deliveryDestination: 'google_drive',
    targetDurationMinutes: 1,
    channel: { id: 'c_train', name: 'Train Crew' },
    drive: {
      saveToDrive: true, destination: 'google_drive',
      rootFolderId: 'rootfolder1234', channelName: 'Train Crew',
      channelFolderId: 'channelfolder1', videosFolderId: 'videosfolder12',
      titlesSheetId: '', taskId: 'CZ999',
    },
  };
  let uploads = 0;
  const fakeDrive = {
    getFile: async (id) => ({
      id, name: id, trashed: false,
      mimeType: driveClient.FOLDER_MIME,
      parents: ['rootfolder1234', 'channelfolder1'],
      webViewLink: `https://drive.google.com/drive/folders/${id}`,
    }),
    findByQuery: async () => [],
    uploadFileResumable: async ({ name, sessionFile }) => {
      uploads += 1;
      assert.ok(sessionFile && sessionFile.endsWith('drive-upload-session.json'),
        'resumable session file must be passed so a retry resumes');
      return {
        id: 'uploadedfile123', name,
        size: String(fs.statSync(videoFile).size),
        webViewLink: 'https://drive.google.com/file/d/uploadedfile123/view',
      };
    },
  };
  const cmsDown = {
    progress: async () => { throw new Error('fetch failed'); },
    upload: async () => { throw new Error('fetch failed'); },
    complete: async () => { const e = new Error('fetch failed'); e.status = 502; throw e; },
    driveCredentials: async () => { throw new Error('fetch failed'); },
  };
  const res = await jobRunner.deliverToDestination({
    client: cmsDown,
    job,
    attempt: 1,
    resolvedStyle: { engine: 'documentary', style: 'documentary' },
    scriptText: 'narration '.repeat(150),
    wordCount: 150,
    videoPath: videoFile,
    renderMeta: { engine: 'documentary' },
    forceDrive: true,
    driveOverride: fakeDrive,
    report: async () => { throw new Error('fetch failed'); },
  });
  assert.equal(uploads, 1, 'the master must upload to Drive despite CMS being down');
  assert.equal(res.destination, 'google_drive');
  assert.equal(res.cmsOfflineDeferred, true, 'CMS completion is deferred, delivery is not failed');
  assert.ok(fs.existsSync(path.join(jobDir, 'drive-delivered.json')),
    'receipt must be recorded for replay on CMS reconnect');
});

// --- Bug 7: query quality -------------------------------------------

test('bug7: simplifyQuery dedupes; anchor is idempotent and never repeated', () => {
  assert.equal(documentary.simplifyQuery('GTA VI GTA VI vice city neon streets'), 'gta vi vice city neon');
  assert.equal(documentary.simplifyQuery('coal train coal train climbing the grade'), 'coal train climbing grade');
  const niche = documentary.deriveNicheAnchors({ title: 'GTA VI Leonida' });
  const once = documentary.anchorQuery('vice city neon streets', niche);
  assert.equal(documentary.anchorQuery(once, niche), once, 'anchoring twice must not repeat the anchor');
  assert.equal(documentary.anchorQuery('coal train climbing', null), 'coal train climbing');
});
