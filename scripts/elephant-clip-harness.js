'use strict';

// Elephant clip-supply harness (fresh, no checkpoint reuse):
// 15-shot elephant plan through the REAL media ladder
// (Commons -> stock -> pool -> researched YouTube -> generic ->
// still), real vision, then an ffmpeg render + contact sheet.
// Usage: node scripts/elephant-clip-harness.js [outDir]
// Prints attempted/landed/on-topic tiers, media time, queries.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const documentary = require('../adapters/documentary');

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = process.argv[2]
  || path.join(process.env.HOME || '/tmp', 'workspace', `elephant-harness-${stamp}`);
const projectDir = path.join(outDir, 'project');
const workDir = path.join(outDir, 'work');
fs.mkdirSync(projectDir, { recursive: true });
fs.mkdirSync(workDir, { recursive: true });

// Researched supply (browser.search, Dec 31): real elephant
// footage, durations unknown to the researcher (0 = unknown tier,
// yt-dlp match-filter still enforces <=900s at download).
const youtubeUrls = [
  { url: 'https://www.youtube.com/watch?v=GNsRN7OqWVw', title: 'Little Elephant Leads Herd Into Glorious Mud Bath elephant herd', channel: 'Latest Sightings', durationSec: 69 },
  { url: 'https://www.youtube.com/watch?v=Wxln6Aus8zk', title: 'Serengeti herds of elephants savanna Tanzania', channel: '', durationSec: 481 },
  { url: 'https://www.youtube.com/watch?v=54rjIrtU7S4', title: 'Elephants Arrive at the Waterhole elephant herd drink', channel: 'Porini Rhino Camp', durationSec: 227 },
  { url: 'https://www.youtube.com/watch?v=byVW2PY9L8c', title: 'Amboseli Elephants of the Rainy Season elephant families', channel: '', durationSec: 543 },
  { url: 'https://www.youtube.com/watch?v=YchA9JFQ1ig', title: 'Baby Elephant DEFENDS Family Mud Bath From Sneaky Impala elephant family', channel: 'Latest Sightings', durationSec: 82 },
  { url: 'https://www.youtube.com/watch?v=6UWsvsT_kkw', title: 'Elephants struggle to save clumsy calf elephant herd', channel: 'Earth Touch', durationSec: 325 },
  { url: 'https://www.youtube.com/watch?v=rDWB3UpuMWo', title: 'Life at the Waterhole Elephants Lions Hippos wildlife documentary', channel: 'AnimalWildFocus', durationSec: 1209 },
  { url: 'https://www.youtube.com/watch?v=2mY7CTeySF4', title: 'Giants of Africa Elephants Giraffes Hippos wildlife documentary', channel: 'AnimalWildFocus', durationSec: 1367 },
];

const scenes = [
  ['elephant herd savanna grassland walking', 'elephant herd', false],
  ['elephant calf mother savanna close', 'elephant calf', false],
  ['elephants waterhole drinking spraying', 'elephant waterhole', false],
  ['savanna grassland acacia sunset landscape', 'savanna grassland', true],
  ['elephant bull tusks savanna portrait', 'elephant bull', false],
  ['elephant herd dust dry season migration', 'elephant herd', false],
  ['elephants mud bath waterhole calves', 'elephant mud', false],
  ['african savanna wildlife giraffe zebra', 'savanna wildlife', true],
  ['elephant trunk grass feeding close', 'elephant trunk', false],
  ['elephant family matriarch leading herd', 'elephant family', false],
  ['dry savanna riverbed cracked earth', 'savanna river', true],
  ['elephants crossing river herd', 'elephant river', false],
  ['elephant ears flapping heat savanna', 'elephant ears', false],
  ['savanna sunset elephants silhouette', 'elephant sunset', true],
  ['elephant herd golden hour savanna closing', 'elephant herd', false],
];
const rawShots = scenes.map(([query, clipQuery, stockOk], i) => ({
  kind: 'image',
  beat: i === 0 ? 'hook' : i === scenes.length - 1 ? 'closing' : 'development',
  durationSec: 6,
  query, clipQuery, stockOk,
  title: `Shot ${i + 1}`,
  entity: 'elephant', sceneClass: 'wildlife',
  role: stockOk ? 'support' : 'anchor',
  commonsQuery: clipQuery,
  youtubeQuery: `${clipQuery} footage`,
  stillQuery: query,
}));
const shots = documentary.normalizeShots(rawShots, scenes.length * 6 * 24, {
  title: 'Elephant Herds of the Savanna',
});
// normalizeShots may drop smart fields; restore them.
shots.forEach((shot, i) => {
  Object.assign(shot, {
    entity: 'elephant', sceneClass: 'wildlife',
    role: rawShots[i].role, commonsQuery: rawShots[i].commonsQuery,
    youtubeQuery: rawShots[i].youtubeQuery, stillQuery: rawShots[i].stillQuery,
    clipQuery: rawShots[i].clipQuery,
  });
});
const attempted = shots.filter((s) => s.kind === 'video' && !s.soundbite);
console.log(`Harness out: ${outDir}`);
console.log(`Shots ${shots.length}, attempted(video) ${attempted.length} by zone ${
  JSON.stringify(attempted.reduce((a, s) => { a[s.clipZone] = (a[s.clipZone] || 0) + 1; return a; }, {}))}`);
