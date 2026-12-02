'use strict';

/**
 * Drive video filenames (Nov 30, 2026 — operator order, QUEUE + RESILIENCE).
 *
 * The Drive filename carries the video TITLE so the file is identifiable
 * in the channel's Videos folder without opening the sheet:
 *
 *   <Sanitized Title> - <TaskID>.mp4
 *
 * e.g. "What Happens Seconds After Death - AD010.mp4".
 *
 * The TaskID stays in the name (last, before .mp4) and in
 * appProperties.vidzeoTaskId, so every TaskID-based matcher — the CMS
 * Sync Drive & Upload scan, the sheet dedupe, the COMPLETED check —
 * keeps working. The old `<TaskID>_video.mp4` form is still recognised
 * on read (legacy files are never renamed out from under the CMS), it is
 * just no longer produced.
 *
 * Sanitization: Drive forbids `/` and NUL in names and the CMS/sheet
 * tooling chokes on `\/:*?"<>|` and control characters. Those become
 * `-` (slashes) or are dropped, whitespace collapses, and the name is
 * capped so the TaskID suffix always survives.
 */

const ILLEGAL_RE = /[\\/:*?"<>|\x00-\x1f]/g;
const MAX_BASE_LENGTH = 180;

function sanitizeTitleForFileName(title) {
  let s = String(title || '')
    .replace(/\//g, ' - ')          // slash would look like a folder
    .replace(ILLEGAL_RE, '')        // drop the rest of the illegal set
    .replace(/\s+/g, ' ')          // collapse runs of whitespace
    .trim()
    .replace(/[. ]+$/, '');        // no trailing dots/spaces (Windows-hostile)
  return s;
}

/**
 * Canonical Drive filename for a video. Falls back to the legacy
 * `<TaskID>_video.mp4` when there is no usable title, so a job that
 * somehow has no title anywhere still gets a unique, matchable name.
 */
function driveFileName(title, taskId) {
  const tid = String(taskId || '').trim();
  const clean = sanitizeTitleForFileName(title);
  if (!clean || !tid) {
    return tid ? `${tid}_video.mp4` : 'video.mp4';
  }
  let base = `${clean} - ${tid}`;
  if (base.length > MAX_BASE_LENGTH) {
    // Keep the TaskID suffix intact; truncate the title part only.
    const suffix = ` - ${tid}`;
    base = `${clean.slice(0, Math.max(1, MAX_BASE_LENGTH - suffix.length)).trimEnd()}${suffix}`;
  }
  return `${base}.mp4`;
}

/**
 * Parse a Drive video filename back to { taskId, title }. Patterns, in
 * priority order (appProperties.vidzeoTaskId always wins over the name
 * and is handled by the caller):
 *   "<Title> - <TaskID>.mp4"   (current canonical form)
 *   "<TaskID>_video.mp4"       (legacy)
 *   "<TaskID>.mp4"
 *   "<TaskID>_*.mp4" / "<TaskID> - *.mp4" (legacy variants)
 * Returns { taskId: '', title: '' } when nothing matches.
 */
function parseDriveVideoName(name) {
  const raw = String(name || '').trim();
  if (!raw) return { taskId: '', title: '' };
  let m = raw.match(/^(.*?)\s+-\s+([A-Za-z0-9]{2,24})\.mp4$/i);
  if (m) return { taskId: m[2].toUpperCase(), title: m[1].trim() };
  m = raw.match(/^([A-Za-z0-9]{2,24})_video\.mp4$/i);
  if (m) return { taskId: m[1].toUpperCase(), title: '' };
  m = raw.match(/^([A-Za-z0-9]{2,24})\.mp4$/i);
  if (m) return { taskId: m[1].toUpperCase(), title: '' };
  m = raw.match(/^([A-Za-z0-9]{2,24})[_ ].*\.mp4$/i);
  if (m) return { taskId: m[1].toUpperCase(), title: '' };
  return { taskId: '', title: '' };
}

module.exports = {
  sanitizeTitleForFileName,
  driveFileName,
  parseDriveVideoName,
  MAX_BASE_LENGTH
};
