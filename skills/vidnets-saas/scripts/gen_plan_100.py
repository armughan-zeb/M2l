#!/usr/bin/env python3
"""Compute 1.0x scene boundaries + timings from measured word onsets.

Sources: work/words-100-measured.json (energy-measured onsets/ends in the
voiceover-100 timeline, orig word text) and work/voorig-words.json
(orig Whisper times, for clip-cut segment lengths via the fmap span).

Outputs:
  src/motion/timings.ts      - caption word timings (measured, scene-relative)
  work/plan-100.json         - scene frame boundaries, punch/tick frames,
                               prompt-bar params, presenter-clip targets
"""
import json

from pathlib import Path
ROOT = str(Path(__file__).resolve().parents[1] / "vidnets-explainer")
FPS = 30
FIX = {"VidNet": "Vidnets", "thing": "Nothing", "Cumentary,": "Documentary,",
       "Cumentary": "Documentary", "Youmentary,": "Documentary,",
       "1": "one"}

meas = json.load(open(f"{ROOT}/work/words-100-measured.json"))
orig = json.load(open(f"{ROOT}/work/voorig-words.json"))["words"]
SILS = json.load(open(f"{ROOT}/work/silences-100.json"))


def fmap(t):
    return t - sum((e - s) for s, e in SILS if e <= t) - sum(
        (t - s) for s, e in SILS if s < t < e)


# Scene word ranges (same 12 scenes as the 1.1x rebuild).
SCENES = [
    ("HOOK", (0, 12)), ("PROMPT", (13, 18)), ("DOC", (19, 26)),
    ("STYLES", (27, 32)), ("ONECLICK", (33, 36)), ("MID", (37, 44)),
    ("PIPELINE", (45, 53)), ("RULER", (54, 59)), ("BEAT", (60, 64)),
    ("CROSSOUT", (65, 68)), ("CTA", (69, 75)),
]

# Scene start = measured start of its first word; end = next scene's start.
starts = [meas[a]["start"] for _, (a, b) in SCENES]
ends = starts[1:] + [meas[75]["end"]]
plan = {"scenes": {}, "cuts": [], "total_frames": 0}
for (name, (a, b)), s, e in zip(SCENES, starts, ends):
    sf, ef = int(round(s * FPS)), int(round(e * FPS))
    plan["scenes"][name] = {"words": [a, b], "start_s": round(s, 2),
                            "end_s": round(e, 2), "start_f": sf,
                            "end_f": ef, "frames": ef - sf}
    plan["cuts"].append(ef)
voice_end_f = int(round(meas[75]["end"] * FPS))
plan["voice_end_f"] = voice_end_f
plan["total_frames"] = voice_end_f + 15  # 0.50 s outro lockup
plan["cuts"] = plan["cuts"][:-1] + [voice_end_f]
print("scenes (frames):")
for name, d in plan["scenes"].items():
    print(f"  {name:9s} {d['start_f']:4d}-{d['end_f']:4d}  {d['frames']:3d}f  "
          f"{d['start_s']:5.2f}-{d['end_s']:5.2f}s")
print(f"voice ends frame {voice_end_f} ({voice_end_f/30:.2f}s), "
      f"total {plan['total_frames']}f = {plan['total_frames']/30:.2f}s")
print("sentence-boundary gaps (s):",
      [round(starts[k + 1] - meas[SCENES[k][1][1]]["end"], 2)
       for k in range(len(SCENES) - 1)])

# Presenter punch frames (scene-relative, from measured word starts).
def punch(scene, words):
    d = plan["scenes"][scene]
    return [int(round((meas[i]["start"] - d["start_s"]) * FPS)) for i in words]

plan["punch"] = {
    "HOOK": punch("HOOK", [2, 4, 12]),       # video, already, yet.
    "MID": punch("MID", [40, 44]),           # shots, / footage,
    "CTA": punch("CTA", [71, 75]),           # automate. / today.
}
print("punch frames:", plan["punch"])

# Pipeline step light-up frames (scene-relative): cuts/voice/captions/music.
pl = plan["scenes"]["PIPELINE"]
plan["pipeline_steps"] = {
    "Cut": int(round((meas[45]["start"] - pl["start_s"]) * FPS)),
    "Voice": int(round((meas[50]["start"] - pl["start_s"]) * FPS)),
    "Captions": int(round((meas[51]["start"] - pl["start_s"]) * FPS)),
    "Music": int(round((meas[53]["start"] - pl["start_s"]) * FPS)),
}
print("pipeline steps:", plan["pipeline_steps"])

# PromptBar typing: 35 chars, typeStart 8, finish as "Studio" ends.
pr = plan["scenes"]["PROMPT"]
studio_end_f = int(round((meas[18]["end"] - pr["start_s"]) * FPS))
vidnets_f = int(round((meas[17]["start"] - pr["start_s"]) * FPS))
fpc = round((studio_end_f - 8 - 2) / 35, 2)
plan["promptbar"] = {"framesPerChar": fpc, "cutFrame": vidnets_f,
                     "readyChipFrame": pr["frames"] - 10,
                     "typeStart": 8}
print("promptbar:", plan["promptbar"])

# Presenter-clip targets: scene lengths in frames + final-track audio ends.
plan["clips"] = {
    "hook-100": {"target_frames": plan["scenes"]["HOOK"]["frames"],
                 "audio_end": plan["scenes"]["HOOK"]["end_s"]},
    "mid-100": {"target_frames": plan["scenes"]["MID"]["frames"],
                "audio_end": plan["scenes"]["MID"]["end_s"]},
    "cta-100": {"target_frames": plan["scenes"]["CTA"]["frames"],
                "audio_end": plan["scenes"]["CTA"]["end_s"]},
}
json.dump(plan, open(f"{ROOT}/work/plan-100.json", "w"), indent=1)

# timings.ts from MEASURED starts/ends, scene-relative.
lines = [
    "// Word timings for the 1.0x silence-stripped voiceover, measured by",
    "// audio-energy onsets in voiceover-100.mp3 (scripts/measure_onsets_100.py).",
    "// NO speed change: the 1.1x atempo disturbed the presenter, so this build",
    "// only removes silence. Times are seconds relative to each scene start.",
    "// Display text is the script text: Whisper renders Vidnets as VidNet,",
    "// Nothing as thing, Documentary as Cumentary -- the audio is correct.",
    '// "Pick a style." is on-screen text only (never in the voiceover).',
    "export type TimedWord = { w: string; s: number; e: number };",
    "",
]
for name, (a, b) in SCENES:
    d = plan["scenes"][name]
    lines.append(f"export const WORDS_{name}: TimedWord[] = [")
    for m in meas[a:b + 1]:
        disp = FIX.get(m["word"], m["word"])
        lines.append(
            f"  {{ w: '{disp}', s: {round(m['start'] - d['start_s'], 2)}, "
            f"e: {round(m['end'] - d['start_s'], 2)} }},")
    lines.append("];")
    lines.append("")
open(f"{ROOT}/src/motion/timings.ts", "w").write("\n".join(lines))
print("wrote src/motion/timings.ts + work/plan-100.json")
