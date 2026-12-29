#!/usr/bin/env node
/**
 * Isolated compiler/sanitizer for one generated directed-editing shot.
 *
 * Input (either form):
 *   stdin JSON:  { "code": "<tsx source>", "projectDir": "/path/to/project" }
 *   args:        node compile-directed-shot.mjs <file.tsx> [--project-dir DIR]
 *                node compile-directed-shot.mjs --project-dir DIR   (code on stdin)
 *
 * A generated hero component must be a pure function of its props/frame:
 * deterministic (no Math.random / Date.now / timers), self-contained
 * (allowlisted imports only, no fetch/fs/process/eval/dynamic import,
 * no external URLs), and DOM-free (no window/document/
 * dangerouslySetInnerHTML). Anything else is rejected statically,
 * before it ever reaches a render.
 *
 * Compile-check uses esbuild resolved from projectDir (the render
 * project's own toolchain). Without projectDir the compile step is
 * skipped with a note — static checks still run.
 *
 * Output: one JSON object { ok, problems[], notes[] } on stdout.
 * Exit code is ALWAYS 0; the caller decides what ok:false means
 * (typically: fall back to the standard layout for that shot).
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ALLOWED_IMPORTS = new Set([
  'react',
  'remotion',
  '@vidzeo/directed-primitives',
  '../directed/primitives',
]);

function isAllowedImport(spec) {
  if (ALLOWED_IMPORTS.has(spec)) return true;
  // Extension variants of the local primitives module.
  return /^\.\.\/directed\/primitives\.(ts|tsx|js|mjs)$/.test(spec);
}

/**
 * Blank out comments and string/template literal *contents* (keeping
 * length and newlines) so identifier scans don't false-positive on
 * copy like "the fetch of the tide". URLs are scanned on the raw code
 * separately, since they live inside strings.
 */
function blankStringsAndComments(code) {
  const out = code.split('');
  let i = 0;
  const blank = (from, to) => {
    for (let j = from; j < to && j < out.length; j += 1) {
      if (out[j] !== '\n') out[j] = ' ';
    }
  };
  while (i < code.length) {
    const two = code.slice(i, i + 2);
    if (two === '//') {
      const end = code.indexOf('\n', i);
      blank(i, end === -1 ? code.length : end);
      i = end === -1 ? code.length : end;
    } else if (two === '/*') {
      const end = code.indexOf('*/', i + 2);
      const stop = end === -1 ? code.length : end + 2;
      blank(i, stop);
      i = stop;
    } else if (code[i] === "'" || code[i] === '"' || code[i] === '`') {
      const quote = code[i];
      let j = i + 1;
      while (j < code.length) {
        if (code[j] === '\\') { j += 2; continue; }
        if (code[j] === quote) { j += 1; break; }
        // Template interpolation: keep scanning after ${...} naively;
        // expressions inside are still blanked, which only risks a
        // missed identifier, never a false rejection.
        if (quote !== '`' && code[j] === '\n') break;
        j += 1;
      }
      blank(i + 1, Math.max(i + 1, j - 1));
      i = j;
    } else {
      i += 1;
    }
  }
  return out.join('');
}

