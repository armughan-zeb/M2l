'use strict';
// Director edit (Dec 27 2026): LLM blueprint + bespoke hero components,
// balanced budget, validation + per-shot fallback, flag off = old path.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const director = require('../lib/directorEdit');
const { generateEditorialCompositionTsx } = require('../lib/documentaryEditor');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'director-edit-'));

test('hero budget scales with duration and caps at 12', () => {
  assert.equal(director.heroBudget(60, 30), 4);
  assert.equal(director.heroBudget(150, 40), 6);
  assert.equal(director.heroBudget(360, 60), 8);
  assert.equal(director.heroBudget(600, 90), 10);
  assert.equal(director.heroBudget(3600, 400), 12);
  assert.equal(director.heroBudget(600, 9), 3); // shot-count cap
});

test('flag off only via explicit kill-switch', () => {
  assert.equal(director.directorEnabled({}), true);
  assert.equal(director.directorEnabled({ MUSE_DOCUMENTARY_DIRECTOR: '0' }), false);
  assert.equal(director.directorEnabled({ MUSE_DOCUMENTARY_DIRECTOR: 'off' }), false);
  assert.equal(director.directorEnabled({ MUSE_DOCUMENTARY_DIRECTOR: '1' }), true);
});

test('hero candidates prefer hook, numbers, closing; no adjacency', () => {
  const shots = Array.from({ length: 20 }, (_, i) => ({ title: `plain ${i}`, sub: '', layout: 'media_hold' }));
  shots[5] = { title: 'Born in 1964', sub: '', layout: 'media_hold' };
  shots[12] = { title: '5,000 tons moved', sub: '', layout: 'stat_counter' };
  const picked = director.selectHeroCandidates(shots, 4);
  assert.ok(picked.includes(0));
  assert.ok(picked.includes(19));
  assert.ok(picked.includes(5) || picked.includes(12));
  for (let i = 1; i < picked.length; i += 1) assert.ok(picked[i] - picked[i - 1] > 1);
});

test('blueprint normalization drops invalid, duplicate and repeat ideas', () => {
  const raw = {
    heroes: [
      { shotIndex: 0, intent: 'hook', visualIdea: 'Newspaper front page zoom into headline', onScreenText: 'HOOK 1964', data: { year: '1964' }, mediaNeed: 'palace facade', zone: 'center' },
      { shotIndex: 0, intent: 'hook', visualIdea: 'Duplicate index idea here', onScreenText: 'x' },
      { shotIndex: 99, intent: 'number', visualIdea: 'Not a candidate idea', onScreenText: 'x' },
      { shotIndex: 4, intent: 'bogus', visualIdea: 'Newspaper front page zoom into the headline', onScreenText: 'y' },
      { shotIndex: 8, intent: 'closing', visualIdea: 'Family tree branches grow across palace photo', onScreenText: 'The quiet pillar' },
    ],
  };
  const { heroes, dropped } = director.normalizeBlueprint(raw, {
    candidateIndices: [0, 4, 8],
    budget: 4,
    recentIdeas: [],
  });
  assert.equal(heroes.length, 2);
  assert.equal(dropped.length, 3);
  assert.equal(heroes[0].onScreenText.includes('HOOK'), false); // beat label stripped
  assert.equal(heroes[0].data.year, '1964');

  const repeat = director.normalizeBlueprint(
    { heroes: [{ shotIndex: 0, intent: 'hook', visualIdea: 'Newspaper front page zoom into headline', onScreenText: 'x' }] },
    { candidateIndices: [0], budget: 2, recentIdeas: ['Newspaper front page zoom into the headline'] }
  );
  assert.equal(repeat.heroes.length, 0);
  assert.match(repeat.dropped[0].reason, /repeat/);
});

test('anti-repeat history round-trips per channel', () => {
  const dir = tmp();
  const file = director.directorHistoryPath('Crown Zone', dir);
  director.appendDirectorHistory(file, ['Idea one grows branches']);
  director.appendDirectorHistory(file, ['Idea two stacks coins']);
  assert.deepEqual(director.readDirectorHistory(file), ['Idea one grows branches', 'Idea two stacks coins']);
  assert.equal(director.isRepeatIdea('Idea one grows branches today', director.readDirectorHistory(file)), true);
});

