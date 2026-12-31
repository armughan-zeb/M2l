'use strict';
// Directed heroes regenerate on resume (Dec 30 2026, CZ078 kept 9 /
// dropped 18 chunks): blueprint was reused but fallback heroes were
// never cached as terminal, so every resume re-codegenned them,
// flipped layouts, moved hybrid section boundaries and dropped
// finished chunks. These tests simulate author -> checkpoint ->
// restart -> resume and prove identical reuse with zero codegen.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ckpt = require('../lib/directedCheckpoint');
const director = require('../lib/directorEdit');
const documentary = require('../adapters/documentary');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'directed-resume-'));

const GOOD_CODE = `import React from "react";
import { AbsoluteFill, Img, interpolate, staticFile, useCurrentFrame } from "remotion";
export const HeroScene: React.FC<any> = (props) => {
  const frame = useCurrentFrame();
  const scale = interpolate(frame, [0, props.durationInFrames], [1.1, 1]);
  const opacity = interpolate(frame, [0, 18], [0, 1], { extrapolateRight: "clamp" });
  const lineW = interpolate(frame, [4, 28], [0, 100], { extrapolateRight: "clamp" });
  const rise = interpolate(frame, [10, 40], [32, 0], { extrapolateRight: "clamp" });
  return (
    <AbsoluteFill style={{ background: "#101418", overflow: "hidden" }}>
      <Img src={staticFile(props.assetPath)} style={{ width: "100%", height: "100%", objectFit: "cover", transform: \`scale(\${scale})\`, filter: "saturate(0.7) contrast(1.12) brightness(0.72)" }} />
      <AbsoluteFill style={{ background: "linear-gradient(120deg, rgba(16,20,24,0.82), rgba(16,20,24,0.18))" }} />
      <div style={{ position: "absolute", inset: 36, border: "1.5px solid rgba(255,255,255,0.35)" }} />
      <div style={{ position: "absolute", top: 52, left: 64, opacity, color: "#d4a017", fontFamily: props.fonts?.mono, fontSize: 15, letterSpacing: 4 }}>ARCHIVE PLATE</div>
      <div style={{ position: "absolute", left: 96, top: "30%", opacity, transform: \`translateY(\${rise}px)\`, maxWidth: 1050 }}>
        <div style={{ color: "#ffffff", fontFamily: props.fonts?.display, fontSize: 92, fontWeight: 800, lineHeight: 0.95 }}>{props.title}</div>
        <div style={{ height: 5, width: \`\${lineW}%\`, maxWidth: 620, background: "#d4a017", marginTop: 24 }} />
        <div style={{ color: "#e8e2d4", fontFamily: props.fonts?.body, fontSize: 29, marginTop: 18 }}>Ledger entry</div>
      </div>
      <svg style={{ position: "absolute", right: 84, bottom: 76 }} width="240" height="130">
        <path d="M0 118 L70 44 L138 84 L240 12" stroke="#d4a017" fill="none" strokeWidth="3" />
        <circle cx="240" cy="12" r="6" fill="#d4a017" />
      </svg>
    </AbsoluteFill>
  );
};
`;

const ALT_CODE = `import React from "react";
import { AbsoluteFill, OffthreadVideo, interpolate, staticFile, useCurrentFrame } from "remotion";
export const HeroScene: React.FC<any> = (props) => {
  const frame = useCurrentFrame();
  const scale = interpolate(frame, [0, props.durationInFrames], [1.0, 1.08]);
  const barW = interpolate(frame, [6, 40], [0, 88], { extrapolateRight: "clamp" });
  const op = interpolate(frame, [0, 16], [0, 1], { extrapolateRight: "clamp" });
  return (
    <AbsoluteFill style={{ background: "#0D1117", overflow: "hidden" }}>
      <OffthreadVideo src={staticFile(props.assetPath)} muted style={{ width: "100%", height: "100%", objectFit: "cover", transform: \`scale(\${scale})\`, filter: "contrast(1.1)" }} />
      <div style={{ position: "absolute", bottom: "12%", left: "6%", width: 720, opacity: op, borderLeft: "4px solid #d4a017", padding: 24 }}>
        <div style={{ color: "#d4a017", fontFamily: props.fonts?.mono, fontSize: 14, letterSpacing: 3 }}>DISPATCH LOG</div>
        <div style={{ color: "#ffffff", fontFamily: props.fonts?.display, fontSize: 72 }}>{props.title}</div>
        <div style={{ color: "#e8e2d4", fontFamily: props.fonts?.body, fontSize: 22 }}>{Math.round(barW)}% COMPLETE</div>
        <div style={{ marginTop: 12, height: 8, width: \`\${barW}%\`, background: "#d4a017" }} />
      </div>
      <div style={{ position: "absolute", bottom: "6%", right: "6%", color: "#e8e2d4", fontFamily: props.fonts?.mono, fontSize: 13 }}>END PLATE</div>
    </AbsoluteFill>
  );
};
`;

