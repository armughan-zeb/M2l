# Talking-Head Editing with Motion Graphics — Research, Techniques, and the 1.1x Rebuild

Vidnets Master landscape rebuild, 2026-12-13. The user correction that shaped
this rebuild: the presenter vanishing during graphics sections is INTENTIONAL
(never picture-in-picture during graphics); instead, edit better, show MORE
motion graphics in a unique way, use REAL components where needed, look
genuine, helpful and creative, and do NOT be templated.

## 1. Research sources actually opened

- https://biolinky.co/blog/retention-editing-guide — retention editing: hook
  in the first 3 s (50–60% of drop-off happens there), cut pauses over ~0.3 s,
  a visual change every 2–4 s, burn-in captions (~80% watch muted, +18% watch
  time), zoom punch-ins on key moments, B-roll cutaways, pattern interrupts,
  J-cuts (audio slightly before picture), 10-point pre-export checklist.
- https://www.monty.fast/blog/how-to-edit-talking-head-videos/ — pass order:
  trim dead air → jump cuts/punch-ins → pattern interrupts/B-roll →
  captions/music/loudness → phone check. Numbers: cut silences over 0.5–0.7 s
  (solo) / 0.3–0.5 s (tutorials); cleaned runtime 80–90% of raw; punch-in
  scale max 110–120% (Nikon), alternate two framings, never stack zooms;
  pattern interrupt about every 4 s (OpusClip 500 videos: 58% vs 41%
  retention); B-roll 3–5 s max, within 1.5 s of the keyword it illustrates;
  captions +12% retention; music ≥20 dB under voice (WCAG), master ~-14 LUFS,
  1 dB true-peak headroom.
- Surfaced in search, NOT opened (do not cite as read):
  https://www.skillopedia.ai/skills/caption-animation,
  https://reelmaker.video/blog/video-effects-in-code/,
  https://crepal.ai/blog/aivideo/blog-how-to-create-tiktok-style-captions-remotion/,
  https://melliusai.com/edit-talking-head,
  https://olafmotion.com/trends-inspiration/best-youtube-editing-styles-2026/,
  https://www.thenoblerooms.com/,
  https://www.asendify.co/blog/how-to-edit-talking-head-videos-so-they-are-not-boring/,
  https://bolqan.com/blog/edit-long-youtube-video-with-ai,
  https://quickreel.io/blog/pattern-interrupts-short-video,
  https://zellahq.com/blog/retention-editing-keep-viewers-watching/.
  Caption technique noted from these snippets: word-level Whisper timestamps,
  per-word spring pop (scale 0.6→1, damping 12, mass 0.6; or damping 10,
  mass 0.5), active word highlighted (yellow/cyan), `createTikTokStyleCaptions()`
  with `combineTokensWithinMilliseconds` ~200–500 ms, bold sans 56–80 px with
  2–6 px stroke for readability.
- Remotion's own docs were NOT opened during this rebuild. The Remotion
  techniques applied (springs, `useCurrentFrame`, plain `Video`, hard cuts)
  come from this project's existing codebase and from findings verified in
  prior builds (CameraMotionBlur black-frame defect, OffthreadVideo proxy
  failure). See "Untested / not done".

## 2. Techniques applied, with exact parameters

- **Voiceover 1.1x + silence removed.** `voiceover-master.mp3` (34.69 s) →
  `atempo=1.1` → 31.53 s → `silenceremove` (threshold −45 dB, keep 0.02 s) →
  `public/audio/voiceover-110.mp3`, **25.72 s**. Mean −20.1 dB, max −4.4 dB.
  `silencedetect` at −45 dB finds zero silences ≥0.05 s; the rendered audio
  has zero silences ≥0.10 s at −45 dB and at −35 dB.
- **Presenter clips re-cut at WORD boundaries, not just sped up.** Speeding a
  clip 1.1x alone leaves up to ~0.8 s of lip-sync drift inside a sentence,
  because the audio's intra-sentence pauses are gone but the video's are not.
  Fix (`scripts/build_presenter_clips_110.py`): transcribe the original and
  the 1.1x tracks (faster-whisper base), align the 77 words, map each word
  through the silence-removal time map (built from `silencedetect` on the
  1.1x track: 42 silences, 5.70 s), cut each word's video segment from the
  fast clip at its original timings, speed it 1.1x with
  `setpts=(PTS-STARTPTS)/1.1` (plain `PTS/1.1` keeps the original time
  offset and concat stacks it — first attempt produced 35 s clips), and
  freeze-fill the inter-word gaps from the mapped timings. Clips forced to
  exact scene lengths: hook 114f (3.80 s), mid 83f (2.77 s), CTA 87f (2.90 s).
  Whisper's word END timestamps run long (they trail into the following
  pause), so each segment's length comes from the MAPPED span, not the raw
  Whisper end — the first build was +0.64 s long on the hook for that reason.
