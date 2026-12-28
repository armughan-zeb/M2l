'use strict';

/**
 * Failure classification shared by every execution lane (CMS, Drive
 * sheet, Supabase queue).
 *
 * Dec 28, 2026 (Armughan): agents returned syntax errors, script
 * requests timed out / expired, and inference responses were malformed
 * or empty — and jobs were directly FAILED for it. The same error was
 * transient on one lane and terminal on another because each lane had
 * its own narrow regex.
 *
 * Rule: an inference / script / generated-code failure is NEVER a
 * terminal job failure. It is a retryable, park-and-retry class on
 * every lane: checkpoints stay, attempts are not burned, and the job
 * resumes until it completes. Only genuinely terminal conditions
 * (revoked credential, lost lease, style isolation, OpenRouter
 * misconfiguration, presenter quota) stay terminal, and they are
 * excluded explicitly below.
 */

const TERMINAL_PATTERNS = [
  /OpenRouter/i,
  /Style isolation violation/i,
  /lease lost|lease held/i,
  /credential was revoked/i,
  /PRESENTER_QUOTA|presenter video budget/i,
];

const INFERENCE_PATTERNS = [
  // Malformed / truncated / empty inference answers (syntax errors).
  /returned invalid JSON/i,
  /invalid JSON/i,
  /Unexpected token/i,
  /Unexpected end of JSON/i,
  /SyntaxError/i,
  /returned an empty response/i,
  /returned empty/i,
  /returned no content/i,
  /returned no narration/i,
  /unusable narration/i,
  // Script / narration generation requests.
  /narration sections failed/i,
  /Adaptive narration sections failed/i,
  /script validation failed/i,
  /script command failed/i,
  /empty narration/i,
  /empty shotsJs/i,
  /incomplete per-beat storyboard/i,
  // Inference transport: timeout, expiry, cancellation by pool death,
  // gateway/rate-limit, no worker claimed, endpoint 429/5xx.
  /Muse \S+ request [a-f0-9]+ (failed|timed out|expired)/i,
  /Muse inference (failed|timed out|unavailable)/i,
  /Muse inference endpoint returned HTTP (408|429|5\d\d)/i,
  /Muse inference transport/i,
  /MUSE_TRANSPORT_UNAVAILABLE/i,
  /no worker claimed/i,
  /inference command was cancelled/i,
  /inbox request .* (expired|failed)/i,
  /claimsPaused|inference pool/i,
  // Generated-code QA / lint / compile gates.
  /QA check|lint gate|compile:/i,
  // Validation gates fed by inference output.
  /validation failed/i,
];

const INFERENCE_CODES = new Set([
  'INFERENCE_INVALID_JSON',
  'INFERENCE_EMPTY',
  'INFERENCE_VALIDATION',
  'INFERENCE_EXHAUSTED',
  'INFERENCE_TIMEOUT',
  'INFERENCE_TRANSPORT',
]);

function isInferenceClassError(error) {
  if (!error) return false;
  if (error.inferenceClass === true) return true;
  if (error.code && INFERENCE_CODES.has(String(error.code))) return true;
  if (error.code === 'PRESENTER_QUOTA' || error.code === 'DRIVE_LEASE_LOST' || error.code === 'DRIVE_LEASE_HELD') return false;
  if (error.name === 'SyntaxError') return true;
  const msg = String(error.message || error || '');
  if (TERMINAL_PATTERNS.some((re) => re.test(msg))) return false;
  return INFERENCE_PATTERNS.some((re) => re.test(msg));
}

module.exports = { isInferenceClassError, INFERENCE_CODES };
