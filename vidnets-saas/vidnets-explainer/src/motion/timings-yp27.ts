// Word timings for YoutubePolicies2027, energy-measured onsets in
// public/audio/voiceover-youtube-2027.mp3 (work/yp27/measure_yp27.py).
// NATURAL SPEED: no atempo anywhere; only silence removed.
// Display text is the script text (316 words by whitespace count).
// Whisper merges "the thirty-first" into "31st": the caption splits
// that token 0.18 s in ("the" + "thirty-first"). Whisper artifacts
// "Ling." and "So," in the final-track transcript are NOT real words
// (energy maps them onto "you" / the accept-Second join) and are
// never captioned.
export type TimedWord = { w: string; s: number; e: number };

export const WORDS_YP27_HOOK_A: TimedWord[] = [
  { w: 'YouTube', s: 0.0, e: 1.53 },
  { w: 'is', s: 1.54, e: 2.05 },
  { w: 'changing', s: 2.06, e: 2.83 },
  { w: 'its', s: 2.84, e: 3.31 },
  { w: 'money', s: 3.32, e: 3.83 },
  { w: 'rules', s: 3.84, e: 4.31 },
  { w: 'on', s: 4.32, e: 4.85 },
];

export const WORDS_YP27_HOOK_B: TimedWord[] = [
  { w: 'February', s: 0.0, e: 0.47 },
  { w: 'the', s: 0.48, e: 0.79 },
  { w: 'first,', s: 0.8, e: 1.6 },
  { w: '2027.', s: 1.61, e: 2.66 },
  { w: 'And', s: 2.67, e: 2.77 },
  { w: 'if', s: 2.81, e: 3.0 },
  { w: 'you', s: 3.01, e: 3.14 },
  { w: 'earn', s: 3.15, e: 3.41 },
];

export const WORDS_YP27_AFFECTS: TimedWord[] = [
  { w: 'from', s: 0.0, e: 0.23 },
  { w: 'your', s: 0.24, e: 0.41 },
  { w: 'channel,', s: 0.42, e: 0.94 },
  { w: 'this', s: 0.98, e: 1.26 },
  { w: 'affects', s: 1.31, e: 1.67 },
  { w: 'you.', s: 1.68, e: 2.12 },
  { w: 'Here', s: 2.13, e: 2.64 },
  { w: 'is', s: 2.65, e: 2.98 },
  { w: 'what', s: 2.99, e: 3.18 },
  { w: 'is', s: 3.19, e: 3.41 },
];

export const WORDS_YP27_ROADMAP: TimedWord[] = [
  { w: 'actually', s: 0.0, e: 0.46 },
  { w: 'changing', s: 0.51, e: 0.94 },
  { w: 'and', s: 0.95, e: 1.19 },
  { w: 'how', s: 1.26, e: 1.56 },
  { w: 'to', s: 1.6, e: 1.87 },
  { w: 'keep', s: 1.88, e: 2.13 },
  { w: 'your', s: 2.14, e: 2.41 },
  { w: 'channel', s: 2.42, e: 2.79 },
  { w: 'safe.', s: 2.8, e: 3.28 },
];

export const WORDS_YP27_BAR: TimedWord[] = [
  { w: 'First,', s: 0.0, e: 0.39 },
  { w: 'the', s: 0.4, e: 0.45 },
  { w: 'bar', s: 0.46, e: 0.71 },
  { w: 'to', s: 0.72, e: 0.85 },
  { w: 'join', s: 0.86, e: 1.13 },
  { w: 'the', s: 1.17, e: 1.33 },
  { w: 'Partner', s: 1.34, e: 1.62 },
  { w: 'Program', s: 1.67, e: 2.1 },
  { w: 'doubles.', s: 2.14, e: 2.75 },
];

export const WORDS_YP27_DASH8K: TimedWord[] = [
  { w: 'new', s: 0.0, e: 0.14 },
  { w: 'channels', s: 0.15, e: 0.48 },
  { w: 'will', s: 0.49, e: 0.7 },
  { w: 'need', s: 0.71, e: 0.9 },
  { w: 'one', s: 0.91, e: 1.48 },
  { w: 'thousand', s: 1.49, e: 1.75 },
  { w: 'subscribers', s: 1.76, e: 2.28 },
  { w: 'and', s: 2.29, e: 2.69 },
  { w: 'eight', s: 2.7, e: 2.98 },
  { w: 'thousand', s: 3.03, e: 3.47 },
  { w: 'qualified', s: 3.48, e: 3.94 },
  { w: 'watch', s: 3.95, e: 4.39 },
  { w: 'hours.', s: 4.4, e: 4.75 },
];

