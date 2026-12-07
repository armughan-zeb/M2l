'use strict';

// Resume across re-claim (Dec 7, 2026).
//
// Live cost: when a Drive job's sheet claim is released (reboot, daemon
// restart, lease expiry) and the SAME title is re-claimed, the sheet row
// usually comes back under a NEW row number — the CMS re-queues the
// title — so the job gets a NEW id (drv_<task>_<new row>) and a NEW work
// dir, and media / shots plan / voiceover / finished render chunks are
// redone from scratch (VE026_15 -> _26 -> _29; VE029_32; another VM's
// agent redid shots 1-70 of an 85-shot job). The fix adopts the previous
// attempt's verified checkpoints into the new work dir at claim time,
// so the existing checkpoint-resume machinery resumes instead.
//
// These tests prove, end to end through runOfflineDriveQueue with a
// fake sheet + fake Drive:
//   1. claim released -> title re-queued at a new row -> re-claim
//      adopts the old attempt's checkpoints (media, shots plan,
//      voiceover, render chunks) and completes from them;
//   2. media resumes from the checkpoint prefix, not shot 1 (through
//      the real resolveDocumentaryMedia, on the ADOPTED dir);
//   3. a rival-held lease blocks the re-claim: no claim, no reuse;
//   4. another title's checkpoints are never adopted (different
//      task, same task with an edited title, legacy digest mismatch);
//   5. the documentary digest helper is pinned to the formula render()
//      has always used, so the extraction orphans no checkpoint.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, afterEach } = require('node:test');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);

// Point the worker state at a scratch dir BEFORE requiring the libs:
// lib/config.js reads MUSE_WORK_DIR at load time.
const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-across-reclaim-work-'));
process.env.MUSE_WORK_DIR = workRoot;

const config = require('../lib/config');
const driveClient = require('../lib/driveClient');
const driveQueue = require('../lib/driveQueue');
const documentary = require('../adapters/documentary');

afterEach(() => {
  try { config.clearActiveJob(); } catch { /* already clear */ }
});

const WORKER = 'ag1';
const TITLE = 'The Panama Canal';
const NARRATION = 'The Panama Canal changed world trade forever. Ships that once sailed around an entire continent now cross a narrow strip of land in hours. Locks lift them eighty five feet above sea level and lower them again. Engineers fought disease and landslides to build it. Today it remains one of the great wonders of the modern world.';

// ---------------------------------------------------------------------------
// Fake Drive: one channel, in-memory sheet (pattern from
// tests/sheet-claim-strict.test.js) + row move/append for the re-queue.
// ---------------------------------------------------------------------------

function sheetRow(taskId, title, status, extra = {}) {
  return [
    taskId, title, status,
    extra.worker || '', extra.claimTime || '', extra.leaseExpiry || '',
    extra.attempts || '', extra.videoLink || '', extra.error || '',
    extra.completedAt || '', extra.date || '', extra.description || '',
    extra.category || '', extra.museAction || '', extra.youtubeUrl || '',
    extra.progress || ''
  ];
}

function createFakeDrive() {
  const rootId = 'root_channels_12345';
  const chFolderId = 'ch_panama_1234';
  const videosFolderId = 'vid_panama_1234';
  const sheetId = 'sheet_panama_1234';
  const files = new Map([
    [rootId, { id: rootId, name: 'Channels', mimeType: driveClient.FOLDER_MIME, parents: [] }],
    [chFolderId, { id: chFolderId, name: 'Panama', mimeType: driveClient.FOLDER_MIME, parents: [rootId] }],
    [videosFolderId, { id: videosFolderId, name: 'Videos', mimeType: driveClient.FOLDER_MIME, parents: [chFolderId] }],
    [sheetId, { id: sheetId, name: 'Titles & Production Queue', mimeType: driveClient.SPREADSHEET_MIME, parents: [chFolderId] }]
  ]);
  let values = [driveClient.TITLE_SHEET_HEADERS];
  let nextSeq = 1;

  const drive = {
    async getFile(id) {
      const f = files.get(id);
      if (!f) throw new Error('Drive file not found: ' + id);
      return f;
    },
    async findByQuery({ parentId = '', name = '', mimeType = '' } = {}) {
      return [...files.values()].filter(f =>
        !f.trashed &&
        (!parentId || (f.parents || []).includes(parentId)) &&
        (!name || f.name === name) &&
        (!mimeType || f.mimeType === mimeType)
      );
    },
    async listFiles({ q = '' } = {}) {
      const pMatch = q.match(/'([^']+)' in parents/);
      return [...files.values()].filter(f => !f.trashed && (!pMatch || (f.parents || []).includes(pMatch[1])));
    },
    async readSpreadsheetValues({ spreadsheetId, range = 'A1:Z2000' } = {}) {
      const m = String(range || '').match(/^A(\d+):P\1$/);
      if (m) {
        const idx = Number(m[1]) - 1;
        return { source: 'sheets_api', sheetsApiDisabled: false, values: values[idx] ? [values[idx]] : [] };
      }
      return { source: 'sheets_api', sheetsApiDisabled: false, values: [...values] };
    },
    async writeSpreadsheetValues({ spreadsheetId, rows }) {
      values = rows;
      return { source: 'sheets_api', sheetsApiDisabled: false };
    },
    async updateSheetRowValues({ spreadsheetId, rowNumber, row }) {
      const serialized = driveClient.serializeSheetRows([row]).slice(1)[0];
      const next = [...values];
      next[rowNumber - 1] = serialized;
      values = next;
      return { ok: true, source: 'sheets_api' };
    },
    async uploadFileResumable({ parentId, name, filePath, appProperties = {} }) {
      const stat = fs.statSync(filePath);
      const id = `drv_uploaded_${String(nextSeq++).padStart(4, '0')}`;
      const rec = {
        id, name, mimeType: 'video/mp4', parents: [parentId],
        size: String(stat.size), appProperties,
        webViewLink: `https://drive.google.com/file/d/${id}/view`,
        modifiedTime: new Date().toISOString()
      };
      files.set(id, rec);
      return rec;
    }
  };

  const readRow = taskId => {
    const parsed = driveClient.parseSheetRows(values);
    return parsed.rows.find(r => r.taskId === taskId) || null;
  };
  return {
    rootId, chFolderId, videosFolderId, sheetId, drive, readRow,
    setRows: rows => { values = [driveClient.TITLE_SHEET_HEADERS, ...rows]; },
    removeRow: taskId => {
      const parsed = driveClient.parseSheetRows(values);
      const target = parsed.rows.find(r => r.taskId === taskId);
      if (!target) return false;
      values.splice(target.rowNumber - 1, 1);
      return true;
    },
    appendRow: rowArray => { values.push(rowArray); },
    get values() { return values; }
  };
}

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function writeDummy(file, bytes = 2048, fill = 1) {
  writeFile(file, Buffer.alloc(bytes, fill));
}

