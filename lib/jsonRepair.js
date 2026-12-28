'use strict';

/**
 * Salvage a JSON value from a malformed inference answer: code fences
 * anywhere, prose around the JSON, trailing commas, smart quotes, and
 * truncated output (unterminated string / unclosed brackets) are all
 * repaired deterministically before we ever re-ask. Returns the
 * repaired candidate string, or '' when nothing JSON-like exists.
 */
function repairJsonText(raw) {
  let text = String(raw || '').trim();
  if (!text) return '';
  const fenced = text.match(/```(?:json|javascript|js)?\s*\r?\n([\s\S]*?)(?:\r?\n```|$)/);
  if (fenced && /[{[]/.test(fenced[1])) text = fenced[1].trim();
  const start = text.search(/[{[]/);
  if (start === -1) return '';
  text = text.slice(start);
  // Extract the first balanced {...} / [...] respecting strings; if the
  // output was truncated the scan simply runs to the end.
  const stack = [];
  let inString = false;
  let escaped = false;
  let end = text.length;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') stack.push(ch);
    else if (ch === '}' || ch === ']') {
      stack.pop();
      if (stack.length === 0) { end = i + 1; break; }
    }
  }
  let candidate = text.slice(0, end);
  if (inString) candidate += escaped ? '"' : '"';
  candidate = candidate
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/,\s*([}\]])/g, '$1') // trailing commas
    .replace(/,\s*$/, '')
    .replace(/:\s*$/, ': null');
  // Close whatever truncation left open, innermost first.
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    candidate += stack[i] === '{' ? '}' : ']';
  }
  return candidate.replace(/,\s*([}\]])/g, '$1');
}

module.exports = { repairJsonText };
