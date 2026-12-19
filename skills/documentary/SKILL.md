---
name: documentary
description: M2l documentary engine — beat-first real-media retrieval, Muse narration/TTS, hybrid FFmpeg/Remotion rendering, checkpointed delivery.
---

# Documentary

Implementation: `adapters/documentary.js` (script stage:
`adapters/script.js`; template/assets: `one_minute_documentary/`).
Select with `productionEngine` / `videoStyle: documentary` (the default
when no style is named).

## Rules as implemented

- **Media retrieval follows the PDF pipeline**: beat-first shot planning;
  Wikimedia Commons clips first, direct-URL YouTube clips second and
  sparingly, image-search stills as the disclosed last resort. No
  `ytsearch`, no browser impersonation, no AI footage, and no
  graphics-as-scene fallback. Every landed asset is ffprobe-verified and
  recorded with provenance in the documentary manifest.
- **Clip share**: 40-50% of shots attempt a real clip (percentage of the
  shot count, scaled by length); the rest are stills. A missed clip
  attempt falls back to a still — attempted, landed, and on-topic are
  separate counts.
- **Commons relevance gate**: a Commons title must share at least two
  non-generic subject tokens with the original shot query. One shared
  word never passes, and scene/role words (staircase, portrait, royal,
  fortress, ...) never count.
- **Soundbites**: where the script itself calls for a named person's own
  speech as evidence, narration pauses after a complete lead-in sentence
  for a 3-5s phrase-aligned clip with its own audio, then resumes with a
  complete sentence. Never mid-sentence, never decoration; a failed
  bite collapses with no silent gap.
- **No template**: text, placement, timings, structure, motion, and
  pacing vary per video; beat/section labels are never rendered on
  screen.
- **Narration/TTS**: Muse inference is compulsory for script/planning
  (no OpenRouter). Muse TTS is primary, Edge TTS fallback only.
- **Rendering**: hybrid — FFmpeg for idle media holds, Remotion for
  animated layouts/motion graphics; checkpointed sections and per-shot
  media checkpoints survive restarts. A finished verified master is
  delivered, never re-rendered.
- **Presenter**: none. A presenter flag on a documentary job fails
  closed; the presenter belongs to `skills/vidnets-saas/` only.

## Modes (all styles, CMS decides)

Every style renders in exactly one CMS-selected mode:

| Mode | Canvas | Aspect | Accepted values |
|---|---|---|---|
| `long` (default) | 1920x1080 landscape | 16:9 | `long`, `landscape`, `horizontal`, `wide`, `16:9` |
| `shorts` | 1080x1920 portrait | 9:16 | `shorts`, `short`, `portrait`, `vertical`, `reel`, `9:16` |

CMS sends the mode as `orientation`, `mode`, `format`, or `aspect`
(or explicit `width`+`height` = 1920x1080 / 1080x1920), at job level
or under `videoOptions` / the style's options / channel options.
No mode field = `long` (historical behavior). Conflicting or unknown
values fail closed — a shorts job never silently renders landscape.
Resolution: `resolveVideoMode` in `lib/videoStyle.js`; the manifest
and render meta record `mode`/`orientation`/`aspect`/`width`/`height`.

Documentary specifics: media trims center-crop to the mode canvas
(never stretched); portrait shorts render pure Remotion (the hybrid
FFmpeg path is landscape-only); captions/composition are
canvas-relative.

## CMS progress logging (documentary standard, all skills)

Real-time progress to the CMS through the existing
progress/heartbeat/outbox path (`lib/jobRunner.js` forwards every
`onProgress` event; offline events queue and replay in order). Use the
shared reporter `lib/progress.js` (`createProgressReporter`) — do not
invent per-engine copies.

- **True stage names, engine-prefixed** (`[documentary]`,
  `[adaptive-explainer]`, `[vidnets-saas]`, `[2d-stickman]`): script,
  narration/TTS, sourcing, design/choreography, render, verify, upload,
  receipt. Upload state is distinct from render (99% + live upload
  percent until the Drive receipt verifies; 100 only on verified
  master + receipt).
- **Percent tied to real work, monotonic**: counts done/total for
  sections, sentence takes, beats/shots, design batches, frames
  (`createFrameProgressReporter`), screens attempted/landed (media
  attempted/landed/on-topic kept separate), upload percent.
- **Parallel stages report workers**: sections/batches/takes done+total
  and workers in flight (cap 4), retries labelled.
- **No silent stages, no lying labels**: voice, speed, measured
  duration, shortfall, screenshot/logo landed counts and illustration
  fallback stated plainly; manifest labels match what actually ran.
- **Throttled, not spammed**: stage change, percent/count change, or
  ~2.5s heartbeat; keepalives and failures carry `advancing:false` so
  they never masquerade as progress. Errors name the stage.

## Drive media routing (Longs / Shorts)

Per channel, masters route by CMS mode only (`resolveVideoMode`:
orientation/mode/format/aspect or width+height, conflict fails closed,
never a duration guess): long/landscape saves to `<channel>/Longs`,
shorts/portrait to `<channel>/Shorts`. The mode folder is created if
missing; duplicate mode folders are a plain error, never a silent
pick. Legacy `<channel>/Videos` is read-only fallback for existing
masters, receipts and dedupe — new saves never go there and nothing
is moved or deleted. Sheet names are unchanged. Progress/CMS logs
name the destination (`<channel>/Longs` or `<channel>/Shorts`).
All engines share `resolveChannelTarget` in `lib/driveClient.js`.

Sheet transport/logging note (Dec 19, 2026): queue sheet writes use
the Google Sheets connector cell transport when connected (see
drive-delivery skill); CSV whole-sheet writes are a loud last resort
and CMS progress must name the transport/destination plainly.
