"""Measure, trim and cache one Muse CLI take per sentence."""
import hashlib
import json
import os
import re
import subprocess
import sys
import threading
import time
import wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

root = Path(sys.argv[1])
ffmpeg = sys.argv[2]
tts = sys.argv[3]
job = json.loads((root / 'request.json').read_text(encoding='utf-8'))
rate = 24000
voice = job['voice']
sentences = re.split(r'(?<=[.!?])\s+', job['script'].strip())
cache = root.parent / 'takes'
cache.mkdir(exist_ok=True)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def atomic(file, data):
    # Unique temp per writer: parallel takes never share a partial file.
    temp = file.with_suffix(f'.partial-{os.getpid()}-{threading.get_ident()}')
    temp.write_bytes(data)
    os.replace(temp, file)


# One lock per cache key so duplicate sentences cannot race the same mp3.
_key_locks = {}
_key_locks_guard = threading.Lock()


def key_lock(key):
    with _key_locks_guard:
        return _key_locks.setdefault(key, threading.Lock())


def _take(sentence, speed):
    key = digest(json.dumps([voice, speed, sentence]).encode())
    pcm, meta = cache / (key + '.pcm'), cache / (key + '.json')
    if pcm.exists() and meta.exists():
        check = json.loads(meta.read_bytes())
        data = pcm.read_bytes()
        if digest(data) == check['hash']:
            return data, check['raw']
    mp3 = cache / (key + '.mp3')
    for attempt in range(3):
        try:
            res = subprocess.run([tts, 'speak', '--text-stdin', '--voice', voice, '--speed', str(speed),
                                  '--format', 'mp3', '--output', str(mp3)], input=sentence.encode(),
                                 capture_output=True, timeout=110)
            if res.returncode == 0:
                break
            if not re.search(rb'timeout|reset|temporary|5\d\d|unavailable', res.stderr, re.I) or attempt == 2:
                raise RuntimeError('Muse speech unavailable. Check CLI voice and account.')
        except subprocess.TimeoutExpired:
            if attempt == 2:
                raise
        time.sleep(2 ** attempt)
    args = [ffmpeg, '-v', 'error', '-i', str(mp3), '-ac', '1', '-ar', str(rate), '-f', 's16le', '-']
    raw = subprocess.run(args, check=True, capture_output=True, timeout=45).stdout
    filters = ('silenceremove=start_periods=1:start_duration=0.005:start_threshold=-42dB:'
               'stop_periods=-1:stop_duration=0.05:stop_threshold=-42dB,'
               'afade=t=in:d=0.005,areverse,afade=t=in:d=0.005,areverse')
    data = subprocess.run(args[:-1] + ['-af', filters, '-'], check=True, capture_output=True, timeout=45).stdout
    if len(data) < rate // 5:
        raise RuntimeError('Empty or silent sentence returned by Muse')
    atomic(pcm, data)
    atomic(meta, json.dumps({'hash': digest(data), 'raw': len(raw)}).encode())
    return data, len(raw)


def take(sentence, speed):
    key = digest(json.dumps([voice, speed, sentence]).encode())
    with key_lock(key):
        return _take(sentence, speed)


TTS_WORKERS = 4
parallel_stats = {'workers': TTS_WORKERS, 'maxInFlight': 0, 'assembleSeconds': 0.0}
_in_flight = 0
_in_flight_lock = threading.Lock()


def assemble(speed):
    # Sentence takes synthesize in parallel (bounded, like documentary
    # section workers); assembly order stays deterministic.
    global _in_flight
    started = time.time()

    def tracked(sentence):
        global _in_flight
        with _in_flight_lock:
            _in_flight += 1
            parallel_stats['maxInFlight'] = max(parallel_stats['maxInFlight'], _in_flight)
        try:
            return take(sentence, speed)
        finally:
            with _in_flight_lock:
                _in_flight -= 1

    with ThreadPoolExecutor(max_workers=TTS_WORKERS) as pool:
        takes = list(pool.map(tracked, sentences))
    parallel_stats['assembleSeconds'] = round(
        parallel_stats['assembleSeconds'] + time.time() - started, 3)
    track, words, raw = bytearray(), [], 0
    for sentence, (data, size) in zip(sentences, takes):
        raw += size
        if track:
            track.extend(bytes(rate // 10))
        start = len(track) / (rate * 2)
        tokens = sentence.split()
        unit = len(data) / (rate * 2 * sum(map(len, tokens)))
        for token in tokens:
            end = start + unit * len(token)
            words.append(dict(text=token, start=start, end=end))
            start = end
        track.extend(data)
    return track, words, raw


minimum = job['minimumSeconds']
# Energetic floor: below this the voice stops sounding like the directed
# young/energetic read. A bigger deficit is never a failure (documentary
# fallback: proceed with the best measured track, label the shortfall).
SPEED_FLOOR = 84
attempts = []


def measure(speed):
    track, words, raw = assemble(speed)
    duration = len(track) / (2 * rate)
    attempts.append({'speed': speed, 'duration': round(duration, 3)})
    return track, words, raw, duration


track, words, raw, duration = measure(106)
speed = 106
if duration < minimum:
    track, words, raw, duration = measure(100)
    speed = 100
# Small deficit: duration scales ~inverse to speed, so one computed step
# lands on the floor instead of failing the job. A second computed step
# absorbs synthesis variance; never crawl below SPEED_FLOOR.
rescues = 0
while duration < minimum and rescues < 2:
    computed = int(100 * duration / (minimum * 1.01)) if speed == 100 else \
        int(speed * duration / (minimum * 1.01))
    if computed >= speed:
        computed = speed - 1
    if computed < SPEED_FLOOR:
        break  # proceed at speed 100; shortfall recorded in the receipt
    speed = computed
    track, words, raw, duration = measure(speed)
    rescues += 1
# Never fail on short speech: ship the best measured track and label it.
met_minimum = duration >= minimum
shortfall = round(max(0.0, minimum - duration), 3)
wav = root / 'speech.wav'
with wave.open(str(wav), 'wb') as f:
    f.setparams((1, 2, rate, 0, 'NONE', ''))
    f.writeframes(track)
receipt = dict(voice=voice, speed=speed, attempts=attempts, parallel=parallel_stats, words=words, duration=duration,
               minimumSeconds=minimum, metMinimum=met_minimum, shortfallSeconds=shortfall,
               rawSeconds=raw / (rate * 2), removedSeconds=(raw - len(track)) / (rate * 2) + .05*(len(sentences)-1),
               hash=digest(wav.read_bytes()))
atomic(root / 'timings.json', json.dumps(receipt).encode())