// A real ≥1 MB 1920x1080 video with audio, so the stub render's master
// passes validateVideoMaster (size, 1080p, audio, full decode).
let masterVideo = '';
async function makeMasterVideo() {
  if (masterVideo) return masterVideo;
  masterVideo = path.join(workRoot, 'master-fixture.mp4');
  await execFileAsync('ffmpeg', ['-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc=duration=15:size=1920x1080:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=15',
    '-c:v', 'libx264', '-b:v', '2M', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest', masterVideo], { timeout: 120000 });
  assert.ok(fs.statSync(masterVideo).size >= 1024 * 1024, 'master fixture must be >= 1 MB');
  return masterVideo;
}

// Seed a work dir with what a real attempt leaves behind at video 54%,
// shot 70 of 85: narration, shots plan, 70 verified media shots,
// voiceover + chunks, 2 finished render chunks + checkpoint, progress.
// `identity` controls the tier: a drive-job.json object for tier 1, or
// null for a legacy dir (digest marker only).
function seedPriorAttempt(dir, { job, narration = NARRATION, verifiedShots = 70, identity = null, digestTitle = null } = {}) {
  const digest = documentary.documentaryInputDigest(
    { ...job, title: digestTitle || job.title }, narration);
  writeFile(path.join(dir, 'script.txt'), narration + '\n');
  writeFile(path.join(dir, 'script-meta.json'), JSON.stringify({ engine: 'muse-inference-parallel', words: narration.split(/\s+/).length }, null, 2));
  if (identity) {
    writeFile(path.join(dir, 'drive-job.json'), JSON.stringify({
      jobId: identity.jobId || job.jobId,
      taskId: identity.taskId || job.taskId,
      title: identity.title || job.title,
      channelFolderId: identity.channelFolderId || '',
      rowNumber: identity.rowNumber || 0,
      claimedAt: new Date().toISOString()
    }, null, 2));
  }
  const projectDir = path.join(dir, 'documentary-project');
  writeFile(path.join(projectDir, 'documentary-input.json'), JSON.stringify({ digest, voice: 'en-US-ChristopherNeural', jobId: job.jobId, updatedAt: new Date().toISOString() }));
  writeFile(path.join(projectDir, 'checkpoint.json'), JSON.stringify({
    digest, updatedAt: new Date().toISOString(),
    stages: {
      tts: { durationSec: 120, voice: 'en-US-ChristopherNeural' },
      shotsPlan: { count: verifiedShots, topicTag: 'panama' },
      mediaReady: { totalShots: verifiedShots, videoShotCount: verifiedShots, imageShotCount: 0, graphicShotCount: 0 }
    }
  }));
  const shots = [];
  const mediaShots = {};
  for (let i = 0; i < verifiedShots; i++) {
    const assetPath = `footage/shot-${i + 1}.mp4`;
    shots.push({ beat: i === 0 ? 'hook' : 'beat', query: `panama canal shot ${i + 1}`, dur: 8, index: i });
    mediaShots[String(i)] = {
      assetType: 'video', assetPath,
      source: `https://commons.wikimedia.org/wiki/File:Panama${i + 1}.webm`,
      query: `panama canal shot ${i + 1}`, beat: i === 0 ? 'hook' : 'beat'
    };
    writeDummy(path.join(projectDir, 'public', assetPath), 2048, (i % 250) + 1);
  }
  writeFile(path.join(projectDir, 'shots-plan.json'), JSON.stringify({ shots, topicTag: 'panama', inferRequests: [] }));
  writeFile(path.join(projectDir, 'media-checkpoint.json'), JSON.stringify({ digest, shots: mediaShots }));
  writeDummy(path.join(projectDir, 'public', 'audio', 'voiceover.mp3'), 4096, 7);
  writeDummy(path.join(projectDir, 'public', 'audio', 'voiceover.mp3.chunks', 'chunk-000-abcdef1234.mp3'), 2048, 8);
  writeDummy(path.join(projectDir, 'render-chunks', 'chunk_0000.mp4'), 2048, 9);
  writeDummy(path.join(projectDir, 'render-chunks', 'chunk_0001.mp4'), 2048, 10);
  writeFile(path.join(projectDir, 'render-checkpoint.json'), JSON.stringify({
    digest,
    completed: {
      'chunk_0000.mp4': { start: 0, end: 899, mode: 'ffmpeg', shots: shots.slice(0, 35).map(s => `footage/shot-${s.index + 1}.mp4`) },
      'chunk_0001.mp4': { start: 900, end: 1799, mode: 'ffmpeg', shots: shots.slice(35, 70).map(s => `footage/shot-${s.index + 1}.mp4`) }
    }
  }));
  writeFile(path.join(dir, 'progress.json'), JSON.stringify({ stage: 'Drive', progress: 54, detail: '54% · Rendering video scenes', updatedAt: new Date().toISOString() }));
  // Sentinels that adoption must NEVER copy into the new dir.
  writeDummy(path.join(dir, 'video.mp4'), 1024 * 1024 + 512, 11);
  writeFile(path.join(dir, 'drive-upload-session.json'), JSON.stringify({ name: `${job.title} - ${job.taskId}.mp4`, bytesUploaded: 12345 }));
  writeFile(path.join(dir, 'lease-lost.json'), JSON.stringify({ jobId: job.jobId, taskId: job.taskId, title: job.title }));
  writeFile(path.join(dir, 'progress-outbox.json'), JSON.stringify({ jobId: job.jobId, updatedAt: new Date().toISOString(), events: [] }));
  return { digest, verifiedShots };
}

function readMediaCheckpoint(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'documentary-project', 'media-checkpoint.json'), 'utf8'));
}