export const WORDS_YP27_SHORTS20M: TimedWord[] = [
  { w: 'in', s: 0.0, e: 0.09 },
  { w: 'a', s: 0.1, e: 0.23 },
  { w: 'year', s: 0.24, e: 0.57 },
  { w: 'or', s: 0.58, e: 0.85 },
  { w: 'twenty', s: 0.86, e: 1.36 },
  { w: 'million', s: 1.37, e: 1.92 },
  { w: 'Shorts', s: 1.93, e: 2.49 },
  { w: 'views', s: 2.53, e: 2.87 },
  { w: 'in', s: 2.88, e: 3.18 },
  { w: 'ninety', s: 3.19, e: 3.59 },
  { w: 'days', s: 3.85, e: 4.12 },
];

export const WORDS_YP27_KEEP: TimedWord[] = [
  { w: 'If', s: 0.0, e: 0.4 },
  { w: 'you', s: 0.41, e: 0.6 },
  { w: 'are', s: 0.61, e: 0.82 },
  { w: 'already', s: 0.83, e: 1.44 },
  { w: 'in,', s: 1.46, e: 1.77 },
  { w: 'you', s: 1.78, e: 1.92 },
  { w: 'keep', s: 1.93, e: 2.2 },
  { w: 'your', s: 2.22, e: 2.32 },
  { w: 'place.', s: 2.46, e: 2.78 },
  { w: 'But', s: 2.79, e: 3.18 },
  { w: 'you', s: 3.19, e: 3.36 },
  { w: 'must', s: 3.37, e: 3.54 },
  { w: 'accept', s: 3.7, e: 4.23 },
];

export const WORDS_YP27_TERMS: TimedWord[] = [
  { w: 'the', s: 0.0, e: 0.14 },
  { w: 'new', s: 0.15, e: 0.3 },
  { w: 'terms', s: 0.39, e: 0.82 },
  { w: 'by', s: 0.83, e: 1.09 },
  { w: 'January', s: 1.1, e: 1.49 },
  { w: 'the', s: 1.6, e: 1.78 },
  { w: 'thirty-first', s: 1.78, e: 2.57 },
  { w: 'or', s: 2.58, e: 2.74 },
  { w: 'your', s: 2.75, e: 2.98 },
  { w: 'earnings', s: 2.99, e: 3.36 },
  { w: 'stop', s: 3.37, e: 3.72 },
];

export const WORDS_YP27_POOL_A: TimedWord[] = [
  { w: 'Second,', s: 0.0, e: 0.51 },
  { w: 'from', s: 0.52, e: 0.63 },
  { w: 'February,', s: 0.64, e: 1.41 },
  { w: 'a', s: 1.42, e: 1.5 },
  { w: 'channel', s: 1.51, e: 1.94 },
  { w: 'only', s: 1.97, e: 2.4 },
  { w: 'earns', s: 2.48, e: 2.72 },
  { w: 'from', s: 2.73, e: 3.1 },
  { w: 'the', s: 3.11, e: 3.41 },
  { w: 'Shorts', s: 3.42, e: 3.82 },
  { w: 'Pool', s: 3.83, e: 4.06 },
  { w: 'in', s: 4.07, e: 4.48 },
];

export const WORDS_YP27_POOL_B: TimedWord[] = [
  { w: 'months', s: 0.0, e: 0.51 },
  { w: 'where', s: 0.52, e: 0.71 },
  { w: 'it', s: 0.72, e: 0.86 },
  { w: 'had', s: 0.91, e: 1.01 },
  { w: 'ten', s: 1.02, e: 1.54 },
  { w: 'million', s: 1.55, e: 1.81 },
  { w: 'qualified', s: 1.9, e: 2.52 },
  { w: 'Shorts', s: 2.53, e: 3.09 },
  { w: 'views', s: 3.1, e: 3.25 },
  { w: 'in', s: 3.26, e: 3.49 },
  { w: 'the', s: 3.5, e: 3.61 },
  { w: 'last', s: 3.62, e: 3.89 },
  { w: 'ninety', s: 3.9, e: 4.26 },
  { w: 'days.', s: 4.39, e: 4.79 },
];

export const WORDS_YP27_MID: TimedWord[] = [
  { w: 'Third,', s: 0.0, e: 0.51 },
  { w: 'you', s: 0.52, e: 0.62 },
  { w: 'stay', s: 0.63, e: 0.93 },
  { w: 'active', s: 0.98, e: 1.55 },
  { w: 'with', s: 1.56, e: 1.89 },
  { w: 'one', s: 1.9, e: 2.59 },
  { w: 'thousand', s: 2.66, e: 3.18 },
  { w: 'watch', s: 3.19, e: 3.53 },
  { w: 'hours', s: 3.54, e: 4.04 },
  { w: 'a', s: 4.13, e: 4.38 },
  { w: 'year.', s: 4.42, e: 4.75 },
];

