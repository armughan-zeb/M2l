#!/usr/bin/env python3
"""Portrait voiceover v3: 1.0x speed, silence removal ONLY.

User correction: 1.1x disturbed the presenter. No atempo, no speed change.
Steps (run from the portrait project root):
  1. silencedetect (-40 dB, d=0.02) on public/audio/voiceover-restored-v2.mp3
     -> work/silences-100-v3.json
  2. silenceremove (same threshold) -> public/audio/voiceover-100-v3.mp3
  3. silencedetect on the result: report any silence >= 0.10 s left.
"""
import json
import re
import subprocess

ROOT = "/home/hatch/workspace/custom-skills/vidnets-saas/vidnets-explainer-portrait"
SRC = f"{ROOT}/public/audio/voiceover-restored-v2.mp3"
OUT = f"{ROOT}/public/audio/voiceover-100-v3.mp3"
SILS = f"{ROOT}/work/silences-100-v3.json"


def run(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


def detect(path):
    out = run(["ffmpeg", "-v", "info", "-i", path, "-af",
               "silencedetect=noise=-40dB:d=0.02", "-f", "null", "-"])
    starts = [float(x) for x in re.findall(r"silence_start: ([\d.]+)", out.stderr)]
    ends = [float(x) for x in re.findall(r"silence_end: ([\d.]+)", out.stderr)]
    return list(zip(starts, ends))


def dur(path):
    out = run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
               "-of", "csv=p=0", path], check=True)
    return float(out.stdout.strip())


src_dur = dur(SRC)
pairs = detect(SRC)
json.dump(pairs, open(SILS, "w"))
total_sil = sum(e - s for s, e in pairs)
print(f"source: {src_dur:.2f}s, {len(pairs)} silences >= 0.02s, "
      f"total silence {total_sil:.2f}s")
print(f"longest silences: {sorted([round(e-s,2) for s,e in pairs], reverse=True)[:10]}")

run(["ffmpeg", "-y", "-v", "error", "-i", SRC, "-af",
     "silenceremove=start_periods=1:start_threshold=-40dB:start_silence=0.02:"
     "stop_periods=-1:stop_threshold=-40dB:stop_duration=0.02",
     "-b:a", "160k", OUT], check=True)
out_dur = dur(OUT)
print(f"1.0x voiceover: {out_dur:.2f}s (removed {src_dur - out_dur:.2f}s, "
      f"expected ~{total_sil:.2f}s)")

left = detect(OUT)
bad = [(round(s, 2), round(e, 2), round(e - s, 2)) for s, e in left if e - s >= 0.10]
print(f"silences >= 0.10s left: {len(bad)} {bad if bad else ''}")
print(f"all silences left: {[(round(s,2), round(e-s,2)) for s,e in left]}")
