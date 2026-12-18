# Adaptive Explainer — professional SaaS explainer, bespoke motion graphics

Select `adaptive-explainer` in CMS Muse mode. Both Sheet jobs and CMS jobs use `adapters/adaptiveExplainer.js`. The worker advertises support for each orientation when the local Muse speech executable and skill files are installed.

Use `adaptive_explainer_script` for narration, `saas_ui_sources` for verified UI references and `adaptive_explainer_storyboard` for original beat designs. Follow the exact layer schema. Respond with JSON data for the requested beat IDs. The local TSX renderer consumes these data and handles captions, source labels, music and layout. Do not send code, use a presenter, request generated video or substitute documentary footage.

## Core rules (user order, do not dilute)

- **Plan for the specific video.** Write the storyboard for this exact
  script before rendering. No generic scene list.
- **No reuse.** Do not reuse template scenes, panels, layouts, or
  compositions from previous videos. Every beat gets a layout designed
  for its sentence. Reuse only infrastructure (node_modules, fonts,
  browser, audio beds).
- **Adaptive graphics.** Layout adapts to content and canvas: Shorts
  1080×1920 vs landscape 1920×1080 get different compositions
  (side-by-side screenshot + graphics in landscape; stacked in
  portrait), not a scaled copy.
- **More motion, even on short scenes.** Something moves every second:
  stamps, counters, playheads, collapses, punch-ins, checkmarks,
  draw-ons, sliders, type-ins. Every element has an animated entry,
  a readable hold, and an exit. No static holds, no beat over ~5s.
- **Real frames/screenshots where needed.** Show the actual product UI
  the narration names, verified (below). Drawn graphics explain verbs;
  they are never passed off as real UI.


## Professional SaaS explainer style (user order 2026-12-18)

- Deep navy/slate stage, glass cards, soft shadows, clean professional
  typography, one vivid accent per beat, white headline text. Polished
  product-demo feel, never a generic template.
- **Component per beat** from the catalogue in
  `adapters/adaptiveExplainer.js`: hero, stat (progress ring), checklist,
  comparison (split + VS), workflow (nodes + draw-on line), browser-frame,
  logo-chip, progress, callout (draw-on arrow), operator-pill, timeline,
  end-card (CTA). **No component repeats on consecutive beats** and no
  identical layout hash — enforced locally by rotation, never by failing.
- **Background unique per beat**: mesh-gradient, dot-grid, glow-orbs,
  diagonal, rings, blueprint-grid, aurora, spotlight, contour, halftone,
  beam, vignette-grid (per-index hue/angle shift beyond the catalogue).
- Effects for engagement: spring entries, staggered reveals, count-ups,
  draw-on lines/arrows, punch-in zoom + slow pan on screenshots, check
  ticks, progress fills. Motion every second; captions karaoke, clear of
  mobile zones; music/whoosh low under voice.
- **Real logos**: official press/brand pages first, Wikimedia second,
  visually verified, provenance recorded, rendered as a white logo chip.
  Never draw/trace/generate a logo; no verified logo means a text
  wordmark chip on a labelled illustration beat.

## Parallel workers (like documentaries)

- **Script (long, >= 2 min)**: sections written by parallel workers,
  bounded to 4, per-section word budgets summing exactly to the
  ~185 wpm target, one retry of failed sections, deterministic order,
  single-pass fallback. Shorts stay single-pass.
- **Storyboard design**: batches of 4 beats designed concurrently
  (cap 4 = pool size), allSettled + one retry, per-batch checkpoints
  (cached batches never re-asked), order deterministic.
- **TTS**: sentence takes synthesized with 4 bounded threads, per-key
  cache locks, unique atomic temps, deterministic assembly; computed-
  speed rescue and shortfall labelling unchanged.
- **Screenshot/logo sourcing**: accepts/conversions in parallel (cap 4),
  synchronous scene/logo reservations prevent double-claims; failures
  fall back to labelled illustration.
- Manifest records `parallel.{design,tts,sourcing}` with concurrency,
  max in-flight and wall ms — parallelism is proven by numbers, not
  claimed. Components/backgrounds per beat are in the manifest too.

## Voice — young, energetic, silence removed

- Muse TTS is the voice: `/opt/hatch/bin/tts speak --voice
  avocado_v2:vd2_r8_rep1k_0424_v068_28k_g5k` (Zippy Bell, masculine
  American, energetic) `--speed 106`. If narration lands under the
  duration floor, measure at speed 100, then rescue a small deficit
  with one computed speed step (duration scales ~inverse to speed;
  energetic floor 84, at most two computed steps) before adding words.
  Short speech **never fails the job** (documentary fallback, user
  order 2026-12-18: "dont fail it, let it go"): a deficit too large
  for speed 84 ships the best measured track at speed 100, with
  `metMinimum:false` and `shortfallSeconds` recorded in the receipt
  and manifest and stated plainly in progress/logs. Script expansion
  is best-effort improvement only — measured-pace targets, up to 3
  persisted rounds, undershoot retried — and any still-short outcome
  proceeds to render. Label the shortfall honestly; never block.
