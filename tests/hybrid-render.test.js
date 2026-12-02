'use strict';

/**
 * Hybrid ffmpeg renderer tests.
 *
 * The hybrid path renders plain documentary shots with ffmpeg (zoompan
 * camera moves, fades, gradient scrims, ASS captions) and keeps only
 * per-frame animated motion graphics on Remotion. These tests pin the
 * classifier, the camera/fade maths, the ASS output and the section
 * filtergraph — the pieces a wrong value in would silently ship as a
 * visibly wrong video.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const hybrid = require('../lib/hybridRender');

const PLAIN = (over = {}) => ({
  layout: 'media_hold',
  kind: 'video',
  assetPath: 'footage/shot-1.mp4',
  motion: 'static',
  transition: 'cut',
  from: 0,
  dur: 210,
  title: 'THE VAULT',
  sub: 'The vault door is still swinging',
  emphasis: 'VAULT',
  beat: 'hook',
  corner: 'top_left',
  ...over,
});

test('classifier: idle clips/stills and slow-zoom stills go to ffmpeg; animated clips, animated transitions and motion graphics go to Remotion', () => {
  // Idle clips & un-animated static still images -> ffmpeg
  assert.equal(hybrid.classifyShot(PLAIN({ kind: 'video', motion: 'static', transition: 'cut' })).mode, 'ffmpeg');
  assert.equal(hybrid.classifyShot(PLAIN({ kind: 'video', motion: 'static', transition: 'cross_dissolve' })).mode, 'ffmpeg');
  assert.equal(hybrid.classifyShot(PLAIN({ kind: 'image', assetPath: 'images/shot-1.webp', motion: 'static', transition: 'cut' })).mode, 'ffmpeg');

  // Dec 1 ffmpeg-routing fix: a STILL with a slow camera move goes
  // through ffmpeg zoompan — cameraZoompanExpr mirrors the
  // Composition's cameraTransform with the same easing and amplitudes,
  // and a media_hold still shows no caption in either path. Every
  // slow motion, on a still, with a plain transition -> ffmpeg.
  for (const motion of hybrid.SLOW_CAMERA_MOTIONS) {
    const got = hybrid.classifyShot(PLAIN({ kind: 'image', assetPath: 'images/shot-1.webp', motion, transition: 'cross_dissolve' }));
    assert.equal(got.mode, 'ffmpeg', motion);
    assert.match(got.reason, /slow-zoom still/, motion);
  }
  // The derived shot.animated flag does NOT route: it is set from the
  // motion itself, so it would send every slow-zoom still back to
  // Remotion — and the Composition never reads the flag, it renders
  // layout + motion + transition + asset, which is what this
  // classifier checks. A planner-marked animated still with a slow
  // zoom still goes to ffmpeg; a static shot marked animated has no
  // animation to lose, so it goes to ffmpeg too.
  assert.equal(hybrid.classifyShot(PLAIN({ kind: 'image', assetPath: 'images/shot-1.webp', motion: 'ken_burns_push', animated: true })).mode, 'ffmpeg');
  assert.equal(hybrid.classifyShot(PLAIN({ kind: 'image', assetPath: 'images/shot-1.webp', motion: 'static', animated: true })).mode, 'ffmpeg');

  // The same camera move on a VIDEO clip stays on Remotion — zoompan
  // on a playing clip is a heavier path and needs its own proof.
  for (const motion of ['ken_burns_push', 'pan_left', 'cinematic_parallax']) {
    assert.equal(hybrid.classifyShot(PLAIN({ kind: 'video', motion })).mode, 'remotion', motion);
  }
  // Slow zoom + animated transition, or slow zoom on a graphic layout,
  // stays on Remotion — the transition/layout is the animated part.
  assert.equal(hybrid.classifyShot(PLAIN({ kind: 'image', assetPath: 'images/shot-1.webp', motion: 'ken_burns_push', transition: 'snap_zoom' })).mode, 'remotion');
  assert.equal(hybrid.classifyShot(PLAIN({ kind: 'image', assetPath: 'images/shot-1.webp', motion: 'ken_burns_push', layout: 'word_highlight_marker' })).mode, 'remotion');
  assert.equal(hybrid.classifyShot(PLAIN({ kind: 'video', motion: 'static', transition: 'slide_left' })).mode, 'remotion');
  assert.equal(hybrid.classifyShot(PLAIN({ kind: 'video', motion: 'static', transition: 'snap_zoom' })).mode, 'remotion');

  // Every motion-graphic / chart / map / caption layout -> Remotion
  for (const layout of [
    'data_chart', 'map_route', 'process_diagram', 'process_flow', 'kinetic_title',
    'stat_counter', 'chronology_timeline', 'chapter_slate', 'corner_ident', 'outline_type',
    'contrast_comparison', 'framed_archival', 'word_highlight_marker', 'impact_slab', 'evidence_bracket',
  ]) {
    const got = hybrid.classifyShot(PLAIN({ layout }));
    assert.equal(got.mode, 'remotion', layout);
    assert.match(got.reason, /motion graphic layout/);
  }
});

test('classifier: unknown or incomplete shots fail safe to Remotion', () => {
  assert.equal(hybrid.classifyShot(PLAIN({ layout: 'nope' })).mode, 'remotion');
  assert.equal(hybrid.classifyShot(PLAIN({ kind: 'graphic' })).mode, 'remotion');
  assert.equal(hybrid.classifyShot(PLAIN({ motion: 'spin_around' })).mode, 'remotion');
  assert.equal(hybrid.classifyShot(PLAIN({ transition: 'morph' })).mode, 'remotion');
  assert.equal(hybrid.classifyShot(PLAIN({ assetPath: '' })).mode, 'remotion');
  assert.equal(hybrid.classifyShot(null).mode, 'remotion');
});

test('sectioning: contiguous idle ffmpeg and contiguous remotion animated/graphic runs stay cleanly separated', () => {
  const shots = [
    PLAIN({ from: 0, dur: 180, kind: 'video', motion: 'static', assetPath: 'footage/s1.mp4' }),
    PLAIN({ from: 180, dur: 180, kind: 'image', motion: 'static', assetPath: 'images/s2.jpg' }),
    PLAIN({ from: 360, dur: 180, kind: 'image', motion: 'ken_burns_push', assetPath: 'images/s3.jpg' }),
    PLAIN({ from: 540, dur: 180, kind: 'video', layout: 'word_highlight_marker', motion: 'pan_left', assetPath: 'footage/s4.mp4' }),
    PLAIN({ from: 720, dur: 180, kind: 'video', motion: 'static', assetPath: 'footage/s5.mp4' }),
  ];
  const sections = hybrid.buildHybridSections(shots, { maxFrames: 900 });
  assert.equal(sections.length, 3);
  assert.equal(sections[0].mode, 'ffmpeg');
  assert.equal(sections[0].frameCount, 540);
  assert.equal(sections[1].mode, 'remotion');
  assert.equal(sections[1].frameCount, 180);
  assert.equal(sections[2].mode, 'ffmpeg');
  assert.equal(sections[2].frameCount, 180);
  assert.equal(sections[0].start, 0);
  assert.equal(sections[sections.length - 1].end, 899);
});

test('camera: static motions report isStatic and animated motions produce zoompan expressions', () => {
  const staticExpr = hybrid.cameraZoompanExpr('static', true, 210, 1920, 1080, 1920, 1080);
  assert.equal(staticExpr.isStatic, true);
  assert.equal(staticExpr.z, '1.0');
  for (const motion of ['ken_burns_push', 'pull_out_reveal', 'pan_left', 'pan_right',
    'pan_vertical', 'diagonal_drift', 'cinematic_parallax', 'alternate_zoom']) {
    const expr = hybrid.cameraZoompanExpr(motion, true, 210, 1920, 1080, 1920, 1080);
    assert.ok(expr.z && expr.x && expr.y, motion);
    assert.doesNotMatch(expr.z, /'/, 'no quotes inside expressions');
    assert.doesNotMatch(expr.x, /'/, 'no quotes inside expressions');
  }
  const zoomIn = hybrid.cameraZoompanExpr('ken_burns_push', true, 210, 1920, 1080, 1920, 1080);
  assert.match(zoomIn.z, /^1\.0\+0\.11/);
  const zoomOut = hybrid.cameraZoompanExpr('ken_burns_push', false, 210, 1920, 1080, 1920, 1080);
  assert.match(zoomOut.z, /^1\.11-0\.10/);
  const panLeft = hybrid.cameraZoompanExpr('pan_left', true, 210, 1920, 1080, 1920, 1080);
  assert.match(panLeft.x, /57\.5\*\(1-pow/);
  const pullOut = hybrid.cameraZoompanExpr('pull_out_reveal', true, 210, 1920, 1080, 1920, 1080);
  assert.match(pullOut.z, /^1\.13-0\.12/);
});

test('transitions: cut has no fades, slides fade in over 7 frames, light leak adds the flare', () => {
  assert.deepEqual(hybrid.transitionEnvelopeSpec('cut', 210), {
    fadeInFrames: 0, fadeOutFrames: 0, slide: null, snapZoom: false, lightLeak: false,
  });
  const slide = hybrid.transitionEnvelopeSpec('slide_left', 210);
  assert.equal(slide.fadeInFrames, 7);
  assert.equal(slide.fadeOutFrames, 12);
  assert.equal(slide.slide.axis, 'x');
  const leak = hybrid.transitionEnvelopeSpec('light_leak', 210);
  assert.equal(leak.lightLeak, true);
  assert.equal(leak.fadeInFrames, 9);
  const snap = hybrid.transitionEnvelopeSpec('snap_zoom', 210);
  assert.equal(snap.snapZoom, true);
  // cross_dissolve / ink_bleed / push_blur all fall through to the default fade.
  for (const t of ['cross_dissolve', 'ink_bleed', 'push_blur']) {
    const spec = hybrid.transitionEnvelopeSpec(t, 210);
    assert.equal(spec.fadeInFrames, 12);
    assert.equal(spec.fadeOutFrames, 12);
  }
});

test('scrim: full for slate layouts, top/bottom by corner, none for media_hold and framed_archival', () => {
  assert.equal(hybrid.scrimKindForShot(PLAIN({ layout: 'chapter_slate' })), 'full');
  assert.equal(hybrid.scrimKindForShot(PLAIN({ layout: 'impact_slab' })), 'full');
  assert.equal(hybrid.scrimKindForShot(PLAIN({ layout: 'outline_type' })), 'full');
  assert.equal(hybrid.scrimKindForShot(PLAIN({ layout: 'contrast_comparison' })), 'full');
  assert.equal(hybrid.scrimKindForShot(PLAIN({ layout: 'corner_ident', corner: 'top_right' })), 'top');
  assert.equal(hybrid.scrimKindForShot(PLAIN({ layout: 'corner_ident', corner: 'bottom_left' })), 'bottom');
  assert.equal(hybrid.scrimKindForShot(PLAIN({ layout: 'word_highlight_marker', corner: 'bottom_left' })), 'bottom');
  assert.equal(hybrid.scrimKindForShot(PLAIN({ layout: 'word_highlight_marker', corner: 'top_left' })), 'top');
  assert.equal(hybrid.scrimKindForShot(PLAIN({ layout: 'media_hold' })), 'none');
  assert.equal(hybrid.scrimKindForShot(PLAIN({ layout: 'framed_archival' })), 'none');
});

test('ASS: chapter slate carries the title with the emphasis in ACCENT and the topic tag, never a beat label', async () => {
  const ass = await hybrid.buildAssDocument(
    [PLAIN({ layout: 'chapter_slate', from: 0, dur: 210, entryDelayFrames: 0 })], 0,
    { topicTag: 'GTA VI HEISTS' }
  );
  assert.match(ass, /PlayResX: 1920/);
  assert.match(ass, /PlayResY: 1080/);
  // NO-TEMPLATE (Nov 30 2026): the kicker is the topic tag, never the beat
  // name — "HOOK" on screen signals AI.
  assert.doesNotMatch(ass, /\b(HOOK|BACKGROUND|DEVELOPMENT|IMPACT|CLOSING)\b/);
  assert.match(ass, /GTA VI HEISTS/);
  // The emphasis override splits the title: "THE {\c...}VAULT{\c}".
  assert.match(ass, /VAULT/);
  assert.match(ass, /\\c&H00EE7759/); // ACCENT #5977EE in ASS BGR order
  // Caption fades vary per shot now (no longer a fixed \fad(500,400)).
  assert.match(ass, /\\fad\(\d+,\d+\)/);
});

test('ASS: media_hold shots produce no caption events — even centred ones; corner_ident+centre becomes a slate', async () => {
  const plain = await hybrid.buildAssDocument([PLAIN({ from: 0, dur: 210 })], 0);
  assert.equal((plain.match(/^Dialogue:/gm) || []).length, 0);
  // The Composition returns null for media_hold before the centre check.
  const centredHold = await hybrid.buildAssDocument([PLAIN({ from: 0, dur: 210, center: true })], 0);
  assert.equal((centredHold.match(/^Dialogue:/gm) || []).length, 0);
  const centredCorner = await hybrid.buildAssDocument(
    [PLAIN({ from: 0, dur: 210, layout: 'corner_ident', center: true })], 0
  );
  assert.ok((centredCorner.match(/^Dialogue:/gm) || []).length >= 2);
  assert.match(centredCorner, /VAULT/);
  assert.equal(hybrid.shotHasCaption({ layout: 'media_hold', center: true }), false);
  assert.equal(hybrid.shotHasCaption({ layout: 'corner_ident', center: true }), true);
});

test('ASS: word_highlight_marker emits the marker box, contrast word and primary word', async () => {
  const ass = await hybrid.buildAssDocument(
    [PLAIN({ layout: 'word_highlight_marker', from: 0, dur: 210, title: 'THE VAULT DOOR', emphasis: 'VAULT' })], 0
  );
  const lines = ass.split('\n').filter((l) => l.startsWith('Dialogue:'));
  assert.ok(lines.length >= 4, `expected marker events, got ${lines.length}`);
  assert.ok(lines.some((l) => l.includes('\\p1') && l.includes('\\clip(')), 'marker box with wipe clip');
  assert.ok(lines.some((l) => l.includes('VAULT') && l.includes('&H000E0C0B')), 'contrast word');
});

test('ASS: impact slab and contrast comparison emit their layouts', async () => {
  const slab = await hybrid.buildAssDocument(
    [PLAIN({ layout: 'impact_slab', from: 0, dur: 210, title: 'ONE SIMPLE MISTAKE', emphasis: 'MISTAKE', sub: 'It cost everything' })], 0
  );
  assert.match(slab, /MISTAKE/);
  assert.ok(slab.split('\n').some((l) => l.startsWith('Dialogue:') && l.includes('\\p1')), 'slab box');
  const vs = await hybrid.buildAssDocument(
    [PLAIN({ layout: 'contrast_comparison', from: 0, dur: 210, compareLeft: 'THEN', compareRight: 'NOW' })], 0
  );
  assert.match(vs, /THEN/);
  assert.match(vs, /NOW/);
  assert.match(vs, /VS/);
  assert.match(vs, /\\move\(/);
});

test('ASS: highlight rule sits between title and sub, never through the title', async () => {
  // Regression: the first proof's rule crossed "THE VAULT" — the
  // bottom-anchored math subtracted the rule's own marginTop (which sits
  // ABOVE the rule) as if it were below it.
  const slate = await hybrid.buildAssDocument(
    [PLAIN({ layout: 'chapter_slate', from: 0, dur: 210, title: 'THE VAULT', sub: 'The vault door is still swinging', emphasis: 'VAULT', beat: 'hook' })], 0
  );
  // Block bottom ~940 (jittered ±2% of frame height per shot, NO-TEMPLATE);
  // sub 30 + gap 16; rule 3 -> rule top = blockBottom-46-3, so 869..913.
  // The rule must sit between the title and the sub, never through the title.
  const ruleMatch = slate.match(/pos\(850,(\d+)\)/);
  assert.ok(ruleMatch, 'slate rule present');
  const ruleY = Number(ruleMatch[1]);
  assert.ok(ruleY >= 869 && ruleY <= 913, `slate rule Y ${ruleY} outside jitter band 869..913`);
  const outline = await hybrid.buildAssDocument(
    [PLAIN({ layout: 'outline_type', from: 0, dur: 210, title: 'HOLLOW TITLE', sub: 'sub', emphasis: 'HOLLOW' })], 0
  );
  // Block bottom 929; sub 29 + gap 14; rule 3 -> rule top = 929-43-3 = 883.
  assert.match(outline, /\{\\pos\(840,883\)/);
});

test('ASS: caption timing honours entryDelay and the 12-frame exit fade', async () => {
  const ass = await hybrid.buildAssDocument(
    [PLAIN({ layout: 'chapter_slate', from: 0, dur: 210, entryDelayFrames: 15 })], 0
  );
  const line = ass.split('\n').find((l) => l.startsWith('Dialogue:') && l.includes('VAULT'));
  assert.ok(line, 'chapter slate dialogue present');
  // Starts at frame 15 (0.50s); ends at the shot end (7.00s) so the
  // \fad(500,400) covers the Composition's exit window [dur-12, dur].
  assert.match(line, /0:00:00\.50,0:00:07\.00/);
});

test('section command: idle shots skip slow zoompan; animated fallback retains zoompan + fades + concat', () => {
  const idleSection = {
    index: 0,
    start: 0,
    frameCount: 420,
    shots: [
      PLAIN({ from: 0, dur: 210, motion: 'static', transition: 'cross_dissolve' }),
      PLAIN({ from: 210, dur: 210, kind: 'image', assetPath: 'images/shot-2.webp', motion: 'static', transition: 'cut' }),
    ],
  };
  const idleCmd = hybrid.buildSectionCommand(idleSection, {
    projectDir: '/tmp/proj',
    chunksDir: '/tmp/chunks',
    assetsDir: '/tmp/chunks/hybrid-assets',
    assPath: null,
  });
  assert.equal(idleCmd.prescaleJobs.length, 1, 'only the image shot needs a prescale');
  assert.equal(idleCmd.prescaleJobs[0].src.replace(/\\/g, '/'), '/tmp/proj/public/images/shot-2.webp');
  const idleFilter = idleCmd.args[idleCmd.args.indexOf('-filter_complex') + 1];
  assert.doesNotMatch(idleFilter, /zoompan=/, 'idle shots skip slow zoompan filter');
  assert.match(idleFilter, /setsar=1,fps=30/);
  assert.match(idleFilter, /concat=n=2:v=1:a=0/);

  const section = {
    index: 1,
    start: 0,
    frameCount: 420,
    shots: [
      PLAIN({ from: 0, dur: 210, layout: 'chapter_slate', motion: 'ken_burns_push', transition: 'cross_dissolve' }),
      PLAIN({ from: 210, dur: 210, kind: 'image', assetPath: 'images/shot-2.webp', layout: 'corner_ident', motion: 'ken_burns_push', transition: 'slide_left' }),
    ],
  };
  const { args, prescaleJobs } = hybrid.buildSectionCommand(section, {
    projectDir: '/tmp/proj',
    chunksDir: '/tmp/chunks',
    assetsDir: '/tmp/chunks/hybrid-assets',
    assPath: '/tmp/chunks/section_0000.ass',
  });
  assert.equal(prescaleJobs.length, 1, 'only the image shot needs a prescale');
  assert.equal(prescaleJobs[0].src.replace(/\\/g, '/'), '/tmp/proj/public/images/shot-2.webp');
  const filter = args[args.indexOf('-filter_complex') + 1];
  assert.match(filter, /zoompan=z='1\.0\+0\.11/);
  assert.match(filter, /eq=contrast=1\.11:saturation=1\.06:brightness=0\.02/);
  assert.match(filter, /fade=t=in:st=0:d=0\.400/);
  assert.match(filter, /fade=t=out:st=6\.600:d=0\.400/);
  assert.match(filter, /concat=n=2:v=1:a=0/);
  assert.match(filter, /subtitles=filename='\/tmp\/chunks\/section_0000\.ass'/);
  assert.match(filter, /overlay=0:0,format=yuv420p\[vout\]/);
  assert.ok(args.includes('-map') && args.includes('[vout]'));
  assert.ok(args.includes('-crf') && args.includes('18'));
  assert.ok(args.includes('-r') && args.includes('30'));
});

test('section command: framed_archival composites the frame onto the radial background and draws the border; light_leak adds the flare', () => {
  const section = {
    index: 0,
    start: 0,
    frameCount: 210,
    shots: [PLAIN({ from: 0, dur: 210, layout: 'framed_archival', motion: 'ken_burns_push', transition: 'light_leak' })],
  };
  const { args } = hybrid.buildSectionCommand(section, {
    projectDir: '/tmp/proj',
    chunksDir: '/tmp/chunks',
    assetsDir: '/tmp/chunks/hybrid-assets',
    assPath: null,
  });
  const filter = args[args.indexOf('-filter_complex') + 1];
  // 86% of 1920 = 1651.2 -> 1651px; 82% of 1080 = 885.6 -> 886px.
  assert.match(filter, /overlay=134:76/);
  assert.match(filter, /drawbox=x=134:y=76:w=1651:h=886:color=0x5977EE:t=1/);
  assert.doesNotMatch(filter, /pad=1920:1080/);
  assert.match(filter, /fade=t=in:st=0:d=0\.3:alpha=1/);
  assert.doesNotMatch(filter, /subtitles=/);
});

test('ASS: no override tag ever appears outside braces (a bare \\an renders as literal text)', async () => {
  // Regression: the first proof showed literal "\an9 \an8 \an7" on screen
  // because the alignment tags sat outside the {...} override group.
  const shots = [
    { layout: 'chapter_slate', from: 0, dur: 210, title: 'THE VAULT', sub: 'sub', emphasis: 'VAULT', beat: 'hook' },
    { layout: 'chapter_slate', from: 210, dur: 210, title: 'WALKING OUT', sub: 'sub', emphasis: 'OUT', beat: 'closing' },
    { layout: 'corner_ident', from: 420, dur: 210, title: 'LEONIDA KEYS', sub: 'sub', emphasis: 'KEYS', corner: 'bottom_left' },
    { layout: 'corner_ident', from: 630, dur: 210, title: 'ONE ROAD OUT', sub: 'sub', emphasis: 'ROAD', corner: 'top_right' },
    { layout: 'outline_type', from: 840, dur: 210, title: 'HOLLOW TITLE', sub: 'sub', emphasis: 'HOLLOW' },
    { layout: 'word_highlight_marker', from: 1050, dur: 210, title: 'THE BIG SCORE', sub: 'sub', emphasis: 'SCORE', beat: 'impact' },
    { layout: 'impact_slab', from: 1260, dur: 210, title: 'ONE SIMPLE MISTAKE', sub: 'sub', emphasis: 'MISTAKE' },
    { layout: 'contrast_comparison', from: 1470, dur: 210, title: 'THE SPINE', sub: 'x', compareLeft: 'LOUD', compareRight: 'QUIET' },
    { layout: 'evidence_bracket', from: 1680, dur: 210, title: 'THE EASY SCORE', sub: 'sub', beat: 'impact' },
    { layout: 'framed_archival', from: 1890, dur: 210, title: 'ARCHIVAL SHOT', sub: 'ARCHIVE 2002', emphasis: 'ARCHIVAL' },
    { layout: 'corner_ident', from: 2100, dur: 210, title: 'CENTER SLATE', sub: 'sub', emphasis: 'SLATE', center: true },
  ];
  const ass = await hybrid.buildAssDocument(shots, 0, { topicTag: 'GTA VI HEISTS' });
  const lines = ass.split('\n').filter((l) => l.startsWith('Dialogue:'));
  assert.ok(lines.length >= 25, `expected many caption events, got ${lines.length}`);
  for (const line of lines) {
    const text = line.split(',,').slice(1).join(',,');
    const stripped = text.replace(/\{[^{}]*\}/g, '').replace(/\\N/g, '');
    const bare = stripped.match(/\\[a-zA-Z][a-zA-Z0-9]*/g);
    assert.equal(bare, null, `bare override tag in: ${line.slice(0, 160)}`);
  }
});