// ---------------------------------------------------------------------------
// 1. End to end: claim released -> title re-queued at a new row ->
//    re-claim adopts the old attempt's checkpoints and completes.
// ---------------------------------------------------------------------------

test('re-claim at a new row adopts the previous attempt checkpoints and completes', async () => {
  const fake = createFakeDrive();
  fake.setRows([sheetRow('VE026', TITLE, 'planned', { category: 'PENDING' })]);

  // Attempt 1: does the work to video 54% / shot 70 of 85, then dies
  // (SIGKILL — transient, so the row goes back to QUEUED, claim
  // released, marker cleared).
  let attempt1Job = null;
  let attempt1Dir = '';
  const dieAfterCheckpoint = async (job, workDir) => {
    attempt1Job = job;
    attempt1Dir = workDir;
    seedPriorAttempt(workDir, { job });
    throw new Error('SIGKILL');
  };
  const first = await driveQueue.runOfflineDriveQueue({
    drive: fake.drive, rootFolderId: fake.rootId, workerName: WORKER,
    count: 1, durationMinutes: 8, executeOfflineRender: dieAfterCheckpoint
  });
  assert.equal(first.failedCount, 1, 'attempt 1 must fail on the simulated kill');
  assert.equal(attempt1Job.jobId, 'drv_ve026_2', 'first claim is row 2');
  assert.equal(config.readActiveJob(), null, 'the marker must be cleared after the failure settles');
  const releasedRow = fake.readRow('VE026');
  assert.equal(releasedRow.status, 'QUEUED', 'the released claim goes back to QUEUED');
  assert.equal(releasedRow.worker, '', 'the released claim names no worker');
  assert.equal(Object.keys(readMediaCheckpoint(attempt1Dir).shots).length, 70, 'attempt 1 left 70 verified shots');

  // The CMS re-queues the title as a NEW row (row 3: a PUBLISHED filler
  // row sits above it, the way rows shift in the live sheet).
  assert.equal(fake.removeRow('VE026'), true);
  fake.setRows([
    sheetRow('XX000', 'Filler Published Title', 'PUBLISHED', { category: 'PUBLISHED' }),
    sheetRow('VE026', TITLE, 'planned', { category: 'PENDING' })
  ]);
  assert.equal(fake.readRow('VE026').rowNumber, 3, 'the re-queued title sits at row 3');

  // Attempt 2: a fresh claim for the same title. The render stub
  // inspects the work dir FIRST (adoption must already have run) and
  // then finishes with a real master.
  const master = await makeMasterVideo();
  let attempt2Job = null;
  let entryState = null;
  const inspectAndComplete = async (job, workDir) => {
    attempt2Job = job;
    entryState = {
      script: fs.existsSync(path.join(workDir, 'script.txt')) ? fs.readFileSync(path.join(workDir, 'script.txt'), 'utf8').trim() : '',
      mediaShots: fs.existsSync(path.join(workDir, 'documentary-project', 'media-checkpoint.json'))
        ? Object.keys(readMediaCheckpoint(workDir).shots).length : 0,
      shotsPlan: fs.existsSync(path.join(workDir, 'documentary-project', 'shots-plan.json')),
      voiceover: fs.existsSync(path.join(workDir, 'documentary-project', 'public', 'audio', 'voiceover.mp3')),
      voiceoverChunks: fs.existsSync(path.join(workDir, 'documentary-project', 'public', 'audio', 'voiceover.mp3.chunks', 'chunk-000-abcdef1234.mp3')),
      renderChunks: ['chunk_0000.mp4', 'chunk_0001.mp4'].map(f => fs.existsSync(path.join(workDir, 'documentary-project', 'render-chunks', f))),
      renderCheckpoint: fs.existsSync(path.join(workDir, 'documentary-project', 'render-checkpoint.json')),
      progress: JSON.parse(fs.readFileSync(path.join(workDir, 'progress.json'), 'utf8')),
      videoMp4: fs.existsSync(path.join(workDir, 'video.mp4')),
      uploadSession: fs.existsSync(path.join(workDir, 'drive-upload-session.json')),
      leaseLost: fs.existsSync(path.join(workDir, 'lease-lost.json')),
      // The outbox file itself exists by now (the 25% report writes a
      // FRESH one for this attempt before the render starts) — what
      // must not be adopted is the OLD job's queued events.
      outboxJobId: JSON.parse(fs.readFileSync(path.join(workDir, 'progress-outbox.json'), 'utf8')).jobId,
      identity: JSON.parse(fs.readFileSync(path.join(workDir, 'drive-job.json'), 'utf8'))
    };
    const videoPath = path.join(workDir, 'video.mp4');
    fs.copyFileSync(master, videoPath);
    return { videoPath };
  };
  const second = await driveQueue.runOfflineDriveQueue({
    drive: fake.drive, rootFolderId: fake.rootId, workerName: WORKER,
    count: 1, durationMinutes: 8, executeOfflineRender: inspectAndComplete
  });
  assert.equal(second.completedCount, 1, 'attempt 2 must complete from the adopted checkpoints');
  assert.notEqual(attempt2Job.jobId, attempt1Job.jobId, 'the re-claim is a NEW job id, not the in-place resume');
  assert.equal(attempt2Job.jobId, 'drv_ve026_3', 'new claim is row 3');
  assert.notEqual(path.join(workRoot, attempt2Job.jobId), attempt1Dir, 'the re-claim uses a new work dir');

  // The adoption itself: everything verified was carried, the
  // never-copy sentinels were not, the source dir is untouched.
  assert.equal(entryState.script, NARRATION, 'the saved narration was adopted, not regenerated');
  assert.equal(entryState.mediaShots, 70, 'all 70 verified media shots were adopted');
  assert.equal(entryState.shotsPlan, true, 'the shots plan was adopted');
  assert.equal(entryState.voiceover, true, 'the voiceover was adopted');
  assert.equal(entryState.voiceoverChunks, true, 'the voiceover chunks were adopted');
  assert.deepEqual(entryState.renderChunks, [true, true], 'both finished render chunks were adopted');
  assert.equal(entryState.renderCheckpoint, true, 'the render checkpoint was adopted');
  // The adopted 54% progress checkpoint is visible until the new
  // attempt reports: executeDriveJob reports 25% ("Rendering in Drive
  // queue") before the render stub runs, so by entry time the file
  // holds the new attempt's own report, not the adopted 54%. (The
  // verbatim 54% carry is asserted at the unit level below.)
  assert.equal(entryState.progress.progress, 25, 'the new attempt reports its own progress from the adopted dir');
  assert.equal(entryState.videoMp4, false, 'a stale master is never adopted (the render reproduces it from the chunks)');
  assert.equal(entryState.uploadSession, false, 'the old upload session is never adopted');
  assert.equal(entryState.leaseLost, false, 'the lease-lost tombstone is never adopted');
  assert.equal(entryState.outboxJobId, 'drv_ve026_3', 'the progress outbox is the new attempt\'s own, never the old job\'s queued events');
  assert.equal(entryState.identity.jobId, 'drv_ve026_3', 'the new attempt re-stamped its own identity');
  assert.equal(entryState.identity.rowNumber, 3, 'the new identity names the new row');
  assert.equal(Object.keys(readMediaCheckpoint(attempt1Dir).shots).length, 70, 'the source dir is untouched by adoption');
  assert.ok(fs.existsSync(path.join(attempt1Dir, 'video.mp4')), 'the source master is untouched');

  const doneRow = fake.readRow('VE026');
  assert.equal(doneRow.status, 'COMPLETED', 'the re-claimed title completes on the sheet');
  assert.ok(String(doneRow.videoLink || '').includes('drive.google.com'), 'the completed row links the Drive master');
});

