'use strict';
/**
 * Directed taste/fact/diversity gate (Dec 29 zip integration).
 * Compile success is not quality: Armughan judged e2666a6 output
 * generic. This gate rejects (with repair feedback) shots that are
 * generic card-on-media, invent numbers not in the script, ignore
 * the film palette/fonts, or duplicate a neighbour's structure.
 * Quality bar calibrated offline from the bundle's example shots
 * (layered media treatment + bespoke graphic system + 3-level type
 * hierarchy + data/evidence element + choreographed motion);
 * example TSX itself never enters any prompt.
 */

function extractStrings(code) {
  const out = [];
  const re = /'([^'\\\n]{2,120})'|"([^"\\\n]{2,120})"|`([^`\\]{2,120})`|>([^<>{}]{2,120})</g;
  let m;
  while ((m = re.exec(String(code || ''))) !== null) {
    const s = (m[1] || m[2] || m[3] || m[4] || '').trim();
    if (s && /[A-Za-z]/.test(s) && /^[A-Za-z0-9][A-Za-z0-9 ,.'’:\-/&()]+$/.test(s) && !/px|%|=|\{|\}/.test(s) && !/^(absolute|relative|flex|block|none|cover|center|hidden|uppercase|bold|normal|solid|transparent)/i.test(s)) out.push(s);
  }
  return out;
}

function numericTokens(text) {
  const tokens = new Set();
  const re = /\d[\d,]*(?:\.\d+)?/g;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    const raw = m[0].replace(/,/g, '');
    const n = Number(raw);
    if (!Number.isFinite(n)) continue;
    tokens.add(raw.replace(/\.0+$/, ''));
    // Scale words handled by caller text; also accept k/m/b expansions.
    if (n >= 1000) tokens.add(String(n / 1000));
  }
  return tokens;
}

