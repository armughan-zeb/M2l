# Vidnets Master — Portrait Storyboard, 1.0x re-edit v3 (1080x1920, 9:16)

Same 78-word script, same presenter, same locked Apple glassmorphism
style, same one matched voice as the landscape Vidnets Master. Real
vertical recomposition, not a crop. Presenter is FULL-BLEED portrait (see
below). This is the v3 re-edit: voiceover at NATURAL 1.0x speed with ALL
silence removed — the user said 1.1x disturbed the presenter, so no
atempo, no speed change, just silence removal. Every scene re-cut to the
1.0x timings, same unique per-scene motion graphics as v2 (no repeated
template). Total 892 frames = 29.73 s at 30 fps. Delivered as
`~/workspace/your_files/Vidnets-Master-Portrait-30s.mp4`
(real duration 29.80 s incl. container padding).

## v3 — 1.0x, silence removed only (public/audio/voiceover-100-v3.mp3, 29.25 s)

- Source: the same restored v2 voiceover
  `public/audio/voiceover-restored-v2.mp3` (39.49 s, "Pick a style."
  spoken — see Voiceover v2 below). Processing
  (scripts/build_voiceover_100_v3.py): silenceremove (-40 dB) ONLY, no
  atempo. 76 silences detected, 10.48 s total; 10.24 s removed ->
  29.25 s. No silence >= 0.10 s remains in the track (only 0.02–0.04 s
  micro-gaps). The voice is at its natural speed and pitch throughout.
- Scene cuts (work/scene-plan-v3.json) are set from the final 1.0x
  track's own Whisper word starts, not the silence map: the map runs
  ~0.4 s early in the second half (silenceremove leaves some detected
  silence in place — same lesson as v2). The mapped and measured starts
  agree within 0.06 s for most words; the drift list is in the script
  output (words 33–36, 40, 50, 53–54 run 0.36–0.53 s early on the map).
- Presenter clips v3 (public/presenter/{hook,mid,cta}-100-v3.mp4, built
  by scripts/build_presenter_clips_100_v3.py): same word-cut method as
  v2 but WITHOUT any speed change — video cut at word boundaries at
  natural speed, freeze-filled in the inter-word gaps measured in the
  final 1.0x track. All 78 final words aligned, none unmatched.
  hook-100-v3.mp4: 62f (2.07 s), mid-100-v3.mp4: 92f (3.07 s),
  cta-100-v3.mp4: 59f (1.97 s). All 720x1280, 30 fps, video-only, muted
  on screen; their audio runs as the single continuous voiceover track,
  aligned to the same start frames, so the mouth matches the natural-
  speed voice while the presenter is visible.

### Scenes — v3 timings (work/scene-plan-v3.json)

Same scenes and graphics as v2, re-timed to the 1.0x silence-removed
voice. See the v2 table below for the per-scene UI/animation detail.

| Scene | Timing | Frames | On-Screen Text |
|---|---|---|---|
| 1 Hook, presenter | 0.00–2.08 s | 62 | "Your next video is already written." |
| 2 Hook title | 2.08–3.60 s | 46 | "You just have not made it yet." |
| 3 Prompt bar | 3.60–5.60 s | 60 | "Type one script into Vidnets Studio," |
| 4 Doc preview | 5.60–8.78 s | 95 | "and it becomes a full documentary in minutes." |
| 5 Style cards | 8.78–12.28 s | 105 | "Pick a style." / "Documentary, doodle, stickman, map, or Minecraft." |
| 6 One click | 12.28–13.82 s | 46 | "One click changes everything." |
| 7 Mid presenter | 13.82–16.88 s | 92 | "It writes the shots, finds the footage," |
| 8 Pipeline | 16.88–20.94 s | 122 | "cuts the edit, and adds voice, captions, and music." |
| 9 Kinetic 1 (ruler) | 20.94–22.90 s | 59 | "Every scene timed to the words." |
| 10 Kinetic 2 (beat) | 22.90–25.48 s | 77 | "Every cut on the beat. Nothing boring. Nothing wasted." |
| 11 CTA presenter | 25.48–27.44 s | 59 | "Create, scale, automate." |
| 12 CTA kinetic | 27.44–29.25 s | 54 | "Try Vidnets Studio today." |
| 13 Outro lockup | 29.25–29.75 s | 15 | "VIDNETS STUDIO" / "Try Vidnets Studio today" / "CREATE · SCALE · AUTOMATE" |