// ---------------------------------------------------------------------------
// 2. Media resumes from the checkpoint prefix, not shot 1 — through the
//    real resolveDocumentaryMedia, on the ADOPTED dir.
// ---------------------------------------------------------------------------

const shot = (i, query, beat = 'hook', dur = 8) => ({ beat, query, dur, index: i });

function makeMediaWork(dir) {
  const projectDir = path.join(dir, 'documentary-project');
  fs.mkdirSync(path.join(projectDir, 'public', 'footage'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'public', 'images'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'footage-raw'), { recursive: true });
  return projectDir;
}

test('adopted media checkpoint resumes from the verified prefix, not shot 1', async () => {
  const job = {
    jobId: 'drv_ve027_3', taskId: 'VE027', title: 'The Panama Canal',
    targetDurationMinutes: 8, channel: { name: 'Panama' }
  };
  const shots = [
    shot(0, 'panama canal locks', 'hook'),
    shot(1, 'panama canal ships', 'context'),
    shot(2, 'panama canal gates', 'beat'),
    shot(3, 'panama canal workers', 'beat'),
    shot(4, 'panama canal aerial', 'beat')
  ];
  const stillStub = async (query, imgStem) => {
    const dest = `${imgStem}.jpg`;
    const fill = Number(String(imgStem).match(/shot-(\d+)/)?.[1] || '1') % 250 + 1;
    fs.writeFileSync(dest, Buffer.alloc(2048, fill));
    return { assetType: 'image', assetPath: `images/${path.basename(dest)}`, source: `https://example.com/panama-${path.basename(dest)}` };
  };
  // Attempt 1 resolves all 5 shots in its own dir, then dies before
  // shots 4-5 are fetched again: delete their assets so the verified
  // prefix stops at 3 (the VE029 shape: 70 of 85 verified).
  const oldDir = path.join(workRoot, 'drv_ve027_2');
  const oldProject = makeMediaWork(oldDir);
  const oldWork = path.join(oldDir, 'work');
  fs.mkdirSync(oldWork, { recursive: true });
  const checkpointPath = path.join(oldProject, 'media-checkpoint.json');
  const first = await documentary.resolveDocumentaryMedia({
    shots, projectDir: oldProject, workDir: oldWork, job, topicTag: 'panama',
    pythonBin: 'python3', renderWidth: 1920, renderHeight: 1080, onProgress: () => {},
    mediaCheckpointPath: checkpointPath, inputDigest: 'test-digest',
    overrides: { commonsClipFn: async () => null, youtubeClipFn: async () => null, stillFn: stillStub }
  });
  assert.equal(first.imageShotCount, 5, 'attempt 1 verifies all 5 shots');
  writeFile(path.join(oldDir, 'script.txt'), NARRATION + '\n');
  writeFile(path.join(oldDir, 'documentary-project', 'documentary-input.json'), JSON.stringify({
    digest: documentary.documentaryInputDigest(job, NARRATION), voice: 'en-US-ChristopherNeural', jobId: 'drv_ve027_2'
  }));
  fs.unlinkSync(path.join(oldProject, 'public', first.resolvedShots[3].assetPath));
  fs.unlinkSync(path.join(oldProject, 'public', first.resolvedShots[4].assetPath));

  // Re-claim at a new row: adopt the old dir into the new one. No
  // drive-job.json exists (legacy dir), so the digest tier verifies.
  const newDir = path.join(workRoot, 'drv_ve027_3');
  fs.mkdirSync(newDir, { recursive: true });
  const adopted = driveQueue.adoptPriorAttemptCheckpoints(job, newDir);
  assert.ok(adopted, 'the legacy dir must adopt via the digest tier');
  assert.equal(adopted.tier, 'digest');
  assert.equal(adopted.mediaShots, 3, 'only the 3 shots whose assets still exist count as verified');
  assert.equal(adopted.priorJobId, 'drv_ve027_2');

  // Attempt 2 runs the REAL media stage on the adopted dir, with the
  // adopted checkpoint loaded the way render() loads it.
  const newProject = path.join(newDir, 'documentary-project');
  const newCheckpoint = JSON.parse(fs.readFileSync(path.join(newProject, 'media-checkpoint.json'), 'utf8'));
  const progressDetails = [];
  const ladderShots = [];
  const second = await documentary.resolveDocumentaryMedia({
    shots, projectDir: newProject, workDir: newDir, job, topicTag: 'panama',
    pythonBin: 'python3', renderWidth: 1920, renderHeight: 1080,
    onProgress: (pct, detail) => { progressDetails.push(detail); },
    mediaCheckpoints: newCheckpoint.shots,
    mediaCheckpointPath: path.join(newProject, 'media-checkpoint.json'),
    inputDigest: 'test-digest',
    overrides: {
      commonsClipFn: async (query, clipFile) => { ladderShots.push(clipFile); return null; },
      youtubeClipFn: async (planUrls, clipFile) => { ladderShots.push(clipFile); return null; },
      stillFn: async (query, imgStem) => { ladderShots.push(imgStem); return stillStub(query, imgStem); }
    }
  });
  assert.equal(second.imageShotCount, 5, 'all 5 shots resolve in the new attempt');
  assert.deepEqual(second.mediaMisses, []);
  assert.ok(progressDetails.length > 0, 'progress must be reported on resume');
  assert.match(progressDetails[0], /Resuming media from checkpoint: 3\/5 shots verified/);
  assert.ok(!progressDetails.some(d => /Fetching media for shot [123]\/5/.test(d)), 'shots 1-3 must not be re-fetched');
  assert.ok(ladderShots.every(s => String(s).includes('shot-4') || String(s).includes('shot-5')), 'the ladder must only run for shots 4-5');
  assert.equal(second.resolvedShots[0].assetPath, first.resolvedShots[0].assetPath);
  assert.equal(second.resolvedShots[1].assetPath, first.resolvedShots[1].assetPath);
  assert.equal(second.resolvedShots[2].assetPath, first.resolvedShots[2].assetPath);
});

