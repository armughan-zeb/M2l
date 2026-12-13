#!/usr/bin/env python3
"""Re-cut the PORTRAIT presenter clips for the 1.0x silence-stripped voiceover.

Same word-cut method as build_presenter_clips_110_v2.py, but WITHOUT any
speed change (user: 1.1x disturbed the presenter). The voiceover had all
silence removed at 1.0x, so the presenter video is cut at WORD boundaries
at natural speed and freeze-filled in the inter-word gaps measured in the
final 1.0x track. Result: the mouth moves exactly when the 1.0x voice
speaks. No atempo, no setpts speed-up anywhere.

Inputs: work/voorig-norm-v2.json (base, RESTORED voiceover timeline),
work/vo100-v3.json (base, final 1.0x track), work/silences-100-v3.json
(d=0.02 detection, matching silenceremove's 0.02s).

TIMING LESSON (measured 2026-12-13, do not re-derive from Whisper alone):
Whisper word timestamps are unreliable for these clips -- it backdates
words into silences and truncates word ends. The segment STARTS below are
the clip-time starts measured from the clips' own transcripts and
silencedetect energy, NOT the voiceover Whisper starts. The CTA word spans
are the energy speech spans (-40 dB). Gaps come from the mapped final-track
timings, cross-checked against the final track's own Whisper starts (the
silence map runs ~0.4s early in the second half, so scene cuts use the
final track's starts).
Clip time = restored-voiceover time - chunk start (chunk starts 0 / 18.24 /
32.09 s in the restored voiceover, no silence joins).
"""
import difflib
import json
import subprocess

ROOT = "/home/hatch/workspace/custom-skills/vidnets-saas/vidnets-explainer-portrait"
PRES = f"{ROOT}/public/presenter"

# Time map: original-voiceover time -> final 1.0x-silence-stripped time.
SILS = json.load(open(f"{ROOT}/work/silences-100-v3.json"))


def fmap(t):
    return t - sum((e - s) for s, e in SILS if e <= t) - sum(
        (t - s) for s, e in SILS if s < t < e)


def norm(w):
    w = w.lower().strip(".,!?\"'").replace("\u2019", "'")
    return {"1": "one", "vidnet": "vidnets", "venturi": "documentary",
            "cumentry": "documentary", "cumentary": "documentary",
            "thing": "nothing", "matt": "map", "we've": "every",
            "we": "every", "seen": "scene", "recut": "every"}.get(w, w)


orig = [w for w in json.load(open(f"{ROOT}/work/voorig-norm-v2.json"))["words"]
        if w["word"].strip().lower() != "what?"]
fin_raw = json.load(open(f"{ROOT}/work/vo100-v3.json"))["words"]
fin = [{"word": w["w"], "start": w["s"], "end": w["e"]} for w in fin_raw]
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
# silencedetect energy. Unchanged from v2 (properties of the source clips).
CLIP_STARTS = {
    "hook-100": [0.00, 0.26, 0.58, 0.96, 1.40, 1.90],
    "mid-100": [0.00, 0.40, 0.68, 0.96, 1.88, 2.30, 2.50],
    "cta-100": [1.013, 2.069, 3.610],
}
SPAN_OVERRIDE = {("mid-100", 40): 0.40, ("cta-100", 72): 0.648,
                 ("cta-100", 73): 0.719, ("cta-100", 74): 0.487}
GAP_OVERRIDE = {("cta-100", 72): 0.00, ("cta-100", 73): 0.01}

SCENES = [
    # (name, src clip, final word idx range, chunk start in restored v2 voiceover, audio end in final time)
    # audio_end = start of the next scene's first word in the final 1.0x track.
    ("hook-100", "master-1-hook-portrait.mp4", (0, 5), 0.00, 2.08),
    ("mid-100", "master-4-pipeline-portrait.mp4", (40, 46), 18.24, 16.88),
    ("cta-100", "master-6-cta-portrait.mp4", (72, 74), 32.09, 27.44),
]
# Exact scene lengths (frames @30fps) from the v3 scene plan.
TARGET_FRAMES = {"hook-100": 62, "mid-100": 92, "cta-100": 59}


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
        m_start = fmap(o["start"])
        m_end = fmap(o["end"])
        if (name, i) in SPAN_OVERRIDE:
            span = SPAN_OVERRIDE[(name, i)]
        else:
            span = max(0.10, m_end - m_start)
        cs = max(0.0, starts[pos] - 0.005)
        ce = min(dur, cs + span + 0.01)
        if (name, i) in GAP_OVERRIDE:
            gap = GAP_OVERRIDE[(name, i)]
        else:
            nxt = idxs[pos + 1] if pos + 1 < len(idxs) else None
            if nxt is not None:
                # Prefer the final track's own Whisper start for the next
                # word (measured on the actual output audio); fall back to
                # the mapped time.
                nxt_start = fin[nxt]["start"]
                gap = nxt_start - m_end - 0.02
            else:
                gap = audio_end - m_end - 0.02
            gap = max(0.0, min(0.5, gap))
        segs.append((cs, ce, gap))
    filters = []
    labels = []
    for n, (cs, ce, gap) in enumerate(segs):
        filters.append(
            f"[0:v]trim=start={cs:.3f}:end={ce:.3f},setpts=PTS-STARTPTS,"
            f"tpad=stop_duration={gap:.3f}:stop_mode=clone[v{n}]")
        labels.append(f"[v{n}]")
    filters.append(f"{''.join(labels)}concat=n={len(segs)}:v=1:a=0[out]")
    out_path = f"{PRES}/{name}-v3.mp4"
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
