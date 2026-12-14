#!/usr/bin/env python3
"""Build the 1.0x silence-stripped voiceover from voiceover-master.mp3.

NO speed change: the user said the 1.1x speed disturbed the presenter.
Only silences are removed (silenceremove, -45 dB, keep 0.02 s), exactly the
same removal the 1.1x build used, minus the atempo step.

Outputs:
  work/silences-100.json  - silences detected in voiceover-master.mp3
  public/audio/voiceover-100.mp3 - the stripped 1.0x voiceover
"""
import json
import re
import subprocess

from pathlib import Path
ROOT = str(Path(__file__).resolve().parents[1] / "vidnets-explainer")
SRC = f"{ROOT}/public/audio/voiceover-master.mp3"
OUT = f"{ROOT}/public/audio/voiceover-100.mp3"

# 1. Detect silences at -45 dB, min 0.05 s (same threshold as the 1.1x build).
proc = subprocess.run(
    ["ffmpeg", "-v", "info", "-i", SRC,
     "-af", "silencedetect=noise=-45dB:d=0.05", "-f", "null", "-"],
    capture_output=True, text=True)
starts = [float(x) for x in re.findall(r"silence_start: ([\d.]+)", proc.stderr)]
ends = [float(x) for x in re.findall(r"silence_end: ([\d.]+)", proc.stderr)]
assert len(starts) == len(ends), (len(starts), len(ends))
sils = [[round(s, 4), round(e, 4)] for s, e in zip(starts, ends)]
json.dump(sils, open(f"{ROOT}/work/silences-100.json", "w"), indent=1)
total_removed = sum(e - s for s, e in sils)
print(f"detected {len(sils)} silences, {total_removed:.2f} s total")

# 2. Strip them (keep 0.02 s of each, same as the 1.1x build). No atempo.
subprocess.run(
    ["ffmpeg", "-y", "-v", "error", "-i", SRC,
     "-af", ("silenceremove=start_periods=1:start_threshold=-45dB:"
             "start_silence=0.02:stop_periods=-1:stop_threshold=-45dB:"
             "stop_silence=0.02"),
     "-c:a", "libmp3lame", "-b:a", "160k", OUT],
    check=True)

def dur(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries",
                          "format=duration", "-of", "csv=p=0", path],
                         capture_output=True, text=True, check=True)
    return float(out.stdout.strip())

print(f"voiceover-master: {dur(SRC):.2f} s -> voiceover-100: {dur(OUT):.2f} s "
      f"(predicted {dur(SRC) - total_removed + 0.02 * len(sils):.2f} s)")

# 3. Verify: silencedetect on the stripped track must find nothing >= 0.10 s.
proc = subprocess.run(
    ["ffmpeg", "-v", "info", "-i", OUT,
     "-af", "silencedetect=noise=-45dB:d=0.10", "-f", "null", "-"],
    capture_output=True, text=True)
found = re.findall(r"silence_duration: ([\d.]+)", proc.stderr)
print(f"silences >= 0.10 s left in stripped track: {len(found)} {found[:5]}")
