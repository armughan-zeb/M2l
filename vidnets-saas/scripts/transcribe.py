import json, sys
import av
_orig_open = av.open
def _patched_open(*a, **k):
    k.pop("metadata_errors", None)
    return _orig_open(*a, **k)
av.open = _patched_open

from faster_whisper import WhisperModel

model = WhisperModel("tiny", device="cpu", compute_type="int8")
for path in sys.argv[1:]:
    segments, info = model.transcribe(path, word_timestamps=True, language="en")
    words = []
    for seg in segments:
        for w in (seg.words or []):
            words.append({"w": w.word, "s": round(w.start, 2), "e": round(w.end, 2)})
    print(json.dumps({"file": path, "duration": round(info.duration, 2), "words": words}))