test('renderFfmpegSection refuses a section with a missing asset before spawning ffmpeg', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hybrid-missing-'));
  await assert.rejects(
    hybrid.renderFfmpegSection(
      { index: 0, start: 0, frameCount: 210, shots: [PLAIN({ assetPath: 'footage/does-not-exist.mp4' })] },
      { projectDir: tmp, chunksDir: path.join(tmp, 'chunks'), partPath: path.join(tmp, 'out.mp4'), ffmpegBin: 'ffmpeg' }
    ),
    /missing asset/
  );
});

test('overlay assets are RGBA with real alpha gradients (an opaque overlay would black out the frame)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hybrid-overlays-'));
  const assetsDir = path.join(tmp, 'assets');
  const made = await hybrid.ensureOverlayAssets('ffmpeg', assetsDir);
  assert.equal(made.length, 6);
  for (const file of made) {
    assert.ok(hybrid.pngHasAlpha(file), `${path.basename(file)} must have an alpha channel`);
    assert.ok(fs.statSync(file).size > 1000);
  }
  // A second call reuses the cached RGBA files instead of regenerating.
  const again = await hybrid.ensureOverlayAssets('ffmpeg', assetsDir);
  assert.equal(again.length, 6);
  // A stale RGB (no-alpha) overlay must be regenerated, not reused.
  const stale = path.join(assetsDir, 'scrim-full.png');
  const { execFileSync } = require('node:child_process');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'nullsrc=s=1920x1080',
    '-vf', 'geq=r=\'11\':g=\'12\':b=\'14\'', '-frames:v', '1', stale]);
  assert.equal(hybrid.pngHasAlpha(stale), false);
  await hybrid.ensureOverlayAssets('ffmpeg', assetsDir);
  assert.equal(hybrid.pngHasAlpha(stale), true);
});

