/**
 * explainer-video · core/render/browser.mjs
 * Cross-platform local Chrome/Chromium discovery & Playwright-Core launcher.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

function isUsableBinary(filePath) {
  if (!filePath) return "";
  try {
    const resolved = fs.realpathSync(filePath);
    if (!fs.statSync(resolved).isFile()) return "";
    if (os.platform() !== "win32") fs.accessSync(resolved, fs.constants.X_OK);
    return resolved;
  } catch {
    return "";
  }
}

function searchForChrome(roots, maxDepth = 5) {
  const names = os.platform() === "win32"
    ? new Set(["chrome.exe", "chrome-headless-shell.exe", "msedge.exe"])
    : new Set(["chrome-headless-shell", "chrome", "chromium", "chromium-browser", "google-chrome"]);
  const skipDirs = new Set([".git", "styles", "previews", "assets", "public", "out", "dist", "build", "src"]);
  const stack = roots.filter(Boolean).map((dir) => ({ dir, depth: 0 }));
  const seen = new Set();
  while (stack.length) {
    const { dir, depth } = stack.pop();
    if (depth > maxDepth || seen.has(dir)) continue;
    seen.add(dir);
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && names.has(entry.name)) {
        const hit = isUsableBinary(full);
        if (hit && /chrome|chromium|headless-shell|msedge/i.test(path.basename(hit))) return hit;
      } else if (entry.isDirectory() && depth < maxDepth && !skipDirs.has(entry.name)) {
        stack.push({ dir: full, depth: depth + 1 });
      }
    }
  }
  return "";
}

export function findChromeExecutable() {
  for (const envKey of ["CHROME_PATH", "REMOTION_BROWSER_EXECUTABLE", "MUSE_REMOTION_CHROME", "PUPPETEER_EXECUTABLE_PATH"]) {
    const hit = isUsableBinary(process.env[envKey]);
    if (hit) return hit;
  }

  const candidates = [];
  const platform = os.platform();
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const m2lRoot = path.resolve(thisDir, "../../..");

  if (platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
    );
  } else if (platform === "linux") {
    candidates.push(
      "/opt/chrome-headless-shell-linux64/chrome-headless-shell",
      "/home/hatch/chrome-headless-shell-linux64/chrome-headless-shell",
      path.join(os.homedir(), "chrome-headless-shell-linux64/chrome-headless-shell"),
      path.join(os.homedir(), ".remotion/chrome-headless-shell/linux64/chrome-headless-shell-linux64/chrome-headless-shell"),
      path.join(m2lRoot, "node_modules/.remotion/chrome-headless-shell/linux64/chrome-headless-shell-linux64/chrome-headless-shell"),
      path.join(m2lRoot, "vidnets/node_modules/.remotion/chrome-headless-shell/linux64/chrome-headless-shell-linux64/chrome-headless-shell"),
      "/usr/bin/google-chrome-stable",
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium"
    );
    for (const cmd of ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser", "chrome-headless-shell"]) {
      try {
        const out = execFileSync("which", [cmd], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        if (out) candidates.push(out.split("\n")[0].trim());
      } catch { /* not on PATH */ }
    }
  } else if (platform === "win32") {
    const pf = process.env["PROGRAMFILES"] || "C:\\Program Files";
    const pf86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const local = process.env["LOCALAPPDATA"] || "";
    candidates.push(
      path.join(pf, "Google\\Chrome\\Application\\chrome.exe"),
      path.join(pf86, "Google\\Chrome\\Application\\chrome.exe"),
      path.join(local, "Google\\Chrome\\Application\\chrome.exe"),
      path.join(pf, "Microsoft\\Edge\\Application\\msedge.exe")
    );
  }

  for (const c of candidates) {
    const hit = isUsableBinary(c);
    if (hit) return hit;
  }

  if (platform === "linux") {
    const scanRoots = [
      path.join(os.homedir(), ".cache/ms-playwright"),
      path.join(os.homedir(), ".remotion"),
      "/root/.cache/ms-playwright",
      "/opt",
      path.join(m2lRoot, "node_modules/.remotion"),
      process.env.MUSE_WORK_DIR || "",
      process.env.MUSE_HOME || "",
    ].filter(Boolean);
    const scanned = searchForChrome(scanRoots, 5);
    if (scanned) return scanned;
  }
  return null;
}

export async function launchHeadlessBrowser() {
  const executablePath = findChromeExecutable();
  const baseArgs = [
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--enable-webgl",
    "--ignore-gpu-blocklist",
    "--use-gl=angle",
    "--font-render-hinting=none",
    "--hide-scrollbars",
    "--mute-audio",
  ];
  const launchOpts = { headless: true, args: baseArgs };
  if (executablePath) {
    launchOpts.executablePath = executablePath;
    console.error(`[explainer-browser] Using Chromium: ${executablePath}`);
  } else {
    console.error(`[explainer-browser] No system/Remotion Chromium found (HOME=${os.homedir()}, PATH=${process.env.PATH || ""}); falling back to Playwright Chromium`);
  }
  try {
    return await chromium.launch(launchOpts);
  } catch (err) {
    if (!executablePath) throw err;
    return chromium.launch({
      headless: true,
      executablePath,
      args: [...baseArgs, "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
    });
  }
}

export function resolveTargetUrl(input, baseUrl, repoRoot) {
  const qIdx = input.indexOf("?");
  const cleanInput = qIdx >= 0 ? input.slice(0, qIdx) : input;
  const extraQuery = qIdx >= 0 ? input.slice(qIdx + 1) : "";

  // Accept style slug (e.g. "vox-halftone"), relative path, or directory containing index.html
  const styleDemo = path.join(repoRoot, "styles", cleanInput, "demo", "index.html");
  if (fs.existsSync(styleDemo)) {
    return {
      urlPath: `/styles/${cleanInput}/demo/index.html`,
      absHtml: styleDemo,
      extraMount: null,
      extraQuery,
    };
  }

  let abs = path.resolve(cleanInput);
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
    if (fs.existsSync(path.join(abs, "demo", "index.html"))) {
      abs = path.join(abs, "demo", "index.html");
    } else {
      abs = path.join(abs, "index.html");
    }
  }

  if (!fs.existsSync(abs)) {
    throw new Error(`Target HTML or style not found: ${cleanInput}`);
  }

  const repoResolved = path.resolve(repoRoot);
  if (abs.startsWith(repoResolved)) {
    const rel = path.relative(repoResolved, abs).split(path.sep).join("/");
    return { urlPath: `/${rel}`, absHtml: abs, extraMount: null, extraQuery };
  }

  const parentDir = path.dirname(abs);
  const fileName = path.basename(abs);
  return {
    urlPath: `/external/${fileName}`,
    absHtml: abs,
    extraMount: parentDir,
    extraQuery,
  };
}