// ---------------------------------------------------------------------------
// 3. A rival-held lease blocks the re-claim: no claim, no reuse.
//    (The strict claim from 11c0351 is untouched — adoption only runs
//    after claimNextSheetRow succeeds, so a live rival lease never
//    reaches it.)
// ---------------------------------------------------------------------------

test('rival-held lease blocks the re-claim: no claim, no checkpoint reuse', async () => {
  const fake = createFakeDrive();
  const now = Date.now();
  fake.setRows([sheetRow('VE028', TITLE, 'IN_PROGRESS', {
    category: 'IN_PROGRESS',
    worker: 'RivalWorker',
    claimTime: new Date(now).toISOString(),
    leaseExpiry: new Date(now + 30 * 60 * 1000).toISOString(),
    progress: '0% · Claimed by RivalWorker · #abcdef'
  })]);
  const oldDir = path.join(workRoot, 'drv_ve028_2');
  seedPriorAttempt(oldDir, {
    job: { jobId: 'drv_ve028_2', taskId: 'VE028', title: TITLE, targetDurationMinutes: 8 },
    identity: { jobId: 'drv_ve028_2', taskId: 'VE028', title: TITLE, channelFolderId: fake.chFolderId, rowNumber: 2 }
  });
  const before = fs.readFileSync(path.join(oldDir, 'documentary-project', 'media-checkpoint.json'), 'utf8');

  const boom = async () => { throw new Error('render must not run while a rival holds the lease'); };
  const result = await driveQueue.runOfflineDriveQueue({
    drive: fake.drive, rootFolderId: fake.rootId, workerName: WORKER,
    count: 1, durationMinutes: 8, executeOfflineRender: boom
  });
  assert.equal(result.completedCount, 0, 'nothing completes');
  assert.equal(result.failedCount, 0, 'nothing fails either — the row is skipped, not attempted');
  const row = fake.readRow('VE028');
  assert.equal(row.status, 'IN_PROGRESS', 'the rival row is untouched');
  assert.equal(row.worker, 'RivalWorker', 'the rival still owns it');
  assert.ok(row.progress.includes('#abcdef'), 'the rival nonce is untouched');
  assert.equal(fs.existsSync(path.join(workRoot, 'drv_ve028_3')), false, 'no new work dir is created');
  assert.equal(
    fs.readFileSync(path.join(oldDir, 'documentary-project', 'media-checkpoint.json'), 'utf8'),
    before, 'the old attempt dir is untouched');
});

