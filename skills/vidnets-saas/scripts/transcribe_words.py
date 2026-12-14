#!/usr/bin/env python3
"""Transcribe an audio file with faster-whisper (base, word timestamps).

Writes JSON with the same schema as work/voorig-words.json:
{"duration": ..., "segments": [...], "words": [{"word","start","end"}]}.
Uses the persistent venv at ~/workspace/vidnets-runtime/venv-whisper.
"""
import json
import sys

import av
_orig_open = av.open


def _patched_open(*a, **k):
    k.pop("metadata_errors", None)
    return _orig_open(*a, **k)


av.open = _patched_open
from faster_whisper import WhisperModel

model = WhisperModel("base", device="cpu", compute_type="int8")
path, out = sys.argv[1], sys.argv[2]
segments, info = model.transcribe(path, word_timestamps=True, language="en")
segs, words = [], []
for seg in segments:
    segs.append({"start": round(seg.start, 2), "end": round(seg.end, 2),
                 "text": seg.text.strip()})
    for w in (seg.words or []):
        words.append({"word": w.word.strip(), "start": round(w.start, 2),
                      "end": round(w.end, 2)})
json.dump({"duration": round(info.duration, 2), "segments": segs,
           "words": words}, open(out, "w"), indent=1)
print(f"{path}: {len(words)} words, {round(info.duration, 2)} s -> {out}")
for s in segs:
    print(f"  {s['start']:6.2f}-{s['end']:6.2f}  {s['text']}")