export const WORDS_YP27_ACT_1M: TimedWord[] = [
  { w: 'or', s: 0.0, e: 0.18 },
  { w: 'one', s: 0.19, e: 0.59 },
  { w: 'million', s: 0.6, e: 0.87 },
  { w: 'Shorts', s: 0.88, e: 1.43 },
  { w: 'views', s: 1.44, e: 1.63 },
  { w: 'in', s: 1.64, e: 2.03 },
  { w: 'ninety', s: 2.04, e: 2.37 },
  { w: 'days,', s: 2.59, e: 2.91 },
];

export const WORDS_YP27_ACT_2VID: TimedWord[] = [
  { w: 'or', s: 0.0, e: 0.43 },
  { w: 'two', s: 0.44, e: 0.81 },
  { w: 'long', s: 0.82, e: 1.17 },
  { w: 'videos', s: 1.18, e: 1.59 },
  { w: 'or', s: 1.6, e: 2.21 },
];

export const WORDS_YP27_ACT_5SH: TimedWord[] = [
  { w: 'five', s: 0.0, e: 0.71 },
  { w: 'Shorts', s: 0.72, e: 1.19 },
  { w: 'every', s: 1.2, e: 2.01 },
  { w: 'ninety', s: 2.02, e: 2.41 },
  { w: 'days.', s: 2.42, e: 2.83 },
];

export const WORDS_YP27_INAUTH_A: TimedWord[] = [
  { w: 'The', s: 0.0, e: 0.08 },
  { w: 'biggest', s: 0.09, e: 0.34 },
  { w: 'reason', s: 0.35, e: 0.74 },
  { w: 'is', s: 0.75, e: 1.08 },
  { w: 'inauthentic', s: 1.09, e: 1.88 },
  { w: 'content:', s: 1.89, e: 2.58 },
  { w: 'videos', s: 2.59, e: 2.87 },
  { w: 'that', s: 2.88, e: 3.13 },
];

export const WORDS_YP27_INAUTH_B: TimedWord[] = [
  { w: 'are', s: 0.0, e: 0.13 },
  { w: 'mass-produced', s: 0.14, e: 1.15 },
  { w: 'generic,', s: 1.16, e: 1.82 },
  { w: 'and', s: 1.83, e: 1.96 },
  { w: 'interchangeable,', s: 1.97, e: 2.91 },
];

export const WORDS_YP27_AI_OK: TimedWord[] = [
  { w: 'Using', s: 0.0, e: 0.28 },
  { w: 'AI', s: 0.29, e: 0.54 },
  { w: 'is', s: 0.59, e: 0.95 },
  { w: 'not', s: 0.97, e: 1.14 },
  { w: 'the', s: 1.33, e: 1.37 },
  { w: 'problem.', s: 1.38, e: 1.98 },
];

export const WORDS_YP27_AI_TMPL: TimedWord[] = [
  { w: 'Templated', s: 0.0, e: 0.46 },
  { w: 'AI', s: 0.47, e: 0.77 },
  { w: 'videos', s: 0.78, e: 1.25 },
  { w: 'with', s: 1.26, e: 1.59 },
  { w: 'no', s: 1.6, e: 1.95 },
  { w: 'original', s: 1.96, e: 2.59 },
  { w: 'insight', s: 2.6, e: 3.18 },
  { w: 'are.', s: 3.19, e: 3.68 },
];

export const WORDS_YP27_REUSED_A: TimedWord[] = [
  { w: 'The', s: 0.0, e: 0.06 },
  { w: 'second', s: 0.07, e: 0.31 },
  { w: 'reason', s: 0.37, e: 0.7 },
  { w: 'is', s: 0.71, e: 1.08 },
  { w: 'reused', s: 1.09, e: 1.81 },
  { w: 'content:', s: 1.96, e: 2.48 },
  { w: 'other', s: 2.49, e: 2.61 },
  { w: 'people\'s', s: 2.65, e: 3.26 },
  { w: 'clips', s: 3.31, e: 3.46 },
];

export const WORDS_YP27_REUSED_B: TimedWord[] = [
  { w: 'with', s: 0.0, e: 0.25 },
  { w: 'nothing', s: 0.26, e: 0.77 },
  { w: 'meaningful', s: 0.78, e: 1.49 },
  { w: 'added.', s: 1.55, e: 1.96 },
];

