#!/usr/bin/env node
/**
 * explainer-video · core/build-film.mjs
 * One-Command End-to-End Film Pipeline:
 * 1. Runs dual-aspect (or target-aspect) Readcheck QA on the HTML scene.
 * 2. Extracts window.EXPLAINER_META (duration, narration, events, bgm).
 * 3. Generates neural TTS + word-aligned .srt captions (if narration is defined & --with-voice is set)
 *    and mixes procedural Foley SFX + sidechain-ducked BGM to -14 LUFS WAV.
 * 4. Renders deterministic H.264 MP4 + optional animated WebP + static poster.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { startStaticServer, REPO_ROOT, isDirectCliRun, resolvePythonBin } from "./render/server.mjs";
import { launchHeadlessBrowser, resolveTargetUrl } from "./render/browser.mjs";
import { runReadcheck } from "./render/readcheck.mjs";
import { renderExplainer } from "./render/render-video.mjs";

function encodeBase64Url(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

export async function buildCompleteFilm({
  target,
  aspect = "16:9",
  fps = 24,
  outMp4,
  outWebp = null,
  outPoster = null,
  withVoice = true,
  requireVoice = false,
  narrationFile = null,
  voice = null,
  payloadFile = null,
  burnCaptions = false,
  bgmOverride = null,
  skipQa = false,
  durationOverride = null,
} = {}) {
  let effectiveTarget = target;
  if (payloadFile && fs.existsSync(payloadFile)) {
    const payloadObj = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
    const sep = effectiveTarget.includes("?") ? "&" : "?";
    effectiveTarget = `${effectiveTarget}${sep}payload=${encodeBase64Url(payloadObj)}`;
  }

  const explicitNarration = narrationFile && fs.existsSync(narrationFile)
    ? fs.readFileSync(narrationFile, "utf8").trim()
    : "";
  if (requireVoice && !explicitNarration) {
    throw new Error("Narration script is required (--narration-file) when --require-voice is set; refusing to render silent demo slop.");
  }

  const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), "explainer-film-"));
  let voiceWav = null;
  let voiceInfo = null;
  let outSrt = outMp4 ? outMp4.replace(/\.mp4$/i, ".srt") : path.join(tmpWork, "captions.srt");
  const outJson = path.join(tmpWork, "captions.json");

  const browser = await launchHeadlessBrowser();
  try {
    if (!skipQa) {
      process.stderr.write(`EXPL_STAGE {"stage":"readcheck","detail":"Running Readcheck QA"}\n`);
      const qa = await runReadcheck({ target: effectiveTarget, aspects: [aspect], samples: 6, browserInstance: browser });
      if (!qa.passed) {
        throw new Error(`Readcheck QA failed for ${target} (${aspect}):\n` + JSON.stringify(qa.aspects[aspect].issues, null, 2));
      }
    }

    // Inspect scene metadata
    process.stderr.write(`EXPL_STAGE {"stage":"metadata","detail":"Inspecting scene metadata"}\n`);
    const resolved = resolveTargetUrl(effectiveTarget, "", REPO_ROOT);
    const srv = await startStaticServer({ rootDir: REPO_ROOT, extraMount: resolved.extraMount });
    let meta;
    try {
      const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
      const page = await ctx.newPage();
      const extraQ = resolved.extraQuery ? `&${resolved.extraQuery}` : "";
      await page.goto(`${srv.baseUrl}${resolved.urlPath}?aspect=${encodeURIComponent(aspect)}&capture=1${extraQ}`, {
        waitUntil: "networkidle",
      });
      await page.waitForFunction(() => window.READY === true, null, { timeout: 60000 });
      meta = await page.evaluate(() => ({
        ...(window.EXPLAINER_META || {}),
        duration: window.DUR || (window.EXPLAINER_META && window.EXPLAINER_META.duration) || 12,
        events: window.EV || (window.EXPLAINER_META && window.EXPLAINER_META.events) || [],
      }));
      await ctx.close();
    } finally {
      await srv.close();
    }

    const narrationText = explicitNarration || String(meta.narration || "").trim();
    if (requireVoice && !narrationText) {
      throw new Error("Narration text is empty; refusing to render a silent explainer video.");
    }

    let mixWav = null;
    if (withVoice && narrationText) {
      process.stderr.write(`EXPL_STAGE {"stage":"voiceover","detail":"Synthesizing neural TTS voiceover (${voice || 'default'})"}\n`);
      voiceWav = path.join(tmpWork, "voice.wav");
      const ttsScriptFile = path.join(tmpWork, "script.txt");
      fs.writeFileSync(ttsScriptFile, narrationText, "utf8");
      const ttsArgs = [
        path.join(REPO_ROOT, "core/audio/tts_align.py"),
        "--script-file",
        ttsScriptFile,
        "--lang",
        meta.lang || "en",
        "--out-wav",
        voiceWav,
        "--out-srt",
        outSrt,
        "--out-json",
        outJson,
      ];
      if (voice) ttsArgs.push("--voice", voice);
      if (requireVoice) ttsArgs.push("--require-voice");
      const pyBin = resolvePythonBin();
      const ttsOut = execFileSync(pyBin, ttsArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      voiceInfo = JSON.parse(ttsOut.trim().split("\n").pop());
      if (requireVoice && (!voiceInfo?.ok || voiceInfo.engine === "offline-fallback" || !fs.existsSync(voiceWav) || !(Number(voiceInfo.duration) > 0))) {
        throw new Error(`Real voiceover synthesis failed (engine=${voiceInfo?.engine || "none"}).`);
      }
      // Match video duration directly to real spoken voiceover (+0.6s breathing room).
      if (Number(voiceInfo?.duration) > 0) {
        meta.duration = Math.max(5, Number((Number(voiceInfo.duration) + 0.6).toFixed(2)));
      }
    } else if (durationOverride !== null) {
      const d = Number(durationOverride);
      if (!Number.isFinite(d) || d < 1 || d > 3600) throw new Error(`Invalid --duration ${durationOverride}; use 1..3600 seconds`);
      meta.duration = d;
    }

    if (outMp4) {
      process.stderr.write(`EXPL_STAGE {"stage":"audio_mix","detail":"Mixing voiceover + ducked BGM (-14 LUFS)"}\n`);
      mixWav = path.join(tmpWork, "mix.wav");
      const eventsPath = path.join(tmpWork, "events.json");
      fs.writeFileSync(eventsPath, JSON.stringify(meta.events || []));
      const mixArgs = [
        path.join(REPO_ROOT, "core/audio/mix_master.py"),
        "--duration",
        String(meta.duration),
        "--bgm",
        bgmOverride || meta.bgm || "editorial_pulse",
        "--events-json",
        eventsPath,
        "--out",
        mixWav,
      ];
      if (voiceWav && fs.existsSync(voiceWav)) {
        mixArgs.push("--voice", voiceWav);
      }
      execFileSync(resolvePythonBin(), mixArgs, { stdio: "pipe" });
    }

    const res = await renderExplainer({
      target: effectiveTarget,
      aspect,
      fps,
      duration: meta.duration,
      outMp4,
      outWebp,
      outPoster,
      audioPath: mixWav,
      captionsSrt: burnCaptions && fs.existsSync(outSrt) ? outSrt : null,
      browserInstance: browser,
    });

    const hasVoice = Boolean(voiceWav && fs.existsSync(voiceWav) && voiceInfo && voiceInfo.engine !== "offline-fallback");
    return {
      ok: true,
      id: meta.id,
      duration: meta.duration,
      fps,
      aspect,
      outMp4,
      outWebp,
      outPoster,
      hasVoice,
      ttsEngine: voiceInfo?.engine || null,
      voice: voiceInfo?.voice || voice || null,
      voiceSha256: hasVoice ? sha256File(voiceWav) : null,
      narrationSeconds: Number(voiceInfo?.duration) || 0,
      narrationWords: narrationText ? narrationText.split(/\s+/).filter(Boolean).length : 0,
      captionsSrt: fs.existsSync(outSrt) ? outSrt : null,
      captionsBurned: Boolean(burnCaptions && fs.existsSync(outSrt)),
      demoSlop: Boolean(!explicitNarration && !payloadFile),
    };
  } finally {
    await browser.close();
    fs.rmSync(tmpWork, { recursive: true, force: true });
  }
}

if (isDirectCliRun(import.meta.url)) {
  const args = process.argv.slice(2);
  if (!args.length || args.includes("--help")) {
    console.log(`Usage: node core/build-film.mjs <style-or-html> --out <film.mp4> [--aspect 16:9|9:16] [--fps 24] [--duration <sec>] [--narration-file <script.txt>] [--voice <edgeVoice>] [--payload-file <payload.json>] [--require-voice] [--burn-captions] [--no-voice] [--webp <preview.webp>] [--poster <poster.webp>]`);
    process.exit(0);
  }
  const getOpt = (f, d = null) => {
    const i = args.indexOf(f);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : d;
  };
  buildCompleteFilm({
    target: args[0],
    aspect: getOpt("--aspect", "16:9"),
    fps: Number(getOpt("--fps", "24")),
    outMp4: getOpt("--out"),
    outWebp: getOpt("--webp"),
    outPoster: getOpt("--poster"),
    withVoice: !args.includes("--no-voice"),
    requireVoice: args.includes("--require-voice"),
    narrationFile: getOpt("--narration-file"),
    voice: getOpt("--voice"),
    payloadFile: getOpt("--payload-file"),
    burnCaptions: args.includes("--burn-captions"),
    bgmOverride: getOpt("--bgm"),
    skipQa: args.includes("--skip-qa"),
    durationOverride: getOpt("--duration") ? Number(getOpt("--duration")) : null,
  })
    .then((r) => console.log(JSON.stringify(r)))
    .catch((e) => {
      console.error("Build failed:", e.message);
      process.exit(1);
    });
}
