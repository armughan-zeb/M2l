'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {execFile} = require('node:child_process');
delete process.env.OPENROUTER_API_KEY;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adaptive-speech-'));
process.env.MUSE_WORK_ROOT = dir;
const {timedNarration} = require('../lib/animatedPresenter');
const styles = require('../lib/videoStyle');

// Fake Muse TTS: a sine tone whose duration is words/3.0s at speed 100 and
// scales inverse to speed, like the real voice. Logs every speed tried.
function makeFakeTts(logFile) {
  const fakeTts = path.join(path.dirname(logFile), 'fake-tts.py');
  fs.writeFileSync(fakeTts, `#!/usr/bin/env python3
import math, struct, sys, wave
args = sys.argv[1:]
speed = int(args[args.index('--speed') + 1])
out = args[args.index('--output') + 1]
text = sys.stdin.read()
with open(${JSON.stringify(logFile)}, 'a') as f:
    f.write(str(speed) + '\\n')
seconds = max(0.3, len(text.split()) / 3.0 * 100 / speed)
rate = 24000
frames = b''.join(struct.pack('<h', int(8000 * math.sin(2 * math.pi * 220 * i / rate)))
                  for i in range(int(seconds * rate)))
with wave.open(out, 'wb') as w:
    w.setparams((1, 2, rate, 0, 'NONE', ''))
    w.writeframes(frames)
`);
  fs.chmodSync(fakeTts, 0o755);
  return fakeTts;
}

function runSpeech(script, minimumSeconds) {
  const base = fs.mkdtempSync(path.join(dir, 'speech-'));
  const root = path.join(base, 'job');
  fs.mkdirSync(root);
  const logFile = path.join(base, 'speeds.log');
  const fakeTts = makeFakeTts(logFile);
  fs.writeFileSync(path.join(root, 'request.json'),
    JSON.stringify({script, voice: 'fake-voice', minimumSeconds, version: 1}));
  fs.writeFileSync(logFile, '');
  return new Promise(resolve => {
    execFile('python3', [path.join(__dirname, '..', 'skills', 'adaptive-explainer', 'speech.py'),
      root, 'ffmpeg', fakeTts], (error, stdout, stderr) => {
      const timings = path.join(root, 'timings.json');
      resolve({error, stderr,
        receipt: fs.existsSync(timings) ? JSON.parse(fs.readFileSync(timings, 'utf8')) : null,
        speeds: fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(Number)});
    });
  });
}
const sentences = (count, wordsEach) => Array.from({length: count},
  (_, i) => Array.from({length: wordsEach}, (_, j) => 'w' + i + 'x' + j).join(' ') + '.').join(' ');

test('small deficit is rescued by one computed speed below 100, never failing', async () => {
  // 84 words = 28.0s at speed 100 (plus gaps), floor 30s: computed ~94.
  const {error, receipt, speeds} = await runSpeech(sentences(7, 12), 30);
  assert.equal(error, null);
  assert.ok(receipt.duration >= 30, 'duration ' + receipt.duration);
  assert.ok(receipt.speed < 100 && receipt.speed >= 84, 'speed ' + receipt.speed);
  const tried = [...new Set(speeds)];
  assert.deepEqual(tried.slice(0, 2), [106, 100]);
  assert.equal(tried.length, 3, 'one computed rescue step, no blind ladder');
  assert.equal(receipt.attempts.length, 3);
  assert.ok(receipt.attempts[1].duration < 30);
});

test('large deficit proceeds with labelled shortfall, never below floor 84', async () => {
  // 30 words = ~10s, floor 30s: computed speed ~33, far under the floor.
  // Documentary fallback: ship the measured track, record the shortfall.
  const {error, receipt, speeds} = await runSpeech(sentences(3, 10), 30);
  assert.equal(error, null);
  assert.ok(receipt.duration > 9 && receipt.duration < 12, receipt.duration);
  assert.equal(receipt.speed, 100);
  assert.equal(receipt.minimumSeconds, 30);
  assert.equal(receipt.metMinimum, false);
  assert.ok(receipt.shortfallSeconds > 18, receipt.shortfallSeconds);
  assert.ok(speeds.every(s => s >= 84), 'speeds ' + speeds);
});

const job = {jobId: 'ad-rescue', title: 'Rescue', productionEngine: 'adaptive-explainer',
  videoMode: 'shorts', targetDurationMinutes: 1};
const words = n => Array.from({length: n}, (_, i) => 'word' + i).join(' ') + '.';

test('multi-round expansion targets measured pace until speech passes, restart-safe', async () => {
  const workDir = fs.mkdtempSync(path.join(dir, 'rounds-'));
  const initial = words(60); // measured 20s of 30s -> pace 3.0, needed 90, target 97
  let inferCalls = 0;
  const payloads = [];
  const options = {
    narrateFn: async ({script}) => {
      const n = script.trim().split(/\s+/).length;
      if (inferCalls < 2) throw Object.assign(new Error('short'),
        {code: 'SHORT_SPEECH', measuredSeconds: 20 + inferCalls * 4, minimumSeconds: 30});
      return {duration: 30.5, words: [{text: 'word0', start: 0, end: 1}], speed: 94, hash: 'h'};
    },
    inferFn: async req => {
      inferCalls++;
      const payload = JSON.parse(req.messages.at(-1).content);
      payloads.push(payload);
      return words(payload.targetWords); // meets target, still short in round 1
    }
  };
  const request = {script: initial, voice: styles.ADAPTIVE_VOICE, minimumSeconds: 30,
    workDir, engine: 'adaptive-explainer'};
  const speech = await timedNarration(job, request, options);
  assert.ok(speech.duration >= 30);
  assert.equal(inferCalls, 2, 'two expansion rounds');
  assert.equal(payloads[0].measuredSeconds, 20);
  assert.equal(payloads[0].neededWords, 90);
  assert.equal(payloads[0].targetWords, 97);
  assert.ok(payloads[1].targetWords > payloads[0].targetWords, 'round 2 aims higher');
  const record = JSON.parse(fs.readFileSync(path.join(workDir, 'adaptive-expansion.json'), 'utf8'));
  assert.equal(record.rounds.length, 2);
  // Restart: same request resumes from persisted rounds, no new inference.
  await timedNarration(job, request, options);
  assert.equal(inferCalls, 2);
});

