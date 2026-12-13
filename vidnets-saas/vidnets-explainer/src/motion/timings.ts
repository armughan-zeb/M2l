// Word timings for the 1.0x silence-stripped voiceover, measured by
// audio-energy onsets in voiceover-100.mp3 (scripts/measure_onsets_100.py).
// NO speed change: the 1.1x atempo disturbed the presenter, so this build
// only removes silence. Times are seconds relative to each scene start.
// Display text is the script text: Whisper renders Vidnets as VidNet,
// Nothing as thing, Documentary as Cumentary -- the audio is correct.
// "Pick a style." is on-screen text only (never in the voiceover).
export type TimedWord = { w: string; s: number; e: number };

export const WORDS_HOOK: TimedWord[] = [
  { w: 'Your', s: 0.0, e: 0.04 },
  { w: 'next', s: 0.05, e: 0.27 },
  { w: 'video', s: 0.28, e: 0.63 },
  { w: 'is', s: 0.64, e: 0.93 },
  { w: 'already', s: 0.96, e: 1.36 },
  { w: 'written.', s: 1.37, e: 2.02 },
  { w: 'You', s: 2.03, e: 2.09 },
  { w: 'just', s: 2.1, e: 2.41 },
  { w: 'have', s: 2.42, e: 2.58 },
  { w: 'not', s: 2.73, e: 2.99 },
  { w: 'made', s: 3.0, e: 3.24 },
  { w: 'it', s: 3.25, e: 3.4 },
  { w: 'yet.', s: 3.41, e: 4.17 },
];

export const WORDS_PROMPT: TimedWord[] = [
  { w: 'Type', s: 0.0, e: 0.14 },
  { w: 'one', s: 0.18, e: 0.37 },
  { w: 'script', s: 0.38, e: 0.77 },
  { w: 'into', s: 0.78, e: 1.21 },
  { w: 'Vidnets', s: 1.22, e: 1.73 },
  { w: 'Studio', s: 1.77, e: 2.27 },
];

export const WORDS_DOC: TimedWord[] = [
  { w: 'and', s: 0.0, e: 0.33 },
  { w: 'it', s: 0.34, e: 0.41 },
  { w: 'becomes', s: 0.42, e: 0.69 },
  { w: 'a', s: 0.73, e: 1.04 },
  { w: 'full', s: 1.09, e: 1.49 },
  { w: 'documentary', s: 1.5, e: 2.11 },
  { w: 'in', s: 2.12, e: 2.66 },
  { w: 'minutes.', s: 2.67, e: 3.29 },
];

export const WORDS_STYLES: TimedWord[] = [
  { w: 'Documentary,', s: 0.0, e: 0.62 },
  { w: 'Doodle,', s: 0.66, e: 1.16 },
  { w: 'Stickman,', s: 1.17, e: 1.89 },
  { w: 'Map', s: 1.9, e: 1.97 },
  { w: 'or', s: 1.98, e: 2.24 },
  { w: 'Minecraft.', s: 2.25, e: 2.83 },
];

export const WORDS_ONECLICK: TimedWord[] = [
  { w: 'One', s: 0.0, e: 0.04 },
  { w: 'click', s: 0.05, e: 0.29 },
  { w: 'changes', s: 0.3, e: 0.71 },
  { w: 'everything.', s: 0.72, e: 1.8 },
];

export const WORDS_MID: TimedWord[] = [
  { w: 'It', s: 0.0, e: 0.08 },
  { w: 'writes', s: 0.09, e: 0.43 },
  { w: 'the', s: 0.45, e: 0.7 },
  { w: 'shots,', s: 0.71, e: 1.36 },
  { w: 'finds', s: 1.37, e: 1.58 },
  { w: 'the', s: 1.59, e: 1.85 },
  { w: 'foot', s: 1.89, e: 2.0 },
  { w: 'footage,', s: 2.01, e: 2.54 },
];

export const WORDS_PIPELINE: TimedWord[] = [
  { w: 'cuts', s: 0.0, e: 0.06 },
  { w: 'the', s: 0.11, e: 0.36 },
  { w: 'edit,', s: 0.37, e: 0.7 },
  { w: 'and', s: 0.71, e: 0.8 },
  { w: 'adds', s: 0.81, e: 1.18 },
  { w: 'voice,', s: 1.19, e: 1.83 },
  { w: 'captions', s: 1.87, e: 1.98 },
  { w: 'and', s: 1.99, e: 2.52 },
  { w: 'music.', s: 2.53, e: 3.02 },
];

export const WORDS_RULER: TimedWord[] = [
  { w: 'Every', s: 0.0, e: 0.23 },
  { w: 'scene', s: 0.24, e: 0.59 },
  { w: 'timed', s: 0.6, e: 1.18 },
  { w: 'to', s: 1.22, e: 1.38 },
  { w: 'the', s: 1.39, e: 1.48 },
  { w: 'words.', s: 1.49, e: 1.96 },
];

export const WORDS_BEAT: TimedWord[] = [
  { w: 'Every', s: 0.0, e: 0.13 },
  { w: 'cut', s: 0.14, e: 0.41 },
  { w: 'on', s: 0.44, e: 0.67 },
  { w: 'the', s: 0.68, e: 0.77 },
  { w: 'beat,', s: 0.78, e: 1.18 },
];

export const WORDS_CROSSOUT: TimedWord[] = [
  { w: 'Nothing', s: 0.0, e: 0.09 },
  { w: 'boring,', s: 0.1, e: 0.59 },
  { w: 'Nothing', s: 0.6, e: 0.74 },
  { w: 'wasted.', s: 0.75, e: 1.24 },
];

export const WORDS_CTA: TimedWord[] = [
  { w: 'Create,', s: 0.0, e: 0.51 },
  { w: 'scale,', s: 0.52, e: 1.15 },
  { w: 'automate.', s: 1.19, e: 1.69 },
  { w: 'Try', s: 1.7, e: 1.83 },
  { w: 'Vidnets', s: 1.84, e: 2.21 },
  { w: 'Studio', s: 2.22, e: 2.59 },
  { w: 'today.', s: 2.6, e: 2.98 },
];
