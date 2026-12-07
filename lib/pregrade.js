/**
 * Pre-grade still assets once at plan time (Dec 2, 2026, render-speed
 * step 3).
 *
 * The Remotion Composition grades every shot with a per-frame CSS filter
 * (`filter: MEDIA_GRADE` on the <Img>/<OffthreadVideo>), which costs
 * ~40% of Remotion's per-frame time on stills — paid again for every
 * frame of every shot that shares one image. The grade is a fixed
 * per-video look (one of GRADE_PROFILES), so it can be baked into the
 * still file once with ffmpeg (cssGradeToFfmpeg — the same translation
 * the ffmpeg path already uses, proven to match the CSS grade) and the
 * Composition then renders the graded file with no filter.
 *
 * Scope: Remotion-rendered STILL images only.
 * - Video clips keep the per-frame CSS filter: re-encoding a clip to
 *   bake the grade would cost more than the filter saves.
 * - The ffmpeg path is untouched: it reads shot.assetPath (the
 *   ORIGINAL asset) and grades in its own filtergraph, so a pre-graded
 *   shot is never double-graded there. The Composition is the only
 *   consumer of shot.gradedAssetPath.
 * - Fallback is fail-open to the old path: any shot that was not
 *   pre-graded (unparseable grade, missing file, alpha PNG, video,
 *   ffmpeg error) simply has no gradedAssetPath, and the Composition
 *   keeps its CSS filter for it. A grade is never dropped silently.
 *
 * Cache: graded files live under public/.graded/<gradeKey>/, mirroring
 * the source's relative path with a .jpg extension. The gradeKey is a
 * hash of the grade string (plus PREgrade_VERSION, bumped when the
 * grading maths change), so a grade change writes a different path and
 * old graded files are never reused for a new grade. A re-run grades
 * from the ORIGINAL asset every time and skips the ffmpeg call when
 * the graded file is already newer than its source — so a section
 * re-render never re-applies the grade on top of a graded file.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { cssGradeToFfmpeg, isStillAsset, pngHasAlpha } = require('./hybridRender');

// Bump when the grading maths (cssGradeToFfmpeg) change: the gradeKey
// then changes and every graded file is regenerated instead of silently
// reused with the old maths.
const PREgrade_VERSION = 1;
const GRADED_DIR = '.graded';

// Only opaque photo formats are pre-graded. Anything else (gif/bmp/avif
// stills, or a PNG with an alpha channel) keeps the CSS filter —
// flattening it to JPEG would lose transparency.
const PREGRADABLE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

/** Canonical grade string: whitespace-collapsed, so formatting drift does not fork the cache. */
function normalizeGrade(grade) {
  return String(grade || '').trim().replace(/\s+/g, ' ');
}

/** True when the grade can be baked with ffmpeg at all. */
function isPregradableGrade(grade) {
  return Boolean(cssGradeToFfmpeg(normalizeGrade(grade)));
}

/**
 * Short hash identifying (grade maths version, grade string). Empty for
 * an empty/unparseable grade.
 */
function gradeCacheKey(grade) {
  const g = normalizeGrade(grade);
  if (!g || !cssGradeToFfmpeg(g)) return '';
  return crypto.createHash('sha1').update(`pregrade-v${PREgrade_VERSION}:${g}`).digest('hex').slice(0, 12);
}

/**
 * Public-relative path of the graded copy of an asset, or null when the
 * asset/grade cannot be pre-graded. The gradeKey in the path is the
 * cache invalidation: a different grade is a different path.
 */
function gradedAssetRelPath(assetPath, grade) {
  const key = gradeCacheKey(grade);
  if (!key) return null;
  const rel = String(assetPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!rel || rel.split('/').includes('..')) return null;
  const ext = path.posix.extname(rel).toLowerCase();
  if (!PREGRADABLE_EXTENSIONS.has(ext)) return null;
  const withoutExt = rel.slice(0, rel.length - ext.length);
  return `${GRADED_DIR}/${key}/${withoutExt}.jpg`;
}

/**
 * Grade one still file with ffmpeg. Returns { cached: true } when the
 * graded file already exists and is newer than its source (no ffmpeg
 * call, no re-grade), else grades from src and returns { cached: false }.
 * Throws on an ffmpeg failure — the caller (pregradeShotAssets) catches
 * per-shot and falls back to the CSS filter.
 */
