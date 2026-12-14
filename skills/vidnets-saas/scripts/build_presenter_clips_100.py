#!/usr/bin/env python3
"""Re-cut the presenter clips for the 1.0x silence-stripped voiceover.

Same word-boundary method as scripts/build_presenter_clips_110.py, but
with NO speed change: the 1.1x atempo disturbed the presenter, so this
build only removes silence. Differences from the 1.1x script:
  - no /1.1 anywhere: segment lengths come from the fmap span directly,
    and setpts is plain PTS-STARTPTS;
  - word placement uses ENERGY-MEASURED onsets (work/words-100-measured.json)
    instead of the fmap alone (the fmap drifts up to -0.16 s from
    micro-pauses below the detection floor);
  - the silence map is work/silences-100.json (detected on voiceover-master).

Inputs: work/voorig-words.json (orig timeline),
work/words-100-measured.json (measured onsets in the voiceover-100 timeline).
"""
import difflib
import json
import subprocess

from pathlib import Path
ROOT = str(Path(__file__).resolve().parents[1] / "vidnets-explainer")
PRES = f"{ROOT}/public/presenter"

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
meas = json.load(open(f"{ROOT}/work/words-100-measured.json"))
# meas[i] aligns 1:1 with orig[i] (both 76 words, same order).
assert len(orig) == len(meas) == 76

PLAN = json.load(open(f"{ROOT}/work/plan-100.json"))
SCENES = [
    # (name, src clip, word idx range, clip-time offset, freeze offset,
    #  scene end in final-track seconds)
    # Ranges are indices into the 76-word orig/measured lists: hook 0-12,
    # mid 37-44 (It...footage,), cta 69-75 (Create...today.). The 0.067 s
    # offsets sit after the in-chunk sentence joins: hook idx 6 ("You",
    # S1->S2) and cta idx 72 ("Try", S13->S14).
    ("hook-100", "master-1-hook-fast.mp4", (0, 12), 0.00, {6: 0.067},
     PLAN["scenes"]["HOOK"]["end_s"]),
    ("mid-100", "master-4-pipeline-fast.mp4", (37, 44), 17.36, {},
     PLAN["scenes"]["MID"]["end_s"]),
    ("cta-100", "master-6-cta-fast.mp4", (69, 75), 30.62, {72: 0.067},
     PLAN["scenes"]["CTA"]["end_s"]),
]
# Exact Sequence durations in frames @30fps (hook starts at frame 0, so its
# duration is its end frame, not end-start).
TARGET_FRAMES = {
    "hook-100": PLAN["scenes"]["HOOK"]["end_f"],
    "mid-100": PLAN["scenes"]["MID"]["frames"],
    "cta-100": PLAN["scenes"]["CTA"]["frames"],
}


def clip_dur(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries",
                          "format=duration", "-of", "csv=p=0", path],
                         capture_output=True, text=True, check=True)
    return float(out.stdout.strip())


for name, src, (w0, w1), scene_start, freeze_after, audio_end in SCENES:
    src_path = f"{PRES}/{src}"
    dur = clip_dur(src_path)
    segs = []  # (clip_start, clip_end, gap_after)
    idxs = list(range(w0, w1 + 1))
    for pos, i in enumerate(idxs):
        o = orig[i]
        m = meas[i]
        foff = sum(v for k, v in freeze_after.items() if i >= k)
        # Segment length: the mouth-moving span of the word. The fmap span
        # subtracts any silence inside Whisper's (over-long) word span, so
        # the trailing pause is not included. Capped so the segment never
        # runs into the next word's onset.
        span = fmap(o["end"]) - fmap(o["start"])
        nxt = idxs[pos + 1] if pos + 1 < len(idxs) else None
        if nxt is not None:
            max_span = meas[nxt]["start"] - m["start"] - 0.01
        else:
            max_span = audio_end - m["start"] - 0.01
        span = max(0.10, min(span, max_span))
        cs = max(0.0, o["start"] - scene_start + foff - 0.005)
        ce = min(dur, cs + span + 0.01)
        if nxt is not None:
            gap = meas[nxt]["start"] - (m["start"] + span) - 0.01
        else:
            gap = audio_end - (m["start"] + span) - 0.01
        gap = max(0.0, min(0.5, gap))
        segs.append((cs, ce, gap))
    filters, labels = [], []
    for n, (cs, ce, gap) in enumerate(segs):
        filters.append(
            f"[0:v]trim=start={cs:.3f}:end={ce:.3f},setpts=PTS-STARTPTS,"
            f"tpad=stop_duration={gap:.3f}:stop_mode=clone[v{n}]")
        labels.append(f"[v{n}]")
    filters.append(f"{''.join(labels)}concat=n={len(segs)}:v=1:a=0[out]")
    out_path = f"{PRES}/{name}.mp4"
    cmd = ["ffmpeg", "-y", "-v", "error", "-i", src_path,
           "-filter_complex", ";".join(filters),
           "-map", "[out]", "-r", "30", "-c:v", "libx264",
           "-pix_fmt", "yuv420p", "-an", out_path]
    subprocess.run(cmd, check=True)
    built = clip_dur(out_path)
    target = TARGET_FRAMES[name] / 30.0
    if abs(built - target) > 0.005:
        tmp = out_path + ".tmp.mp4"
        if built > target:
            subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", out_path,
                            "-t", f"{target:.3f}", "-r", "30", "-c:v", "libx264",
                            "-pix_fmt", "yuv420p", "-an", tmp], check=True)
        else:
            subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", out_path,
                            "-vf", f"tpad=stop_duration={target - built:.3f}:stop_mode=clone",
                            "-r", "30", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                            "-an", tmp], check=True)
        subprocess.run(["mv", tmp, out_path], check=True)
    print(f"{name}: {len(segs)} word segments -> {out_path} "
          f"({clip_dur(out_path):.2f}s, scene {TARGET_FRAMES[name]}f = {target:.2f}s)")
