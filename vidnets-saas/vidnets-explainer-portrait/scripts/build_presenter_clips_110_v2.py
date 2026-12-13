#!/usr/bin/env python3
"""Re-cut the PORTRAIT presenter clips for the 1.1x silence-stripped voiceover.

Same method as the landscape build_presenter_clips_110.py, adapted for the
portrait project: the 1.1x voiceover had all inter-word silence removed, so
the presenter video can no longer just be sped up 1.1x -- the mouth would
drift up to ~0.8s behind the audio inside a sentence. Fix: cut the video at
WORD boundaries, speed each word segment 1.1x, and freeze-fill the
inter-word gaps measured in the final 1.1x track. Result: the mouth moves
exactly when the 1.1x voice speaks.

Inputs: work/voorig-norm.json (base, RESTORED voiceover timeline),
work/vo110-norm.json (base, final 1.1x track), work/silences-110.json
(d=0.02 detection on the 1.1x track, matching silenceremove's 0.02s).

TIMING LESSON (measured 2026-12-13, do not re-derive from Whisper alone):
Whisper word timestamps are unreliable for these clips -- it backdates
words into silences and truncates word ends (e.g. it put "Create," at
31.38-31.92 in the old voiceover while the clip's energy shows speech at
1.01-1.66s, and "automate." at 34.24 while energy shows 3.61s). The
segment STARTS below are therefore the clip-time starts measured from the
clips' own transcripts and silencedetect energy, NOT the voiceover
Whisper starts. The CTA word spans are the energy speech spans
(-40 dB), because Whisper truncates "Create," to 0.28s while it is really
0.65s of speech. Gaps come from the mapped final-track timings.
Clip time = restored-voiceover time - chunk start (chunk starts 0 / 17.41 /
31.26 s in the restored voiceover, no silence joins).
"""
import difflib
import json
import subprocess

ROOT = "/home/hatch/workspace/custom-skills/vidnets-saas/vidnets-explainer-portrait"
PRES = f"{ROOT}/public/presenter"

# Time map: original-voiceover time -> final 1.1x-silence-stripped time.
# v2: silences from the v2 fast build (voiceover-110-v2.mp3).
SILS = json.load(open(f"{ROOT}/work/silences-110-v2.json"))


def fmap(t110):
    return t110 - sum((e - s) for s, e in SILS if e <= t110) - sum(
        (t110 - s) for s, e in SILS if s < t110 < e)


def norm(w):
    w = w.lower().strip(".,!?\"'").replace("\u2019", "'")
    return {"1": "one", "vidnet": "vidnets", "venturi": "documentary",
            "cumentry": "documentary", "cumentary": "documentary",
            "thing": "nothing", "matt": "map", "we've": "every",
            "we": "every", "seen": "scene", "recut": "every"}.get(w, w)


orig = json.load(open(f"{ROOT}/work/voorig-norm-v2.json"))["words"]
fin = json.load(open(f"{ROOT}/work/vo110-norm-v2.json"))["words"]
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
print("aligned", len(f2o), "of", len(fin), "final words;",
      "unmatched final:", [fin[i]["word"] for i in range(len(fin)) if i not in f2o])
print("unmatched orig:", [orig[j]["word"] for j in range(len(orig))
                           if j not in set(f2o.values())])

# Clip-time word starts (s), measured from each clip's own transcript and
# silencedetect energy -- see the TIMING LESSON above. The voiceover
# Whisper starts agree within 0.02s except "It" (+0.21s late) and the CTA
# words (Create, -0.17s, automate. -0.63s early).
CLIP_STARTS = {
    "hook-110": [0.00, 0.26, 0.58, 0.96, 1.40, 1.90],
    "mid-110": [0.00, 0.40, 0.68, 0.96, 1.88, 2.30, 2.50],
    "cta-110": [1.013, 2.069, 3.610],
}
# Clip-time speech spans (s) where Whisper truncates the word: "It" is
# 0.40s of speech (Whisper gives 0.20s); the CTA words are the energy
# speech spans (Whisper gives 0.28/0.38/0.40s vs true 0.65/0.72/0.49s).
# v2 word indices in the restored-v2 transcript (78 real words + the
# hallucinated "What?" at 71, which difflib leaves unmatched): hook 0-5,
# mid 40-46, CTA 72-74. Clip-time starts/spans are properties of the source
# clips, unchanged from v1.
SPAN_OVERRIDE = {("mid-110", 40): 0.40, ("cta-110", 72): 0.648,
                 ("cta-110", 73): 0.719, ("cta-110", 74): 0.487}
# Freeze gaps (s) after each word, from the energy-mapped final track.
# CTA words run together in the fast track (Create, ends where scale,
# starts); the mapped Whisper gaps would insert phantom freezes.
GAP_OVERRIDE = {("cta-110", 72): 0.00, ("cta-110", 73): 0.01}

SCENES = [
    # (name, src clip, final word idx range, chunk start in restored v2 voiceover, audio end in final time)
    # audio_end = energy-measured start of the next scene's first word in the fast v2 track.
    ("hook-110", "master-1-hook-portrait.mp4", (0, 5), 0.00, 1.89),
    ("mid-110", "master-4-pipeline-portrait.mp4", (40, 46), 18.24, 15.24),
    ("cta-110", "master-6-cta-portrait.mp4", (72, 74), 32.09, 25.05),
]
# Exact scene lengths (frames @30fps) from the energy-corrected v2 scene
# plan: HOOK 57f, MID 84f, CTA 51f.
TARGET_FRAMES = {"hook-110": 57, "mid-110": 84, "cta-110": 51}


def clip_dur(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries",
                          "format=duration", "-of", "csv=p=0", path],
                         capture_output=True, text=True, check=True)
    return float(out.stdout.strip())


for name, src, (w0, w1), scene_start, audio_end in SCENES:
    src_path = f"{PRES}/{src}"
    dur = clip_dur(src_path)
    segs = []  # (clip_start, clip_end, gap_after)
    idxs = [i for i in range(w0, w1 + 1) if i in f2o]
    starts = CLIP_STARTS[name]
    for pos, i in enumerate(idxs):
        o = orig[f2o[i]]
        # Whisper's orig word END timestamps run long (they trail into the
        # following pause) or, for the CTA words, short (truncated). The
        # word's true span is the MAPPED span, so the video segment starts
        # at the word's CLIP start (energy) and runs exactly
        # (mapped duration x 1.1) seconds of video -- the mouth-moving
        # frames only, no trailing pause. +-0.01s safety pad, absorbed
        # into the following freeze gap so the total stays on the timeline.
        m_start = fmap(o["start"] / 1.1)
        m_end = fmap(o["end"] / 1.1)
        if (name, i) in SPAN_OVERRIDE:
            span = SPAN_OVERRIDE[(name, i)]
        else:
            span = max(0.10, (m_end - m_start) * 1.1)
        cs = max(0.0, starts[pos] - 0.005)
        ce = min(dur, cs + span + 0.01)
        # Gaps from the MAPPED word timings, not Whisper's final-track
        # timestamps (Whisper lags up to ~0.3s on soft onsets, which would
        # inflate the clip with phantom freeze frames).
        if (name, i) in GAP_OVERRIDE:
            gap = GAP_OVERRIDE[(name, i)]
        else:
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
    out_path = f"{PRES}/{name}-v2.mp4"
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