const BANNED = [
  [/\bfetch\s*\(/, 'fetch() is not allowed (no network in a shot)'],
  [/\bXMLHttpRequest\b/, 'XMLHttpRequest is not allowed'],
  [/\bWebSocket\b/, 'WebSocket is not allowed'],
  [/\bprocess\s*\./, 'process access is not allowed'],
  [/\beval\s*\(/, 'eval() is not allowed'],
  [/\bFunction\s*\(/, 'Function() constructor is not allowed'],
  [/\brequire\s*\(/, 'require() is not allowed (use allowlisted imports)'],
  [/\bimport\s*\(/, 'dynamic import() is not allowed'],
  [/\bMath\s*\.\s*random\b/, 'Math.random is not allowed (shots must be deterministic)'],
  [/\bDate\s*\.\s*now\b/, 'Date.now is not allowed (shots must be deterministic)'],
  [/\bperformance\s*\.\s*now\b/, 'performance.now is not allowed (shots must be deterministic)'],
  [/\bsetTimeout\b/, 'setTimeout is not allowed (drive motion from the frame)'],
  [/\bsetInterval\b/, 'setInterval is not allowed (drive motion from the frame)'],
  [/\bsetImmediate\b/, 'setImmediate is not allowed'],
  [/\brequestAnimationFrame\b/, 'requestAnimationFrame is not allowed (drive motion from the frame)'],
  [/\bwindow\s*[.[]/, 'window is not allowed (no DOM access in a shot)'],
  [/\bdocument\s*[.[]/, 'document is not allowed (no DOM access in a shot)'],
  [/\bglobalThis\b/, 'globalThis is not allowed'],
  [/\bnavigator\s*[.[]/, 'navigator is not allowed'],
  [/\blocalStorage\b|\bsessionStorage\b/, 'web storage is not allowed'],
  [/\bdangerouslySetInnerHTML\b/, 'dangerouslySetInnerHTML is not allowed'],
  [/\b__dirname\b|\b__filename\b/, '__dirname/__filename are not allowed'],
  [/\bchild_process\b/, 'child_process is not allowed'],
  [/(?:from\s+|import\s+)['"](?:node:)?fs(?:\/promises)?['"]/, 'fs import is not allowed'],
];

export function scanDirectedShot(code) {
  const problems = [];
  if (typeof code !== 'string' || !code.trim()) {
    return ['empty code'];
  }
  // External URLs live in strings, so scan the raw source for them.
  if (/https?:\/\//i.test(code) || /(?:src|href)\s*=\s*['"]\/\//.test(code)) {
    problems.push('external URL is not allowed (assets come through props)');
  }
  const blanked = blankStringsAndComments(code);
  for (const [pattern, message] of BANNED) {
    // The fs-import pattern needs the specifier string intact.
    const haystack = message.startsWith('fs import') ? code : blanked;
    if (pattern.test(haystack)) problems.push(message);
  }
  // Import allowlist (specifiers read from raw code).
  const importRe = /(?:^|\n)\s*(?:import|export)\s+(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  let match;
  while ((match = importRe.exec(code)) !== null) {
    const spec = match[1];
    if (!isAllowedImport(spec)) {
      problems.push(`disallowed import: ${spec} (allowed: ${[...ALLOWED_IMPORTS].join(', ')})`);
    }
  }
  if (!/export\s+(?:const|function|class)\s+HeroScene\b/.test(blanked) &&
      !/export\s+default\b/.test(blanked)) {
    problems.push('missing export: expected `export const HeroScene` (or a default export)');
  }
  return problems;
}

function compileCheck(code, projectDir, problems, notes) {
  if (!projectDir) {
    notes.push('esbuild compile-check skipped: no projectDir provided');
    return;
  }
  let esbuild;
  try {
    const requireFromProject = createRequire(path.join(path.resolve(projectDir), 'package.json'));
    esbuild = requireFromProject('esbuild');
  } catch {
    try {
      esbuild = createRequire(path.join(path.resolve(projectDir), 'node_modules', 'esbuild', 'package.json'))(
        path.join(path.resolve(projectDir), 'node_modules', 'esbuild'),
      );
    } catch {
      problems.push(`esbuild not resolvable from projectDir: ${projectDir}`);
      return;
    }
  }
  try {
    esbuild.transformSync(code, {
      loader: 'tsx',
      format: 'esm',
      target: 'es2020',
      jsx: 'automatic',
    });
    notes.push('esbuild compile-check passed');
  } catch (err) {
    const detail = String(err && err.message ? err.message : err).split('\n').slice(0, 4).join(' ');
    problems.push(`compile error: ${detail}`);
  }
}

export function compileDirectedShot({ code, projectDir } = {}) {
  const problems = scanDirectedShot(code);
  const notes = [];
  // Only spend a compile on code that passed the static scan.
  if (!problems.length) compileCheck(code, projectDir, problems, notes);
  else if (!projectDir) notes.push('esbuild compile-check skipped: no projectDir provided');
  return { ok: problems.length === 0, problems, notes };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  const args = process.argv.slice(2);
  let projectDir;
  let file;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--project-dir') projectDir = args[++i];
    else if (args[i].startsWith('--project-dir=')) projectDir = args[i].slice('--project-dir='.length);
    else if (!args[i].startsWith('--')) file = args[i];
  }
  let code;
  if (file) {
    code = fs.readFileSync(file, 'utf8');
  } else {
    const stdin = await readStdin();
    const trimmed = stdin.trim();
    if (trimmed.startsWith('{')) {
      const parsed = JSON.parse(trimmed);
      code = parsed.code;
      projectDir = projectDir || parsed.projectDir;
    } else {
      code = stdin; // raw source on stdin
    }
  }
  return compileDirectedShot({ code, projectDir });
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main()
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    })
    .catch((err) => {
      // Caller decides; never crash the pipeline on a bad shot.
      process.stdout.write(
        `${JSON.stringify({ ok: false, problems: [`compiler input error: ${String(err && err.message ? err.message : err)}`], notes: [] })}\n`,
      );
    })
    .finally(() => {
      process.exitCode = 0;
    });
}
