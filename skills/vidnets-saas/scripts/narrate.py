"""Produce one measured neural voice track. Each completed paragraph is reusable."""
import asyncio
import hashlib
import inspect
import json
import math
import os
import re
import subprocess
import sys
import wave
from array import array
from pathlib import Path

import edge_tts

RATE = 24000
FPS = 30
root = Path(sys.argv[1])
ffmpeg = sys.argv[2]
request = json.loads((root / "request.json").read_text(encoding="utf8"))
voice = request["voice"]


def groups(text):
    current = ""
    for piece in re.split(r"(?<=[.!?])\s+", text.strip()):
        for token in piece.split():
            if current and len(current) + len(token) > 850:
                yield current
                current = ""
            current = (current + " " + token).strip()
        if len(current) >= 540:
            yield current
            current = ""
    if current:
        yield current


def decode(data, speed=1.0):
    cmd = [ffmpeg, "-hide_banner", "-loglevel", "error", "-i", "pipe:0"]
    if speed != 1:
        cmd.extend(["-af", "atempo=" + str(speed)])
    return subprocess.run(cmd + ["-ar", str(RATE), "-ac", "1", "-f", "s16le", "pipe:1"],
                          input=data, capture_output=True, check=True, timeout=90).stdout


async def take(text):
    key = hashlib.sha256((voice + "\n" + text).encode()).hexdigest()
    pcm, meta = root / (key + ".pcm"), root / (key + ".json")
    if pcm.exists() and meta.exists():
        cached = json.loads(meta.read_text(encoding="utf8"))
        data = pcm.read_bytes()
        if cached["hash"] == hashlib.sha256(data).hexdigest():
            return data, cached["words"]
    options = {"boundary": "WordBoundary"} if "boundary" in inspect.signature(edge_tts.Communicate).parameters else {}
    audio, words = bytearray(), []
    async for event in edge_tts.Communicate(text, voice, **options).stream():
        if event["type"] == "audio":
            audio.extend(event["data"])
        elif event["type"] == "WordBoundary":
            start = event["offset"] / 1e7
            words.append(dict(text=event["text"], start=start, end=start + event["duration"] / 1e7))
    if not audio or not words:
        raise RuntimeError("Neural speech returned no audio or word timings. Check edge-tts.")
    data = decode(audio)
    if not data or words[-1]["end"] > len(data) / 2 / RATE + .4:
        raise RuntimeError("Voice track ended before the last word.")
    # Keep spelling, punctuation and capitalization exactly when tokens align.
    tokens = text.split()
    if len(tokens) == len(words):
        for word, token in zip(words, tokens):
            word["text"] = token
    pcm.write_bytes(data)
    tmp = meta.with_suffix(".tmp")
    tmp.write_text(json.dumps(dict(hash=hashlib.sha256(data).hexdigest(), words=words)), encoding="utf8")
    os.replace(tmp, meta)
    return data, words


async def main():
    track, words = bytearray(), []
    for text in groups(request["script"]):
        for attempt in range(3):
            try:
                data, beats = await asyncio.wait_for(take(text), timeout=105)
                break
            except Exception as error:
                if attempt == 2 or not (isinstance(error, (TimeoutError, OSError)) or
                        re.search(r"timeout|disconnect|reset|5\d\d|temporary|no audio", str(error), re.I)):
                    raise
                await asyncio.sleep(2 ** attempt)
        offset = len(track) / 2 / RATE
        words.extend(dict(text=b["text"], start=b["start"] + offset, end=b["end"] + offset) for b in beats)
        track.extend(data)
    if not words:
        raise RuntimeError("Missing narration")
    duration = len(track) / 2 / RATE
    minimum = float(request.get("minimumSeconds", 0))
    if minimum > duration:
        if duration < minimum * .85:
            raise RuntimeError("Narration too short for requested duration. Expand narration before rendering.")
        # Time-stretch speech with pitch preserved. Never append silence.
        with wave.open(str(root / "natural.wav"), "wb") as f:
            f.setparams((1, 2, RATE, 0, "NONE", ""))
            f.writeframes(track)
        track = decode((root / "natural.wav").read_bytes(), duration / (minimum + .12))
        new_length = len(track) / 2 / RATE
        if new_length < minimum:
            raise RuntimeError("Voice pacing did not meet the requested duration.")
        for w in words:
            w["start"] *= new_length / duration
            w["end"] *= new_length / duration
        duration = new_length
    samples = array("h", track)
    step = RATE // FPS
    rms = [math.sqrt(sum(v * v for v in samples[i:i + step]) / step) for i in range(0, len(samples), step)]
    if max(rms) < 100:
        raise RuntimeError("Voice track is silent")
    reference = max(200, sorted(rms)[int(len(rms) * .91)])
    envelope = [round(min(1, max(0, (v - 90) / reference)) ** .65, 3) for v in rms]
    with wave.open(str(root / "speech.wav"), "wb") as f:
        f.setparams((1, 2, RATE, 0, "NONE", ""))
        f.writeframes(track)
    meta = dict(duration=duration, words=words, envelope=envelope, voice=voice,
                hash=hashlib.sha256((root / "speech.wav").read_bytes()).hexdigest())
    tmp = root / "timings.tmp"
    tmp.write_text(json.dumps(meta), encoding="utf8")
    os.replace(tmp, root / "timings.json")


if __name__ == "__main__":
    asyncio.run(main())