/** Numbers shown on screen must exist in script/hero facts. */
function factViolations(code, allowedText = '') {
  const allowed = numericTokens(allowedText);
  const problems = [];
  for (const s of extractStrings(code)) {
    // Skip style-ish strings and pure layout values.
    if (/font|rgba|linear-gradient|translate|rotate\(|scale\(|letterSpacing|saturate|contrast\(|brightness|#[0-9a-fA-F]{3,8}|^\d+(\.\d+)?%$|px$|monospace|sans-serif|serif|\$\{|^[MLCQAZHV][\d\s.,MLCQAZHV-]+$|^\d+(\.\d+)?$|^[\d\s.,-]+$/i.test(s)) continue;
    for (const tok of numericTokens(s)) {
      const n = Number(tok);
      if (n <= 12 && Number.isInteger(n)) continue; // small counts/labels
      if (n >= 1900 && n <= 2100 && allowed.has(tok)) continue;
      if (!allowed.has(tok)) problems.push(`on-screen number "${tok}" (in "${s.slice(0, 60)}") not found in script facts`);
    }
  }
  return [...new Set(problems)].slice(0, 4);
}

function hexColors(code) {
  return [...new Set((String(code || '').match(/#[0-9a-fA-F]{6}\b/g) || []).map((h) => h.toUpperCase()))];
}

function paletteAdherence(code, palette = {}) {
  const allowed = new Set(Object.values(palette).filter((v) => /^#[0-9a-fA-F]{6}$/.test(String(v))).map((v) => String(v).toUpperCase()));
  allowed.add('#FFFFFF'); allowed.add('#000000');
  if (!allowed.size) return [];
  const stray = hexColors(code).filter((h) => !allowed.has(h));
  // Tolerate a couple of derived tints; flag wholesale palette drift.
  return stray.length > 3 ? [`palette drift: ${stray.length} hex colours outside film palette (${stray.slice(0, 5).join(', ')}) — use ONLY the concept palette`] : [];
}

function fontAdherence(code, fonts = {}) {
  const families = [fonts.display, fonts.body, fonts.mono].filter(Boolean)
    .map((f) => String(f).split(',')[0].trim()).filter(Boolean);
  if (!families.length) return [];
  const used = [...String(code || '').matchAll(/fontFamily:\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
  if (!used.length) return /fonts\.(display|body|mono)/.test(String(code || '')) ? [] : ['no fontFamily set — typography must use the film fonts explicitly'];
  const ok = used.some((u) => families.some((f) => u.toLowerCase().includes(f.toLowerCase())));
  return ok ? [] : [`typography ignores film fonts (${families.join(' / ')}); used: ${[...new Set(used)].slice(0, 3).join(', ')}`];
}

/**
 * Generic-card score: layered, bespoke compositions score high.
 * Signals calibrated from bundle example shots (avg ~45 lines,
 * media treatment, motif geometry, counters/bars, 3 type levels).
 */
function compositionScore(code) {
  const text = String(code || '');
  const signals = {
    mediaTreatment: /filter:|transform:.*scale|objectPosition|clipPath/.test(text),
    graphicGeometry: /<svg|<path|<circle|<line|<rect|border(Top|Left|Right|Bottom)?:|backgroundImage|linear-gradient/.test(text),
    dataElement: /interpolate|spring\(/.test(text) && /toLocaleString|Math\.round|%|width: `\$\{/.test(text),
    typeHierarchy: new Set([...text.matchAll(/fontSize:\s*(\d+)/g)].map((m) => Number(m[1]))).size >= 3,
    choreography: (text.match(/interpolateClamped|interpolate\(|spring\(/g) || []).length >= 3,
    layeredDepth: (text.match(/position:\s*['"]absolute['"]/g) || []).length >= 4,
    motifLabels: extractStrings(text).filter((s) => /[A-Z]{3,}/.test(s)).length >= 2,
    maskOrFrame: /inset:|border:|overflow:\s*['"]hidden['"]|polygonMask|rectMask/.test(text),
  };
  const score = Object.values(signals).filter(Boolean).length;
  return { score, signals, max: Object.keys(signals).length };
}

function genericProblems(code) {
  const text = String(code || '');
  const problems = [];
  const { score, signals } = compositionScore(text);
  if (/bottom:\s*(0|24|32|40|48|60)\b[^}]*background/.test(text) && score < 5) {
    problems.push('generic bottom caption/card bar — compose a bespoke layered treatment instead');
  }
  if (score < 5) {
    const missing = Object.entries(signals).filter(([, v]) => !v).map(([k]) => k);
    problems.push(`generic composition (score ${score}/8; missing ${missing.join(', ')}) — add media treatment, bespoke graphic geometry from the film graphic system, a data/evidence element, 3-level type hierarchy and choreographed motion`);
  }
  const lines = text.split('\n').filter((l) => l.trim()).length;
  if (lines < 25) problems.push(`component too thin (${lines} lines) — bundle quality bar is a complete layered composition`);
  return problems;
}

/** Structural signature ignoring colours/text: for neighbour diversity. */
function structureSignature(code) {
  const text = String(code || '');
  const zones = [...text.matchAll(/(top|bottom|left|right):\s*['"]?(\d+(?:\.\d+)?%?)/g)]
    .map((m) => `${m[1]}${String(m[2]).includes('%') ? '%' : 'px'}`).sort().join(',');
  const kinds = ['svg', 'path', 'circle', 'line', 'rect', 'Img', 'OffthreadVideo']
    .filter((k) => text.includes(`<${k}`)).join('+');
  const abs = (text.match(/position:\s*['"]absolute['"]/g) || []).length;
  const bucket = abs <= 3 ? 'sparse' : abs <= 7 ? 'layered' : 'dense';
  return `${kinds}|${bucket}|${zones.split(',').slice(0, 6).join(',')}`;
}

function similarity(a, b) {
  const ta = new Set(String(a).split(/[|,+]/).filter(Boolean));
  const tb = new Set(String(b).split(/[|,+]/).filter(Boolean));
  if (!ta.size || !tb.size) return 0;
  let hit = 0;
  for (const t of ta) if (tb.has(t)) hit += 1;
  const union = new Set([...ta, ...tb]).size;
  return union ? hit / union : 0;
}

/**
 * Full taste gate for one generated shot.
 * ctx: { scriptText, heroText, palette, fonts, neighbourSignatures[] }
 */
function tasteGate(code, ctx = {}) {
  // Light-label scenes are intentionally minimal (visual rest):
  // fact/palette/font gates still apply, layered-composition
  // generic score does not — minimal is the point.
  const problems = [
    ...factViolations(code, `${ctx.scriptText || ''} ${ctx.heroText || ''}`),
    ...paletteAdherence(code, ctx.palette || {}),
    ...fontAdherence(code, ctx.fonts || {}),
    ...(ctx.intensity === 'light' ? [] : genericProblems(code)),
  ];
  const signature = structureSignature(code);
  for (const prev of ctx.neighbourSignatures || []) {
    if (prev && similarity(signature, prev) >= 0.85) {
      problems.push('structure duplicates a neighbouring shot — change focal zone, geometry and element kinds');
      break;
    }
  }
  return { ok: problems.length === 0, problems, signature, score: compositionScore(code).score };
}

module.exports = {
  extractStrings, numericTokens, factViolations, paletteAdherence,
  fontAdherence, compositionScore, genericProblems,
  structureSignature, tasteGate,
};
