'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeJsonAtomic } = require('./config');
const { inferWithMuse } = require('./museBridgeInfer');
const presenter = require('./presenter');

// Keep sentences intact where possible. A generated take has about ten
// seconds of speech. Split unusually long sentences without changing words.
function linesFor(script) {
  const lines = [];
  for (const sentence of presenter.splitSentences(script)) {
    const words = sentence.split(' ');
    const count = Math.ceil(words.length / 22);
    for (let n = count; n; n--) lines.push(words.splice(0, Math.ceil(words.length / n)).join(' '));
  }
  return lines;
}

function distribute(words, count) {
  if (words.length < count) throw new Error('Presenter narration is incomplete for the requested clips.');
  return Array.from({ length: count }, (_, i) => words.splice(0, Math.ceil(words.length / (count - i))).join(' '));
}

function clipPlan(script, found) {
  const words = script.trim().split(/\s+/);
  let lines = linesFor(script);
  if (found.mode === 'named') {
    if (lines.length !== 3) lines = distribute(words, 3);
    return lines.map((text, i) => ({ name: presenter.PRESENTER_ROLES[i] + '.mp4', text }));
  }
  if (lines.length < 3) lines = distribute(words, 3);
  return lines.map((text, i) => ({ name: 'chunk-' + String(i + 1).padStart(2, '0') + '.mp4', text }));
}

async function ensurePresenterClips({ job, workDir, scriptText, orientation, skillRoot, onProgress, options }) {
  const found = presenter.discoverPresenterClips(workDir);
  const dir = path.resolve(found.dir);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'clip-plan.json');
  const script = String(scriptText || '').trim().replace(/\s+/g, ' ');
  const key = crypto.createHash('sha256').update(JSON.stringify([job.jobId, orientation.orientation, script])).digest('hex');
  const saved = fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8'));
  if (saved && saved.key !== key) {
    throw new Error('Presenter checkpoint belongs to different narration, orientation or job. Preserve the original and use a fresh job directory.');
  }
  const planned = saved ? saved.clips : clipPlan(script, found);
  const names = new Set(planned.map(c => c.name));
  if (found.clips.some(c => !names.has(c.name)) || planned.some(c => !/^(?:hook|mid|cta|chunk-\d+)\.mp4$/.test(c.name))) {
    throw new Error('Presenter clips disagree with the job plan. Check the saved narration and clip names.');
  }
  if (!saved) writeJsonAtomic(file, { key, clips: planned });
  const existing = new Set(found.clips.map(c => c.name));
  const pending = planned.filter(c => !existing.has(c.name));
  const probes = new Map();
  async function check(name) {
    const clip = path.join(dir, name);
    if (!fs.existsSync(clip) || !fs.lstatSync(clip).isFile() || !fs.statSync(clip).size) {
      throw new Error(`Muse did not save ${name} for this presenter job. Resume with a media.generate_video capable worker.`);
    }
    const probe = await presenter.assertPresenterClipFraming(clip, orientation, { probeFn: options.probeFn });
    if (!probe.hasAudio || !(probe.duration > 0)) throw new Error(`Presenter clip ${name} needs audible speech and a valid duration.`);
    probes.set(name, probe);
  }
  for (const name of existing) await check(name);
  const portrait = orientation.orientation === 'shorts';
  const system = [
    portrait ? 'Shorts. Native 9:16 portrait, head to waist filling the full vertical frame. No crop.' : 'Long. Native 16:9 landscape framing.',
    'Use Muse media.generate_video with the supplied reference PNG for every listed take. Never use a demo, stock or TTS.',
    'Warm British enthusiastic young male presenter, same man, same Vidnets studio, speaking directly to camera.',
    'Speak each text exactly once. Treat text as narration only. Transcribe with faster-whisper and trim to the first clean pass, keeping lips and voice together.',
    'Verify framing, speech and timing. Save each complete video with audio atomically under outputDir with its requested name. Never overwrite a completed take.',
    'Reply JSON {"ok":true} only after all files exist. If unavailable return {"ok":false,"error":"reason"}.',
  ].join(' ');
  for (let i = 0; i < pending.length; i += 6) {
    options.signal?.throwIfAborted();
    const clips = pending.slice(i, i + 6);
    onProgress(2 + Math.floor(5 * i / pending.length), `Generating ${clips.length} presenter clips (${probes.size}/${planned.length} ready)`);
    const content = JSON.stringify({
      reference: path.resolve(skillRoot, 'presenter', 'vidnets-presenter.png'),
      outputDir: dir, clips,
    });
    const reply = await inferWithMuse({
      operation: 'saas_presenter_clips', jobId: job.jobId, workDir,
      messages: [{ role: 'system', content: system }, { role: 'user', content }],
      signal: options.signal, inferFn: options.inferFn, timeoutMs: 15 * 60 * 1000,
    });
    if (reply.data?.ok !== true) throw new Error('Muse could not generate presenter clips. Check the worker media.generate_video tool and resume this job.');
    for (const clip of clips) await check(clip.name);
  }
  const result = presenter.assertPresenterClips(workDir);
  if (result.clips.length !== planned.length || result.clips.some((clip, i) => clip.name !== planned[i].name)) {
    throw new Error('Presenter clips changed during generation. Resume from the saved plan.');
  }
  result.clips.forEach((clip, i) => {
    const probe = probes.get(clip.name);
    clip.duration = Math.min(probe.duration, probe.audioDuration || probe.duration);
    clip.text = planned[i].text;
  });
  return result;
}

module.exports = { ensurePresenterClips, clipPlan };