test('isStillAsset trusts the resolved assetType over the plan kind, else the file extension', () => {
  // drv_tc030_18: shots planned as 'video' resolved to PNG graphics/JPGs.
  assert.equal(hybrid.isStillAsset({ kind: 'video', assetType: 'image' }, 'images/shot-28-graphic.png'), true);
  assert.equal(hybrid.isStillAsset({ kind: 'video', assetType: 'image' }, 'images/shot-18.jpg'), true);
  // The reverse also holds: a planned still that resolved to a clip is video.
  assert.equal(hybrid.isStillAsset({ kind: 'image', assetType: 'video' }, 'footage/shot-1.mp4'), false);
  // No assetType (older checkpoints, hand-built sections): fall back to extension.
  assert.equal(hybrid.isStillAsset({ kind: 'video' }, 'images/shot-28-graphic.png'), true);
  assert.equal(hybrid.isStillAsset({ kind: 'video' }, 'images/photo.jpg'), true);
  assert.equal(hybrid.isStillAsset({ kind: 'video' }, 'images/photo.webp'), true);
  assert.equal(hybrid.isStillAsset({ kind: 'video' }, 'footage/shot-1.mp4'), false);
  assert.equal(hybrid.isStillAsset({}, 'footage/clip.mov'), false);
  assert.equal(hybrid.isStillAsset({}, 'images/noext'), false);
});

