#!/usr/bin/env python3
"""Map faster-whisper word timings from voiceover-master.mp3 through the
1.1x + silence-removal time map to the final fast-track timeline, then
derive the portrait scene plan (13 scenes, sentence by sentence).

Time map: a word at orig time t plays at final time fmap(t / 1.1), where
fmap subtracts every detected silence in the 1.1x track that ends before
that point. Whisper's orig word END timestamps trail into the following
pause, so scene boundaries use word START times only; a scene ends where
the next scene starts.
"""
import json

ROOT = "/home/hatch/workspace/custom-skills/vidnets-saas/vidnets-explainer-portrait"
SILS = json.load(open(f"{ROOT}/work/silences-110.json"))


def fmap(t110):
    return t110 - sum((e - s) for s, e in SILS if e <= t110) - sum(
        (t110 - s) for s, e in SILS if s < t110 < e)


def load(path):
    d = json.load(open(path))
    return [{"word": w["w"], "start": w["s"], "end": w["e"]} for w in d["words"]]


orig = load(f"{ROOT}/work/voorig-words.json")
fast = load(f"{ROOT}/work/vo110-words.json")
# Final fast-track duration (voice end, measured); outro hold is added after it.
FAST_DUR = 25.02
print(f"orig words: {len(orig)}, fast words: {len(fast)}, fast duration {FAST_DUR}s")

mapped = [{"word": w["word"], "start": round(fmap(w["start"] / 1.1), 2),
           "end": round(fmap(w["end"] / 1.1), 2)} for w in orig]
json.dump(mapped, open(f"{ROOT}/work/words-mapped.json", "w"), indent=1)

# Sanity: mapped word order/times vs the fast track's own Whisper timings.
for i, (m, f) in enumerate(zip(mapped, fast)):
    if abs(m["start"] - f["start"]) > 0.35:
        print(f"  drift word {i} {m['word']!r}: mapped {m['start']} vs "
              f"fast-track {f['start']} (diff {m['start'] - f['start']:+.2f})")

# Scene plan: (name, first word idx, last word idx). "Pick a style." is
# on-screen text only (not in the voiceover) and rides on the Styles scene.
# NOTE: word indices are for the RESTORED voiceover transcript, whose
# tokenization differs from the old one ("stick man" is two words,
# "Recut" is one): STYLES runs to Minecraft. (33), ONECLICK is 34-37,
# MID is 38-44, CTA is 68-70, CTAKINETIC is 71-74.
SCENES = [
    ("HOOK", 0, 5), ("HOOKTITLE", 6, 12), ("PROMPT", 13, 18),
    ("DOC", 19, 26), ("STYLES", 27, 33), ("ONECLICK", 34, 37),
    ("MID", 38, 44), ("PIPELINE", 45, 53), ("RULER", 54, 59),
    ("BEAT", 60, 67), ("CTA", 68, 70), ("CTAKINETIC", 71, 74),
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
json.dump(plan, open(f"{ROOT}/work/scene-plan.json", "w"), indent=1)

total_frames = sum(p["frames"] for p in plan)
print(f"\nscene plan ({len(plan)} scenes, {total_frames} frames = "
      f"{total_frames / FPS:.2f}s incl 0.5s outro):")
for p in plan:
    print(f"  {p['name']:11s} {p['start']:6.2f}-{p['end']:6.2f}s "
          f"{p['frames']:4d}f  {p['text']}")
print(f"\nvoiceover: 38.66s restored -> 25.02s fast "
      f"(1.1x + {38.66 - 25.02 - (38.66 - 38.66 / 1.1):.2f}s silence removed)")
