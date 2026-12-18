'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const { resolvePython } = require('./python');
const ffmpeg = require('./ffmpeg');
const { writeJsonAtomic } = require('./config');

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const fps = 30;

async function narrate({ workDir, skillRoot, voice, script, minimumSeconds, signal, pythonBin }) {
  if (!script.trim()) throw new Error('SaaS narration is empty.');
  const request = { voice, script: script.trim(), minimumSeconds, version: 1 };
  const root = path.resolve(workDir, 'animated-narration', hash(JSON.stringify(request)));
  fs.mkdirSync(root, { recursive: true });
  const wav = path.join(root, 'speech.wav');
  const read = () => {
    const data = JSON.parse(fs.readFileSync(path.join(root, 'timings.json'), 'utf8'));
    if (data.voice !== voice || !data.words.length || !data.envelope.length || !(data.duration > 0) ||
        data.duration < minimumSeconds || data.hash !== hash(fs.readFileSync(wav))) {
      throw new Error('Invalid animated narration checkpoint.');
    }
    return { ...data, wav };
  };
  try { return read(); } catch { /* resume any finished speech chunks */ }
  writeJsonAtomic(path.join(root, 'request.json'), request);
  const bin = await ffmpeg.resolveBinary('ffmpeg');
  if (!bin) throw new Error('FFmpeg is required for presenter speech.');
  try {
    await execFile(pythonBin || await resolvePython(), [path.join(skillRoot, 'scripts', 'narrate.py'), root, bin],
      { signal, windowsHide: true, timeout: 12 * 60 * 1000 });
  } catch (e) {
    if (signal?.aborted) throw e;
    const detail = /too short|requested duration/.test(e.stderr) ? 'Expand narration to meet the requested duration.'
      : /edge_tts|edge-tts/.test(e.stderr) ? 'Check edge-tts, network access and the channel voice.' : 'Check FFmpeg and Python.';
    const error = new Error(`Presenter speech failed for ${voice}. ${detail} Finished chunks are saved.`, { cause: e });
    if (/Narration too short for requested duration/.test(e.stderr)) error.code = 'SHORT_SPEECH';
    throw error;
  }
  return read();
}

// A measured deficit may request one expansion. Preserve both versions so a
// restart between writing, synthesis and render never creates a rewrite loop.
async function timedNarration(job, request, options) {
  const speak = options.narrateFn || narrate;
  const {voice, minimumSeconds, workDir, signal} = request;
  if (!Number.isFinite(minimumSeconds) || minimumSeconds < 0) throw new Error('Invalid requested duration.');
  const key = hash(JSON.stringify([job.jobId,voice,minimumSeconds,request.script.trim()]));
  const adaptive = request.engine === 'adaptive-explainer';
  const file = path.join(workDir,adaptive ? 'adaptive-expansion.json' : 'presenter-expansion.json');
  const record = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,'utf8')) : null;
  if (record?.expanded === request.script.trim() && record.voice === voice && record.minimumSeconds === minimumSeconds) {
    return speak(request);
  }
  let revision = record?.key === key ? record : null;
  if (!revision) {
    try { return await speak(request); }
    catch (error) {
      if (error.code !== 'SHORT_SPEECH' || !minimumSeconds || signal?.aborted ||
          fs.existsSync(path.join(workDir,'video.mp4'))) throw error;
    }
    options.onProgress?.(24,'Adding narration to meet the measured runtime');
    const { inferWithMuse } = require('./museBridgeInfer');
    const { buildScriptMessages } = require('../adapters/script');
    const reply = await inferWithMuse({
      operation:adaptive ? 'adaptive_explainer_script' : 'saas_presenter_script', jobId:job.jobId, workDir, signal, timeoutMs:480000,
      inferFn:options.inferFn, json:false, messages:[...buildScriptMessages(job),
        {role:'user',content:JSON.stringify({
          request:adaptive
            ? 'After measuring the silence-trimmed audio, the script is still shorter than the required runtime. Expand the existing script to reach at least targetWords by adding grounded, concrete steps and examples supported by the brief. Preserve existing sentences where possible and return only the complete spoken narration.'
            : 'Expand the existing spoken narration once. Keep its meaning, add concrete steps and a worked example supported by the brief. Return only the full narration, no formatting or instructions.',
          targetWords: Math.ceil(minimumSeconds*(adaptive ? 3.15 : 2.8)), existingNarration: request.script
        })}]
    });
    revision = {key, voice, minimumSeconds, original:request.script, expanded:String(reply.data||'').trim(), requestId:reply.id};
    writeJsonAtomic(file,revision);
  }
  if (!revision.expanded || revision.expanded.split(/\s+/).length <= request.script.trim().split(/\s+/).length) {
    throw new Error('Narration is still short after one expansion. Supply a longer script.');
  }
  const speech = await speak({...request,script:revision.expanded});
  const scripts = require('../adapters/script');
  scripts.saveScript(workDir,revision.expanded,{engine:'muse-inference',inferRequestId:revision.requestId,
    expansion:true,words:revision.expanded.split(/\s+/).length,reviewPerformed:false,factualAudit:null});
  options.onScriptExpanded?.(revision.expanded);
  return speech;
}

const motifs = [
  ['edit', /\b(cut|edit|timeline|trim|clip|frame|intro|seconds?|hook|swip\w*)\b/i],
  ['sound', /\b(audio|voice\w*|music|sound|listen|talk|speak\w*|hear|silence)\b/i],
  ['script', /\b(script\w*|prompt|write|writing|line|copy|text|headline|title|caption\w*)\b/i],
  ['publish', /\b(export|publish\w*|upload\w*|share|post|deliver\w*|schedule\w*)\b/i],
  ['stack', /\b(tool\w*|platform|model\w*|automation|workflow|system|stack|build|layer\w*|software)\b/i],
  ['frame', /\b(thumbnail|image|photo|visual|design|screen|color|camera|picture)\b/i],
];

function storyboard(words, duration) {
  const scenes = [];
  const total = Math.ceil(duration * fps);
  let first = 0;
  for (let i = 0; i < words.length; i++) {
    const atEnd = i === words.length - 1;
    const elapsed = words[i].end - words[first].start;
    if (!atEnd && elapsed < 4.1 && i - first < 11 &&
        !(elapsed > 1.1 && (/[.!?]$/.test(words[i].text) || words[i + 1].start - words[i].end > .32))) continue;
    const items = words.slice(first, i + 1);
    const text = items.map(w => w.text).join(' ');
    const from = scenes.at(-1)?.end || 0;
    const end = atEnd ? total : Math.round(words[i + 1].start * fps);
    const matches = motifs.filter(([, re]) => re.test(text)).map(([kind]) => kind);
    const last = scenes.at(-1)?.kind;
    const kind = matches.find(k => k !== last) || matches[0] ||
      (scenes.length % 2 ? 'stack' : 'frame');
    if (end <= from) throw new Error('Narration word boundaries overlap.');
    scenes.push({ from, end, text, kind, words: items.map(w => ({text:w.text, at: Math.round(w.start * fps)})) });
    first = i + 1;
  }
  return scenes;
}

module.exports = { narrate, timedNarration, storyboard, fps };