function pregradeStill(ffmpegBin, src, dest, grade) {
  return new Promise((resolve, reject) => {
    const chain = cssGradeToFfmpeg(normalizeGrade(grade));
    if (!chain) return reject(new Error(`grade is not pregradable: ${normalizeGrade(grade) || '(empty)'}`));
    let srcStat = null;
    try { srcStat = fs.statSync(src); } catch { return reject(new Error(`pre-grade source missing: ${src}`)); }
    try {
      const destStat = fs.statSync(dest);
      if (destStat.mtimeMs >= srcStat.mtimeMs && destStat.size > 0) return resolve({ cached: true });
    } catch { /* no graded file yet — grade it */ }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    // Same grade chain and JPEG quality as the prescale step
    // (hybridRender.prescaleStill, -q:v 2): the graded still must look
    // identical to the CSS-filtered original, not merely close.
    const child = spawn(ffmpegBin, ['-v', 'error', '-y', '-threads', '1', '-i', src,
      '-vf', chain, '-frames:v', '1', '-q:v', '2', dest], { windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0 && fs.existsSync(dest)) resolve({ cached: false });
      else reject(new Error(`pre-grade failed for ${path.basename(src)}: ${stderr.slice(-300)}`));
    });
  });
}

/**
 * Pre-grade every pre-gradable still shot in `shots` (mutates each graded
 * shot in place: sets shot.gradedAssetPath to the public-relative graded
 * path). Never throws for a per-shot problem: that shot is skipped and
 * keeps the per-frame CSS filter. Only throws when the grade itself is
 * unusable for every shot (empty/unparseable) — the caller treats that
 * as "pre-grading off for this job".
 *
 * Returns { grade, gradeKey, graded, cached, skipped, results } where
 * each result is { assetPath, gradedAssetPath, cached, reason }.
 */
async function pregradeShotAssets(shots, { projectDir, grade, ffmpegBin = 'ffmpeg' } = {}) {
  const g = normalizeGrade(grade);
  const gradeKey = gradeCacheKey(g);
  const list = Array.isArray(shots) ? shots : [];
  if (!gradeKey) {
    return {
      grade: g, gradeKey: '', graded: 0, cached: 0, skipped: list.length,
      results: list.map((s) => ({ assetPath: s?.assetPath || null, gradedAssetPath: null, cached: false, reason: 'grade not pregradable' })),
    };
  }
  const results = [];
  let graded = 0;
  let cached = 0;
  for (const shot of list) {
    const assetPath = shot?.assetPath || null;
    const base = { assetPath, gradedAssetPath: null, cached: false, reason: '' };
    if (!assetPath) { results.push({ ...base, reason: 'no asset' }); continue; }
    // Video clips and non-photo stills keep the CSS filter.
    if (!isStillAsset(shot, assetPath)) { results.push({ ...base, reason: 'video asset' }); continue; }
    const ext = path.extname(String(assetPath)).toLowerCase();
    if (!PREGRADABLE_EXTENSIONS.has(ext)) { results.push({ ...base, reason: `unsupported still format ${ext || '(none)'}` }); continue; }
    const rel = gradedAssetRelPath(assetPath, g);
    if (!rel) { results.push({ ...base, reason: 'ungradable asset path' }); continue; }
    const src = path.join(projectDir, 'public', String(assetPath).replace(/\\/g, '/'));
    const dest = path.join(projectDir, 'public', rel.split('/').join(path.sep));
    if (!fs.existsSync(src)) { results.push({ ...base, reason: 'missing asset' }); continue; }
    if (ext === '.png' && pngHasAlpha(src)) { results.push({ ...base, reason: 'alpha png' }); continue; }
    try {
      const res = await pregradeStill(ffmpegBin, src, dest, g);
      shot.gradedAssetPath = rel;
      graded += 1;
      if (res.cached) cached += 1;
      results.push({ ...base, gradedAssetPath: rel, cached: res.cached, reason: res.cached ? 'cached' : 'graded' });
    } catch (error) {
      // Fail-open per shot: no gradedAssetPath, the Composition keeps
      // the CSS filter for this shot. The job must never die here.
      results.push({ ...base, reason: String(error.message || error).slice(0, 200) });
    }
  }
  return { grade: g, gradeKey, graded, cached, skipped: results.length - graded, results };
}

module.exports = {
  PREgrade_VERSION,
  GRADED_DIR,
  normalizeGrade,
  isPregradableGrade,
  gradeCacheKey,
  gradedAssetRelPath,
  pregradeStill,
  pregradeShotAssets,
};
