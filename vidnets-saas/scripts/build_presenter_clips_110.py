#!/usr/bin/env python3
"""Re-cut the presenter clips for the 1.1x silence-stripped voiceover.

Problem: the 1.1x voiceover had all inter-word silence removed, so the
presenter video can no longer just be sped up 1.1x -- the mouth would drift
up to ~0.8s behind the audio inside a sentence. Fix: cut the video at WORD
boundaries (original word timings from voiceover-master, which shares the
fast clips' timeline), speed each word segment 1.1x, and freeze-fill the
inter-word gaps measured in the final 1.1x track. Result: the mouth moves
exactly when the 1.1x voice speaks.

Inputs: work/voorig-words.json (base, voiceover-master timeline),
work/vo110-words.json (base, final 1.1x track).
"""
import difflib
import json
import subprocess
import sys

ROOT = "/home/hatch/workspace/custom-skills/vidnets-saas/vidnets-explainer"
PRES = f"{ROOT}/public/presenter"

# Time map: original-voiceover time -> final 1.1x-silence-stripped time.
# Built from the silences detected in the 1.1x track (silenceremove removed
# them almost in full: 31.53s -> 25.72s, detected silence total 5.70s).
SILS = json.load(open(f"{ROOT}/work/silences-110.json"))

def fmap(t110):
    return t110 - sum((e - s) for s, e in SILS if e <= t110) - sum(
        (t110 - s) for s, e in SILS if s < t110 < e)

def norm(w):
    w = w.lower().strip(".,!?\"'").replace("\u2019", "'")
    return {"1": "one", "vidnet": "vidnets", "cumentary": "documentary",
            "cumentry": "documentary", "thing": "nothing"}.get(w, w)

orig = json.load(open(f"{ROOT}/work/voorig-words.json"))["words"]
fin = json.load(open(f"{ROOT}/work/vo110-words.json"))["words"]
on = [norm(w["word"]) for w in orig]
fn = [norm(w["word"]) for w in fin]
sm = difflib.SequenceMatcher(a=fn, b=on, autojunk=False)
# map final index -> orig index for matched words
f2o = {}
for tag, i1, i2, j1, j2 in sm.get_opcodes():
    if tag == "equal":
        for k in range(i2 - i1):
            f2o[i1 + k] = j1 + k
    elif tag == "replace":
        # one-to-one where possible (e.g. foot/footage split)
        for k in range(min(i2 - i1, j2 - j1)):
            f2o[i1 + k] = j1 + k
print("aligned", len(f2o), "of", len(fin), "final words;",
      "unmatched final:", [fin[i]["word"] for i in range(len(fin)) if i not in f2o])
print("unmatched orig:", [orig[j]["word"] for j in range(len(orig))
                           if j not in set(f2o.values())])

SCENES = [
    # (name, src clip, final word idx range, orig scene start, freeze offset after word idx, audio end)
    ("hook-110", "master-1-hook-fast.mp4", (0, 12), 0.00, {6: 0.067}, 3.80),
    ("mid-110", "master-4-pipeline-fast.mp4", (38, 45), 17.36, {}, 15.92),
    ("cta-110", "master-6-cta-fast.mp4", (70, 76), 30.62, {73: 0.067}, 25.72),
]
# Exact scene lengths in the new Main.tsx (frames @30fps).
TARGET_FRAMES = {"hook-110": 114, "mid-110": 83, "cta-110": 87}

def clip_dur(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries",
                          "format=duration", "-of", "csv=p=0", path],
                         capture_output=True, text=True, check=True)
    return float(out.stdout.strip())

for name, src, (w0, w1), scene_start, freeze_after, audio_end in SCENES:
    src_path = f"{PRES}/{src}"
    dur = clip_dur(src_path)
    segs = []  # (clip_start, clip_end, gap_after)
    idxs = [i for i in range(w0, w1 + 1) if i in f2o]
    for pos, i in enumerate(idxs):
        o = orig[f2o[i]]
        foff = sum(v for k, v in freeze_after.items() if i >= k)
        # Whisper's orig word END timestamps run long: they trail into the
        # following pause (e.g. "written." 1.84-2.42 orig vs 1.42-1.88
        # final). The word's true span is the MAPPED span, so the video
        # segment starts at the word's orig start and runs exactly
        # (mapped duration x 1.1) seconds of video -- the mouth-moving
        # frames only, no trailing pause. +-0.01s safety pad, absorbed
        # into the following freeze gap so the total stays on the timeline.
        m_start = fmap(o["start"] / 1.1)
        m_end = fmap(o["end"] / 1.1)
        span = max(0.10, (m_end - m_start) * 1.1)
        cs = max(0.0, o["start"] - scene_start + foff - 0.005)
        ce = min(dur, cs + span + 0.01)
        # Gaps from the MAPPED word timings, not Whisper's final-track
        # timestamps (Whisper lags up to ~0.3s on soft onsets, which would
        # inflate the clip with phantom freeze frames).
        nxt = idxs[pos + 1] if pos + 1 < len(idxs) else None
        if nxt is not None:
            gap = fmap(orig[f2o[nxt]]["start"] / 1.1) - m_end - 0.02
        else:
            gap = audio_end - m_end - 0.02
        gap = max(0.0, min(0.5, gap))
        segs.append((cs, ce, gap))
    filters = []
    labels = []
    for n, (cs, ce, gap) in enumerate(segs):
        filters.append(
            f"[0:v]trim=start={cs:.3f}:end={ce:.3f},setpts=(PTS-STARTPTS)/1.1,"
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
    # Force the clip to exactly the scene length (frames): trim the tail
    # freeze if long, tpad (clone last frame) if short. The tail is
    # inter-sentence gap, so trimming/padding it cannot hurt lip-sync.
    target = TARGET_FRAMES[name] / 30.0
    if abs(built - target) > 0.005:
        tmp = out_path + ".tmp.mp4"
        if built > target:
            # Re-encode: stream-copy trim can only cut on keyframes and
            # overshoots (libx264 keyint 250).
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