export const WORDS_YP27_STRIKES_A: TimedWord[] = [
  { w: 'And', s: 0.0, e: 0.2 },
  { w: 'third', s: 0.24, e: 0.55 },
  { w: 'is', s: 0.56, e: 0.92 },
  { w: 'copyright:', s: 0.99, e: 1.6 },
  { w: 'three', s: 1.61, e: 1.82 },
  { w: 'strikes', s: 1.88, e: 2.25 },
  { w: 'in', s: 2.26, e: 2.52 },
  { w: 'ninety', s: 2.53, e: 2.93 },
  { w: 'days', s: 2.96, e: 3.4 },
];

export const WORDS_YP27_STRIKES_B: TimedWord[] = [
  { w: 'can', s: 0.0, e: 0.06 },
  { w: 'take', s: 0.07, e: 0.3 },
  { w: 'the', s: 0.34, e: 0.45 },
  { w: 'whole', s: 0.46, e: 0.73 },
  { w: 'channel', s: 0.74, e: 1.11 },
  { w: 'down,', s: 1.12, e: 1.25 },
];

export const WORDS_YP27_FIX1: TimedWord[] = [
  { w: 'First,', s: 0.0, e: 0.55 },
  { w: 'accept', s: 0.59, e: 1.04 },
  { w: 'the', s: 1.05, e: 1.3 },
  { w: 'new', s: 1.31, e: 1.6 },
  { w: 'terms', s: 1.62, e: 2.06 },
  { w: 'before', s: 2.07, e: 2.58 },
  { w: 'January', s: 2.59, e: 3.23 },
  { w: 'the', s: 3.26, e: 3.44 },
  { w: 'thirty-first.', s: 3.44, e: 4.6 },
];

export const WORDS_YP27_FIX2_A: TimedWord[] = [
  { w: 'Second,', s: 0.0, e: 0.82 },
  { w: 'make', s: 0.83, e: 0.98 },
  { w: 'every', s: 0.99, e: 1.51 },
  { w: 'video', s: 1.59, e: 1.7 },
  { w: 'different:', s: 1.82, e: 2.51 },
];

export const WORDS_YP27_FIX2_B: TimedWord[] = [
  { w: 'Your', s: 0.0, e: 0.12 },
  { w: 'own', s: 0.15, e: 0.32 },
  { w: 'script,', s: 0.43, e: 0.94 },
  { w: 'your', s: 0.95, e: 1.04 },
  { w: 'own', s: 1.1, e: 1.36 },
  { w: 'angle,', s: 1.37, e: 1.97 },
  { w: 'your', s: 1.98, e: 2.05 },
  { w: 'own', s: 2.14, e: 2.55 },
  { w: 'edit.', s: 2.59, e: 2.74 },
];

export const WORDS_YP27_REAL_A: TimedWord[] = [
  { w: 'Third,', s: 0.0, e: 1.61 },
  { w: 'if', s: 1.62, e: 1.89 },
  { w: 'a', s: 1.9, e: 2.0 },
  { w: 'scene', s: 2.06, e: 2.35 },
  { w: 'looks', s: 2.36, e: 2.89 },
  { w: 'real', s: 2.9, e: 3.51 },
  { w: 'but', s: 3.52, e: 3.82 },
];

export const WORDS_YP27_REAL_B: TimedWord[] = [
  { w: 'was', s: 0.0, e: 0.19 },
  { w: 'made', s: 0.2, e: 0.51 },
  { w: 'by', s: 0.52, e: 0.87 },
  { w: 'AI', s: 0.88, e: 1.28 },
  { w: 'turn', s: 1.29, e: 1.52 },
  { w: 'on', s: 1.6, e: 1.81 },
  { w: 'the', s: 1.83, e: 2.16 },
  { w: 'altered', s: 2.17, e: 2.59 },
  { w: 'content', s: 2.67, e: 3.04 },
  { w: 'label', s: 3.05, e: 3.5 },
  { w: 'when', s: 3.51, e: 3.62 },
  { w: 'you', s: 3.63, e: 3.8 },
  { w: 'upload.', s: 4.46, e: 4.5 },
];

