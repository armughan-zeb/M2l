'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
delete process.env.OPENROUTER_API_KEY;
const {mapLimit} = require('../lib/parallel');
const {plan, enforceVariety, COMPONENTS, BACKGROUNDS} = require('../adapters/adaptiveExplainer');
const {generateAdaptiveScriptParallel, adaptiveSectionPlans} = require('../adapters/script');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'adaptive-pro-'));

test('mapLimit overlaps, caps concurrency, preserves order, settles failures', async () => {
  let inFlight = 0, max = 0;
  const {results, stats} = await mapLimit([30, 5, 20, 5, 15, 5], 3, async ms => {
    inFlight++; max = Math.max(max, inFlight);
    await sleep(ms); inFlight--;
    if (ms === 20) throw new Error('boom');
    return ms;
  });
  assert.equal(max, 3);
  assert.equal(stats.maxInFlight, 3);
  assert.deepEqual(results.map(r => r.status),
    ['fulfilled', 'fulfilled', 'rejected', 'fulfilled', 'fulfilled', 'fulfilled']);
  assert.deepEqual(results.filter(r => r.status === 'fulfilled').map(r => r.value),
    [30, 5, 5, 15, 5]);
});

function scenes(n) {
  return Array.from({length: n}, (_, i) => ({
    from: i * 90, end: (i + 1) * 90, text: 'Beat number ' + i + ' explains a step.',
    words: [{text: 'Beat', at: i * 90}, {text: 'step', at: i * 90 + 40}]
  }));
}

test('plan designs batches in parallel, retries a failed batch, enforces variety', async () => {
  const workDir = tmp();
  const list = scenes(12); // 3 batches of 4
  let inFlight = 0, max = 0, calls = 0;
  const inferFn = async req => {
    const call = ++calls; inFlight++; max = Math.max(max, inFlight);
    await sleep(40); inFlight--;
    const input = JSON.parse(req.messages.at(-1).content);
    if (call === 2) throw new Error('worker hiccup'); // one batch fails once
    return {beats: input.beats.map(b => ({
      id: b.id, component: 'hero', background: 'mesh-gradient', accent: '#5EEAD4',
      visual: 'beat ' + b.id,
      layers: [
        {type: 'text', text: 'STEP ' + b.id, x: 50, y: 30, w: 70, h: 16,
         color: '#FFFFFF', motion: 'pop', cue: 0},
        {type: 'rect', x: 50, y: 62, w: 60, h: 22, color: '#1E3A5F',
         motion: 'grow', cue: 1}
      ]}))};
  };
  const stats = await plan({jobId: 'pro-plan', title: 'Notion tips'}, list,
    {mode: 'shorts', width: 1080, height: 1920}, workDir, {inferFn});
  assert.ok(max > 1, 'design batches overlapped, max in flight ' + max);
  assert.equal(stats.batches, 3);
  // Persistent inference retry absorbs the hiccup inside inferWithMuse,
  // so no outer batch retry round is needed anymore.
  assert.equal(stats.retriedBatches, 0);
  assert.ok(stats.maxInFlight > 1);
  // Variety: Muse returned hero/mesh-gradient for every beat.
  for (let i = 1; i < list.length; i++)
    assert.notEqual(list[i].component, list[i - 1].component, 'no consecutive component repeat');
  assert.equal(new Set(list.map(s => s.background)).size, list.length, 'backgrounds unique');
  assert.ok(list.every(s => COMPONENTS.includes(s.component)));
  // Cache resume: second plan asks nothing new.
  let asked = 0;
  const stats2 = await plan({jobId: 'pro-plan', title: 'Notion tips'}, scenes(12),
    {mode: 'shorts', width: 1080, height: 1920}, workDir,
    {inferFn: async () => { asked++; throw new Error('must not ask'); }});
  assert.equal(asked, 0);
  assert.equal(stats2.cachedBatches, 3);
});