const GOOD_CODE = `import React from "react";
import { AbsoluteFill, Img, interpolate, staticFile, useCurrentFrame } from "remotion";
export const HeroScene: React.FC<any> = (props) => {
  const frame = useCurrentFrame();
  const scale = interpolate(frame, [0, props.durationInFrames], [1.1, 1]);
  const opacity = interpolate(frame, [0, 18], [0, 1], { extrapolateRight: "clamp" });
  const lineW = interpolate(frame, [4, 28], [0, 100], { extrapolateRight: "clamp" });
  const count = Math.round(interpolate(frame, [16, 70], [0, 1964], { extrapolateRight: "clamp" }));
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
        <div style={{ color: "#e8e2d4", fontFamily: props.fonts?.body, fontSize: 29, marginTop: 18 }}>Year {count.toLocaleString("en-US")}</div>
        <div style={{ marginTop: 16, height: 9, width: "55%", background: "rgba(255,255,255,0.14)" }}>
          <div style={{ height: "100%", width: \`\${(count / 1964) * 100}%\`, background: "#d4a017" }} />
        </div>
      </div>
      <svg style={{ position: "absolute", right: 84, bottom: 76 }} width="240" height="130">
        <path d="M0 118 L70 44 L138 84 L240 12" stroke="#d4a017" fill="none" strokeWidth="3" />
        <circle cx="240" cy="12" r="6" fill="#d4a017" />
      </svg>
      <div style={{ position: "absolute", right: 64, top: 52, color: "#e8e2d4", fontFamily: props.fonts?.mono, fontSize: 14, letterSpacing: 3 }}>PLATE ONE</div>
    </AbsoluteFill>
  );
};
`;
test('static scan accepts clean component, rejects dangerous code', () => {
  assert.equal(director.staticScanComponent(GOOD_CODE).ok, true);
  for (const bad of [
    GOOD_CODE.replace('useCurrentFrame()', 'fetch("x")'),
    `import fs from "fs";\n${GOOD_CODE}`,
    GOOD_CODE.replace('HeroScene', 'NotHero'),
    `${GOOD_CODE}\nconst x = process.env.SECRET;`,
    `${GOOD_CODE}\nconst u = "https://evil.example/x.png";`,
  ]) {
    assert.equal(director.staticScanComponent(bad).ok, false, bad.slice(0, 60));
  }
});

test('codegen: parallel, retry with error feedback, fallback disclosed', async () => {
  const heroes = [0, 4, 8].map((shotIndex) => ({
    shotIndex, intent: 'hook', visualIdea: `idea ${shotIndex}`, onScreenText: 'T', data: {}, zone: 'center',
  }));
  const shots = Array.from({ length: 10 }, () => ({ assetType: 'image', title: 't', sub: 's', dur: 192 }));
  let calls = 0;
  const ALT_GOOD_CODE = `import React from "react";
import { AbsoluteFill, OffthreadVideo, interpolate, staticFile, useCurrentFrame } from "remotion";
export const HeroScene: React.FC<any> = (props) => {
  const frame = useCurrentFrame();
  const scale = interpolate(frame, [0, props.durationInFrames], [1.0, 1.08]);
  const barW = interpolate(frame, [6, 40], [0, 88], { extrapolateRight: "clamp" });
  const op = interpolate(frame, [0, 16], [0, 1], { extrapolateRight: "clamp" });
  return (
    <AbsoluteFill style={{ background: "#0D1117", overflow: "hidden" }}>
      <OffthreadVideo
        src={staticFile(props.assetPath)}
        muted
        style={{
          width: "100%",
          height: "100%",
          objectFit: "cover",
          transform: \`scale(\${scale})\`,
          filter: "contrast(1.1)",
        }}
      />
      <div style={{ position: "absolute", bottom: "12%", left: "6%", width: 720, opacity: op, borderLeft: "4px solid #d4a017", padding: 24 }}>
        <div style={{ color: "#d4a017", fontFamily: props.fonts?.mono, fontSize: 14, letterSpacing: 3 }}>DISPATCH LOG</div>
        <div style={{ color: "#ffffff", fontFamily: props.fonts?.display, fontSize: 72 }}>{props.title}</div>
        <div style={{ color: "#e8e2d4", fontFamily: props.fonts?.body, fontSize: 22 }}>{Math.round(barW)}% COMPLETE</div>
        <div style={{ marginTop: 12, height: 8, width: \`\${barW}%\`, background: "#d4a017" }} />
      </div>
      <div style={{ position: "absolute", bottom: "6%", right: "6%", color: "#e8e2d4", fontFamily: props.fonts?.mono, fontSize: 13 }}>END PLATE</div>
      <div style={{ position: "absolute", top: "6%", left: "6%", width: 120, height: 2, background: "#d4a017" }} />
      <div style={{ position: "absolute", top: "6%", right: "6%", width: 2, height: 80, background: "#d4a017" }} />
    </AbsoluteFill>
  );
};
`;
  const infer = async ({ messages }) => {
    calls += 1;
    const user = messages[1].content;
    if (user.includes('idea 4') && !messages[0].content.includes('previous attempt')) {
      return { data: 'not code at all' };
    }
    if (user.includes('idea 8')) throw new Error('pool timeout');
    return { data: user.includes('idea 4') ? ALT_GOOD_CODE : GOOD_CODE };
  };
  const { heroes: out } = await director.generateHeroComponents({
    heroes, shots, visualDNA: {}, width: 1920, height: 1080,
    infer, projectDir: tmp(), concurrency: 3, timeoutMs: 5000,
    compileCheck: () => ({ ok: true }),
  });
  const byIndex = Object.fromEntries(out.map((h) => [h.shotIndex, h]));
  assert.equal(byIndex[0].status, 'generated');
  assert.equal(byIndex[0].attempts, 1);
  assert.equal(byIndex[4].status, 'generated'); // retry fixed it
  assert.equal(byIndex[4].attempts, 2);
  assert.equal(byIndex[8].status, 'fallback');
  assert.match(byIndex[8].reason, /pool timeout/);
  assert.ok(calls >= 5);
});

