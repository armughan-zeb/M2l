#!/usr/bin/env python3
"""Emit src/motion/timings.ts: per-scene word timings for the 1.1x voiceover.

Source: work/words-mapped.json (faster-whisper base word timings from
voiceover-master.mp3 mapped through the silence-removal time map).
Display text is the script text: Whisper renders Vidnets as VidNet,
Nothing as thing, Documentary as Cumentary -- the audio is correct.
"""
import json

from pathlib import Path
ROOT = str(Path(__file__).resolve().parents[1] / "vidnets-explainer")
mapped = json.load(open(f"{ROOT}/work/words-mapped.json"))
FIX = {"VidNet": "Vidnets", "thing": "Nothing", "Cumentary,": "Documentary,"}

# (name, mapped scene start in seconds, word index range in mapped list)
SCENES = [
    ("HOOK", 0.00, (0, 12)), ("PROMPT", 3.79, (13, 18)), ("DOC", 6.12, (19, 26)),
    ("STYLES", 9.14, (27, 32)), ("ONECLICK", 11.79, (33, 36)), ("MID", 13.16, (37, 44)),
    ("PIPELINE", 15.92, (45, 53)), ("RULER", 18.76, (54, 59)), ("BEAT", 20.58, (60, 64)),
    ("CROSSOUT", 21.62, (65, 68)), ("CTA", 22.84, (69, 75)),
]

lines = [
    "// Word timings for the 1.1x silence-stripped voiceover, measured by",
    "// mapping faster-whisper (base) word timings from voiceover-master.mp3",
    "// through the silence-removal time map (see scripts/build_presenter_clips_110.py).",
    "// Times are seconds relative to each scene start. Display text is the",
    "// script text: Whisper renders Vidnets as VidNet, Nothing as thing,",
    "// Documentary as Cumentary -- the audio is correct, the ASR is not.",
    '// "Pick a style." is on-screen text only (never in the voiceover).',
    "export type TimedWord = { w: string; s: number; e: number };",
    "",
]
for name, start, (a, b) in SCENES:
    lines.append(f"export const WORDS_{name}: TimedWord[] = [")
    for m in mapped[a:b + 1]:
        disp = FIX.get(m["word"], m["word"])
        lines.append(
            f"  {{ w: '{disp}', s: {round(m['start'] - start, 2)}, "
            f"e: {round(m['end'] - start, 2)} }},")
    lines.append("];")
    lines.append("")
open(f"{ROOT}/src/motion/timings.ts", "w").write("\n".join(lines))
print(open(f"{ROOT}/src/motion/timings.ts").read())