// ---------------------------------------------------------------------------
// 4. Another title's checkpoints are never adopted.
// ---------------------------------------------------------------------------

test('different title: no adoption end to end, job still completes fresh', async () => {
  const fake = createFakeDrive();
  // Another task's dir (different slug) and a same-task dir whose
  // identity names an EDITED title — neither may leak into this claim.
  seedPriorAttempt(path.join(workRoot, 'drv_ve029_2'), {
    job: { jobId: 'drv_ve029_2', taskId: 'VE029', title: 'Other Title', targetDurationMinutes: 8 },
    identity: { jobId: 'drv_ve029_2', taskId: 'VE029', title: 'Other Title', channelFolderId: fake.chFolderId, rowNumber: 2 }
  });
  seedPriorAttempt(path.join(workRoot, 'drv_ve030_2'), {
    job: { jobId: 'drv_ve030_2', taskId: 'VE030', title: 'Edited Title', targetDurationMinutes: 8 },
    identity: { jobId: 'drv_ve030_2', taskId: 'VE030', title: 'Edited Title', channelFolderId: fake.chFolderId, rowNumber: 2 }
  });
  fake.setRows([
    sheetRow('XX000', 'Filler Published Title', 'PUBLISHED', { category: 'PUBLISHED' }),
    sheetRow('VE030', TITLE, 'planned', { category: 'PENDING' })
  ]);
  assert.equal(fake.readRow('VE030').rowNumber, 3, 'the claim lands on row 3, not on the seeded row-2 dir');
  const master = await makeMasterVideo();
  let sawAdoptedScript = null;
  let sawAdoptedMedia = null;
  const freshRender = async (job, workDir) => {
    sawAdoptedScript = fs.existsSync(path.join(workDir, 'script.txt'));
    sawAdoptedMedia = fs.existsSync(path.join(workDir, 'documentary-project', 'media-checkpoint.json'));
    const videoPath = path.join(workDir, 'video.mp4');
    fs.copyFileSync(master, videoPath);
    return { videoPath };
  };
  const result = await driveQueue.runOfflineDriveQueue({
    drive: fake.drive, rootFolderId: fake.rootId, workerName: WORKER,
    count: 1, durationMinutes: 8, executeOfflineRender: freshRender
  });
  assert.equal(result.completedCount, 1, 'the title still completes — fresh, not adopted');
  assert.equal(sawAdoptedScript, false, 'no script from another title is adopted');
  assert.equal(sawAdoptedMedia, false, 'no media from another title is adopted');
  assert.equal(Object.keys(readMediaCheckpoint(path.join(workRoot, 'drv_ve029_2')).shots).length, 70, 'the other task dir is untouched');
  assert.equal(Object.keys(readMediaCheckpoint(path.join(workRoot, 'drv_ve030_2')).shots).length, 70, 'the edited-title dir is untouched');
});

