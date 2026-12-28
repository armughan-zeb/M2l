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
const fps = 24;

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

// A measured deficit may request script expansion. Preserve every version
// so a restart between writing, synthesis and render never creates a
// rewrite loop. Adaptive Explainer gets bounded multi-round expansion
// targeted at the measured words/sec; the SaaS presenter path keeps its
// original single-expansion behavior.
const wordCount = text => String(text || '').trim().split(/\s+/).filter(Boolean).length;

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
  const finish = (speech, expanded, requestId) => {
    if (expanded && expanded !== request.script.trim()) {
      const scripts = require('../adapters/script');
      scripts.saveScript(workDir,expanded,{engine:'muse-inference',inferRequestId:requestId,
        expansion:true,words:wordCount(expanded),reviewPerformed:false,factualAudit:null});
      options.onScriptExpanded?.(expanded);
    }
    return speech;
  };
  const expandable = error => error.code === 'SHORT_SPEECH' && minimumSeconds && !signal?.aborted &&
    !fs.existsSync(path.join(workDir,'video.mp4'));
  // Documentary fallback: short speech never fails the job. Expansion is
  // best-effort improvement; any still-short outcome renders the best
  // measured track (re-requested with no floor; sentence takes are cached)
  // with the shortfall labelled on the result.
  const speakBest = async script => {
    const speech = await speak({...request,script,minimumSeconds:0});
    return {...speech,minimumSeconds,metMinimum:speech.duration >= minimumSeconds,
      shortfallSeconds:Math.max(0,minimumSeconds-(speech.duration||0))};
  };
  const { inferWithMuse } = require('./museBridgeInfer');
  const { buildScriptMessages } = require('../adapters/script');

  if (!adaptive) {
    let revision = record?.key === key ? record : null;
    if (!revision) {
      try { return await speak(request); }
      catch (error) { if (!expandable(error)) throw error; }
      options.onProgress?.(24,'Adding narration to meet the measured runtime');
      let reply;
      try {
      reply = await inferWithMuse({
        operation:'saas_presenter_script', jobId:job.jobId, workDir, signal, timeoutMs:480000,
        inferFn:options.inferFn, json:false, messages:[...buildScriptMessages(job),
          {role:'user',content:JSON.stringify({
            request:'Expand the existing spoken narration once. Keep its meaning, add concrete steps and a worked example supported by the brief. Return only the full narration, no formatting or instructions.',
            targetWords: Math.ceil(minimumSeconds*2.8), existingNarration: request.script
          })}]
      });
      } catch (error) {
        // Short speech never fails a job: expansion inference failing
        // after persistent retries falls back to the original script.
        if (signal?.aborted) throw error;
        return finish(await speakBest(request.script.trim()), null, null);
      }
      revision = {key, voice, minimumSeconds, original:request.script, expanded:String(reply.data||'').trim(), requestId:reply.id};
      writeJsonAtomic(file,revision);
    }
    if (!revision.expanded || wordCount(revision.expanded) <= wordCount(request.script)) {
      return finish(await speakBest(request.script.trim()), null, revision.requestId);
    }
    try {
      return finish(await speak({...request,script:revision.expanded}), revision.expanded, revision.requestId);
    } catch (error) {
      if (!expandable(error)) throw error;
      return finish(await speakBest(revision.expanded), revision.expanded, revision.requestId);
    }
  }

  // Adaptive: up to 3 expansion rounds, each persisted before synthesis.
  // Target words come from the measured pace (words / measuredSeconds)
  // when speech.py reported it, else the 3.15 wps planning rate, plus a
  // safety margin — a fixed guess alone straddles the floor.
  const MAX_ROUNDS = 3;
  let rounds = record?.key === key && Array.isArray(record.rounds) ? record.rounds
    : record?.key === key && record.expanded
      ? [{script:record.expanded, requestId:record.requestId}] : [];
  let current = rounds.length ? rounds.at(-1).script : request.script.trim();
  let measuredSeconds = rounds.at(-1)?.measuredSeconds ?? null;
  try {
    return finish(await speak({...request,script:current}),
      current === request.script.trim() ? null : current, rounds.at(-1)?.requestId);
  } catch (error) {
    if (!expandable(error)) throw error;
    if (Number.isFinite(error.measuredSeconds)) measuredSeconds = error.measuredSeconds;
  }
  while (rounds.length < MAX_ROUNDS) {
    const pace = measuredSeconds > 0 ? wordCount(current)/measuredSeconds : 3.15;
    const neededWords = Math.ceil(pace*minimumSeconds);
    const targetWords = Math.ceil(neededWords*1.07);
    options.onProgress?.(24,'Adding narration to meet the measured runtime ('+
      (measuredSeconds ? measuredSeconds.toFixed(1)+'s measured, ' : '')+'target '+targetWords+' words)');
    let expanded = '', requestId = null;
    try {
    // An undershot expansion is retried, not narrated: synthesis is the
    // expensive step and the word count already proves it will miss.
    for (let attempt = 0; attempt < 2; attempt++) {
      const reply = await inferWithMuse({
        operation:'adaptive_explainer_script', jobId:job.jobId, workDir, signal, timeoutMs:480000,
        inferFn:options.inferFn, json:false, messages:[...buildScriptMessages(job),
          {role:'user',content:JSON.stringify({
            request:'After measuring the silence-trimmed audio, the script is still shorter than the required runtime. Expand the existing script to reach at least targetWords by adding grounded, concrete steps and examples supported by the brief. Preserve existing sentences where possible and return only the complete spoken narration.',
            targetWords, neededWords, measuredSeconds, minimumSeconds, existingNarration: current,
            sectionBudgets: require('../adapters/script').adaptiveSectionBudgets(targetWords),
            expansionRule: 'Expand the deficient sections to their word budgets; do not rewrite sections already at budget.'
          })}]
      });
      const candidate = String(reply.data||'').trim();
      if (wordCount(candidate) > wordCount(expanded)) { expanded = candidate; requestId = reply.id; }
      if (wordCount(expanded) >= neededWords) break;
    }
    } catch (error) {
      if (signal?.aborted) throw error;
      return finish(await speakBest(current),
        current === request.script.trim() ? null : current, rounds.at(-1)?.requestId);
    }
    if (!expanded || wordCount(expanded) <= wordCount(current)) {
      return finish(await speakBest(current),
        current === request.script.trim() ? null : current, rounds.at(-1)?.requestId);
    }
    rounds = [...rounds,{script:expanded,requestId,targetWords,neededWords,measuredSeconds}];
    writeJsonAtomic(file,{key,voice,minimumSeconds,original:request.script,expanded,requestId,rounds});
    current = expanded;
    try {
      return finish(await speak({...request,script:current}), current, requestId);
    } catch (error) {
      if (!expandable(error)) throw error;
      if (Number.isFinite(error.measuredSeconds)) measuredSeconds = error.measuredSeconds;
      rounds.at(-1).measuredSeconds = measuredSeconds;
      writeJsonAtomic(file,{key,voice,minimumSeconds,original:request.script,expanded:current,requestId,rounds});
    }
  }
  options.onProgress?.(26,'Speech still under the '+minimumSeconds+
    's floor after '+MAX_ROUNDS+' expansion rounds — proceeding (documentary fallback)');
  return finish(await speakBest(current), current, rounds.at(-1)?.requestId);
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