test('section command: a still image planned as video takes the looped-still path, never the clip input', () => {
  // Regression: drv_tc030_18 sections 4/8/10/14/16/18/20/22/26/30 fed PNG
  // graphics and JPGs as clip inputs (no -loop), so ffmpeg read one frame
  // and the whole section truncated to 0.03s.
  const section = {
    index: 14,
    start: 5789,
    frameCount: 210,
    shots: [
      PLAIN({ from: 5789, dur: 210, kind: 'video', assetType: 'image', assetPath: 'images/shot-28-graphic.png' }),
    ],
  };
  const { args, prescaleJobs } = hybrid.buildSectionCommand(section, {
    projectDir: '/tmp/proj',
    chunksDir: '/tmp/chunks',
    assetsDir: '/tmp/chunks/hybrid-assets',
    assPath: null,
  });
  assert.equal(prescaleJobs.length, 1, 'a still asset needs a prescale even when planned as video');
  assert.equal(prescaleJobs[0].src.replace(/\\/g, '/'), '/tmp/proj/public/images/shot-28-graphic.png');
  // The still input is looped for the full shot duration.
  const loopIdx = args.indexOf('-loop');
  assert.notEqual(loopIdx, -1, 'still input must use -loop 1');
  assert.equal(args[loopIdx + 1], '1');
  assert.equal(args[loopIdx + 2], '-framerate');
  assert.equal(args[loopIdx + 3], '30');
  assert.equal(args[loopIdx + 4], '-t');
  assert.equal(args[loopIdx + 5], '7.000');
  // No bare clip input for the graphic: the only '-ss 0 -i' would be a clip.
  assert.equal(args.filter((a) => a === '-ss').length, 0, 'a still must not be fed as a clip input');
  // The prescaled still is already cover-cropped, so no video scale filter.
  const filter = args[args.indexOf('-filter_complex') + 1];
  assert.doesNotMatch(filter, /scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080/);

  // Reverse: a planned still that resolved to a real clip keeps the clip input.
  const clipSection = {
    index: 0,
    start: 0,
    frameCount: 210,
    shots: [PLAIN({ from: 0, dur: 210, kind: 'image', assetType: 'video', assetPath: 'footage/shot-1.mp4' })],
  };
  const clipCmd = hybrid.buildSectionCommand(clipSection, {
    projectDir: '/tmp/proj',
    chunksDir: '/tmp/chunks',
    assetsDir: '/tmp/chunks/hybrid-assets',
    assPath: null,
  });
  assert.equal(clipCmd.prescaleJobs.length, 0, 'a real clip needs no prescale');
  assert.ok(clipCmd.args.includes('-ss'), 'a real clip keeps the -ss clip input');
  assert.equal(clipCmd.args.filter((a) => a === '-loop').length, 0, 'a real clip must not be looped');
  const clipFilter = clipCmd.args[clipCmd.args.indexOf('-filter_complex') + 1];
  assert.match(clipFilter, /scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080/);
});