const CONCEPT = {
  conceptName: 'Ledger of Trust',
  surfaceMode: 'light',
  palette: { background: '#F5F2EA', primary: '#101418', accent: '#d4a017' },
  typography: { display: { id: 'cinzel' }, body: { id: 'dm_sans' }, mono: { id: 'dm_sans' } },
  graphicSystem: { motif: 'warrant seal', grid: 'ledger columns', labelStyle: 'plate', mediaTreatment: 'grade' },
  shots: [],
};

function makeHeroes() {
  return [0, 2, 4].map((shotIndex, i) => ({
    shotIndex,
    planShotIndex: shotIndex,
    intent: i === 0 ? 'hook' : 'evidence',
    role: i === 0 ? 'opener' : 'evidence',
    intensity: i === 1 ? 'light' : 'graphic',
    visualIdea: `idea ${shotIndex} seal ledger treatment`,
    visualGrammar: `grammar_${shotIndex}`,
    onScreenText: `Text ${shotIndex}`,
    subText: '',
    data: {},
    zone: 'upper_left',
    focalZone: 'upper_left',
    maskMode: 'rect_frame',
    cameraMotion: 'push',
    transitionIn: 'seal stamp',
    animationChoreography: 'stamp in, hold, fade',
  }));
}

function makeShots() {
  return Array.from({ length: 6 }, (_, i) => ({
    index: i,
    from: i * 192,
    dur: 192,
    assetType: i % 2 ? 'video' : 'image',
    assetPath: `images/shot-${i}.jpg`,
    title: `Title ${i}`,
    sub: 'sub',
    layout: 'media_hold',
  }));
}