- **Word-by-word kinetic captions** (`WordCaptions`): per-word spring pop
  (scale 0.6→1, damping 12, mass 0.6), 0.05 s lead on the pop, active word
  cyan `#00e0ff` with glow and scale 1.08, spoken words stay white. Timings
  from `src/motion/timings.ts` (76 caption words, mapped from the original
  track through the silence-removal time map — Whisper's final-track
  timestamps lag up to ~0.3 s on soft onsets like "Type", so the mapped
  timings are used instead). Display text is the script text: Whisper renders
  "Vidnets" as "VidNet", "Nothing" as "thing", "Documentary" as "Cumentary".
- **Zoom punch-ins** (scale 1.00→1.08, never stacked): presenter scenes punch
  on emphasis words — hook on "video" (f13), "already" (f33), "yet." (f100);
  mid on "shots," (f32), "footage," (f68); CTA on "automate." (f34),
  "today." (f75). Graphics scenes punch via the Shell wrapper on their
  chapter beat. The kit PromptBar's own snap-cut zoom is set to 1.12.
- **Pattern interrupt at least every 3–5 s:** 12 scenes in 26.2 s (longest
  graphics scene 90f = 3.0 s), plus whoosh SFX on every cut, data ticks on
  the pipeline steps, impact on the one-click slam, chime on the outro.
- **Hard cuts only, no scene longer than 5 s except the CTA** (87f = 2.9 s —
  no scene exceeds it at all). Outro hold 0.5 s (15f).
- **Chapter tags:** mono tag top-left of every scene ("01 · THE HOOK" …
  "11 · THE ASK") — a retention device from the research (viewer always
  knows where they are).
- **No CameraMotionBlur** (verified defect: its `<Freeze>` renders each scene
  at frame+0.47, past every `<Sequence>`'s endThreshold — 10 black frames,
  one per cut, in the 41 s Master). No OffthreadVideo (proxy fetch failed at
  frame ~137). Plain `Video`, muted, for presenter clips.
- **Caption gap fix (found in stills QC):** `gap: '0.3em'` on a flex container
  resolves against the container's inherited 16 px font size, not the 96 px
  word spans — measured inter-word ink gaps were ~5 px and "Every scene
  timed" read as one word. Switched to pixel gaps: captions 22 px, ruler
  50 px, cross-out 40 px. Measured after fix: 51 px / 44 px / 46 px.

## 3. Timing changes

| | Before (fast 35 s cut) | After (1.1x rebuild) |
|---|---|---|
| Voiceover | 34.69 s, gaps cut to 2 frames (0.067 s) | 25.72 s, zero gaps ≥0.05 s at −45 dB |
| Video duration | 35.20 s (1056f) | 26.23 s (787f), rendered 26.30 s |
| Silence removed | 6.10 s of pauses (fast cut) | +5.81 s more (42 silences, 5.70 s detected + ~0.11 s sub-0.05 s) |
| Speed-up | 1.0x | 1.1x (`atempo`, pitch preserved) |

Note: the brief's estimate was "~32 s from 35.2 s" (35.2/1.1). The actual
26.2 s is shorter because the estimate counted only the speed-up, not the
5.81 s of silence removal. The video is 8.97 s shorter than the fast cut —
exactly the voiceover's 8.97 s (3.16 s speed-up + 5.81 s silence).

Sentence boundaries in the 1.1x track (seconds, mapped): S1 0.00–2.08,
S2 2.08–3.79, S3 3.79–6.12, S4 6.12–9.14, S5 9.14–11.79, S6 11.79–13.16,
S7 13.16–15.92, S8 15.92–18.76, S9 18.76–20.58, S10 20.58–21.62,
S11 21.62–22.25, S12 22.25–22.84, S13 22.84–24.47, S14 24.47–25.72.
One boundary correction found by the word timings: the storyboard put the
S3/S4 cut at 6.35 s, but "Studio" ends and "and" starts at 6.12 s — the
scene cut was moved to frame 184 (6.12 s).

## 4. Per-scene notes — what makes each scene unique, and real components used

1. **Hook presenter (S1+S2, 114f).** Word-re-cut clip, zoom punches, lower
   third ("Vidnets Studio · AI video production"), word captions. Unique:
   the only scene that is the presenter full-bleed with a headline.
2. **Prompt bar (S3, 70f).** REAL [UI-01] `VidnetsPromptBar` — the script is
   typed into the product's own glowing bar (typeStart 8, 1.7 f/char, so
   typing finishes as "Studio" is spoken), its snap-cut zoom (1.12) fires at
   frame 41 as "Vidnets" is typed, ready chip at frame 60.
3. **Doc preview (S4, 90f).** Bespoke glass browser + filmstrip, with a LIVE
   render strip: "Rendering… 53%" mid-scene, filling to "✓ Rendered". The
   progress is the thing happening, not decoration. No kit component fits
   inside the browser window — the [UI-09] RenderQueue is a fixed 820 px
   panel, so the strip is bespoke in its style.