test('renderFfmpegSection renders a still planned as video at full duration (drv_tc030_18 section 14)', async () => {
  const ffmpegLib = require('../lib/ffmpeg');
  const { execFileSync } = require('node:child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hybrid-still-as-video-'));
  const projectDir = path.join(tmp, 'proj');
  const chunksDir = path.join(tmp, 'chunks');
  fs.mkdirSync(path.join(projectDir, 'public', 'images'), { recursive: true });
  fs.mkdirSync(chunksDir, { recursive: true });
  const png = path.join(projectDir, 'public', 'images', 'shot-28-graphic.png');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x224488:s=1920x1080', '-frames:v', '1', png]);
  const partPath = path.join(chunksDir, 'section_0014.mp4');
  const res = await hybrid.renderFfmpegSection(
    {
      index: 14, start: 5789, frameCount: 210,
      shots: [PLAIN({ from: 5789, dur: 210, kind: 'video', assetType: 'image', assetPath: 'images/shot-28-graphic.png' })],
    },
    {
      projectDir, chunksDir, partPath, ffmpegBin: 'ffmpeg',
      verifyChunkFn: ffmpegLib.verifyRenderChunk, captionsEnabled: false,
    }
  );
  assert.equal(res.mode, 'ffmpeg');
  assert.equal(res.frames, 210);
  const info = await ffmpegLib.probeVideo(partPath);
  assert.ok(info.duration >= 6.9 && info.duration <= 7.1, `expected ~7.00s, got ${info.duration}s (was 0.03s before the fix)`);
});