test('legacy digest mismatch never adopts; matching digest does (tier 2)', () => {
  const job = {
    jobId: 'drv_ve031_9', taskId: 'VE031', title: TITLE,
    targetDurationMinutes: 8, channel: { name: 'Panama' }
  };
  // Mismatch: the marker's digest was computed for a different title.
  const badDir = path.join(workRoot, 'drv_ve031_2');
  writeFile(path.join(badDir, 'script.txt'), NARRATION + '\n');
  writeFile(path.join(badDir, 'documentary-project', 'documentary-input.json'), JSON.stringify({
    digest: documentary.documentaryInputDigest({ ...job, title: 'Some Other Title' }, NARRATION)
  }));
  writeFile(path.join(badDir, 'documentary-project', 'media-checkpoint.json'), JSON.stringify({ digest: 'x', shots: {} }));
  const badTarget = path.join(workRoot, 'drv_ve031_9');
  fs.mkdirSync(badTarget, { recursive: true });
  assert.equal(driveQueue.adoptPriorAttemptCheckpoints(job, badTarget), null, 'a digest for another title must not adopt');
  assert.equal(fs.existsSync(path.join(badTarget, 'script.txt')), false, 'nothing is copied on a digest mismatch');

  // Positive control: same job, marker digest matches.
  const goodDir = path.join(workRoot, 'drv_ve032_2');
  const goodJob = { ...job, jobId: 'drv_ve032_9', taskId: 'VE032' };
  writeFile(path.join(goodDir, 'script.txt'), NARRATION + '\n');
  writeFile(path.join(goodDir, 'documentary-project', 'documentary-input.json'), JSON.stringify({
    digest: documentary.documentaryInputDigest(goodJob, NARRATION)
  }));
  const goodTarget = path.join(workRoot, 'drv_ve032_9');
  fs.mkdirSync(goodTarget, { recursive: true });
  const adopted = driveQueue.adoptPriorAttemptCheckpoints(goodJob, goodTarget);
  assert.ok(adopted, 'a matching digest must adopt');
  assert.equal(adopted.tier, 'digest');
  assert.equal(fs.readFileSync(path.join(goodTarget, 'script.txt'), 'utf8').trim(), NARRATION);
});

// ---------------------------------------------------------------------------
// 5. The digest helper is pinned to the formula render() always used.
// ---------------------------------------------------------------------------

test('documentaryInputDigest matches the historical inline formula and moves with the title', () => {
  const job = { title: TITLE, targetDurationMinutes: 8, channel: { name: 'Panama' } };
  const expected = crypto.createHash('sha256').update(JSON.stringify({
    title: TITLE,
    narration: NARRATION,
    voice: 'en-US-ChristopherNeural',
    aspect: '16:9',
    captionsEnabled: true,
    targetMinutes: 8,
    engine: 'documentary'
  })).digest('hex');
  assert.equal(documentary.documentaryInputDigest(job, NARRATION), expected, 'the extraction must not change the digest');
  assert.notEqual(
    documentary.documentaryInputDigest({ ...job, title: 'Some Other Title' }, NARRATION),
    expected, 'a different title is a different digest');
  assert.notEqual(
    documentary.documentaryInputDigest(job, NARRATION + ' extra sentence.'),
    expected, 'different narration is a different digest');
});

// ---------------------------------------------------------------------------
// 6. Script-only legacy dir: the script carries, unverified media does not.
// ---------------------------------------------------------------------------

test('script-only legacy dir adopts the narration + progress, never the project dir', () => {
  const job = {
    jobId: 'drv_ve033_9', taskId: 'VE033', title: TITLE,
    targetDurationMinutes: 8, channel: { name: 'Panama' }
  };
  const oldDir = path.join(workRoot, 'drv_ve033_2');
  writeFile(path.join(oldDir, 'script.txt'), NARRATION + '\n');
  writeFile(path.join(oldDir, 'progress.json'), JSON.stringify({ stage: 'Drive', progress: 54, detail: '54% · Rendering video scenes' }));
  // A template skeleton with no marker: media cannot be verified
  // without a digest, so none of it may be carried.
  writeFile(path.join(oldDir, 'documentary-project', 'package.json'), JSON.stringify({ name: 'template' }));
  writeFile(path.join(oldDir, 'documentary-project', 'src', 'Composition.tsx'), 'export const Composition = () => null;');
  const newDir = path.join(workRoot, 'drv_ve033_9');
  fs.mkdirSync(newDir, { recursive: true });
  const adopted = driveQueue.adoptPriorAttemptCheckpoints(job, newDir);
  assert.ok(adopted, 'a script-only dir still adopts its narration');
  assert.equal(adopted.tier, 'script-only');
  assert.equal(fs.readFileSync(path.join(newDir, 'script.txt'), 'utf8').trim(), NARRATION);
  assert.equal(JSON.parse(fs.readFileSync(path.join(newDir, 'progress.json'), 'utf8')).progress, 54, 'the progress checkpoint carries verbatim');
  assert.equal(fs.existsSync(path.join(newDir, 'documentary-project')), false, 'an unverifiable project dir is never carried');
});

