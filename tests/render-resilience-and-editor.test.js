'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { afterEach, test } = require('node:test');

const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-render-editor-'));
process.env.MUSE_WORK_DIR = workRoot;
process.env.MUSE_CMS_RETRY_BASE_MS = '10';
process.env.MUSE_CMS_RETRY_MAX_MS = '50';

const config = require('../lib/config');
const jobRunner = require('../lib/jobRunner');
const { runProcess, adaptiveRemotionConcurrency } = require('../lib/museBridgeInfer');
const editor = require('../lib/documentaryEditor');
const documentary = require('../adapters/documentary');

afterEach(() => {
  try { config.clearActiveJob(); } catch { /* ignore */ }
});

test('runProcess disables wall-clock cutoff when timeoutMs=null and supervises advancing progress only', async () => {
  // Script emits 5 advancing frame ticks ~40ms apart (total ~200ms > 110ms inactivity window).
  // Advancing ticks keep resetting the 110ms inactivity timer, so the process completes cleanly.
  const tickScript = [
    'let f = 1;',
    'const iv = setInterval(() => {',
    '  process.stdout.write(f + "/5\\n");',
    '  if (f >= 5) { clearInterval(iv); process.exit(0); }',
    '  f += 1;',
    '}, 40);',
  ].join(' ');

  let maxSeen = -1;
  const okRes = await runProcess(process.execPath, ['-e', tickScript], {
    timeoutMs: null,
    inactivityTimeoutMs: 110,
    label: 'advancing-render-test',
    onStdoutLine: (line, control) => {
      const m = line.match(/(\d+)\s*\/\s*(\d+)/);
      if (m && Number(m[1]) > maxSeen) {
        maxSeen = Number(m[1]);
        control.touchActivity();
      }
    },
  });
  assert.equal(okRes.code, 0);
  assert.equal(maxSeen, 5);

  // Repeated identical counters or silent stall must NEVER extend the inactivity deadline.
  const stuckScript = [
    'console.log("1/5");',
    'const iv = setInterval(() => console.log("1/5"), 30);',
  ].join(' ');
  let maxStuck = -1;
  await assert.rejects(
    () => runProcess(process.execPath, ['-e', stuckScript], {
      timeoutMs: null,
      inactivityTimeoutMs: 120,
      label: 'stuck-render-test',
      onStdoutLine: (line, control) => {
        const m = line.match(/(\d+)\s*\/\s*(\d+)/);
        if (m && Number(m[1]) > maxStuck) {
          maxStuck = Number(m[1]);
          control.touchActivity();
        }
      },
    }),
    (err) => err && err.code === 'INACTIVITY_TIMEOUT' && err.retryable === true && /stalled/i.test(err.message)
  );
});

test('adaptiveRemotionConcurrency scales by live RAM/CPU and steps down to 1 on retry', () => {
  const GB = 1024 * 1024 * 1024;
  assert.equal(adaptiveRemotionConcurrency({ attempt: 0, freeMemBytes: 2 * GB, cpuCount: 8, envConcurrency: 0 }), 1);
  assert.equal(adaptiveRemotionConcurrency({ attempt: 0, freeMemBytes: 8 * GB, cpuCount: 8, envConcurrency: 0 }), 4);
  assert.equal(adaptiveRemotionConcurrency({ attempt: 1, freeMemBytes: 8 * GB, cpuCount: 8, envConcurrency: 0 }), 2);
  assert.equal(adaptiveRemotionConcurrency({ attempt: 2, freeMemBytes: 8 * GB, cpuCount: 8, envConcurrency: 0 }), 1);
  assert.equal(adaptiveRemotionConcurrency({ attempt: 0, envConcurrency: 6 }), 6);
  assert.equal(adaptiveRemotionConcurrency({ attempt: 1, envConcurrency: 6 }), 3);
  assert.equal(adaptiveRemotionConcurrency({ attempt: 2, envConcurrency: 6 }), 1);
});