test('renderFfmpegSection verification failure includes the ffmpeg stderr tail', async () => {
  const ffmpegLib = require('../lib/ffmpeg');
  const { execFileSync } = require('node:child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hybrid-stderr-'));
  const projectDir = path.join(tmp, 'proj');
  const chunksDir = path.join(tmp, 'chunks');
  fs.mkdirSync(path.join(projectDir, 'public', 'images'), { recursive: true });
  fs.mkdirSync(chunksDir, { recursive: true });
  const png = path.join(projectDir, 'public', 'images', 'shot-1.png');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x882244:s=1920x1080', '-frames:v', '1', png]);
  // The shots only cover 7s but the section expects 70s: verification must
  // fail, and the error must carry ffmpeg's stderr so the cause is visible.
  await assert.rejects(
    hybrid.renderFfmpegSection(
      {
        index: 0, start: 0, frameCount: 2100,
        shots: [PLAIN({ from: 0, dur: 210, kind: 'video', assetType: 'image', assetPath: 'images/shot-1.png' })],
      },
      {
        projectDir, chunksDir, partPath: path.join(chunksDir, 'section_0000.mp4'),
        ffmpegBin: 'ffmpeg', verifyChunkFn: ffmpegLib.verifyRenderChunk, captionsEnabled: false,
      }
    ),
    (error) => {
      assert.match(error.message, /failed verification \(chunk truncated/);
      assert.match(error.message, /ffmpeg stderr: /);
      return true;
    }
  );
});