4. **Style picker (S5, 80f).** REAL [UI-02B] `VidnetsStyleGridModal` — the
   product's own picker; its selection sweep cycles the six engines as the
   voice names them and settles on Documentary. The modal title "Pick a
   style" is the on-screen text for the line that is never spoken.
5. **One click (S6, 41f).** Slam type + pressing button + ring burst + the
   picked Documentary thumbnail scaling in as the frame re-skins +
   "Documentary applied" chip. Unique: the only scene where a picture grows
   out of a button press.
6. **Mid presenter (S7, 83f).** Word-re-cut clip, punches on "shots," and
   "footage,". Unique: the only mid-video presenter beat, placed exactly
   where the script switches from choosing to building.
7. **Pipeline (S8, 85f).** REAL [UI-06] `VidnetsTimelineTrack` (playhead +
   cues at edit_cut / voice_on / captions_on / music_bed) with four step
   chips (Cut / Voice / Captions / Music) lighting up on their words.
   Unique: the only scene that is an actual edit timeline.
8. **Ruler (S9, 54f).** Words drop as markers onto a timeline ruler with
   second labels, playhead sweeping — the claim "timed to the words" made
   visible. Unique: no cards, no browser, just type + a ruler.
9. **Beat (S10, 32f).** One word at a time slammed huge (150 px) with
   expanding pulse rings. Unique: the fastest, loudest scene; 5 words in
   1.07 s.
10. **Cross-out (S11+S12, 36f).** "Nothing boring." / "Nothing wasted." —
    each bad word is struck through in red the moment it is spoken, dims,
    and gets a "✗ CUT" label. The edit is the proof. Unique: the only scene
    where the graphics delete words.
11. **CTA presenter (S13+S14, 87f).** Word-re-cut clip, punches on
    "automate." and "today.". Unique: the only scene where the presenter
    makes the ask, hands open.
12. **Outro (15f).** Logo lockup, "Try Vidnets Studio today",
    CREATE · SCALE · AUTOMATE.

Presenter appears only in scenes 1, 6, 11 — the intentional pattern. No
picture-in-picture anywhere.

## 5. Verification (rendered file)

- File: `~/workspace/your_files/Vidnets-Master-110x-26s.mp4`
  (project copy: `vidnets-explainer/out/Vidnets-Master-110x.mp4`).
- ffprobe: 1920x1080, h264 + AAC, 26.304 s, 14,435,109 bytes, 787 frames.
- Rendered-audio transcription (faster-whisper base): all 77 words in
  order, one voice, no other voice. Whisper artifacts as in the source
  track ("VidNet", "Cumentary", "thing" for "Nothing", "foot" split from
  "footage", "Recut" for "Every cut") — the audio is correct, the ASR is
  not. Voice ends ~25.66 s.
- Silence: zero silences ≥0.10 s in the rendered audio at −45 dB and at
  −35 dB.
- Black frames: `blackdetect` finds 0. The CameraMotionBlur defect is gone.
- Stills QC: 12 stills (one per scene) checked for readability, overlaps,
  caption sync. Fixed in QC: word-gap bug (see §2).

## 6. Untested / not done / known limits

- Lip-sync is verified by construction (word-level re-cut, mapped timings)
  plus stills showing open mouths on spoken words — there is NO
  frame-by-frame automated lip-sync measurement (e.g. mouth-open vs
  audio-energy correlation). The mid-scene still at frame 445 catches him
  mid-blink (eyes closed) — natural footage, not a defect.
- Style-sweep alignment is approximate: in the picker scene the sweep
  cycles every 15f while the style words are ~0.35 s apart, so they roughly
  but not exactly align — at frame 40 "2D Doodle" is ACTIVE while
  "stickman" is spoken; Documentary/doodle/map align, Minecraft lands on
  Stickman. The sweep still reads as browsing styles.
- Remotion's own docs were not opened during this rebuild (see §1).
- No phone check (the research recommends one) and no viewer/retention
  testing.
- The [UI-06] TimelineTrack's "Kokoro Voice" track label is the bundle's
  own label and renders as-is.
- The 1.1x voiceover's "Do" in the style-list "Documentary" is soft;
  Whisper renders it "Cumentary" at 1.1x, but RMS analysis confirms the
  syllable is present in the audio at about −30 dB. Same for "Nothing" →
  "thing" (a Whisper artifact present even before silenceremove).
- `scripts/transcribe_base.py` on disk now contains the older av-monkeypatch
  version, not the numpy-array version written during this task — it was
  replaced by an outside sync. Both versions work; the monkeypatch one
  produced the rendered-audio transcript above.
- "Pick a style." is on-screen text only in every build (the clip's spoken
  lead was garbled in the original take); it is the StylePicker modal title
  here.
- The 41 s Master in `your_files` still contains the 10 black frames; only
  the fast re-edit and this rebuild are clean. No Atlas TTS audio is used
  anywhere in this video.