test('undershot expansion is retried before narrating', async () => {
  const workDir = fs.mkdtempSync(path.join(dir, 'undershot-'));
  const initial = words(60);
  let inferCalls = 0;
  const narrated = [];
  const options = {
    narrateFn: async ({script}) => {
      narrated.push(script.trim().split(/\s+/).length);
      const n = narrated.at(-1);
      if (n < 90) throw Object.assign(new Error('short'),
        {code: 'SHORT_SPEECH', measuredSeconds: n / 3, minimumSeconds: 30});
      return {duration: n / 3, words: [{text: 'word0', start: 0, end: 1}], speed: 100, hash: 'h'};
    },
    inferFn: async req => {
      inferCalls++;
      const payload = JSON.parse(req.messages.at(-1).content);
      return words(inferCalls === 1 ? 70 : payload.targetWords); // first undershoots needed 90
    }
  };
  await timedNarration(job, {script: initial, voice: styles.ADAPTIVE_VOICE,
    minimumSeconds: 30, workDir, engine: 'adaptive-explainer'}, options);
  assert.equal(inferCalls, 2, 'undershot expansion retried');
  assert.ok(!narrated.includes(70), 'undershot script never narrated');
});

test('expansion still short after bounded rounds proceeds with best speech', async () => {
  const workDir = fs.mkdtempSync(path.join(dir, 'fail-'));
  let inferCalls = 0;
  const options = {
    narrateFn: async ({script, minimumSeconds}) => {
      const n = script.trim().split(/\s+/).length;
      if (!minimumSeconds) return {duration: 26, words: [{text: 'word0', start: 0, end: 1}], speed: 100, hash: 'h'};
      throw Object.assign(new Error('short'),
        {code: 'SHORT_SPEECH', measuredSeconds: 20 + inferCalls * 2, minimumSeconds: 30});
    },
    inferFn: async req => {
      inferCalls++;
      return words(JSON.parse(req.messages.at(-1).content).targetWords);
    }
  };
  const speech = await timedNarration(job, {script: words(60), voice: styles.ADAPTIVE_VOICE,
    minimumSeconds: 30, workDir, engine: 'adaptive-explainer'}, options);
  assert.equal(inferCalls, 3, 'bounded at 3 rounds');
  assert.equal(speech.duration, 26);
  assert.equal(speech.metMinimum, false);
  assert.equal(speech.shortfallSeconds, 4);
});

test('short receipt is accepted from cache by narrate validation', async () => {
  // Cache read path: duration below minimum is valid when hash/voice check out.
  const adapter = require('../adapters/adaptiveExplainer');
  const crypto = require('node:crypto');
  const workDir = fs.mkdtempSync(path.join(dir, 'cache-'));
  const script = 'Short cached narration proceeds.';
  const voice = styles.ADAPTIVE_VOICE;
  const request = {script, voice, minimumSeconds: 30, version: 1};
  const key = crypto.createHash('sha256').update(JSON.stringify(request)).digest('hex');
  const speechDir = path.join(workDir, 'adaptive-speech', key);
  fs.mkdirSync(speechDir, {recursive: true});
  const wav = Buffer.from('fake-wav-bytes');
  fs.writeFileSync(path.join(speechDir, 'speech.wav'), wav);
  fs.writeFileSync(path.join(speechDir, 'timings.json'), JSON.stringify({
    voice, speed: 100, duration: 12.5, minimumSeconds: 30, metMinimum: false,
    shortfallSeconds: 17.5, words: [{text: 'Short', start: 0, end: 1}],
    hash: crypto.createHash('sha256').update(wav).digest('hex')}));
  const speech = await adapter.narrate({workDir, script, voice, minimumSeconds: 30});
  assert.equal(speech.duration, 12.5);
  assert.equal(speech.metMinimum, false);
  assert.equal(speech.shortfallSeconds, 17.5);
});

test('adaptive section budgets sum exactly to target and reach the prompt', () => {
  const script = require('../adapters/script');
  for (const target of [93, 185, 370, 925, 1850]) {
    const budgets = script.adaptiveSectionBudgets(target);
    assert.equal(budgets.reduce((sum, x) => sum + x.words, 0), target);
    assert.ok(budgets.every(x => x.words >= 1));
  }
  const msgs = script.buildScriptMessages({jobId: 'ad-budget', title: 'Long VO',
    productionEngine: 'adaptive-explainer', videoMode: 'long', targetDurationMinutes: 5});
  assert.match(msgs[0].content, /section by section to these word budgets/);
  assert.match(msgs[0].content, /hook 74 words/);
  assert.match(msgs[0].content, /close 74 words/);
});

test.after(() => fs.rmSync(dir, {recursive: true, force: true}));