- Synthesize **per sentence**, then remove silence per sentence:
  ffmpeg `silenceremove` at −42 dB, internal pauses > 0.05s removed,
  5 ms end fades, rejoin with 0.05s gaps.
- Prove it: report total silence removed (raw → trimmed), and
  `silencedetect` at −40 dB shows no silence ≥ 0.10s in the voice
  track and none ≥ 0.15s in the final audio.
- Word timings drive karaoke captions and graphic cues: distribute
  each sentence's measured post-trim duration across its words
  proportional to word length; contiguous, non-overlapping.
- Script sizing at this pace: ~72 words ≈ 25s Short; ~145–155 words
  ≈ 60s. No invented metrics, prices, model versions, or benchmarks.

## Real screenshots — verified or labelled illustration

- Source from official product pages first (e.g. capcut.com,
  claude.com, anthropic.com) via image search / official resource
  pages. Prefer the exact control named in narration.
- Download candidates and **visually inspect each image**: keep only
  ones actually showing that product's UI/control. Reject stock,
  unrelated, or fake UI. Check for personal data / stray labels in
  the frame and crop or redact before use.
- Label the source domain on screen. Record provenance per shot:
  beat, source page, image URL, what is visibly shown
  (`provenance.json` beside the storyboard).
- Aim ≥ 3–4 verified screenshots in a 60s video, ≥ 3 in a Short.
  A beat without a verified shot uses a clearly labelled drawn
  illustration — never an imagined screenshot presented as real.
- No impersonation or bot-check bypass; a blocked site means move on.

## Storyboard and beats

- Write `storyboard.md` before rendering: per beat — measured timing,
  spoken text, visual, motion, screenshot source, caption treatment.
  ~11 beats for 25s, ~14–18 beats for 60s; split long sentences.
- Hook in the first 2 seconds with a concrete problem (stamp,
  flatline, misuse visual), demonstrate the fix, close with one
  useful next step / CTA.
- Beat visuals explain the verb: split markers drop, dead-air gaps
  collapse with a counter, caption words get checkmarks then scale
  BIG/BOLD, punch-in zoom at the keyword, resolution counts up while
  the frame outline draws itself, waveform flattens for muted watch.
- Modern look: dark stage, glass cards, soft glow/depth, large
  high-contrast type, dimensional tilt where it helps. Hard cuts
  between beats; no scene-level fades (they dim every cut). No
  `OffthreadVideo`, no `CameraMotionBlur` wrapper (blanked last
  frame of every scene, verified 2026-12-13).
- Karaoke captions throughout: word-by-word highlight synced to
  timings, large and readable, clear of the bottom mobile-control
  zone (~320px in portrait) and the right rail; wider line in
  landscape, clear of the bottom edge.
- Music/SFX low under the voice; voice always clear.

## Build and render

- Own Remotion project per video (bespoke graphic layers per beat,
  springs + interpolate), 30 fps, H.264 CRF 18.
- Infrastructure that avoids known VM traps: symlink `node_modules`
  to an existing Remotion install (fresh `npm install` hit a 600s
  timeout on a slow registry, 2026-12-17); browser
  `~/chrome-headless-shell-linux64/chrome-headless-shell`; one render
  at a time (tight memory).
- Render a still per beat first; inspect readability, overlaps,
  caption collisions, screenshot framing; fix before full render.
- Deliver after one clean render. Re-render only for actual breakage
  (black frames, wrong duration/resolution, missing audio); a minor
  visual imperfection ships with an honest note instead of another
  polish pass while the user waits.

## Verify and deliver

- ffprobe: exact canvas, 30 fps, H.264 + AAC, duration in target
  range. Frames at ~2s / mid / end visually inspected — no black
  frames, captions tracking, screenshots contained and labelled.
- Report hard numbers: duration, resolution, size, voice + speed,
  silence removed, beat count, verified screenshots (beat / source /
  what it shows) vs illustration beats.
- For CMS jobs, follow the existing Drive destination, lease and receipt contract. Keep the master private. Report the measured quiet intervals and any manual inspection actually completed. Automated renders record technical checks separately from human review.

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

Style default (Dec 18, 2026): DARK background stage (deep navy/slate, brand-tinted unique background per beat), image-led beats (>=70% beats carry a real image/screenshot, hero-sized, source-labelled), adaptive non-templated compositions, light text, captions on dark pill contrast-checked.
