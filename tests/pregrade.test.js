'use strict';

/**
 * Pre-grade tests (Dec 2, 2026, render-speed step 3): the grade is baked
 * into Remotion stills once at plan time and the Composition drops the
 * per-frame CSS filter for those shots only.
 *
 * Pins:
 *  (a) cache identity — same grade = same graded path, different grade =
 *      different path (invalidation), formatting drift does not fork it;
 *  (b) one grading — re-running grades from the ORIGINAL asset and reuses
 *      the cached file, never re-applies the grade on top of a graded file;
 *  (c) parity — a graded still matches a direct ffmpeg grade of the same
 *      source with the same chain (the chain already proven to match CSS);
 *  (d) fallback — video clips, missing assets, alpha PNGs, unparseable
 *      grades and unsupported formats keep the CSS filter (no throw, no
 *      gradedAssetPath);
 *  (e) composition — graded shots emit the graded path + `graded` prop
 *      and the Img drops its filter; ungraded shots and video clips keep
 *      `filter: MEDIA_GRADE`;
 *  (f) ffmpeg path untouched — a shot carrying gradedAssetPath still
 *      renders from its ORIGINAL asset with the grade in the filtergraph
 *      (no double-grading).
 */

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const pregrade = require('../lib/pregrade');
const hybrid = require('../lib/hybridRender');
const editor = require('../lib/documentaryEditor');

const { GRADE_PROFILES } = editor;
const GRADE = 'contrast(1.11) saturate(1.06) brightness(1.02)'; // crisp_natural

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pregrade-test-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