// ---------------------------------------------------------------------------
// 7. Best candidate wins: most verified media, not newest dir.
// ---------------------------------------------------------------------------

test('adoption picks the attempt with the most verified media shots', () => {
  const job = {
    jobId: 'drv_ve034_9', taskId: 'VE034', title: TITLE,
    targetDurationMinutes: 8, drive: { channelFolderId: 'ch_panama_1234' }, channel: { name: 'Panama' }
  };
  // The fuller attempt is written FIRST, so the thinner one is newer —
  // shot count, not mtime, must decide.
  seedPriorAttempt(path.join(workRoot, 'drv_ve034_5'), {
    job: { ...job, jobId: 'drv_ve034_5' }, verifiedShots: 70,
    identity: { jobId: 'drv_ve034_5', taskId: 'VE034', title: TITLE, channelFolderId: 'ch_panama_1234', rowNumber: 5 }
  });
  seedPriorAttempt(path.join(workRoot, 'drv_ve034_2'), {
    job: { ...job, jobId: 'drv_ve034_2' }, verifiedShots: 10,
    identity: { jobId: 'drv_ve034_2', taskId: 'VE034', title: TITLE, channelFolderId: 'ch_panama_1234', rowNumber: 2 }
  });
  const newDir = path.join(workRoot, 'drv_ve034_9');
  fs.mkdirSync(newDir, { recursive: true });
  const adopted = driveQueue.adoptPriorAttemptCheckpoints(job, newDir);
  assert.ok(adopted);
  assert.equal(adopted.priorJobId, 'drv_ve034_5', 'the 70-shot attempt wins over the newer 10-shot one');
  assert.equal(adopted.mediaShots, 70);
  assert.equal(Object.keys(readMediaCheckpoint(newDir).shots).length, 70);
});

// ---------------------------------------------------------------------------
// 8. Guards: a live active-job dir is never adopted from, and in-place
//    state in the new dir always wins over adoption.
// ---------------------------------------------------------------------------

test('the active job dir is never adopted from', () => {
  const job = {
    jobId: 'drv_ve035_9', taskId: 'VE035', title: TITLE,
    targetDurationMinutes: 8, drive: { channelFolderId: 'ch_panama_1234' }, channel: { name: 'Panama' }
  };
  seedPriorAttempt(path.join(workRoot, 'drv_ve035_2'), {
    job: { ...job, jobId: 'drv_ve035_2' }, verifiedShots: 70,
    identity: { jobId: 'drv_ve035_2', taskId: 'VE035', title: TITLE, channelFolderId: 'ch_panama_1234', rowNumber: 2 }
  });
  config.writeActiveJob({ jobId: 'drv_ve035_2', payload: {}, executorPid: process.pid });
  const newDir = path.join(workRoot, 'drv_ve035_9');
  fs.mkdirSync(newDir, { recursive: true });
  assert.equal(driveQueue.adoptPriorAttemptCheckpoints(job, newDir), null, 'a live-marked dir is skipped');
  assert.equal(fs.existsSync(path.join(newDir, 'script.txt')), false, 'nothing is copied from the live dir');
});

test('in-place state in the new dir wins: adoption skips a dir that already has its own checkpoints', () => {
  const job = {
    jobId: 'drv_ve036_3', taskId: 'VE036', title: TITLE,
    targetDurationMinutes: 8, drive: { channelFolderId: 'ch_panama_1234' }, channel: { name: 'Panama' }
  };
  seedPriorAttempt(path.join(workRoot, 'drv_ve036_2'), {
    job: { ...job, jobId: 'drv_ve036_2' }, verifiedShots: 70,
    identity: { jobId: 'drv_ve036_2', taskId: 'VE036', title: TITLE, channelFolderId: 'ch_panama_1234', rowNumber: 2 }
  });
  const newDir = path.join(workRoot, 'drv_ve036_3');
  fs.mkdirSync(newDir, { recursive: true });
  writeFile(path.join(newDir, 'script.txt'), 'The new attempt already wrote its own narration here.\n');
  assert.equal(driveQueue.adoptPriorAttemptCheckpoints(job, newDir), null, 'a dir with its own script is left alone');
  assert.equal(
    fs.readFileSync(path.join(newDir, 'script.txt'), 'utf8').trim(),
    'The new attempt already wrote its own narration here.', 'the in-place script is never clobbered');
});