test('simulation: author + checkpoint, restart, resume reuses identical heroes with zero codegen; chunks kept', async () => {
  const dir = tmp();
  try {
    const heroes = makeHeroes();
    const shots = makeShots();
    let inferCalls = 0;
    const infer = async ({ messages }) => {
      inferCalls += 1;
      const user = messages[1].content;
      if (user.includes('idea 4')) throw new Error('pool timeout');
      return { data: user.includes('idea 2') ? ALT_CODE : GOOD_CODE };
    };

    // Run 1: nothing checkpointed -> author all, validate, persist
    // incrementally exactly like the documentary wiring does.
    const plan1 = ckpt.planHeroReuse({ heroes, cachedHeroes: [], concept: CONCEPT, shots, width: 1920, height: 1080, frozen: false });
    assert.equal(plan1.generate.length, 3);
    const entries = new Map();
    const record = (hero) => entries.set(hero.planShotIndex, ckpt.heroCheckpointEntry(hero, {
      concept: CONCEPT, shot: shots[hero.shotIndex], width: 1920, height: 1080,
    }));
    const generated = await director.generateHeroComponents({
      heroes: plan1.generate, shots, visualDNA: {}, width: 1920, height: 1080,
      infer, projectDir: dir, concurrency: 1, timeoutMs: 5000,
      compileCheck: () => ({ ok: true }), onResult: record,
    });
    // Incremental checkpoint: authored code persisted before validation.
    assert.equal(entries.get(0).status, 'generated');
    assert.ok(entries.get(0).code.includes('HeroScene'));
    assert.equal(entries.get(0).hash, ckpt.componentHash(entries.get(0).code));
    assert.equal(entries.get(4).status, 'fallback');

    const projectDir = path.join(dir, 'project');
    fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
    const validated = await director.validateHeroComponents({
      heroes: generated.heroes, shots, visualDNA: {}, width: 1920, height: 1080,
      projectDir, stillDir: path.join(dir, 'stills'),
      bundleFn: async () => ({ serveUrl: 'x', dispose() {} }),
      renderStillFn: async ({ output }) => {
        fs.mkdirSync(path.dirname(output), { recursive: true });
        fs.writeFileSync(output, Buffer.alloc(4096, 7));
      },
      onResult: record,
    });
    for (const h of validated.heroes) record(h);
    assert.deepEqual(validated.heroes.map((h) => h.status), ['validated', 'validated', 'fallback']);
    const callsAfterRun1 = inferCalls;
    assert.ok(callsAfterRun1 >= 5);

    // Composition written -> hero set freezes; checkpoint hits disk.
    const checkpointPath = path.join(dir, 'director-components.json');
    fs.writeFileSync(checkpointPath, JSON.stringify({
      jobId: 'CZ078-like', frozen: true,
      heroes: [...entries.values()],
    }));

    // Render sections as the hybrid renderer would see them, with
    // finished chunks checkpointed under content hashes.
    const editorial = makeShots();
    for (const h of validated.heroes) {
      if (h.status === 'validated') {
        editorial[h.shotIndex].layout = 'director_hero';
        editorial[h.shotIndex].directorComponentHash = h.hash;
      }
    }
    const sections = [0, 1, 2].map((i) => ({
      index: i, start: i * 384, end: i * 384 + 383, frameCount: 384,
      shots: editorial.slice(i * 2, i * 2 + 2),
    }));
    const completed = {};
    for (const s of sections) {
      completed[`chunk_${String(s.index).padStart(4, '0')}.mp4`] = {
        start: s.start, end: s.end, mode: 'remotion',
        shots: s.shots.map((x) => x.assetPath),
        contentHash: ckpt.sectionContentHash(s),
      };
    }

    // Simulated restart: fresh objects from disk, frozen hero set.
    const saved = JSON.parse(fs.readFileSync(checkpointPath, 'utf8'));
    const plan2 = ckpt.planHeroReuse({
      heroes: makeHeroes(), cachedHeroes: saved.heroes, concept: CONCEPT,
      shots: makeShots(), width: 1920, height: 1080, frozen: saved.frozen,
    });
    assert.equal(plan2.generate.length, 0, 'zero heroes regenerate on frozen resume');
    assert.equal(plan2.validateOnly.length, 0);
    assert.equal(plan2.reuse.length, 3, 'validated AND fallback heroes reused identical');
    assert.deepEqual(plan2.reuse.map((h) => h.status), ['validated', 'validated', 'fallback']);
    assert.equal(plan2.reuse[0].code, entries.get(0).code, 'identical TSX, not re-authored');
    assert.equal(inferCalls, callsAfterRun1, 'zero codegen calls on resume');

    // Identical hero set -> identical sections -> every chunk kept.
    const pruned = documentary.pruneCompletedChunks(completed, sections);
    assert.deepEqual(Object.keys(pruned.kept).sort(), Object.keys(completed).sort());
    assert.deepEqual(pruned.dropped, []);
    assert.deepEqual(pruned.renames, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('changed shot regenerates only that hero; only its chunk drops', () => {
  const heroes = makeHeroes();
  const shots = makeShots();
  const cached = heroes.map((h, i) => ckpt.heroCheckpointEntry(
    { ...h, status: i === 2 ? 'fallback' : 'validated', code: i === 2 ? '' : GOOD_CODE, reason: i === 2 ? 'taste gate' : '' },
    { concept: CONCEPT, shot: shots[h.shotIndex], width: 1920, height: 1080 },
  ));

  const changedShots = makeShots();
  changedShots[2] = { ...changedShots[2], assetPath: 'images/replacement.jpg' };
  const plan = ckpt.planHeroReuse({
    heroes: makeHeroes(), cachedHeroes: cached, concept: CONCEPT,
    shots: changedShots, width: 1920, height: 1080, frozen: true,
  });
  assert.deepEqual(plan.generate.map((h) => h.planShotIndex), [2], 'only the changed shot re-authors');
  assert.equal(plan.reuse.length, 2);
  assert.match(plan.decisions.find((d) => d.planShotIndex === 2).why, /shot content changed/);

  // Chunk level: section containing the changed shot drops, the rest keep.
  const editorial = makeShots();
  editorial[0].layout = 'director_hero';
  editorial[0].directorComponentHash = ckpt.componentHash(GOOD_CODE);
  editorial[2].layout = 'director_hero';
  editorial[2].directorComponentHash = ckpt.componentHash(GOOD_CODE);
  const sectionsBefore = [0, 1, 2].map((i) => ({
    index: i, start: i * 384, end: i * 384 + 383, shots: editorial.slice(i * 2, i * 2 + 2),
  }));
  const completed = {};
  for (const s of sectionsBefore) {
    completed[`chunk_000${s.index}.mp4`] = {
      start: s.start, end: s.end, shots: s.shots.map((x) => x.assetPath),
      contentHash: ckpt.sectionContentHash(s),
    };
  }
  const editorialAfter = editorial.map((s) => ({ ...s }));
  editorialAfter[2] = { ...editorialAfter[2], assetPath: 'images/replacement.jpg' };
  const sectionsAfter = sectionsBefore.map((s, i) => ({ ...s, shots: editorialAfter.slice(i * 2, i * 2 + 2) }));
  const pruned = ckpt.pruneCompletedChunks(completed, sectionsAfter);
  assert.deepEqual(Object.keys(pruned.kept).sort(), ['chunk_0000.mp4', 'chunk_0002.mp4']);
  assert.deepEqual(pruned.dropped, ['chunk_0001.mp4']);
});

test('pre-freeze: failed validation may regenerate, generated re-validates only, tampered hash regenerates', () => {
  const heroes = makeHeroes();
  const shots = makeShots();
  const cached = [
    ckpt.heroCheckpointEntry({ ...heroes[0], status: 'generated', code: GOOD_CODE }, { concept: CONCEPT, shot: shots[0], width: 1920, height: 1080 }),
    ckpt.heroCheckpointEntry({ ...heroes[1], status: 'fallback', reason: 'still validation: black' }, { concept: CONCEPT, shot: shots[2], width: 1920, height: 1080 }),
    { ...ckpt.heroCheckpointEntry({ ...heroes[2], status: 'validated', code: ALT_CODE }, { concept: CONCEPT, shot: shots[4], width: 1920, height: 1080 }), code: `${ALT_CODE}\n// tampered` },
  ];
  const plan = ckpt.planHeroReuse({
    heroes: makeHeroes(), cachedHeroes: cached, concept: CONCEPT,
    shots, width: 1920, height: 1080, frozen: false,
  });
  assert.deepEqual(plan.validateOnly.map((h) => h.planShotIndex), [0], 'codegen checkpointed -> no re-codegen, validation only');
  assert.deepEqual(plan.generate.map((h) => h.planShotIndex).sort(), [2, 4]);
  assert.match(plan.decisions.find((d) => d.planShotIndex === 4).why, /hash mismatch/);
});

test('legacy checkpoint: validated code reused without component file; frozen fallback reused', () => {
  const heroes = makeHeroes();
  const shots = makeShots();
  // Pre-fix format: shotIndex + visualIdea + status + code, no hashes.
  const legacy = [
    { shotIndex: 0, intent: 'hook', visualIdea: heroes[0].visualIdea, status: 'validated', code: GOOD_CODE, hash: ckpt.componentHash(GOOD_CODE) },
    { shotIndex: 2, intent: 'evidence', visualIdea: heroes[1].visualIdea, status: 'fallback', code: '', reason: 'taste gate' },
    { shotIndex: 4, intent: 'evidence', visualIdea: 'a different idea entirely', status: 'validated', code: ALT_CODE },
  ];
  const frozenPlan = ckpt.planHeroReuse({
    heroes: makeHeroes(), cachedHeroes: legacy, concept: CONCEPT,
    shots, width: 1920, height: 1080, frozen: true,
  });
  assert.deepEqual(frozenPlan.reuse.map((h) => h.planShotIndex), [0, 2]);
  assert.deepEqual(frozenPlan.generate.map((h) => h.planShotIndex), [4], 'changed idea still regenerates');
});

test('blueprint reuse: voice/captions digest change does not replan; narration change does', () => {
  const key = ckpt.blueprintKey({ title: 'Royal Warrants', narration: 'script text' });
  const saved = {
    blueprintKey: key, digest: 'old-input-digest', genreId: 'royal',
    concept: { conceptName: 'Ledger', shots: [{ shotIndex: 0 }, { shotIndex: 2 }] },
    signature: { hash: 'sig' },
  };
  assert.equal(ckpt.blueprintReusable(saved, {
    key, inputDigest: 'new-digest-after-voice-change', genreId: 'royal', shotCount: 6,
  }), true, 'resume reuses blueprint + reservation, no replan');
  assert.equal(ckpt.blueprintReusable(saved, {
    key: ckpt.blueprintKey({ title: 'Royal Warrants', narration: 'rewritten script' }),
    inputDigest: 'x', genreId: 'royal', shotCount: 6,
  }), false);
  assert.equal(ckpt.blueprintReusable(saved, {
    key, inputDigest: 'x', genreId: 'wildlife_nature', shotCount: 6,
  }), false, 'genre change replans');
  assert.equal(ckpt.blueprintReusable(saved, {
    key, inputDigest: 'x', genreId: 'royal', shotCount: 2,
  }), false, 'concept shots beyond current plan replan');
  // Legacy blueprint without blueprintKey: digest must match.
  const legacy = { digest: 'd1', genreId: 'royal', concept: saved.concept };
  assert.equal(ckpt.blueprintReusable(legacy, { key, inputDigest: 'd1', genreId: 'royal', shotCount: 6 }), true);
  assert.equal(ckpt.blueprintReusable(legacy, { key, inputDigest: 'd2', genreId: 'royal', shotCount: 6 }), false);
});

test('chunk prune: rename rescue on index shift; legacy hero chunk drops once, legacy plain chunk keeps', () => {
  const heroShot = {
    assetPath: 'images/a.jpg', layout: 'director_hero', from: 384, dur: 192,
    title: 'T', sub: '', directorComponentHash: 'abc123',
  };
  const plainShot = { assetPath: 'images/b.jpg', layout: 'media_hold', from: 576, dur: 192, title: 'U', sub: '' };
  // Section kept range+content but moved from index 1 to index 2.
  const sections = [{ index: 2, start: 384, end: 767, shots: [heroShot, plainShot] }];
  const completed = {
    'chunk_0001.mp4': {
      start: 384, end: 767, shots: ['images/a.jpg', 'images/b.jpg'],
      contentHash: ckpt.sectionContentHash(sections[0]),
    },
  };
  const rescued = ckpt.pruneCompletedChunks(completed, sections);
  assert.deepEqual(Object.keys(rescued.kept), ['chunk_0002.mp4']);
  assert.deepEqual(rescued.renames, [{ from: 'chunk_0001.mp4', to: 'chunk_0002.mp4' }]);
  assert.deepEqual(rescued.dropped, []);

  // Same section, legacy entry without content hash: hero identity
  // cannot be proven from asset paths -> drop once, re-render.
  const legacyHero = ckpt.pruneCompletedChunks(
    { 'chunk_0002.mp4': { start: 384, end: 767, shots: ['images/a.jpg', 'images/b.jpg'] } },
    sections,
  );
  assert.deepEqual(legacyHero.dropped, ['chunk_0002.mp4']);

  // Legacy plain section: assets prove content (VE017 behaviour kept).
  const plainSections = [{ index: 0, start: 0, end: 191, shots: [{ ...plainShot, from: 0 }] }];
  const legacyPlain = ckpt.pruneCompletedChunks(
    { 'chunk_0000.mp4': { start: 0, end: 191, shots: ['images/b.jpg'] } },
    plainSections,
  );
  assert.deepEqual(Object.keys(legacyPlain.kept), ['chunk_0000.mp4']);

  // Component changed under identical assets/range -> drop.
  const changedSections = [{
    index: 2, start: 384, end: 767,
    shots: [{ ...heroShot, directorComponentHash: 'different' }, plainShot],
  }];
  const changed = ckpt.pruneCompletedChunks(completed, changedSections);
  assert.deepEqual(changed.dropped, ['chunk_0001.mp4']);
  assert.deepEqual(Object.keys(changed.kept), []);
});

test('elephant regression: still title drift on resume reuses frozen heroes identical, zero codegen, chunks kept', async () => {
  // Fresh run: still assets carry no title key, so editorial shots
  // keep the planner title. Resume: media-checkpoint candidate sets
  // title:'' (source title), overwriting the planner title. The
  // video hero's Commons title is checkpointed identically. Old
  // shotHash included title/sub/graded path, so 8/9 heroes
  // re-authored under a set freeze flag and all chunks dropped.
  const heroes = makeHeroes();
  const freshShots = makeShots().map((s, i) => ({
    ...s,
    assetType: i === 0 ? 'video' : 'image',
    assetPath: i === 0 ? 'footage/shot-1.mp4' : `images/shot-${i + 1}-pass1.jpg`,
    gradedAssetPath: i === 0 ? null : `.graded/gradeaaa1111/images/shot-${i + 1}-pass1.jpg`,
    title: i === 0 ? 'Elephant herd at dawn.webm' : `Planner Title ${i}`,
    sub: `Planner sub ${i}`,
  }));
  const resumeShots = freshShots.map((s, i) => ({
    ...s,
    // Source-title overwrite + grade-cache key drift on resume.
    title: i === 0 ? s.title : '',
    gradedAssetPath: s.gradedAssetPath ? s.gradedAssetPath.replace('gradeaaa1111', 'gradebbb2222') : null,
  }));

  let inferCalls = 0;
  const infer = async () => { inferCalls += 1; return { data: GOOD_CODE }; };
  const entries = heroes.map((h, i) => ckpt.heroCheckpointEntry(
    { ...h, status: i === 2 ? 'fallback' : 'validated', code: i === 2 ? '' : GOOD_CODE, reason: i === 2 ? 'taste gate' : '' },
    { concept: CONCEPT, shot: freshShots[h.shotIndex], width: 1920, height: 1080 },
  ));
  // Checkpoint survives a JSON round-trip (restart).
  const saved = JSON.parse(JSON.stringify({ frozen: true, heroes: entries }));
  const plan = ckpt.planHeroReuse({
    heroes: makeHeroes(), cachedHeroes: saved.heroes, concept: CONCEPT,
    shots: resumeShots, width: 1920, height: 1080, frozen: saved.frozen,
  });
  assert.equal(plan.generate.length, 0, 'zero heroes re-author on frozen resume despite title/grade drift');
  assert.equal(plan.validateOnly.length, 0);
  assert.equal(plan.reuse.length, 3, 'validated AND fallback reused identical');
  assert.equal(plan.reuse[0].code, GOOD_CODE, 'identical TSX');
  if (plan.generate.length) {
    await director.generateHeroComponents({
      heroes: plan.generate, shots: resumeShots, visualDNA: {}, width: 1920, height: 1080,
      infer, projectDir: tmp(), concurrency: 1, timeoutMs: 5000, compileCheck: () => ({ ok: true }),
    });
  }
  assert.equal(inferCalls, 0, 'zero codegen calls on resume');

  // Sections built fresh vs resume (title/graded drift only) hash
  // identically, so finished chunks are kept by hash.
  const mkSections = (shots) => [0, 1, 2].map((i) => ({
    index: i, start: i * 384, end: i * 384 + 383,
    shots: shots.slice(i * 2, i * 2 + 2).map((s) => ({
      ...s,
      layout: heroes.some((h) => h.shotIndex === s.index) && s.index !== 4 ? 'director_hero' : 'media_hold',
      directorComponentHash: heroes.some((h) => h.shotIndex === s.index) && s.index !== 4
        ? ckpt.componentHash(GOOD_CODE) : '',
    })),
  }));
  const completed = {};
  for (const s of mkSections(freshShots)) {
    completed[`chunk_000${s.index}.mp4`] = {
      start: s.start, end: s.end, shots: s.shots.map((x) => x.assetPath),
      contentHash: ckpt.sectionContentHash(s),
    };
  }
  const pruned = ckpt.pruneCompletedChunks(completed, mkSections(resumeShots));
  assert.deepEqual(Object.keys(pruned.kept).sort(), Object.keys(completed).sort(), 'all chunks kept under title/grade drift');
  assert.deepEqual(pruned.dropped, []);
});

test('legacy hash-only checkpoint: freeze reuses despite title drift; pre-freeze regenerates; frozen generated skips re-validation', () => {
  const heroes = makeHeroes();
  const freshShots = makeShots();
  // Pre-fix entry format: shotHash computed with graded path +
  // planner title + sub, no explicit identity fields.
  const legacyHash = (shot) => {
    const crypto = require('node:crypto');
    return crypto.createHash('sha256').update(ckpt.stableStringify({
      assetPath: shot.gradedAssetPath || shot.assetPath,
      assetType: shot.assetType, dur: shot.dur,
      title: shot.title, sub: shot.sub, width: 1920, height: 1080,
    })).digest('hex');
  };
  const legacyEntries = heroes.map((h, i) => ({
    planShotIndex: h.planShotIndex, shotIndex: h.shotIndex, intent: h.intent,
    intensity: h.intensity, visualIdea: h.visualIdea,
    status: i === 1 ? 'generated' : 'validated', reason: '', attempts: 1,
    planHash: ckpt.heroPlanHash(h, CONCEPT),
    shotHash: legacyHash(freshShots[h.shotIndex]),
    hash: ckpt.componentHash(GOOD_CODE), code: GOOD_CODE,
  }));
  const resumeShots = makeShots().map((s) => ({ ...s, title: '' }));

  const frozenPlan = ckpt.planHeroReuse({
    heroes: makeHeroes(), cachedHeroes: legacyEntries, concept: CONCEPT,
    shots: resumeShots, width: 1920, height: 1080, frozen: true,
  });
  assert.equal(frozenPlan.generate.length, 0, 'freeze wins over unprovable legacy hash mismatch');
  assert.equal(frozenPlan.validateOnly.length, 0, 'frozen generated hero is not re-validated');
  assert.equal(frozenPlan.reuse.length, 3);
  assert.deepEqual(frozenPlan.reuse.map((h) => h.status), ['validated', 'validated', 'validated'],
    'frozen generated reuses as validated (composition already imports it)');
  assert.ok(frozenPlan.reuse.every((h) => h.code === GOOD_CODE), 'identical TSX');

  const preFreezePlan = ckpt.planHeroReuse({
    heroes: makeHeroes(), cachedHeroes: legacyEntries, concept: CONCEPT,
    shots: resumeShots, width: 1920, height: 1080, frozen: false,
  });
  assert.equal(preFreezePlan.generate.length, 3, 'pre-freeze unprovable identity regenerates (no chunks to lose)');

  // Legacy entry whose hash still reproduces (video title stable)
  // reuses even pre-freeze.
  const stablePlan = ckpt.planHeroReuse({
    heroes: makeHeroes(), cachedHeroes: legacyEntries, concept: CONCEPT,
    shots: makeShots(), width: 1920, height: 1080, frozen: false,
  });
  assert.equal(stablePlan.generate.length, 0);
  assert.equal(stablePlan.reuse.length, 2);
  assert.equal(stablePlan.validateOnly.length, 1, 'pre-freeze generated re-validates only');
});

test('changed shot identity regenerates only that hero under freeze (asset, dur, canvas)', () => {
  const heroes = makeHeroes();
  const shots = makeShots();
  const cached = heroes.map((h) => ckpt.heroCheckpointEntry(
    { ...h, status: 'validated', code: GOOD_CODE },
    { concept: CONCEPT, shot: shots[h.shotIndex], width: 1920, height: 1080 },
  ));
  for (const mutate of [
    (s) => { s[2] = { ...s[2], assetPath: 'images/replacement.jpg' }; },
    (s) => { s[2] = { ...s[2], dur: s[2].dur + 48 }; },
    (s) => { s[2] = { ...s[2], assetType: 'video' }; },
  ]) {
    const changed = makeShots();
    mutate(changed);
    const plan = ckpt.planHeroReuse({
      heroes: makeHeroes(), cachedHeroes: cached, concept: CONCEPT,
      shots: changed, width: 1920, height: 1080, frozen: true,
    });
    assert.deepEqual(plan.generate.map((h) => h.planShotIndex), [2], 'only the changed shot re-authors');
    assert.equal(plan.reuse.length, 2);
  }
  const canvasPlan = ckpt.planHeroReuse({
    heroes: makeHeroes(), cachedHeroes: cached, concept: CONCEPT,
    shots: makeShots(), width: 1080, height: 1920, frozen: true,
  });
  assert.equal(canvasPlan.generate.length, 3, 'canvas change re-authors (components baked for 1920x1080)');
});
