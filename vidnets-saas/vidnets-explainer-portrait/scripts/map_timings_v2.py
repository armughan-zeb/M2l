#!/usr/bin/env python3
"""Map faster-whisper word timings from voiceover-restored-v2.mp3 through
the 1.1x + silence-removal time map to the final fast-track timeline, then
derive the portrait scene plan (13 scenes, sentence by sentence).

v2: the restored track now includes "Pick a style." (spliced from the
original chunk-3 clip, 0.30-1.13 s, clean segment verified by transcription),
so the full 78-word script is spoken. The restored transcript has one
Whisper hallucination, "What?" between "wasted." and "Create," (over the
CTA clip's 0.09 s artifact blip); it is dropped before mapping because it
is not a real word and the fast track does not contain it.
"""
import json

ROOT = "/home/hatch/workspace/custom-skills/vidnets-saas/vidnets-explainer-portrait"
SILS = json.load(open(f"{ROOT}/work/silences-110-v2.json"))


def fmap(t110):
    return t110 - sum((e - s) for s, e in SILS if e <= t110) - sum(
        (t110 - s) for s, e in SILS if s < t110 < e)


def load(path):
    d = json.load(open(path))
    return [{"word": w["w"], "start": w["s"], "end": w["e"]} for w in d["words"]]


orig = load(f"{ROOT}/work/voorig-words-v2.json")
# Drop the hallucinated "What?" (not in the fast track, not a real word).
orig = [w for w in orig if w["word"].strip().lower() != "what?"]
fast = load(f"{ROOT}/work/vo110-words-v2.json")
# Final fast-track duration (voice end, measured); outro hold is added after it.
FAST_DUR = 26.89
print(f"orig words: {len(orig)}, fast words: {len(fast)}, fast duration {FAST_DUR}s")

mapped = [{"word": w["word"], "start": round(fmap(w["start"] / 1.1), 2),
           "end": round(fmap(w["end"] / 1.1), 2)} for w in orig]
json.dump(mapped, open(f"{ROOT}/work/words-mapped-v2.json", "w"), indent=1)

# Sanity: mapped word order/times vs the fast track's own Whisper timings.
for i, (m, f) in enumerate(zip(mapped, fast)):
    if abs(m["start"] - f["start"]) > 0.35:
        print(f"  drift word {i} {m['word']!r}: mapped {m['start']} vs "
              f"fast-track {f['start']} (diff {m['start'] - f['start']:+.2f})")

# Scene plan: (name, first word idx, last word idx). v2 tokenization:
# "Stickman" is one word, "Every cut" is two words; "Pick a style." is
# now spoken (words 27-29) at the head of the Styles scene.
SCENES = [
    ("HOOK", 0, 5), ("HOOKTITLE", 6, 12), ("PROMPT", 13, 18),
    ("DOC", 19, 26), ("STYLES", 27, 35), ("ONECLICK", 36, 39),
    ("MID", 40, 46), ("PIPELINE", 47, 55), ("RULER", 56, 61),
    ("BEAT", 62, 70), ("CTA", 71, 73), ("CTAKINETIC", 74, 77),
]
FPS = 30
plan = []
for n, (name, a, b) in enumerate(SCENES):
    start = mapped[a]["start"]
    end = mapped[SCENES[n + 1][1]]["start"] if n + 1 < len(SCENES) else FAST_DUR
    plan.append({"name": name, "words": (a, b),
                 "text": " ".join(w["word"] for w in mapped[a:b + 1]),
                 "start": round(start, 2), "end": round(end, 2),
                 "frames": round((end - start) * FPS)})
plan.append({"name": "OUTRO", "words": None, "text": "VIDNETS STUDIO lockup",
             "start": FAST_DUR, "end": round(FAST_DUR + 0.5, 2), "frames": 15})
json.dump(plan, open(f"{ROOT}/work/scene-plan-v2.json", "w"), indent=1)

total_frames = sum(p["frames"] for p in plan)
print(f"\nscene plan v2 ({len(plan)} scenes, {total_frames} frames = "
      f"{total_frames / FPS:.2f}s incl 0.5s outro):")
for p in plan:
    print(f"  {p['name']:11s} {p['start']:6.2f}-{p['end']:6.2f}s "
          f"{p['frames']:4d}f  {p['text']}")
print(f"\nvoiceover: 39.49s restored-v2 -> 26.89s fast "
      f"(1.1x + silence removed)")