function makeImage(dest, { format = 'jpg', size = '320x180' } = {}) {
  // Colourful synthetic still: the grade must visibly move its pixels.
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=30:duration=0.1`,
    '-frames:v', '1', dest], { encoding: 'utf8' });
  assert.ok(fs.existsSync(dest), `fixture ${dest} must exist`);
  return dest;
}

function makeAlphaPng(dest) {
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'nullsrc=size=64x64,format=rgba,geq=r=\'255\':g=\'0\':b=\'0\':a=\'128\'',
    '-frames:v', '1', dest], { encoding: 'utf8' });
  assert.ok(fs.existsSync(dest), `alpha fixture ${dest} must exist`);
  assert.equal(hybrid.pngHasAlpha(dest), true, 'alpha fixture must really have alpha');
  return dest;
}

/** Mean PSNR (dB) between two same-size images via the ffmpeg psnr filter. */
function psnrBetween(a, b) {
  const out = spawnSync('ffmpeg', ['-v', 'info', '-i', a, '-i', b,
    '-filter_complex', 'psnr', '-f', 'null', '-'], { encoding: 'utf8' });
  const text = `${out.stderr || ''}${out.stdout || ''}`;
  const m = text.match(/average:\s*([0-9.]+|inf)/);
  assert.ok(m, `psnr output must contain an average (got: ${text.slice(-300)})`);
  return m[1] === 'inf' ? Infinity : Number(m[1]);
}

function probeDims(file) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim();
  const [w, h] = out.split(',').map(Number);
  return { w, h };
}

test('pre-grade (a): cache identity — key is stable, grade-scoped, format-insensitive', () => {
  const k1 = pregrade.gradeCacheKey(GRADE);
  assert.match(k1, /^[0-9a-f]{12}$/, 'key is 12 hex chars');
  assert.equal(pregrade.gradeCacheKey(`  ${GRADE}  `), k1, 'surrounding whitespace must not fork the cache');
  assert.equal(pregrade.gradeCacheKey('contrast(1.11)  saturate(1.06)   brightness(1.02)'), k1, 'inner whitespace must not fork the cache');
  assert.notEqual(pregrade.gradeCacheKey('contrast(1.20) saturate(0.68) sepia(0.03) brightness(1.01)'), k1, 'a different grade must be a different key');
  assert.equal(pregrade.gradeCacheKey(''), '', 'empty grade has no key');
  assert.equal(pregrade.gradeCacheKey('grayscale(1)'), '', 'unparseable grade has no key');

  const rel = pregrade.gradedAssetRelPath('images/shot-17-pass1.jpg', GRADE);
  assert.equal(rel, `.graded/${k1}/images/shot-17-pass1.jpg`);
  assert.equal(pregrade.gradedAssetRelPath('images/shot-6-pass1.png', GRADE), `.graded/${k1}/images/shot-6-pass1.jpg`, 'png stills grade to jpg (alpha PNGs are excluded separately)');
  assert.equal(pregrade.gradedAssetRelPath('images/shot-7-pass1.webp', GRADE), `.graded/${k1}/images/shot-7-pass1.jpg`);
  assert.equal(pregrade.gradedAssetRelPath('../escape.jpg', GRADE), null, 'path traversal must not escape public/');
  assert.equal(pregrade.gradedAssetRelPath('/abs/shot.jpg', GRADE), `.graded/${k1}/abs/shot.jpg`, 'leading slash is stripped, not treated as absolute');
  assert.equal(pregrade.gradedAssetRelPath('images/shot.gif', GRADE), null, 'gif is not pre-gradable');
  assert.equal(pregrade.gradedAssetRelPath('images/shot-1.jpg', ''), null, 'no grade means no graded path');
});

test('pre-grade (a): all 6 GRADE_PROFILES are pre-gradable', () => {
  assert.equal(GRADE_PROFILES.length, 6, 'the six documented profiles');
  for (const p of GRADE_PROFILES) {
    assert.ok(pregrade.isPregradableGrade(p.filter), `${p.id} (${p.filter}) must translate to ffmpeg`);
    assert.notEqual(pregrade.gradeCacheKey(p.filter), '', `${p.id} must have a cache key`);
  }
  const keys = new Set(GRADE_PROFILES.map((p) => pregrade.gradeCacheKey(p.filter)));
  assert.equal(keys.size, 6, 'each profile must grade to its own cache dir');
});

test('pre-grade (b+c): one grading — graded still matches a direct ffmpeg grade, re-run is cached, never re-graded', async (t) => {
  const dir = tmpDir(t);
  const projectDir = path.join(dir, 'proj');
  fs.mkdirSync(path.join(projectDir, 'public', 'images'), { recursive: true });
  const srcJpg = makeImage(path.join(projectDir, 'public', 'images', 'shot-1.jpg'));
  const srcPng = makeImage(path.join(projectDir, 'public', 'images', 'shot-2.png'), { format: 'png' });

  // Direct ffmpeg reference: same chain, same source, straight to a file.
  const refJpg = path.join(dir, 'ref.jpg');
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', srcJpg, '-vf', hybrid.cssGradeToFfmpeg(GRADE),
    '-frames:v', '1', '-q:v', '2', refJpg], { encoding: 'utf8' });
  assert.ok(fs.existsSync(refJpg), 'reference grade must exist');

  const shots = [
    { from: 0, dur: 210, assetPath: 'images/shot-1.jpg', kind: 'image', assetType: 'image', layout: 'media_hold', motion: 'static', transition: 'cut' },
    { from: 210, dur: 210, assetPath: 'images/shot-2.png', kind: 'image', assetType: 'image', layout: 'media_hold', motion: 'static', transition: 'cut' },
  ];
  const first = await pregrade.pregradeShotAssets(shots, { projectDir, grade: GRADE, ffmpegBin: 'ffmpeg' });
  assert.equal(first.graded, 2, 'both stills graded');
  assert.equal(first.cached, 0, 'first run grades, nothing cached');
  assert.equal(first.skipped, 0);
  for (const shot of shots) {
    assert.ok(shot.gradedAssetPath, 'graded shot carries gradedAssetPath');
    assert.ok(shot.gradedAssetPath.startsWith('.graded/'), 'graded path is under .graded/');
    assert.ok(fs.existsSync(path.join(projectDir, 'public', shot.gradedAssetPath)), 'graded file exists');
  }
  // (c) parity: the graded jpg matches the direct ffmpeg grade of the
  // same source (same command, same chain) and keeps its dimensions.
  const gradedJpg = path.join(projectDir, 'public', shots[0].gradedAssetPath);
  assert.deepEqual(probeDims(gradedJpg), probeDims(srcJpg), 'graded still keeps source dimensions');
  const parity = psnrBetween(gradedJpg, refJpg);
  assert.ok(parity > 50 || parity === Infinity, `graded still must match direct ffmpeg grade (PSNR ${parity} dB)`);
  assert.notDeepEqual(fs.readFileSync(gradedJpg), fs.readFileSync(srcJpg), 'graded pixels must differ from the ungraded source');

  // (b) re-run: cached, bytes and mtime untouched — the grade is NOT
  // re-applied on top of the graded file.
  const beforeBytes = fs.readFileSync(gradedJpg);
  const beforeMtime = fs.statSync(gradedJpg).mtimeMs;
  const second = await pregrade.pregradeShotAssets(shots, { projectDir, grade: GRADE, ffmpegBin: 'ffmpeg' });
  assert.equal(second.graded, 2, 'second run still reports both shots graded');
  assert.equal(second.cached, 2, 'second run must be fully cached');
  assert.deepEqual(fs.readFileSync(gradedJpg), beforeBytes, 'cached re-run must not rewrite the graded file');
  assert.equal(fs.statSync(gradedJpg).mtimeMs, beforeMtime, 'cached re-run must not touch the graded file');
  // And grading the graded file again WOULD move its pixels — proof the
  // cache-skip is what prevents double-grading, not grade idempotence.
  const doublePath = path.join(dir, 'double.jpg');
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', gradedJpg, '-vf', hybrid.cssGradeToFfmpeg(GRADE),
    '-frames:v', '1', '-q:v', '2', doublePath], { encoding: 'utf8' });
  assert.ok(psnrBetween(gradedJpg, doublePath) < 50, 'a second grade pass moves pixels — double-grading is real and must be avoided');
});

test('pre-grade (a): grade change invalidates — new path, new file, old file untouched', async (t) => {
  const dir = tmpDir(t);
  const projectDir = path.join(dir, 'proj');
  const src = path.join(projectDir, 'public', 'images', 'shot-1.jpg');
  fs.mkdirSync(path.dirname(src), { recursive: true });
  makeImage(src);
  const shot = { from: 0, dur: 210, assetPath: 'images/shot-1.jpg', kind: 'image', assetType: 'image' };
  const gradeA = GRADE;
  const gradeB = 'contrast(1.20) saturate(0.68) sepia(0.03) brightness(1.01)'; // silver_noir
  await pregrade.pregradeShotAssets([shot], { projectDir, grade: gradeA, ffmpegBin: 'ffmpeg' });
  const pathA = shot.gradedAssetPath;
  const bytesA = fs.readFileSync(path.join(projectDir, 'public', pathA));
  await pregrade.pregradeShotAssets([shot], { projectDir, grade: gradeB, ffmpegBin: 'ffmpeg' });
  const pathB = shot.gradedAssetPath;
  assert.notEqual(pathB, pathA, 'a new grade must be a new graded path');
  assert.ok(fs.existsSync(path.join(projectDir, 'public', pathB)), 'new grade file exists');
  assert.deepEqual(fs.readFileSync(path.join(projectDir, 'public', pathA)), bytesA, 'old graded file is untouched by the new grade');
  assert.notDeepEqual(
    fs.readFileSync(path.join(projectDir, 'public', pathB)), bytesA,
    'the new grade must produce different pixels, not a copy of the old cache',
  );
});

test('pre-grade (d): fallback — video, missing, alpha png, bad grade, bad format keep the CSS filter', async (t) => {
  const dir = tmpDir(t);
  const projectDir = path.join(dir, 'proj');
  const imgDir = path.join(projectDir, 'public', 'images');
  fs.mkdirSync(imgDir, { recursive: true });
  makeImage(path.join(imgDir, 'ok.jpg'));
  makeAlphaPng(path.join(imgDir, 'alpha.png'));
  // A real (tiny) video clip: must be skipped as video, not graded.
  fs.mkdirSync(path.join(projectDir, 'public', 'footage'), { recursive: true });
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=64x36:rate=30:duration=0.2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(projectDir, 'public', 'footage', 'clip.mp4')], { encoding: 'utf8' });

  const shots = [
    { from: 0, dur: 30, assetPath: 'images/ok.jpg', kind: 'image', assetType: 'image' },
    { from: 30, dur: 30, assetPath: 'footage/clip.mp4', kind: 'video', assetType: 'video' },
    { from: 60, dur: 30, assetPath: 'images/missing.jpg', kind: 'image', assetType: 'image' },
    { from: 90, dur: 30, assetPath: 'images/alpha.png', kind: 'image', assetType: 'image' },
    { from: 120, dur: 30, assetPath: 'images/anim.gif', kind: 'image', assetType: 'image' },
    { from: 150, dur: 30, assetPath: '', kind: 'image', assetType: 'image' },
  ];
  const res = await pregrade.pregradeShotAssets(shots, { projectDir, grade: GRADE, ffmpegBin: 'ffmpeg' });
  assert.equal(res.graded, 1, 'only the plain still grades');
  assert.equal(res.skipped, 5);
  assert.ok(shots[0].gradedAssetPath, 'plain still graded');
  for (const s of shots.slice(1)) assert.equal(s.gradedAssetPath, undefined, `${s.assetPath || '(no asset)'} must keep no gradedAssetPath (CSS filter fallback)`);
  const reasons = Object.fromEntries(res.results.map((r) => [String(r.assetPath), r.reason]));
  assert.equal(reasons['footage/clip.mp4'], 'video asset');
  assert.equal(reasons['images/missing.jpg'], 'missing asset');
  assert.equal(reasons['images/alpha.png'], 'alpha png');
  assert.match(reasons['images/anim.gif'], /unsupported still format/);
  assert.equal(reasons['null'], 'no asset', 'the no-asset shot reports no asset (assetPath null in results)');

  // Unparseable grade: everything skipped, nothing throws, nothing graded.
  const bad = await pregrade.pregradeShotAssets(shots, { projectDir, grade: 'grayscale(1)', ffmpegBin: 'ffmpeg' });
  assert.equal(bad.graded, 0);
  assert.equal(bad.skipped, shots.length);
  assert.equal(bad.gradeKey, '');
});

test('pre-grade (e): composition — graded still drops its filter, everything else keeps it', () => {
  const dna = editor.synthesizeUniqueDesignSystem({
    job: { jobId: 't_pregrade_tsx', title: 'Pre-grade composition check', channel: { name: 'VI Explainers' } },
    topicTag: 'DOCUMENTARY',
    recentHistory: [],
  });
  const gradedPath = pregrade.gradedAssetRelPath('images/shot-1.jpg', dna.grade);
  const tsx = editor.generateEditorialCompositionTsx({
    topicTag: 'DOCUMENTARY',
    headerText: 'Pre-grade composition check',
    job: { jobId: 't_pregrade_tsx', title: 'Pre-grade composition check', channel: { name: 'VI Explainers' } },
    visualDNA: dna,
    preserveExplicitLayouts: true,
    shots: [
      { from: 0, dur: 210, assetPath: 'images/shot-1.jpg', gradedAssetPath: gradedPath, kind: 'image', assetType: 'image', title: 'Graded still', sub: 'Baked grade', layout: 'media_hold', motion: 'static', transition: 'cut' },
      { from: 210, dur: 210, assetPath: 'images/shot-2.jpg', kind: 'image', assetType: 'image', title: 'Plain still', sub: 'CSS filter', layout: 'media_hold', motion: 'static', transition: 'cut' },
      { from: 420, dur: 210, assetPath: 'footage/clip.mp4', kind: 'video', assetType: 'video', title: 'Clip', sub: 'CSS filter', layout: 'media_hold', motion: 'static', transition: 'cut' },
    ],
  });
  // The graded shot line points at the graded copy and carries `graded`.
  const gradedLine = tsx.split('\n').find((l) => l.includes('<Shot') && l.includes('from={0}'));
  assert.ok(gradedLine, 'graded shot line exists');
  assert.ok(gradedLine.includes(`image="${gradedPath}"`), `graded line must use the graded asset (got: ${gradedLine})`);
  assert.ok(/(?<![\w-])graded(?![\w-])/.test(gradedLine), `graded line must carry the graded prop (got: ${gradedLine})`);
  assert.ok(!gradedLine.includes('images/shot-1.jpg"') || gradedLine.includes('.graded/'), 'graded line must not point at the ungraded asset');
  // The ungraded still and the clip keep the original asset and no flag.
  const plainLine = tsx.split('\n').find((l) => l.includes('<Shot') && l.includes('from={210}'));
  assert.ok(plainLine.includes('image="images/shot-2.jpg"'), 'ungraded still keeps its original asset');
  assert.ok(!/(?<![\w-])graded(?![\w-])/.test(plainLine), 'ungraded still must not carry the graded prop');
  const clipLine = tsx.split('\n').find((l) => l.includes('<Shot') && l.includes('from={420}'));
  assert.ok(clipLine.includes('video="footage/clip.mp4"'), 'clip keeps its original asset');
  assert.ok(!/(?<![\w-])graded(?![\w-])/.test(clipLine), 'clip must not carry the graded prop');
  // The Shot component: Img drops the filter only when graded; the video
  // branch always keeps MEDIA_GRADE.
  assert.ok(tsx.includes('filter: graded ? "none" : MEDIA_GRADE'), 'Img must drop the filter when graded');
  assert.ok(tsx.includes('filter: MEDIA_GRADE'), 'the filter must still exist for ungraded/video shots');
  // MEDIA_GRADE itself is unchanged: the grade profiles keep their look.
  assert.ok(tsx.includes(`const MEDIA_GRADE = ${JSON.stringify(dna.grade)}`), 'MEDIA_GRADE must still be the video grade');
});

test('pre-grade (e): composition with no graded shots is unchanged in shape — no graded prop anywhere', () => {
  const tsx = editor.generateEditorialCompositionTsx({
    topicTag: 'DOCUMENTARY',
    headerText: 'No pre-grade here',
    job: { jobId: 't_pregrade_none', title: 'No pre-grade here', channel: { name: 'VI Explainers' } },
    preserveExplicitLayouts: true,
    shots: [
      { from: 0, dur: 210, assetPath: 'images/shot-1.jpg', kind: 'image', assetType: 'image', title: 'Still', sub: 'Filter', layout: 'media_hold', motion: 'static', transition: 'cut' },
    ],
  });
  // No graded path anywhere, and no <Shot> line carries the graded prop.
  // (The Shot component definition itself still contains the `graded`
  // mechanism — `graded?: boolean` and `filter: graded ? "none" : ...` —
  // that is the fallback path, not a graded shot.)
  assert.ok(!/\.graded\/[0-9a-f]{12}\//.test(tsx), 'no graded asset path may appear when nothing was pre-graded');
  const shotLines = tsx.split('\n').filter((l) => l.includes('<Shot'));
  assert.equal(shotLines.length, 1);
  assert.ok(!/(?<![\w-])graded(?![\w-])/.test(shotLines[0]), 'the ungraded shot line must not carry the graded prop');
  assert.ok(shotLines[0].includes('image="images/shot-1.jpg"'), 'the shot keeps its original asset');
});

test('pre-grade (f): ffmpeg path untouched — a graded shot still renders from its ORIGINAL asset with the grade', () => {
  const gradedPath = pregrade.gradedAssetRelPath('images/shot-1.jpg', GRADE);
  const section = {
    index: 0, start: 0, frameCount: 210,
    shots: [{
      index: 0, from: 0, dur: 210, assetPath: 'images/shot-1.jpg', gradedAssetPath: gradedPath,
      kind: 'image', assetType: 'image', layout: 'media_hold', motion: 'static', transition: 'cut',
    }],
  };
  const { args, prescaleJobs } = hybrid.buildSectionCommand(section, {
    projectDir: '/fake/proj', chunksDir: '/fake/chunks', assetsDir: '/fake/assets',
    assPath: null, grade: GRADE,
  });
  const joined = args.join(' ');
  assert.ok(!joined.includes('.graded'), 'ffmpeg must never see a graded path (it grades the original itself)');
  assert.equal(prescaleJobs.length, 1, 'the still goes through the prescale step');
  assert.ok(prescaleJobs[0].src.replaceAll('\\', '/').endsWith('images/shot-1.jpg'), `prescale input is the original asset (got ${prescaleJobs[0].src})`);
  assert.ok(prescaleJobs[0].src.replaceAll('\\', '/').includes('/fake/proj/public/'), 'prescale input resolves under the project public dir');
  assert.ok(joined.includes('lutrgb'), 'ffmpeg filtergraph still carries the grade (no dropped grade, no double grade)');
});