test('renderDocumentaryWithCheckpoints removes wall-clock cutoff, retries transient errors, and resumes chunks across reboots', async () => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-chunk-resume-'));
  try {
    const rawVideo = path.join(projectDir, 'video.mp4');
    const voicePath = path.join(projectDir, 'voiceover.mp3');
    fs.writeFileSync(voicePath, Buffer.alloc(4096));

    // Pre-create a stale partial file left behind by an abrupt VM reboot.
    const chunksDir = path.join(projectDir, 'render-chunks');
    fs.mkdirSync(chunksDir, { recursive: true });
    fs.writeFileSync(path.join(chunksDir, 'chunk_0000.part.mp4'), Buffer.from('corrupt-partial'));

    const calls = [];
    let chunk0Attempt = 0;
    let simulateRebootOnChunk1 = true;

    const fakeVerify = async (file) => {
      if (!fs.existsSync(file)) return { ok: false, reason: 'missing' };
      const content = fs.readFileSync(file, 'utf8');
      return content.startsWith('VALID_CHUNK:') ? { ok: true, size: content.length } : { ok: false, reason: 'bad' };
    };

    const fakeConcat = async ({ chunkPaths, outputPath }) => {
      assert.equal(chunkPaths.length, 2);
      fs.writeFileSync(outputPath, 'MERGED:' + chunkPaths.map((p) => path.basename(p)).join(','));
      return outputPath;
    };

    // Pass 1: chunk 0 fails once (OOM) then succeeds on retry with stepped-down concurrency;
    // chunk 1 exhausts 2 mock retries to simulate sudden VM reboot/outage.
    await assert.rejects(
      () => documentary.renderDocumentaryWithCheckpoints({
        jobId: 'j_chunk_proof',
        projectDir,
        rawVideo,
        voicePath,
        totalFrames: 1800,
        compositionDigest: 'digest_v1',
        options: {
          chunkFrames: 900,
          maxRenderRetries: 2,
          retryDelayFn: () => 5,
          verifyChunkFn: fakeVerify,
          concatChunksFn: fakeConcat,
          runProcessFn: async (_bin, args, opts) => {
            assert.equal(opts.timeoutMs, null, 'Remotion render must never set a wall-clock timeoutMs');
            assert.ok(opts.inactivityTimeoutMs > 0, 'Remotion render must enable inactivity watchdog');
            const outArg = args.find((a) => a.startsWith('--output='));
            const framesArg = args.find((a) => a.startsWith('--frames='));
            const concArg = args.find((a) => a.startsWith('--concurrency='));
            calls.push({ frames: framesArg, concurrency: concArg });
            const outPath = outArg.slice('--output='.length);
            if (framesArg === '--frames=0-899') {
              chunk0Attempt += 1;
              if (chunk0Attempt === 1) throw Object.assign(new Error('Chromium SIGKILL OOM'), { retryable: true });
              fs.writeFileSync(outPath, 'VALID_CHUNK:0');
              return { code: 0 };
            }
            if (simulateRebootOnChunk1) {
              throw Object.assign(new Error('VM kernel reboot mid-render'), { retryable: true });
            }
            fs.writeFileSync(outPath, 'VALID_CHUNK:1');
            return { code: 0 };
          },
        },
      }),
      /VM kernel reboot mid-render/
    );

    assert.equal(fs.existsSync(path.join(chunksDir, 'chunk_0000.part.mp4')), false, 'stale part file must be cleaned');
    assert.equal(fs.existsSync(path.join(chunksDir, 'chunk_0000.mp4')), true, 'completed chunk 0 must be preserved across crash/reboot');

    // Pass 2 (after VM reboot): chunk 0 MUST be reused without re-rendering, only chunk 1 renders!
    simulateRebootOnChunk1 = false;
    const pass2Calls = [];
    const summary = await documentary.renderDocumentaryWithCheckpoints({
      jobId: 'j_chunk_proof',
      projectDir,
      rawVideo,
      voicePath,
      totalFrames: 1800,
      compositionDigest: 'digest_v1',
      options: {
        chunkFrames: 900,
        maxRenderRetries: 2,
        retryDelayFn: () => 5,
        verifyChunkFn: fakeVerify,
        concatChunksFn: fakeConcat,
        runProcessFn: async (_bin, args, opts) => {
          assert.equal(opts.timeoutMs, null);
          const outArg = args.find((a) => a.startsWith('--output='));
          const framesArg = args.find((a) => a.startsWith('--frames='));
          pass2Calls.push(framesArg);
          fs.writeFileSync(outArg.slice('--output='.length), 'VALID_CHUNK:1');
          return { code: 0 };
        },
      },
    });

    assert.equal(summary.reusedChunks, 1);
    assert.deepEqual(pass2Calls, ['--frames=900-1799']);
    assert.equal(fs.readFileSync(rawVideo, 'utf8'), 'MERGED:chunk_0000.mp4,chunk_0001.mp4');
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test('jobRunner persists retry count and keeps active-job marker alive across transient render interruptions', async () => {
  const prevMax = process.env.MUSE_JOB_MAX_RETRIES;
  process.env.MUSE_JOB_MAX_RETRIES = '2';
  const jobId = 'r_persist_retry_1';
  const job = { jobId, title: 'Retry Proof', channel: { name: 'After Death' }, targetDurationMinutes: 1 };
  const dir = config.workDir(jobId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ digest: 'd1', job }));
  config.writeActiveJob({ jobId, payload: job, attempt: 1, digest: 'd1', startedAt: new Date().toISOString() });

  let failCalls = 0;
  const client = {
    async fail() { failCalls += 1; },
    async progress() { return { ok: true }; },
  };

  try {
    const first = await jobRunner.reportExecutionFailure(client, jobId, 1, Object.assign(new Error('Remotion chunk failed: SIGKILL'), { retryable: true }));
    assert.equal(first.deferred, true);
    assert.equal(first.retryable, true);
    assert.equal(first.retryCount, 1);
    assert.equal(failCalls, 0);
    assert.equal(config.readActiveJob()?.jobId, jobId);

    const second = await jobRunner.reportExecutionFailure(client, jobId, 1, new Error('Remotion stalled (INACTIVITY_TIMEOUT)'));
    assert.equal(second.deferred, true);
    assert.equal(second.retryCount, 2);
    assert.equal(failCalls, 0);

    // 3rd failure exceeds MUSE_JOB_MAX_RETRIES=2 -> settles failure cleanly
    const third = await jobRunner.reportExecutionFailure(client, jobId, 1, new Error('Remotion exited with code 1'));
    assert.equal(third.ok, false);
    assert.equal(failCalls, 1);
    assert.equal(config.readActiveJob(), null);
  } finally {
    if (prevMax === undefined) delete process.env.MUSE_JOB_MAX_RETRIES;
    else process.env.MUSE_JOB_MAX_RETRIES = prevMax;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('documentaryEditor generates zero-template procedural designs with anti-resemblance separation and motion graphics', () => {
  const histPath = path.join(workRoot, 'test-editor-history.json');
  try { fs.rmSync(histPath, { force: true }); } catch { /* ignore */ }

  // Same channel, 3 consecutive jobs -> procedural synthesis must prevent visual cloning across them
  const history = [];
  const designs = [];
  for (let i = 1; i <= 3; i += 1) {
    const dna = editor.synthesizeUniqueDesignSystem({
      templateId: 'standard',
      job: { jobId: `job_car_${i}`, title: `Classic Mustang Chapter ${i}`, channel: { id: 'ch_wheels', name: 'Classic Wheels' } },
      topicTag: 'MUSTANG',
      recentHistory: history,
    });
    assert.notEqual(dna.palette.accent.toLowerCase(), '#ff7a1a');
    assert.ok(editor.contrastRatio(dna.palette.accent, dna.palette.background) >= 4.5, 'Accent must satisfy WCAG 4.5 contrast');
    if (designs.length) {
      const prev = designs[designs.length - 1];
      assert.ok(editor.hueDistanceDeg(dna.hueDeg, prev.hueDeg) >= 38, `Hue must diverge >=38deg (${dna.hueDeg} vs ${prev.hueDeg})`);
      assert.notEqual(dna.fontId, prev.fontId, 'Consecutive same-channel videos must switch typography');
      assert.notEqual(dna.openerLayout, prev.openerLayout, 'Consecutive same-channel videos must vary opening graphic');
      assert.notEqual(dna.openerGrammar, prev.openerGrammar, 'Consecutive same-channel videos must vary opener grammar');
      assert.notEqual(dna.styleGrammar, prev.styleGrammar, 'Consecutive same-channel videos must vary style grammar');
    }
    designs.push(dna);
    history.push({
      jobId: dna.jobId,
      hueDeg: dna.hueDeg,
      fontId: dna.fontId,
      gradeId: dna.gradeId,
      openerLayout: dna.openerLayout,
      openerGrammar: dna.openerGrammar,
      styleGrammar: dna.styleGrammar,
    });
  }

  // Starter scaffolds under templates/ must contain zero hardcoded legacy #ff7a1a styling
  for (const dirName of ['remotion-project', 'remotion-crime', 'remotion-history']) {
    const compFile = path.join(__dirname, '..', 'one_minute_documentary', 'templates', dirName, 'src', 'Composition.tsx');
    assert.doesNotMatch(fs.readFileSync(compFile, 'utf8'), /#ff7a1a/i);
  }

  const dnaA = designs[0];
  const rawShots = documentary.normalizeShots([
    { beat: 'hook', kind: 'video', durationSec: 8, query: 'q1', title: 'THE ICON BORN 1968', sub: 'Born in Dearborn.', zoomIn: true, center: false },
    { beat: 'background', kind: 'image', durationSec: 8, query: 'q2', title: 'DETROIT FLOOR', sub: 'Assembly line steel.', zoomIn: false, center: false },
    { beat: 'background', kind: 'image', durationSec: 8, query: 'q3', title: '390 CUBIC INCHES', sub: '140 MPH on open road.', callout: '140 MPH', zoomIn: true, center: false },
    { beat: 'development', kind: 'video', durationSec: 8, query: 'q4', title: 'FRISCO STREETS', sub: 'Chasing through steep avenues.', zoomIn: true, center: false },
    { beat: 'development', kind: 'image', durationSec: 8, query: 'q5', title: '1964 VS 1968', compareLeft: '1964 COUPE', compareRight: '1968 FASTBACK', sub: 'Evolution in motion.', zoomIn: false, center: false },
    { beat: 'impact', kind: 'video', durationSec: 8, query: 'q6', title: 'TIMELINE SHIFT', timelineEvents: [{ date: '1964', label: 'Launch' }, { date: '1968', label: 'Fastback' }], sub: 'Market growth.', zoomIn: true, center: false },
    { beat: 'impact', kind: 'image', durationSec: 8, query: 'q7', title: '"A MILLION SOLD"', sub: 'Instant global icon.', zoomIn: true, center: false },
    { beat: 'closing', kind: 'video', durationSec: 8, query: 'q8', title: 'LEGEND LIVES', sub: 'Still roaring today.', zoomIn: false, center: true },
  ], 1920);

  const enriched = editor.planEditorialShots(rawShots, dnaA);
  const layouts = enriched.map((s) => s.layout);
  const motions = enriched.map((s) => s.motion);
  const mediaHoldCount = layouts.filter((l) => l === 'media_hold').length;
  const highlightCount = layouts.filter((l) => l !== 'media_hold').length;

  assert.ok(mediaHoldCount >= Math.floor(enriched.length * 0.5), `Majority of scenes must remain pure uncluttered media_hold (got ${mediaHoldCount}/${enriched.length})`);
  assert.ok(highlightCount >= 2 && highlightCount <= Math.ceil(enriched.length * 0.5), `Highlights must be selective (${highlightCount}/${enriched.length})`);
  assert.ok(new Set(motions).size >= 3, 'Must use varied camera motions across shots');
  for (let i = 1; i < enriched.length; i += 1) {
    assert.notEqual(enriched[i].motion, enriched[i - 1].motion, 'Consecutive shots must not repeat motion');
    if (enriched[i].layout !== 'chapter_slate') {
      assert.ok(
        !(enriched[i].layout !== 'media_hold' && enriched[i - 1].layout !== 'media_hold'),
        'Highlights must not crowd back-to-back middle scenes'
      );
    }
  }

  const tsx = documentary.generateCompositionTsx({
    topicTag: 'MUSTANG',
    headerText: 'THE 1968 FASTBACK',
    shots: enriched.map((s, i) => ({ ...s, title: i === 2 ? '"ONLY 14 SECONDS" & 6\'2"' : s.title, assetType: s.kind, assetPath: s.kind === 'video' ? `footage/s${i}.mp4` : `images/s${i}.jpg` })),
    captionsEnabled: true,
    visualDNA: dnaA,
    preserveExplicitLayouts: true,
  });
  assert.doesNotMatch(tsx, /#ff7a1a/i);
  assert.match(tsx, /export const Documentary: React\.FC/);
  assert.match(tsx, /TOPIC_TAG = "MUSTANG"/);
  assert.match(tsx, /title=\{"\\"ONLY 14 SECONDS\\" & 6'2\\""\}/);
  assert.match(tsx, /layout="media_hold"/);
  assert.match(tsx, /stat_counter|chronology_timeline|contrast_comparison|word_highlight_marker|impact_slab|outline_type/);

  const videoTag = tsx.match(/<OffthreadVideo[\s\S]*?\/>/)[0];
  assert.doesNotMatch(videoTag, /loop/);
});

test('documentaryEditor enforces multi-zone positioning, real SVG data_chart/map_route/process_diagram, and no bottom-strip slop', () => {
  const hybrid = require('../lib/hybridRender');
  const dna = editor.synthesizeUniqueDesignSystem({
    job: { jobId: 'job_zones_proof', title: 'Deep Ocean Expedition', channel: { id: 'ch_eng', name: 'Train Crew' } },
    topicTag: 'TITAN SUB',
  });
  const shots = documentary.normalizeShots([
    { beat: 'hook', kind: 'video', durationSec: 6, query: 'atlantic port ship', title: 'NORTH ATLANTIC', sub: 'Departing harbor.', zoomIn: true, center: false, layout: 'map_route', mapRoute: { origin: 'Southampton', destination: 'New York', label: 'ATLANTIC CROSSING' } },
    { beat: 'background', kind: 'video', durationSec: 6, query: 'calm deck broll', title: 'OPEN SEA', sub: 'Silent crossing.', animated: false, motion: 'static', layout: 'media_hold', zoomIn: false, center: false },
    { beat: 'background', kind: 'image', durationSec: 6, query: 'hull pressure depth diagram', title: 'PRESSURE DEPTHS', sub: 'Hull stress rose rapidly.', layout: 'data_chart', chartData: { variant: 'editorial_bar', title: 'HULL LOAD BY DEPTH', items: [{ label: '1,000m', value: '10 MPa' }, { label: '2,500m', value: '25 MPa' }, { label: '3,800m', value: '38 MPa' }] }, zoomIn: true, center: false },
    { beat: 'development', kind: 'image', durationSec: 6, query: 'submersible blueprint closeup', title: 'ANIMATED ARCHIVAL STILL', sub: 'Carbon composite layers.', animated: true, motion: 'ken_burns_push', layout: 'media_hold', zoomIn: true, center: false },
    { beat: 'development', kind: 'video', durationSec: 6, query: 'sonar readout', title: 'ACOUSTIC PING', layout: 'process_flow', steps: [{ title: 'SONAR PING', desc: 'Locate beacon at 3,800m' }, { title: 'ROV LIFT', desc: 'Recover frame' }, { title: 'DATA READOUT', desc: 'Reconstruct telemetry' }], zoomIn: true, center: false },
    { beat: 'impact', kind: 'image', durationSec: 6, query: 'ocean floor sonar', title: 'HULL FAILURE CLAIM', emphasisWords: 'HULL FAILURE', zone: 'upper_right', layout: 'word_highlight_marker', sub: 'Observed before ascent.', zoomIn: true, center: false },
  ], 1080);

  const planned = editor.planEditorialShots(shots, dna);
  // Idle video B-roll routes to FFmpeg; all graphics route to Remotion.
  // planned[3] (the Ken Burns still) stays Remotion here — not for its
  // camera move (slow-zoom stills go to ffmpeg now, Dec 1 routing fix,
  // pinned directly in hybrid-render.test.js) but because the planner
  // gave it an animated transition in this 6-shot context (genre
  // style Dec 28: engineering forbids ink_bleed, remaps to snap_zoom).
  assert.equal(hybrid.classifyShot({ ...planned[1], assetPath: 'footage/calm.mp4' }).mode, 'ffmpeg', 'idle static clip goes to ffmpeg');
  assert.equal(hybrid.classifyShot({ ...planned[3], assetPath: 'images/still.jpg' }).mode, 'remotion', 'animated transition stays on Remotion even on a slow-zoom still');
  assert.match(hybrid.classifyShot({ ...planned[3], assetPath: 'images/still.jpg' }).reason, /animated transition \(snap_zoom\)/);
  assert.equal(hybrid.classifyShot({ ...planned[0], assetPath: 'footage/ship.mp4' }).mode, 'remotion', 'map_route goes to Remotion');
  assert.equal(hybrid.classifyShot({ ...planned[2], assetPath: 'images/hull.jpg' }).mode, 'remotion', 'data_chart goes to Remotion');
  // Legacy process_flow upgrades to spatial process_diagram
  assert.equal(planned[4].layout, 'process_diagram');
  assert.equal(planned[5].zone, 'upper_right');

  // Empty/invalid chart_data must degrade safely rather than inventing fake chart values
  const degraded = editor.planEditorialShots([
    { ...shots[1], layout: 'data_chart', chartData: { items: [{ label: 'Only One', value: 'N/A' }] }, mapRoute: null },
  ], dna, { preserveExplicitLayouts: true });
  assert.notEqual(degraded[0].layout, 'data_chart');

  const tsx = documentary.generateCompositionTsx({
    topicTag: 'TITAN SUB',
    headerText: '3,800 METERS DOWN',
    shots: planned.map((s, i) => ({ ...s, assetType: s.kind, assetPath: s.kind === 'video' ? `footage/s${i}.mp4` : `images/s${i}.jpg` })),
    captionsEnabled: true,
    visualDNA: dna,
    preserveExplicitLayouts: true,
  });

  assert.match(tsx, /MAP_COUNTRIES:/);
  assert.match(tsx, /DataChartOverlay/);
  assert.match(tsx, /MapRouteOverlay/);
  assert.match(tsx, /PROCESS SEQUENCE/);
  assert.doesNotMatch(tsx, /layout === "process_flow"/, 'old bottom strip layout removed');
  assert.match(tsx, /zone="upper_right"/);
});

test('pruneCompletedChunks keeps only chunks whose owning section still matches (VE017 reboot fix)', () => {
  const sections = [
    { index: 0, start: 0, end: 839, shots: [{ assetPath: 'footage/a.mp4' }, { assetPath: 'images/b.jpg' }] },
    { index: 1, start: 840, end: 1679, shots: [{ assetPath: 'footage/c.mp4' }] },
    { index: 2, start: 1680, end: 2309, shots: [{ assetPath: 'images/d.jpg' }] },
  ];
  const completed = {
    'chunk_0000.mp4': { start: 0, end: 839, mode: 'ffmpeg', shots: ['footage/a.mp4', 'images/b.jpg'] },
    // Same range, but the shot was swapped: must drop, not reuse wrong footage.
    'chunk_0001.mp4': { start: 840, end: 1679, mode: 'ffmpeg', shots: ['footage/OTHER.mp4'] },
    // Range moved by a re-plan: must drop.
    'chunk_0002.mp4': { start: 1680, end: 2400, mode: 'remotion', shots: ['images/d.jpg'] },
    // No such section anymore: must drop.
    'chunk_0009.mp4': { start: 8100, end: 8999, mode: 'remotion', shots: ['footage/z.mp4'] },
    // Pre-fix entry with no recorded shots: cannot be verified, drop once.
    'chunk_0003.mp4': { start: 2310, end: 2519, mode: 'remotion' },
  };
  const { kept, dropped } = documentary.pruneCompletedChunks(completed, sections);
  assert.deepEqual(Object.keys(kept), ['chunk_0000.mp4']);
  assert.deepEqual(dropped.sort(), ['chunk_0001.mp4', 'chunk_0002.mp4', 'chunk_0003.mp4', 'chunk_0009.mp4']);

  // Pure-Remotion path: neither side records shots, so range alone decides.
  const pure = documentary.pruneCompletedChunks(
    { 'chunk_0000.mp4': { start: 0, end: 899, mode: 'remotion' } },
    [{ index: 0, start: 0, end: 899 }],
  );
  assert.deepEqual(Object.keys(pure.kept), ['chunk_0000.mp4']);
  assert.deepEqual(pure.dropped, []);
});

test('renderDocumentaryWithCheckpoints reuses chunks when only the composition digest changes (editor update + reboot)', async () => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-chunk-prune-'));
  try {
    const rawVideo = path.join(projectDir, 'video.mp4');
    const voicePath = path.join(projectDir, 'voiceover.mp3');
    fs.writeFileSync(voicePath, Buffer.alloc(4096));

    const fakeVerify = async (file) => {
      if (!fs.existsSync(file)) return { ok: false, reason: 'missing' };
      return fs.readFileSync(file, 'utf8').startsWith('VALID_CHUNK:')
        ? { ok: true, size: fs.statSync(file).size }
        : { ok: false, reason: 'bad' };
    };
    const fakeConcat = async ({ chunkPaths, outputPath }) => {
      assert.equal(chunkPaths.length, 2);
      fs.writeFileSync(outputPath, 'MERGED:' + chunkPaths.map((p) => path.basename(p)).join(','));
      return outputPath;
    };
    let renderCalls = 0;
    const fakeRun = async (_bin, args, opts) => {
      assert.equal(opts.timeoutMs, null, 'Remotion render must never set a wall-clock timeoutMs');
      assert.ok(opts.inactivityTimeoutMs > 0, 'Remotion render must enable inactivity watchdog');
      renderCalls += 1;
      const outArg = args.find((a) => a.startsWith('--output='));
      const framesArg = args.find((a) => a.startsWith('--frames='));
      fs.writeFileSync(outArg.slice('--output='.length), 'VALID_CHUNK:' + framesArg);
      return { code: 0 };
    };
    const base = {
      jobId: 'j_chunk_prune',
      projectDir,
      rawVideo,
      voicePath,
      totalFrames: 1800,
      options: {
        chunkFrames: 900,
        maxRenderRetries: 2,
        retryDelayFn: () => 5,
        verifyChunkFn: fakeVerify,
        concatChunksFn: fakeConcat,
        runProcessFn: fakeRun,
      },
    };

    // Pass 1: renders both chunks under the old editor code.
    const first = await documentary.renderDocumentaryWithCheckpoints({ ...base, compositionDigest: 'digest_v1' });
    assert.equal(first.mode, 'chunked');
    assert.equal(first.chunks, 2);
    assert.equal(first.reusedChunks, 0);
    assert.equal(renderCalls, 2);

    // Pass 2: same shots, same ranges — only the composition digest changed
    // (editor code updated, then a VM reboot). The old code wiped both chunks
    // here; the fix must reuse them and never call the renderer again.
    const second = await documentary.renderDocumentaryWithCheckpoints({ ...base, compositionDigest: 'digest_v2' });
    assert.equal(second.mode, 'chunked');
    assert.equal(second.chunks, 2);
    assert.equal(second.reusedChunks, 2);
    assert.equal(renderCalls, 2, 'no chunk re-rendered on a digest-only change');
    assert.equal(fs.readFileSync(rawVideo, 'utf8'), 'MERGED:chunk_0000.mp4,chunk_0001.mp4');
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});
