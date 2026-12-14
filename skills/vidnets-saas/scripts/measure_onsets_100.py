#!/usr/bin/env python3
"""Measure true word onsets/ends in voiceover-100.mp3 by audio energy.

Sequential pass: each word's onset is searched forward from just after the
previous word's end (words are ~0.3 s apart, so a +/-0.5 s window would
catch the previous word's tail). Onset = first 10 ms window at >= -35 dB
RMS sustained >= 30 ms; end = last energetic window before the next
word's onset. Outputs work/words-100-measured.json.
"""
import json

import difflib
import numpy as np

from pathlib import Path
ROOT = str(Path(__file__).resolve().parents[1] / "vidnets-explainer")
SR = 16000
WIN = 160  # 10 ms windows

pcm = np.fromfile("/tmp/vo100.raw", dtype="<f4")
n_win = len(pcm) // WIN
rms = np.sqrt(np.mean(pcm[: n_win * WIN].reshape(n_win, WIN) ** 2, axis=1))
db = 20 * np.log10(np.maximum(rms, 1e-6))
THRESH = -35.0


def first_energetic(a_win, b_win):
    for i in range(max(0, a_win), min(n_win - 3, b_win)):
        if db[i] >= THRESH and db[i + 1] >= THRESH and db[i + 2] >= THRESH:
            return i / 100.0
    return None


def last_energetic(a_win, b_win):
    idx = [i for i in range(max(0, a_win), min(n_win, b_win))
           if db[i] >= THRESH]
    return (max(idx) + 1) / 100.0 if idx else None


SILS = json.load(open(f"{ROOT}/work/silences-100.json"))


def fmap(t):
    return t - sum((e - s) for s, e in SILS if e <= t) - sum(
        (t - s) for s, e in SILS if s < t < e)


def norm(w):
    w = w.lower().strip(".,!?\"'").replace("\u2019", "'")
    return {"1": "one", "vidnet": "vidnets", "cumentary": "documentary",
            "cumentry": "documentary", "thing": "nothing",
            "youmentary": "documentary"}.get(w, w)


orig = json.load(open(f"{ROOT}/work/voorig-words.json"))["words"]
fin = json.load(open(f"{ROOT}/work/vo100-words.json"))["words"]
on = [norm(w["word"]) for w in orig]
fn = [norm(w["word"]) for w in fin]
sm = difflib.SequenceMatcher(a=fn, b=on, autojunk=False)
f2o = {}
for tag, i1, i2, j1, j2 in sm.get_opcodes():
    if tag == "equal":
        for k in range(i2 - i1):
            f2o[i1 + k] = j1 + k
    elif tag == "replace":
        for k in range(min(i2 - i1, j2 - j1)):
            f2o[i1 + k] = j1 + k

# Pass 1: onsets, sequential, forward-only search.
onsets = []
prev_end = 0.0
for i in sorted(f2o):
    j = f2o[i]
    ps = fmap(orig[j]["start"])
    lo = max(ps - 0.15, prev_end + 0.005)
    s = first_energetic(int(lo * 100), int((ps + 0.35) * 100))
    if s is None:
        s = ps
    onsets.append((i, j, s))
    prev_end = s + 0.05  # floor for the next search; refined in pass 2

# Pass 2: ends = last energetic window before the next onset.
measured = []
for k, (i, j, s) in enumerate(onsets):
    nxt = onsets[k + 1][2] if k + 1 < len(onsets) else 27.63
    e = last_energetic(int((s + 0.05) * 100), int((nxt - 0.005) * 100))
    if e is None or e <= s:
        e = s + 0.10
    measured.append({"word": orig[j]["word"], "start": round(s, 2),
                     "end": round(min(e, nxt - 0.01), 2),
                     "fmap_start": round(fmap(orig[j]["start"]), 2),
                     "whisper_start": fin[i]["start"]})
json.dump(measured, open(f"{ROOT}/work/words-100-measured.json", "w"), indent=1)
errs = [m["start"] - m["fmap_start"] for m in measured]
werrs = [m["start"] - m["whisper_start"] for m in measured]
print(f"{len(measured)} words measured")
print(f"onset - fmap:    min {min(errs):+.2f} max {max(errs):+.2f} mean {sum(errs)/len(errs):+.2f}")
print(f"onset - whisper: min {min(werrs):+.2f} max {max(werrs):+.2f} mean {sum(werrs)/len(werrs):+.2f}")
print("worst vs fmap:", sorted(
    [(round(m['start'] - m['fmap_start'], 2), m['word']) for m in measured],
    key=lambda x: abs(x[0]), reverse=True)[:8])
gaps = [(round(b["start"] - a["end"], 2), a["word"], b["word"])
        for a, b in zip(measured, measured[1:])]
print("largest inter-word gaps:", sorted(gaps, reverse=True)[:8])
print("gaps > 0.10 s:", sum(1 for g in gaps if g[0] > 0.10))
print("first words:", [(m["word"], m["start"], m["end"]) for m in measured[:6]])