test('enforceVariety rotates duplicates and fills invalid values', () => {
  const list = scenes(14).map(s => ({...s, component: 'hero', background: 'rings'}));
  list[3].component = 'bogus'; list[3].background = 'bogus';
  enforceVariety(list);
  for (let i = 1; i < list.length; i++) assert.notEqual(list[i].component, list[i - 1].component);
  assert.equal(new Set(list.map(s => s.background)).size, 14);
  assert.ok(list.every(s => /^#[0-9a-f]{6}$/i.test(s.accent)));
  assert.ok(BACKGROUNDS.length >= 12 && COMPONENTS.length >= 12);
});

test('adaptive long script sections write in parallel, order + budgets preserved', async () => {
  const job = {jobId: 'pro-script', title: 'Slack workflows',
    productionEngine: 'adaptive-explainer', targetDurationMinutes: 3};
  const plans = adaptiveSectionPlans(job);
  assert.equal(plans.reduce((a, p) => a + p.words, 0), 555, 'budgets sum to 185wpm target');
  let inFlight = 0, max = 0, calls = 0;
  const inferFn = async req => {
    const call = ++calls; inFlight++; max = Math.max(max, inFlight);
    await sleep(35); inFlight--;
    const user = req.messages.at(-1).content;
    const label = /YOUR SECTION: ([^—]+)—/.exec(user)[1].trim();
    if (label === 'step two' && call <= plans.length) throw new Error('section hiccup');
    return Array.from({length: 30}, (_, i) => label.replace(/\s/g, '') + i).join(' ') + '.';
  };
  const out = await generateAdaptiveScriptParallel(job, tmp(), {inferFn});
  assert.ok(max > 1 && max <= 4, 'sections overlapped within pool cap, max ' + max);
  // Section hiccup absorbed by persistent inference retry.
  assert.equal(out.parallel.retried, 0);
  assert.deepEqual(out.sections.map(s => s.label), plans.map(p => p.label));
  const positions = plans.map(p => out.scriptText.indexOf(p.label.replace(/\s/g, '') + '0'));
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, 'script order deterministic');
});

test('speech.py synthesizes sentence takes in parallel, order preserved', async () => {
  const {execFile} = require('node:child_process');
  const base = tmp(), root = path.join(base, 'job');
  fs.mkdirSync(root);
  const fakeTts = path.join(base, 'fake-tts.py');
  fs.writeFileSync(fakeTts, `#!/usr/bin/env python3
import math, struct, sys, time, wave
time.sleep(0.25)
args = sys.argv[1:]
out = args[args.index('--output') + 1]
text = sys.stdin.read()
seconds = max(0.3, len(text.split()) / 3.0)
rate = 24000
frames = b''.join(struct.pack('<h', int(8000 * math.sin(2 * math.pi * 220 * i / rate)))
                  for i in range(int(seconds * rate)))
with wave.open(out, 'wb') as w:
    w.setparams((1, 2, rate, 0, 'NONE', ''))
    w.writeframes(frames)
`);
  fs.chmodSync(fakeTts, 0o755);
  const script = Array.from({length: 8}, (_, i) =>
    Array.from({length: 12}, (_, j) => 's' + i + 'w' + j).join(' ') + '.').join(' ');
  fs.writeFileSync(path.join(root, 'request.json'),
    JSON.stringify({script, voice: 'fake', minimumSeconds: 10, version: 1}));
  const started = Date.now();
  await new Promise((resolve, reject) => execFile('python3',
    [path.join(__dirname, '..', 'skills', 'adaptive-explainer', 'speech.py'), root, 'ffmpeg', fakeTts],
    e => e ? reject(e) : resolve()));
  const receipt = JSON.parse(fs.readFileSync(path.join(root, 'timings.json'), 'utf8'));
  assert.equal(receipt.parallel.workers, 4);
  assert.ok(receipt.parallel.maxInFlight > 1, 'TTS overlapped: ' + receipt.parallel.maxInFlight);
  assert.equal(receipt.words[0].text, 's0w0');
  assert.equal(receipt.words.at(-1).text, 's7w11.');
});


test('design seed varies palette/component rotation across videos', () => {
  const {designSeed} = require('../adapters/adaptiveExplainer');
  const a = designSeed({title: 'Notion database views', jobId: 'a'});
  const b = designSeed({title: 'Figma components', jobId: 'b'});
  assert.notEqual(a % COMPONENTS.length, b % COMPONENTS.length);
});

test('plan validates beats before caching, recovers malformed batch via retry, and disambiguates parallel visual strings', async () => {
  const workDir = tmp();
  const list = scenes(8); // 2 batches of 4
  let firstBatchAttempts = 0;
  const inferFn = async req => {
    const input = JSON.parse(req.messages.at(-1).content);
    const isFirstBatch = input.beats[0].id === 0;
    if (isFirstBatch) firstBatchAttempts++;
    if (isFirstBatch && firstBatchAttempts === 1) {
      // Malformed layer type on attempt 1: must NOT be written to cache, must trigger retry.
      return {beats: input.beats.map(b => ({
        id: b.id, component: 'hero', background: 'mesh-gradient', accent: '#5EEAD4',
        visual: 'Shared parallel visual',
        layers: [{type: 'iframe', x: 50, y: 50, w: 50, h: 50, color: '#FFFFFF', motion: 'pop', cue: 0}]
      }))};
    }
    return {beats: input.beats.map(b => ({
      id: b.id, component: COMPONENTS[b.id % COMPONENTS.length], background: BACKGROUNDS[b.id % BACKGROUNDS.length], accent: '#5EEAD4',
      // Deliberately return the same visual summary across parallel batches
      visual: 'Shared parallel visual',
      layers: [
        {type: 'text', text: 'BEAT ' + b.id, x: 50, y: 25 + (b.id % 5) * 4, w: 70, h: 16, color: '#FFFFFF', motion: 'pop', cue: 0},
        {type: 'rect', x: 50, y: 65, w: 50 + b.id, h: 20, color: '#1E3A5F', motion: 'grow', cue: 1}
      ]
    }))};
  };
  const stats = await plan({jobId: 'pro-validate-before-cache', title: 'Vidnets Automation'}, list,
    {mode: 'shorts', width: 1080, height: 1920}, workDir, {inferFn});
  assert.equal(firstBatchAttempts, 2, 'malformed batch must be retried rather than cached');
  // Persistent inference retry absorbs the hiccup inside inferWithMuse,
  // so no outer batch retry round is needed anymore.
  assert.equal(stats.retriedBatches, 0);
  assert.equal(new Set(list.map(s => s.visual.toLowerCase())).size, list.length, 'disambiguated visuals remain unique');
});
