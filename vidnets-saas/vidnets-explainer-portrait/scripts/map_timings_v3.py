#!/usr/bin/env python3
"""Map faster-whisper word timings from voiceover-restored-v2.mp3 through
the 1.0x silence-removal time map to the final track timeline, then derive
the portrait scene plan (13 scenes, sentence by sentence).

v3: NO speed change (user: 1.1x disturbed the presenter). Only silence
removal, so fmap is the plain silence map — no /1.1 division anywhere.
"""
import json

ROOT = "/home/hatch/workspace/custom-skills/vidnets-saas/vidnets-explainer-portrait"
SILS = json.load(open(f"{ROOT}/work/silences-100-v3.json"))


def fmap(t):
    return t - sum((e - s) for s, e in SILS if e <= t) - sum(
        (t - s) for s, e in SILS if s < t < e)


orig = json.load(open(f"{ROOT}/work/voorig-norm-v2.json"))["words"]
# Drop the hallucinated "What?" (not in the final track, not a real word).
orig = [w for w in orig if w["word"].strip().lower() != "what?"]
fast = json.load(open(f"{ROOT}/work/vo100-v3.json"))["words"]
FAST_DUR = 29.25
print(f"orig words: {len(orig)}, final words: {len(fast)}, final duration {FAST_DUR}s")

mapped = [{"word": w["word"], "start": round(fmap(w["start"]), 2),
           "end": round(fmap(w["end"]), 2)} for w in orig]
json.dump(mapped, open(f"{ROOT}/work/words-mapped-v3.json", "w"), indent=1)

for i, (m, f) in enumerate(zip(mapped, fast)):
    if abs(m["start"] - f["s"]) > 0.35:
        print(f"  drift word {i} {m['word']!r}: mapped {m['start']} vs "
              f"final-track {f['s']} (diff {m['start'] - f['s']:+.2f})")

SCENES = [
    ("HOOK", 0, 5), ("HOOKTITLE", 6, 12), ("PROMPT", 13, 18),
    ("DOC", 19, 26), ("STYLES", 27, 35), ("ONECLICK", 36, 39),
    ("MID", 40, 46), ("PIPELINE", 47, 55), ("RULER", 56, 61),
    ("BEAT", 62, 70), ("CTA", 71, 73), ("CTAKINETIC", 74, 77),
]
FPS = 30
# Scene boundaries from the FINAL track's own Whisper starts (measured on
# the actual output audio), not the mapped times — the silence map runs
# ~0.4s early in the second half because silenceremove leaves some
# detected silence in place (same lesson as v2).
fin_words = [{"word": w["w"], "start": w["s"], "end": w["e"]} for w in fast]
plan = []
for n, (name, a, b) in enumerate(SCENES):
    start = fin_words[a]["start"]
    end = fin_words[SCENES[n + 1][1]]["start"] if n + 1 < len(SCENES) else FAST_DUR
    plan.append({"name": name, "words": (a, b),
                 "text": " ".join(w["word"] for w in fin_words[a:b + 1]),
                 "start": round(start, 2), "end": round(end, 2),
                 "frames": round((end - start) * FPS)})
plan.append({"name": "OUTRO", "words": None, "text": "VIDNETS STUDIO lockup",
             "start": FAST_DUR, "end": round(FAST_DUR + 0.5, 2), "frames": 15})
json.dump(plan, open(f"{ROOT}/work/scene-plan-v3.json", "w"), indent=1)

total_frames = sum(p["frames"] for p in plan)
print(f"\nscene plan v3 ({len(plan)} scenes, {total_frames} frames = "
      f"{total_frames / FPS:.2f}s incl 0.5s outro):")
for p in plan:
    print(f"  {p['name']:11s} {p['start']:6.2f}-{p['end']:6.2f}s "
          f"{p['frames']:4d}f  {p['text']}")
print(f"\nvoiceover: 39.49s restored-v2 -> 29.25s (1.0x, silence removed only)")