### Quality check (v3)

- Stills rendered at one frame per scene and inspected
  (work/stills-100-v3/f30…f884.png): text readable, no overlaps,
  nothing within 80 px of the edges. Presenter frames (f30 hook, f460
  mid, f793 CTA) show him full-bleed, mouth open mid-word, headline
  word lit cyan. Styles frame (f315) shows the real picker with the
  Stickman row active, 3/5 counter. Beat frame (f725) shows "beat."
  lit cyan with pulse ring. Outro frame (f884) shows the clean lockup.
  No defects found, no fixes needed at the stills stage.
- The BEAT scene's two lines sit tight (the "g" of "boring." drops
  close to "wasted." below it) — same as v2, reads fine at full screen.

### Verification (v3, after render)

- ffprobe: 1080x1920, duration 29.80 s (892 frames = 29.73 s + 0.07 s
  container padding), h264 + AAC, 11,880,278 bytes, md5
  `18d56a4c03f2fabf4f86a93f06d225c8`. Render exit 0, 892/892 frames
  stitched (3m43s, --concurrency=3, seeded Chrome).
- Rendered-audio transcription (faster-whisper base model): 77 tokens =
  the full 78-word script in order, one voice ("Every cut" heard as one
  token "Recut"; "Documentary" as "Cumentry", "map" as "Matt", "Nothing"
  as "Thing", "Vidnets" as "VidNet" — all known Whisper mishearings, not
  audio errors). "Pick a style," heard, "Create," / "scale," /
  "automate." heard, "today." ending 29.16 s. No other voice in the
  track.
- Speed confirmation: voiceover 29.25 s at 1.0x (39.49 s source minus
  10.24 s of removed silence — no atempo anywhere in the chain). Total
  video 29.73 s vs the 1.1x v2's 27.40 s and the original 38.53 s
  portrait: 8.78 s faster than the original, 2.33 s slower than v2 —
  that 2.33 s is exactly the speed-up removed, as expected.
- silencedetect (-45 dB) on the rendered video: 0 silences >= 0.10 s
  anywhere — only 0.083 s at the very start (music fade-in before the
  first word) and 0.027 s at the very end. No leading or trailing dead
  air in the voice.
- Black frames: ffmpeg blackframe scan finds 0 in all 892 frames.
- Delivered as `~/workspace/your_files/Vidnets-Master-Portrait-30s.mp4`
  (md5 matches the project render).

### Final report (v3 addendum)

- Timing adjustments: voiceover 39.49 s (restored v2) -> 29.25 s
  (1.0x, silence removed only). Total video 29.73 s. No speed change
  anywhere: the presenter clips are re-cut at word boundaries at
  natural speed, so the mouth matches the voice exactly as recorded.
- Additions beyond the script: none new in v3 — same scenes, graphics,
  and additions as v2 (see Final report below).
- Unused assets: the 1.1x v2 voiceover (`voiceover-110-v2.mp3`) and v2
  presenter clips (`*-110-v2.mp4`) are superseded by the v3 versions
  but kept in the project as references.
- Still untested: phoneme-level lip-sync accuracy (word-level
  transcripts + frame spot-checks only); a final-delivery render at
  CameraMotionBlur samples 6 (the wrapper itself stays out — it blanked
  scene-end frames).

v1 of this fast re-edit (765 frames, 25.50 s) was rendered and verified
first, then superseded: its rendered-audio transcription showed "Pick a
style." was spoken nowhere — it existed only as the Styles scene's on-screen
heading. v2 restores those three words to the voice (see Voiceover v2
below) and re-cuts every scene to the corrected timings. The v1 file
(`out/Vidnets-Master-Portrait-Fast.mp4`) is kept in the project as a
reference; the delivered file is v2.

## Voiceover v2 — fast, no pauses (public/audio/voiceover-110-v2.mp3, 26.89 s)

