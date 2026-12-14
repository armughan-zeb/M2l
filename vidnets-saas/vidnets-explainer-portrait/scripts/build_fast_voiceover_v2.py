#!/usr/bin/env python3
"""Portrait fast voiceover: 1.1x + silence removal, with time map.

Steps (run from the portrait project root):
  1. atempo=1.1 on public/audio/voiceover-master.mp3 -> work/vo110-raw-v2.mp3
  2. silencedetect (-40 dB, d=0.05) on the 1.1x track -> work/silences-110-v2.json
  3. silenceremove (same threshold) -> public/audio/voiceover-110-v2.mp3
  4. silencedetect on the result: report any silence >= 0.10 s left.
"""
import json
import re
import subprocess
import sys

ROOT = "/home/hatch/workspace/custom-skills/vidnets-saas/vidnets-explainer-portrait"
SRC = f"{ROOT}/public/audio/voiceover-restored-v2.mp3"
RAW = f"{ROOT}/work/vo110-raw-v2.mp3"
FAST = f"{ROOT}/public/audio/voiceover-110-v2.mp3"
SILS = f"{ROOT}/work/silences-110-v2.json"


def run(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


def detect(path):
    out = run(["ffmpeg", "-v", "info", "-i", path, "-af",
               "silencedetect=noise=-40dB:d=0.02", "-f", "null", "-"])
    starts = [float(x) for x in re.findall(r"silence_start: ([\d.]+)", out.stderr)]
    ends = [float(x) for x in re.findall(r"silence_end: ([\d.]+)", out.stderr)]
    pairs = list(zip(starts, ends))
    return pairs


def dur(path):
    out = run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
               "-of", "csv=p=0", path], check=True)
    return float(out.stdout.strip())


run(["ffmpeg", "-y", "-v", "error", "-i", SRC, "-filter:a", "atempo=1.1",
     "-b:a", "160k", RAW], check=True)
raw_dur = dur(RAW)
pairs = detect(RAW)
json.dump(pairs, open(SILS, "w"))
total_sil = sum(e - s for s, e in pairs)
print(f"1.1x track: {raw_dur:.2f}s, {len(pairs)} silences >= 0.05s, "
      f"total silence {total_sil:.2f}s")
print(f"longest silences: {sorted([round(e-s,2) for s,e in pairs], reverse=True)[:8]}")

run(["ffmpeg", "-y", "-v", "error", "-i", RAW, "-af",
     "silenceremove=start_periods=1:start_threshold=-40dB:start_silence=0.02:"
     "stop_periods=-1:stop_threshold=-40dB:stop_duration=0.02",
     "-b:a", "160k", FAST], check=True)
fast_dur = dur(FAST)
print(f"fast voiceover: {fast_dur:.2f}s (removed {raw_dur - fast_dur:.2f}s, "
      f"expected ~{total_sil:.2f}s)")

left = detect(FAST)
bad = [(round(s, 2), round(e, 2), round(e - s, 2)) for s, e in left if e - s >= 0.10]
print(f"silences >= 0.10s left in fast track: {len(bad)} {bad if bad else ''}")
print(f"all silences left: {[(round(s,2), round(e-s,2)) for s,e in left]}")
