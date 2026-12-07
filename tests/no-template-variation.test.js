'use strict';

/**
 * No-template variation tests (Nov 30 2026 user order: videos must NOT look
 * templated — same text, same text position, same timings, same generic
 * script, same script structure, same motion graphics, same pacing — and
 * NEVER render a beat/section label on screen; the word "hook" in a motion
 * graphic signals AI).
 *
 * Pins three properties:
 *  (a) two different titles yield visibly different themes,
 *  (b) no rendered/frame text contains any beat label, on either render
 *      path (Remotion composition and ffmpeg ASS captions),
 *  (c) script structures differ across topics.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const editor = require('../lib/documentaryEditor');
const hybrid = require('../lib/hybridRender');
const variation = require('../lib/variation');
const scriptAdapter = require('../adapters/script');
const documentary = require('../adapters/documentary');

const BEAT_LABEL_PATTERN = /\b(HOOK|BACKGROUND|DEVELOPMENT|IMPACT|CLOSING)\b/;

const TITLES = [
  'Hoover Dam: how it was built',
  'Robbing Big Banks With Jason and Lucia',
  'The Work Behind Restoring a Railway Track After an Accident',
  'Marias Pass: Winter on the High Line',
  "Japan's Miracle Line",
  'When Structures Fail: The Bridge That Fell',
  'Vanished at Sea: The Lost Expedition',
  'Why GTA 6 NPCs Feel Unbelievably Real',
];

function dnaForTitle(title, jobId) {
  return editor.synthesizeUniqueDesignSystem({
    job: { jobId, title, channel: { id: 'ch1', name: 'VI Explainers' } },
    topicTag: 'DOCUMENTARY',
    recentHistory: [],
  });
}

test('no-template (a): different titles yield visibly different themes', () => {
  const dnas = TITLES.map((title, i) => dnaForTitle(title, `t_no_template_${i}`));

  // Theme ids: at least 6 of 8 distinct.
  const themeIds = new Set(dnas.map((d) => d.themeId));
  assert.ok(themeIds.size >= 6, `expected >=6 distinct themeIds, got ${themeIds.size}: ${[...themeIds].join(', ')}`);

  // Fonts and hues spread out, not one bucket for the whole batch.
  assert.ok(new Set(dnas.map((d) => d.fontId)).size >= 3, 'fonts must vary across titles');
  assert.ok(new Set(dnas.map((d) => d.hueDeg)).size >= 6, 'accent hues must vary across titles');
  assert.ok(new Set(dnas.map((d) => d.styleGrammar)).size >= 3, 'style grammars must vary across titles');
  assert.ok(new Set(dnas.map((d) => d.openerLayout)).size >= 2, 'opener layouts must vary across titles');
  assert.ok(new Set(dnas.map((d) => d.pacingProfile)).size >= 2, 'pacing profiles must vary across titles');

  // No two videos share the full look (font + style + opener + pacing).
  for (let i = 0; i < dnas.length; i += 1) {
    for (let j = i + 1; j < dnas.length; j += 1) {
      const a = dnas[i];
      const b = dnas[j];
      const identical = a.fontId === b.fontId
        && a.styleGrammar === b.styleGrammar
        && a.openerLayout === b.openerLayout
        && a.pacingProfile === b.pacingProfile
        && a.hueDeg === b.hueDeg;
      assert.equal(identical, false, `titles ${i} and ${j} produced an identical look: ${a.themeId}`);
    }
  }

  // Near-duplicate titles still get different themes.
  const hooverA = dnaForTitle('Hoover Dam: how it was built', 't_hoover_a');
  const hooverB = dnaForTitle('How the Hoover Dam Was Built', 't_hoover_b');
  assert.notEqual(hooverA.themeId, hooverB.themeId, 'near-duplicate titles must not share a theme');

  // Same title + job reproduces the same theme (deterministic, re-runnable).
  const again = dnaForTitle(TITLES[0], 't_no_template_0');
  assert.equal(again.themeId, dnas[0].themeId, 'same title must reproduce the same theme');
});

test('no-template (b): beat labels never reach frame text — guard + Remotion composition', () => {
  // Guard unit checks: whole-word, case-insensitive.
  for (const label of variation.BEAT_LABELS) {
    assert.equal(variation.containsBeatLabel(label), true, label);
    assert.equal(variation.containsBeatLabel(label.toUpperCase()), true, label);
    assert.equal(variation.containsBeatLabel(`the ${label} of it`), true, label);
    assert.equal(variation.sanitizeFrameText(`the ${label} of it`).toLowerCase().includes(label), false, label);
  }
  assert.equal(variation.containsBeatLabel('Hoover Dam'), false);
  assert.equal(variation.containsBeatLabel('backgrounds'), false, 'substrings must not trip the guard');
  assert.equal(variation.sanitizeTopicTag('hook'), 'DOCUMENTARY', 'a beat label must never be a topic tag');

  // End-to-end: hostile planner text (beat words as titles/subs/labels) on
  // every graphic layout must come out clean in the generated composition.
  const hostile = (beat, layout, extra = {}) => ({
    from: 0,
    dur: 150,
    beat,
    kind: 'image',
    assetPath: 'images/shot-1.webp',
    assetType: 'image',
    title: beat.toUpperCase(),
    sub: `The ${beat} of the story`,
    layout,
    center: layout === 'chapter_slate',
    ...extra,
  });
  const tsx = editor.generateEditorialCompositionTsx({
    topicTag: 'HOOVER DAM',
    headerText: 'Hoover Dam: how it was built',
    job: { jobId: 't_no_template_tsx', title: 'Hoover Dam: how it was built', channel: { name: 'VI Explainers' } },
    preserveExplicitLayouts: true,
    shots: [
      hostile('hook', 'chapter_slate'),
      hostile('background', 'corner_ident'),
      hostile('development', 'word_highlight_marker'),
      hostile('impact', 'evidence_bracket'),
      hostile('closing', 'stat_counter', { callout: '1935' }),
      hostile('hook', 'kinetic_title'),
      hostile('background', 'outline_type'),
      hostile('development', 'impact_slab'),
      hostile('impact', 'contrast_comparison', { compareLeft: 'HOOK', compareRight: 'CLOSING' }),
      hostile('closing', 'framed_archival'),
      hostile('hook', 'data_chart', { chartData: { variant: 'editorial_bar', title: 'HOOK', items: [{ label: 'HOOK', value: '10' }, { label: 'BACKGROUND', value: '20' }] } }),
      hostile('background', 'map_route', { mapRoute: { origin: 'London', destination: 'Paris', label: 'HOOK' } }),
      hostile('development', 'process_diagram', { steps: [{ title: 'HOOK', desc: 'DEVELOPMENT' }, { title: 'IMPACT', desc: 'CLOSING' }] }),
      hostile('impact', 'chronology_timeline', { timelineEvents: [{ date: 'HOOK', label: 'BACKGROUND' }, { date: '1935', label: 'DEVELOPMENT' }] }),
    ],
  });
  // NOTE: the generated code legitimately contains the identifier
  // `BACKGROUND` (the palette constant), so the check targets rendered
  // text forms only: string literals, kicker prefixes and beat uppercasing.
  assert.doesNotMatch(tsx, /beat\.toUpperCase\(\)/, 'no beat label is ever uppercased into frame text');
  assert.doesNotMatch(tsx, /"(HOOK|BACKGROUND|DEVELOPMENT|IMPACT|CLOSING)"/, 'no beat label as a string literal');
  assert.doesNotMatch(tsx, /\/\/\s*(HOOK|BACKGROUND|DEVELOPMENT|IMPACT|CLOSING)\b/, 'no beat label after a kicker prefix');
  assert.ok(!tsx.includes('The hook of the story'), 'hostile planner sub must be sanitized');
  assert.ok(!tsx.includes('The HOOK of the story'), 'hostile planner sub must be sanitized');
  assert.match(tsx, /HOOVER DAM/, 'the topic tag replaces the beat label as the kicker, not a blank');
});

test('no-template (b): beat labels never reach frame text — ffmpeg ASS captions', async () => {
  const shot = (over = {}) => ({
    layout: 'media_hold',
    kind: 'video',
    assetPath: 'footage/shot-1.mp4',
    motion: 'static',
    transition: 'cut',
    from: 0,
    dur: 210,
    title: 'HOOK',
    sub: 'The hook of the story',
    emphasis: 'HOOK',
    beat: 'hook',
    corner: 'top_left',
    ...over,
  });
  const ass = await hybrid.buildAssDocument([
    shot({ layout: 'chapter_slate' }),
    shot({ layout: 'corner_ident', from: 210, title: 'BACKGROUND', beat: 'background' }),
    shot({ layout: 'word_highlight_marker', from: 420, title: 'DEVELOPMENT RISES', beat: 'development' }),
    shot({ layout: 'evidence_bracket', from: 630, title: 'IMPACT', beat: 'impact' }),
    shot({ layout: 'chapter_slate', from: 840, title: 'CLOSING', beat: 'closing', center: true }),
  ], 0, { topicTag: 'HOOVER DAM' });
  assert.doesNotMatch(ass, BEAT_LABEL_PATTERN, 'ASS captions must not render any beat label');
  assert.match(ass, /HOOVER DAM/, 'the topic tag replaces the beat label as the kicker, not a blank');

  // Caption position/size/fade vary per shot instead of one fixed template.
  const fades = [...ass.matchAll(/\\fad\((\d+),(\d+)\)/g)].map((m) => `${m[1]},${m[2]}`);
  assert.ok(new Set(fades).size >= 2, `caption fades must vary per shot, got only: ${[...new Set(fades)].join(' | ')}`);
});

test('no-template (c): script structures differ across topics', () => {
  const structures = TITLES.map((t) => scriptAdapter.resolveScriptStructure(t));
  const distinct = new Set(structures.map((s) => s.id));
  assert.ok(distinct.size >= 3, `expected >=3 distinct script structures, got ${distinct.size}: ${[...distinct].join(', ')}`);

  // Shares differ between structures (not one fixed 13/20/25/22/20 split).
  const hookShares = new Set(structures.map((s) => s.beats.find((b) => b.id === 'hook').share));
  assert.ok(hookShares.size >= 2, 'hook share must vary across structures');

  // At least one structure reorders the beats (not always hook first).
  assert.ok(structures.some((s) => s.beats[0].id !== 'hook' || s.beats[1].id !== 'background'),
    'at least one structure must break the fixed beat order');

  // Plans follow the resolved structure and budgets still sum exactly.
  for (const title of TITLES.slice(0, 3)) {
    const plans = scriptAdapter.scriptBeatPlans({ title, targetDurationMinutes: 10, targetWordCount: 1500 });
    assert.equal(plans.length, 5);
    assert.equal(plans.reduce((sum, p) => sum + p.words, 0), 1500);
    assert.deepEqual(plans.map((p) => p.id), scriptAdapter.resolveScriptStructure(title).beats.map((b) => b.id));
  }

  // Blank title keeps the classic arc (deterministic default).
  assert.equal(scriptAdapter.resolveScriptStructure('').id, 'classic_five');
  assert.deepEqual(
    scriptAdapter.scriptBeatPlans({ targetDurationMinutes: 10, targetWordCount: 1500 }).map((p) => p.id),
    ['hook', 'background', 'development', 'impact', 'closing'],
  );

  // Pacing varies across topics too.
  const pacings = new Set(TITLES.map((t) => variation.resolvePacingProfile(t).id));
  assert.ok(pacings.size >= 2, 'pacing profiles must vary across topics');
});

test('no-template (c): shot-plan prompt follows the per-title structure and pacing', () => {
  const title = 'Hoover Dam: how it was built';
  const structure = scriptAdapter.resolveScriptStructure(title);
  const pacing = variation.resolvePacingProfile(title);
  const msgs = documentary.buildShotsPlanMessages({
    title,
    scriptText: 'Some narration.',
    voiceDurationSec: 31.63,
    targetDurationMinutes: 1,
    channel: {},
    recentSignatures: [],
  });
  const sys = msgs[0].content;
  assert.ok(!sys.includes('hook (0-13%)'), 'the fixed 5-beat percentage split must be gone');
  assert.ok(sys.includes(structure.name), 'the prompt must name this video\'s structure');
  assert.ok(sys.includes(pacing.id), 'the prompt must name this video\'s pacing');
  assert.ok(sys.includes(`${pacing.shotSecMin}-${pacing.shotSecMax}s per shot`), 'the prompt must carry the pacing shot range');
});

test('no-template: planner-fallback shots are title-derived, never the generic five', () => {
  const fallbackA = documentary.normalizeShots([], 1800, { title: 'Hoover Dam: how it was built' });
  const fallbackB = documentary.normalizeShots([], 1800, { title: "Japan's Miracle Line" });
  assert.equal(fallbackA.length, 5);
  assert.equal(fallbackB.length, 5);
  for (const shot of [...fallbackA, ...fallbackB]) {
    assert.ok(!['THE STORY', 'ORIGINS', 'THE TURNING POINT', 'THE IMPACT', 'THE LEGACY'].includes(shot.title),
      `fallback title must not be generic: ${shot.title}`);
    assert.doesNotMatch(shot.title, BEAT_LABEL_PATTERN, 'fallback titles must not be beat labels');
  }
  assert.notDeepEqual(
    fallbackA.map((s) => s.title),
    fallbackB.map((s) => s.title),
    'different titles must get different fallback shots',
  );
  assert.ok(fallbackA.some((s) => s.title.includes('HOOVER DAM')), 'fallback titles derive from the job title');
});