- Source: restored v2 voiceover `public/audio/voiceover-restored-v2.mp3`
  (39.49 s), built from the presenter-clip chunk audio with the concat
  filter after resampling to common 44.1 kHz stereo: `n1t.wav` (4.5 s,
  hook), `master-2-script-a.wav` (6.9 s), `master-3-styles-b.wav` (6.84 s),
  `n4t.wav` (8.1 s, pipeline), `master-5-beat-a.wav` (5.75 s), `n6t.wav`
  (7.4 s, CTA). No silence joins, no TTS anywhere.
- "Pick a style." restored: the original chunk-3 clip
  (`media-generation-master-3-styles-0-...mp4`) opens with a garbled mashup
  ("Now, pick a style, changes everything, documentary, ..."), but the
  words "pick a style" inside it are clean — they sit in a silence pocket
  (0.30–1.13 s, silence before and after per silencedetect). That 0.83 s
  segment was cut out (`public/presenter/pick-a-style.wav`, transcribed
  alone as exactly "Pick a style.") and prepended to the trimmed chunk 3
  (`master-3-styles-a.wav`) to make `master-3-styles-b.wav` (6.84 s). The
  restored v2 transcription hears all 78 words in order, including
  "Pick a style," at 11.48 s. (The restored transcript also contains one
  Whisper hallucination, "What?" between "wasted." and "Create," over the
  CTA clip's 0.09 s artifact blip; it is not a real word and the fast
  track does not contain it.)
- Fast processing (scripts/build_fast_voiceover_v2.py): atempo=1.1
  (pitch preserved) -> 35.92 s, then silenceremove (-40 dB) -> 26.89 s.
  74 silences detected, 9.02 s removed. No silence >= 0.10 s remains
  (only 0.02–0.04 s micro-gaps); silencedetect at -45 dB on the rendered
  video also finds 0 silences >= 0.10 s anywhere.
- Timing lesson (v2): the fmap time map (orig/1.1 minus detected
  silences) ran ~0.4–0.5 s EARLY for the second half of v2, because
  silenceremove left 0.44 s of detected silence in place (9.46 s detected
  vs 9.02 s removed). Scene boundaries were therefore set from
  silencedetect speech onsets on the fast track, cross-checked against
  the fast track's own Whisper word starts (they agree within 0.06 s for
  Pick/Beat/CTA; Whisper lags up to ~0.3 s on soft onsets like "It" and
  "Try", where the energy onset was used instead). See
  work/scene-plan-v2.json for the boundary-by-boundary evidence. Do not
  re-derive v2 cuts from the fmap alone.
- Restored v1 (38.66 s, `voiceover-restored.mp3`) and fast v1 (25.02 s,
  `voiceover-110.mp3`) are kept as references. The v1 fast track's
  "Pick a style." gap was a known documented limitation of that build
  (on-screen text only); v2 closes it.

## Presenter clips v2 — word-cut 1.1x (public/presenter/{hook,mid,cta}-110-v2.mp4)

- Built by scripts/build_presenter_clips_110_v2.py (same method as v1:
  cut the video at word boundaries, speed each word segment 1.1x,
  freeze-fill the inter-word gaps measured in the final 1.1x track).
  All 78 final words aligned; only the hallucinated "What?" is unmatched.
- hook-110-v2.mp4: 57f (1.90 s), mid-110-v2.mp4: 84f (2.80 s),
  cta-110-v2.mp4: 51f (1.70 s). All 720x1280, 30 fps, video-only, muted
  on screen; their audio runs as the single continuous voiceover track,
  aligned to the same start frames, so the mouth matches the fast voice
  while the presenter is visible.
- Presenter clips play through plain `Video`, never `OffthreadVideo`.
  No CameraMotionBlur anywhere (it blanked the last frame of every scene;
  verified gone in v2 — 0 black frames in all 822, scene-end mean luma
  14–45). Scene fades removed: `useSceneOpacity` returns 1 (hard cuts;
  the old fade dimmed the first/last frames of every scene).

## Portrait presenter — FULL-BLEED (user correction, 2026-12-13)