test('codegen timeout falls back instead of stalling', async () => {
  const heroes = [{ shotIndex: 0, intent: 'hook', visualIdea: 'slow idea', onScreenText: 'T', data: {}, zone: 'center' }];
  const shots = [{ assetType: 'image', title: 't', dur: 192 }];
  const infer = () => new Promise(() => {}); // never answers
  const started = Date.now();
  const { heroes: out } = await director.generateHeroComponents({
    heroes, shots, visualDNA: {}, width: 1920, height: 1080,
    infer, projectDir: tmp(), concurrency: 1, timeoutMs: 50,
    compileCheck: () => ({ ok: true }),
  });
  assert.equal(out[0].status, 'fallback');
  assert.match(out[0].reason, /timed out/);
  assert.ok(Date.now() - started < 5000);
});

test('still validation: runtime failure falls back per hero only', async () => {
  const dir = tmp();
  const projectDir = path.join(dir, 'project');
  fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
  const heroes = [0, 4].map((shotIndex) => ({
    shotIndex, intent: 'hook', visualIdea: `idea ${shotIndex}`, onScreenText: 'T',
    data: {}, zone: 'center', status: 'generated', code: GOOD_CODE,
  }));
  const shots = Array.from({ length: 6 }, () => ({ assetType: 'image', assetPath: 'images/a.jpg', title: 't', dur: 96 }));
  const result = await director.validateHeroComponents({
    heroes, shots, visualDNA: {}, width: 1920, height: 1080,
    projectDir, stillDir: path.join(dir, 'stills'),
    bundleFn: async () => ({ serveUrl: 'x', dispose() {} }),
    renderStillFn: async ({ frame, output }) => {
      if (frame >= 96) throw new Error('component crashed');
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.writeFileSync(output, Buffer.alloc(4096, 7));
    },
  });
  assert.equal(result.heroes[0].status, 'validated');
  assert.equal(result.heroes[0].stillPaths.length, 3);
  assert.equal(result.heroes[1].status, 'fallback');
  assert.match(result.heroes[1].reason, /still validation/);
  assert.ok(fs.existsSync(path.join(projectDir, 'src', 'director', 'Hero0.tsx')));
});

test('composition: director scene replaces shot; absent = identical old path', () => {
  const shots = [0, 1].map((i) => ({
    from: i * 192, dur: 192, assetType: 'image', assetPath: `images/shot-${i}.jpg`,
    title: `Title ${i}`, sub: 'sub', layout: 'media_hold', motion: 'static', transition: 'cut',
  }));
  const base = { topicTag: 'TEST', headerText: 'Test', shots, captionsEnabled: true, preserveExplicitLayouts: true };
  const withoutDirector = generateEditorialCompositionTsx(base);
  const withEmpty = generateEditorialCompositionTsx({ ...base, directorScenes: {} });
  assert.equal(withEmpty, withoutDirector);
  const withDirector = generateEditorialCompositionTsx({
    ...base,
    directorScenes: { 0: { assetPath: 'images/shot-0.jpg', assetType: 'image', title: 'Hero', data: {}, durationInFrames: 192 } },
  });
  assert.match(withDirector, /DirectorHero0/);
  assert.match(withDirector, /from "\.\/director\/Hero0"/);
  assert.equal((withDirector.match(/<Shot /g) || []).length, 1); // other shot untouched
});
