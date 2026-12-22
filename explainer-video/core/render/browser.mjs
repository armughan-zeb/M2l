/**
 * explainer-video · core/render/browser.mjs
 * Cross-platform local Chrome/Chromium discovery & Playwright-Core launcher.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

export function findChromeExecutable() {
  for (const envKey of ["CHROME_PATH", "REMOTION_BROWSER_EXECUTABLE", "MUSE_REMOTION_CHROME", "PUPPETEER_EXECUTABLE_PATH"]) {
    const val = process.env[envKey];
    if (val && fs.existsSync(val) && fs.statSync(val).isFile()) return val;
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
    // Scan Playwright cache as a fallback if present.
    const pwCache = path.join(os.homedir(), ".cache/ms-playwright");
    if (fs.existsSync(pwCache)) {
      try {
        for (const dir of fs.readdirSync(pwCache).sort().reverse()) {
          if (/^chromium/.test(dir)) {
            candidates.push(
              path.join(pwCache, dir, "chrome-linux", "chrome"),
              path.join(pwCache, dir, "chrome-headless-shell-linux64", "chrome-headless-shell"),
              path.join(pwCache, dir, "chrome-linux64", "chrome")
            );
          }
        }
      } catch { /* ignore unreadable cache */ }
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
    if (!c) continue;
    try {
      const resolved = fs.realpathSync(c);
      if (fs.statSync(resolved).isFile()) return resolved;
    } catch { /* missing or unreadable */ }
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