- The first portrait attempt showed the landscape presenter contained in a
  box over a blurred still backdrop. The user corrected this: the presenter
  must be scaled and cropped to the full portrait frame, using AI. Do not
  ship a portrait version with a landscape presenter in it.
- Clips generated with media.generate_video from the presenter PNG,
  vertical 9:16 prompt (head-to-waist, full vertical frame, same man, same
  Vidnets studio, warm British enthusiastic young male voice). All three
  came back 720x1280 portrait, 10 s, 24 fps, correctly framed head-to-waist
  — AI framing worked, no ffmpeg crop was needed.
- The first CTA generation garbled its first line ("Try Vidnets Studio,
  automate" instead of "Create, scale, automate") and was regenerated once
  from its snapshot with the exact lines — the retry is correct
  ("Create, scale, automate. Try Vidnets Studio today.").
- PresenterScene now renders the clip full-bleed: Video fills the whole
  1080x1920 frame with objectFit cover (clip is exact 9:16, so no crop),
  zoom punch mid-scene (1.00 -> 1.06 -> 1.03), headline as a lower-third
  caption over the bottom gradient scrim with the spoken word lit cyan,
  VIDNETS STUDIO pill top-left. Verified on stills (frames 26, 378, 671 in
  v1; 725 in v2): presenter fills the frame, no letterbox, no landscape
  strip.

## Portrait layout rules

- Canvas 1080x1920. Safe margins: nothing within 80 px of any edge,
  96 px from the top, captions clear of the bottom home-indicator zone
  (captions sit at bottom 140 px).
- Glass cards: full-width (920 px) and stacked vertically, never side by
  side. Style cards became full-width rows (thumbnail left, label right).
  Pipeline steps became vertical rows with a vertical connector; the
  timeline became three stacked track rows with a sweeping playhead.
- Kinetic type: large and centred (84–128 px), wrapped to the 920 px
  column. Logo corner mark top-right on every scene.
- Presenter video plays muted; its audio is the continuous voiceover track,
  aligned to the same start frame, so lip movement matches while he is
  visible. Presenter clips play through plain `Video`, never
  `OffthreadVideo`. CameraMotionBlur stays OUT.

## Scenes — fast v2 timings (work/scene-plan-v2.json)

Each scene has its OWN motion graphics, designed for its own sentence.
No template is repeated across scenes.

| Scene | Timing | On-Screen Text | UI Elements | Animation | Transition | Sound | Assets |
|---|---|---|---|---|---|---|---|
| 1 Hook, presenter | 0.00–1.89 s (f0–57) | "Your next video is already written." | Full-bleed portrait presenter clip, VIDNETS STUDIO pill, logo corner mark | Zoom punch 1.00->1.06->1.03, active-word headline sweep (spoken word glows cyan) | Hard cut | Whoosh, music bed | presenter/hook-110-v2.mp4 |
| 2 Hook title | 1.89–3.29 s (f57–99) | "You just have not made it yet." | Glass script-doc card typing the line, timecode chip 00:01->00:02, "YOUR NEXT VIDEO" tag | Typewriter + caret, big words slam in with active-word cyan sweep | Hard cut | Whoosh | — |
| 3 Prompt bar | 3.29–5.06 s (f99–152) | "Type one script into Vidnets Studio," | Glass prompt bar typing, Create button, "Generating..." shimmer bar, 3 checklist chips | Typewriter, button press + ripple ring, shimmer fills, chips tick off one by one (Script in / Style picked / Video out) | Hard cut | Whoosh | — |
| 4 Doc preview | 5.06–8.08 s (f152–242) | "and it becomes a full documentary in minutes." | Glass browser window, 3 Ken Burns frames with live timecodes, scrolling thumbnail filmstrip, play->pause morph, progress bar + % counter, RENDERING->DONE ✓ badge | Ken Burns zoom/pan on frames, timecode ticks, progress 0->100%, badge flips at the end | Hard cut | Whoosh | cards/documentary.jpg, map-animation.jpg, 2d-doodle.jpg |
| 5 Style cards | 8.08–11.30 s (f242–339) | "Pick a style." heading + "Documentary, doodle, stickman, map, or Minecraft." | Real picker: 5 full-width style rows, 1/5->5/5 counter chip | Rows activate one by one (tap glow + ✓ + lift), whole background hue shifts to the active style's colour | Hard cut | Whoosh | cards/*.jpg |
| 6 One click | 11.30–12.44 s (f339–373) | "One click changes everything." | "ONE CLICK" kinetic type, Apply style button, 2 shockwave rings | Style-roulette hue cycle, letters slam in one by one, button press fires rings, button flips to "Style applied ✓", brief 0.25 flash on landing | Hard cut | Impact | — |
| 7 Mid presenter | 12.44–15.24 s (f373–457) | "It writes the shots, finds the footage," | Full-bleed portrait presenter clip, headline | Zoom punch, active-word headline sweep | Hard cut | Whoosh | presenter/mid-110-v2.mp4 |
| 8 Pipeline | 15.24–19.10 s (f457–573) | "cuts the edit, and adds voice, captions, and music." | 4 step rows each with its own mini-animation + the REAL bundle component VidnetsTimelineTrack (from @vidnets/ui-kit) as the editor timeline | Line types itself; thumbnails slide past a magnifier; filmstrip splits apart; waveform draws itself; timeline playhead sweeps with SFX cue tags lighting up | Hard cut | Data ticks x4 | @vidnets/ui-kit VidnetsTimelineTrack |
| 9 Kinetic 1 (ruler) | 19.10–20.96 s (f573–629) | "Every scene timed to the words." | Tick-mark ruler + sweeping playhead + swinging metronome needle, active word underlined | Words slam in, active word underlined in cyan | Hard cut | Whoosh | — |
| 10 Kinetic 2 (beat) | 20.96–23.34 s (f629–700) | "Every cut on the beat. Nothing boring. Nothing wasted." | Pulsing rings on "beat", jumping equalizer, "boring."/"wasted." struck through with a red slash and faded | Pulse rings, EQ jumps, red slash draws across the struck words | Hard cut | Whoosh | — |
| 11 CTA presenter | 23.34–25.05 s (f700–751) | "Create, scale, automate." | Full-bleed portrait presenter clip, headline | Zoom punch, active-word headline sweep | Hard cut | Whoosh | presenter/cta-110-v2.mp4 |
| 12 CTA kinetic | 25.05–26.89 s (f751–807) | "Try Vidnets Studio today." | Kinetic words, "today" lit cyan, breathing glow ring, drawing arrow, VIDNETS STUDIO pill | Words slam in, glow breathes, arrow draws, pill pops in | Hard cut | Whoosh | — |
| 13 Outro lockup | 26.89–27.39 s (f807–822) | "VIDNETS STUDIO" / "Try Vidnets Studio today" / "CREATE · SCALE · AUTOMATE" | Logo with rotating gradient ring, CTA button with shimmer sweep | Ring rotates, button shimmers, 0.5 s hold | End | Reveal chime | brand/vidnets-logo.png |

## Quality check (fast v2)

- Stills rendered at one frame per scene and inspected: text readable, no
  overlaps, nothing within 80 px of the edges. Two defects found and
  fixed during the stills check: (1) KineticScene word gaps were 5 px
  (`gap: 0.3em` computed against the 16 px default font size) so the
  kinetic words ran together ("Everyscenetimed") — fixed to a 26 px gap,
  verified on re-rendered frames 611/723. (2) The OneClick white flash
  peaked at 0.55 for 8 frames and washed the whole scene light grey —
  reduced to 0.25 for 4 frames, verified on re-rendered frame 317.
- The PIPELINE scene's real timeline component labels its voice track
  "Kokoro Voice" (the kit's own label for the voice engine). It is the
  kit's real UI, left as-is; the voice itself is the presenter's.
- Voiceover runs over the graphics sections too (verified by transcribing
  the rendered audio — see verification below).

## Verification (fast v2, after render)

- ffprobe: 1080x1920, duration 27.48 s (822 frames = 27.40 s + 0.08 s
  container padding), h264 + AAC, 11,418,735 bytes, md5
  `88aff4885bdbf6e61336919bbe58f4cb`. Render exit 0, 822/822 frames
  stitched (3m26s, --concurrency=3, seeded Chrome).
- Rendered-audio transcription (faster-whisper base model): 77 tokens =
  the full 78-word script in order, one voice ("Every cut" heard as one
  token "Recut"; "Documentary" as "Cumentry", "map" as "Matt", "Nothing"
  as "Thing", "one" as "1", "Vidnets" as "VidNet" — all known Whisper
  mishearings, not audio errors). "Pick a style," heard at 8.14–8.62 s,
  "One" at 11.38 s, "Create," at 23.48 s, "today." ending 26.88 s. No
  other voice in the track.
- Scene-cut sync (rendered audio vs plan): cuts land within ~0.15 s of
  their sentence starts (Pick +0.07 s, One +0.08 s, Create +0.15 s;
  "It"/"Try" show Whisper lag up to ~0.3 s on soft onsets, energy onsets
  match the cuts). No scene longer than 5 s except the CTA pair
  (presenter 51f + kinetic 56f = the one sentence split across two scenes).
- silencedetect (-45 dB) on the rendered video: 0 silences >= 0.10 s
  anywhere. No leading or trailing dead air.
- Black frames: ffmpeg blackframe scan finds 0 in all 822 frames;
  scene-end frames have mean luma 14–45 (the old CameraMotionBlur defect
  is gone).
- Delivered as `~/workspace/your_files/Vidnets-Master-Portrait-27s.mp4`
  (md5 matches the project render).

## Portrait layout compromises

- The presenter clips are 720x1280 (AI generation resolution), upscaled to
  1080x1920 in the composition — slightly softer than a native 1080p
  source, but the framing is true portrait.
- The new AI clips speak more slowly than the old landscape clips; the CTA
  scene keeps the speaker's emphatic delivery, but the between-word
  pauses inside "Create, / scale, / automate." are cut in the 1.1x track.
- The filmstrip and style cards are stacked vertically instead of side by
  side; the pipeline is vertical instead of horizontal. Same content, new
  arrangement.
- The headline caption overlays the presenter's lower torso/hands as a
  lower-third, which is normal for Shorts.

## Final report

- Timing adjustments: voiceover 38.66 s (restored v1) -> 39.49 s
  (restored v2, "Pick a style." added) -> 35.92 s at 1.1x -> 26.89 s
  after removing 9.02 s of silence. Total video 27.40 s vs the previous
  portrait's 38.53 s: 11.13 s faster. (v2 is 1.87 s longer than the v1
  fast cut's 25.50 s: +0.75 s from the added "Pick a style." at 1.1x,
  +1.12 s because the v2 fast build removed less inter-chunk silence
  than v1's build — 9.02 s vs 10.14 s — the re-encode's noise floor kept
  some pauses above the -40 dB removal threshold. The remaining gaps are
  all under 0.10 s.) Scene cuts follow the energy-measured fast-track
  timings, not the fmap (see Voiceover v2).
- Additions beyond the script: scene 2 hook title as its own scene (the
  hook sentence split across presenter + kinetic title so no scene exceeds
  5 s), scene 12 CTA kinetic (the CTA's second line plays over graphics so
  the presenter scene stays under 5 s), logo corner mark on every scene,
  per-scene unique motion graphics (typing doc, prompt checklist, Ken
  Burns browser, style picker with hue shift, roulette slam, real
  timeline component, ruler/metronome, beat EQ + strike-through, CTA
  glow ring + arrow, rotating outro ring).
- Unused assets: the old landscape presenter clips
  (`master-{1-hook,4-pipeline,6-cta}.mp4` and `-trim` versions) are no
  longer referenced by the portrait composition; the v1 fast voiceover
  and v1 presenter clips (`*-110.mp4`) are superseded by the v2 versions
  but kept in the project as references; bundle UI-kit components not
  used in this composition; old presenter-intro/outro and thriller clips.
- Still untested: phoneme-level lip-sync accuracy (word-level transcripts
  + frame spot-checks only — the v2 presenter clips were verified by
  lip-sync contact sheets in v1; the v2 clips were rebuilt with the same
  method and spot-checked on stills, not re-sheeted); a final-delivery
  render at CameraMotionBlur samples 6 (the wrapper itself stays out —
  it blanked scene-end frames).
