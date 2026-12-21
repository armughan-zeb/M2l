#!/usr/bin/env node
/**
 * Extract 8 reference frames from a style demo (Armughan's rule 1).
 * Usage: node explainer-video/scripts/extract-reference-frames.mjs <style-id> [--aspect 16:9|9:16] [--out <dir>] [--force]
 * Frames + contact sheet are cached under explainer-video/.reference-cache/<style-id>/
 * (gitignored); committed previews/<style-id>.webp is the always-available card.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startStaticServer, REPO_ROOT } from "../core/render/server.mjs";
import { launchHeadlessBrowser, resolveTargetUrl } from "../core/render/browser.mjs";

const args = process.argv.slice(2);
const styleId = args.find((a) => !a.startsWith("--"));
if (!styleId || args.includes("--help")) {
  console.log("Usage: node explainer-video/scripts/extract-reference-frames.mjs <style-id> [--aspect 16:9|9:16] [--out <dir>] [--force]");
  process.exit(styleId ? 0 : 1);
}
if (!/^[a-z0-9][a-z0-9-]*$/.test(styleId)) { console.error(`Invalid style id: ${styleId}`); process.exit(1); }
const getOpt = (f, d = null) => { const i = args.indexOf(f); return i >= 0 && i + 1 < args.length ? args[i + 1] : d; };
const aspect = getOpt("--aspect", "16:9") === "9:16" ? "9:16" : "16:9";
const styleDir = path.join(REPO_ROOT, "styles", styleId);
if (!fs.existsSync(path.join(styleDir, "demo", "index.html"))) {
  console.error(`Unknown style "${styleId}": no styles/${styleId}/demo/index.html`);
  process.exit(1);
}
const outDir = path.resolve(getOpt("--out", path.join(REPO_ROOT, ".reference-cache", styleId, aspect.replace(":", "x"))));
const frames = Array.from({ length: 8 }, (_, i) => path.join(outDir, `ref-${i + 1}.png`));
const contact = path.join(outDir, "contact.png");
if (!args.includes("--force") && frames.every((f) => fs.existsSync(f)) && fs.existsSync(contact)) {
  console.log(JSON.stringify({ ok: true, cached: true, styleId, aspect, outDir, frames, contact }));
  process.exit(0);
}
fs.mkdirSync(outDir, { recursive: true });
const browser = await launchHeadlessBrowser();
try {
  const resolved = resolveTargetUrl(styleId, "", REPO_ROOT);
  const srv = await startStaticServer({ rootDir: REPO_ROOT, extraMount: resolved.extraMount });
  try {
    const [w, h] = aspect === "9:16" ? [1080, 1920] : [1920, 1080];
    const ctx = await browser.newContext({ viewport: { width: w, height: h } });
    const page = await ctx.newPage();
    const extraQ = resolved.extraQuery ? `&${resolved.extraQuery}` : "";
    await page.goto(`${srv.baseUrl}${resolved.urlPath}?aspect=${encodeURIComponent(aspect)}&capture=1${extraQ}`,
      { waitUntil: "networkidle", timeout: 30000 });
    await page.waitForFunction(() => window.READY === true && typeof window.seekTo === "function", null, { timeout: 15000 });
    const dur = await page.evaluate(() => window.DUR || (window.EXPLAINER_META && window.EXPLAINER_META.duration) || 12);
    for (let i = 0; i < 8; i++) {
      const t = (dur * (i + 0.5)) / 8;
      await page.evaluate((tt) => window.seekTo(tt), t);
      await page.screenshot({ path: frames[i], type: "png" });
    }
    await ctx.close();
  } finally { await srv.close(); }
} finally { await browser.close(); }
execFileSync("ffmpeg", ["-v", "error", "-y",
  ...frames.flatMap((f) => ["-i", f]),
  "-filter_complex", "[0][1][2][3][4][5][6][7]xstack=inputs=8:layout=0_0|w0_0|w0+w1_0|w0+w1+w2_0|0_h0|w0_h0|w0+w1_h0|w0+w1+w2_h0,scale=1920:-2",
  contact], { stdio: "pipe" });
console.log(JSON.stringify({ ok: true, cached: false, styleId, aspect, outDir, frames, contact }));