export const WORDS_YP27_DISCLOSE: TimedWord[] = [
  { w: 'Disclosing', s: 0.0, e: 1.5 },
  { w: 'it', s: 1.51, e: 1.78 },
  { w: 'does', s: 1.82, e: 1.94 },
  { w: 'not', s: 1.95, e: 2.3 },
  { w: 'cut', s: 2.31, e: 2.68 },
  { w: 'your', s: 2.69, e: 3.0 },
  { w: 'reach', s: 3.01, e: 3.53 },
  { w: 'or', s: 3.54, e: 3.9 },
  { w: 'your', s: 3.91, e: 4.08 },
  { w: 'earnings.', s: 4.26, e: 4.5 },
];

export const WORDS_YP27_RECORDS: TimedWord[] = [
  { w: 'Fourth,', s: 0.0, e: 0.58 },
  { w: 'keep', s: 0.64, e: 0.88 },
  { w: 'records', s: 0.89, e: 1.37 },
  { w: 'of', s: 1.38, e: 1.71 },
  { w: 'your', s: 1.72, e: 1.83 },
  { w: 'licenses,', s: 1.84, e: 2.84 },
  { w: 'scripts', s: 2.85, e: 3.01 },
  { w: 'and', s: 3.02, e: 3.36 },
  { w: 'sources.', s: 3.59, e: 3.93 },
];

export const WORDS_YP27_APPEAL_A: TimedWord[] = [
  { w: 'And', s: 0.0, e: 0.33 },
  { w: 'if', s: 0.34, e: 0.47 },
  { w: 'a', s: 0.48, e: 0.55 },
  { w: 'decision', s: 0.56, e: 0.9 },
  { w: 'goes', s: 0.94, e: 1.24 },
  { w: 'against', s: 1.28, e: 1.63 },
  { w: 'you,', s: 1.64, e: 2.12 },
  { w: 'you', s: 2.13, e: 2.24 },
  { w: 'have', s: 2.27, e: 2.39 },
  { w: 'twenty-one', s: 2.4, e: 3.06 },
  { w: 'days', s: 3.07, e: 3.67 },
  { w: 'to', s: 3.74, e: 3.92 },
  { w: 'appeal.', s: 3.94, e: 4.44 },
];

export const WORDS_YP27_APPEAL_B: TimedWord[] = [
  { w: 'with', s: 0.0, e: 0.1 },
  { w: 'a', s: 0.11, e: 0.35 },
  { w: 'short', s: 0.39, e: 0.8 },
  { w: 'video', s: 0.81, e: 1.2 },
  { w: 'showing', s: 1.21, e: 1.67 },
  { w: 'how', s: 1.68, e: 2.01 },
  { w: 'you', s: 2.02, e: 2.35 },
  { w: 'make', s: 2.36, e: 2.63 },
  { w: 'your', s: 2.64, e: 2.87 },
  { w: 'content.', s: 2.95, e: 3.38 },
];

export const WORDS_YP27_CTA_A: TimedWord[] = [
  { w: 'The', s: 0.0, e: 0.07 },
  { w: 'rules', s: 0.08, e: 0.31 },
  { w: 'are', s: 0.35, e: 0.61 },
  { w: 'stricter,', s: 0.62, e: 1.17 },
  { w: 'but', s: 1.18, e: 1.24 },
  { w: 'they', s: 1.25, e: 1.38 },
  { w: 'reward', s: 1.39, e: 1.78 },
  { w: 'original', s: 1.79, e: 2.4 },
  { w: 'work', s: 2.41, e: 2.86 },
  { w: 'made', s: 2.87, e: 3.09 },
  { w: 'by', s: 3.1, e: 3.37 },
  { w: 'a', s: 3.38, e: 3.59 },
  { w: 'real', s: 3.6, e: 3.97 },
  { w: 'creator.', s: 3.98, e: 4.55 },
];

export const WORDS_YP27_CTA_B: TimedWord[] = [
  { w: 'Check', s: 0.0, e: 0.14 },
  { w: 'your', s: 0.15, e: 0.36 },
  { w: 'channel', s: 0.37, e: 0.65 },
  { w: 'today,', s: 0.66, e: 1.09 },
  { w: 'accept', s: 1.1, e: 1.44 },
  { w: 'the', s: 1.45, e: 1.62 },
  { w: 'new', s: 1.63, e: 1.78 },
  { w: 'terms.', s: 1.79, e: 2.32 },
  { w: 'and', s: 2.33, e: 2.45 },
  { w: 'keep', s: 2.46, e: 2.64 },
  { w: 'making', s: 2.68, e: 2.97 },
  { w: 'videos', s: 2.98, e: 3.41 },
  { w: 'only', s: 3.42, e: 3.82 },
  { w: 'you', s: 3.83, e: 4.24 },
  { w: 'could', s: 4.25, e: 4.29 },
  { w: 'make.', s: 4.3, e: 4.42 },
];