for (const s of shots) console.log(` shot ${s.index + 1} ${s.clipZone} ${s.kind} "${s.query}" clipQuery="${s.clipQuery}"`);

(async () => {
  const started = Date.now();
  const result = await documentary.resolveDocumentaryMedia({
    shots, projectDir, workDir,
    job: { jobId: 'elephant-harness', title: 'Elephant Herds of the Savanna' },
    topicTag: 'wildlife',
    renderWidth: 1920, renderHeight: 1080,
    onProgress: () => {},
    mediaCheckpointPath: path.join(workDir, 'media-checkpoint.json'),
    inputDigest: `elephant-${stamp}`,
    genreId: 'wildlife_nature',
    overrides: {
      env: { ...process.env },
      mediaPlan: { youtube: {}, youtubeUrls, commons: {} },
    },
  });
  const mediaSec = Math.round((Date.now() - started) / 1000);
  const report = result.mediaReport;
  const landed = report.filter((r) => r.assetType === 'video');
  const tiers = {};
  const providers = {};
  for (const r of landed) {
    const tier = r.vision?.relevanceTier || r.matchTier || '?';
    tiers[tier] = (tiers[tier] || 0) + 1;
    providers[r.provider || '?'] = (providers[r.provider || '?'] || 0) + 1;
  }
  // Render: 4s per shot, clips as-is, stills looped, 1920x1080/24.
  const segments = [];
  result.resolvedShots.forEach((shot, i) => {
    const assetPath = path.join(projectDir, 'public', shot.assetPath);
    const seg = path.join(outDir, `seg-${String(i + 1).padStart(2, '0')}.mp4`);
    const input = shot.assetType === 'image'
      ? ['-loop', '1', '-t', '4', '-i', assetPath]
      : ['-t', '4', '-i', assetPath];
    execFileSync('ffmpeg', ['-v', 'error', '-y', ...input,
      '-vf', 'scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,fps=24,format=yuv420p',
      '-an', '-c:v', 'libx264', '-preset', 'veryfast', seg]);
    segments.push(seg);
  });
  const listPath = path.join(outDir, 'concat.txt');
  fs.writeFileSync(listPath, segments.map((s) => `file '${s}'`).join('\n'));
  const videoPath = path.join(outDir, 'elephant-harness.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'concat', '-safe', '0',
    '-i', listPath, '-c', 'copy', videoPath]);
  const sheetPath = path.join(outDir, 'contact-sheet.jpg');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', videoPath,
    '-vf', 'fps=1/4,scale=480:270,tile=5x3', '-frames:v', '1', sheetPath]);
  const summary = {
    outDir, videoPath, sheetPath, mediaSec,
    shots: shots.length, attempted: attempted.length,
    attemptedByZone: attempted.reduce((a, s) => { a[s.clipZone] = (a[s.clipZone] || 0) + 1; return a; }, {}),
    landed: landed.length, tiers, providers,
    telemetry: result.mediaTelemetry,
    report: report.map((r) => ({
      shot: r.shot, zone: r.clipZone, assetType: r.assetType,
      provider: r.provider, matchTier: r.matchTier,
      visionTier: r.vision?.relevanceTier || '', visionDecision: r.vision?.decision || '',
      title: r.title, source: r.source, attempts: r.clipAttempts,
    })),
  };
  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({
    mediaSec, attempted: summary.attempted, attemptedByZone: summary.attemptedByZone,
    landed: summary.landed, tiers, providers, videoPath, sheetPath,
  }, null, 2));
  for (const r of summary.report) {
    console.log(` #${r.shot} ${r.zone} ${r.assetType} ${r.provider || '-'} tier=${r.visionTier || r.matchTier || '-'} "${r.title || r.source}"`);
  }
})().catch((error) => {
  console.error('HARNESS FAILED', error);
  process.exit(1);
});
