# Vidnets Master — Storyboard (1.0x rebuild, natural speed, 2026-12-13)

## Script (85 words, English)

1. "Your next video is already written. You just have not made it yet."
2. "Type one script into Vidnets Studio, and it becomes a full documentary in minutes."
3. "Pick a style. Documentary, doodle, stickman, map, or Minecraft. One click changes everything."
4. "It writes the shots, finds the footage, cuts the edit, and adds voice, captions, and music."
5. "Every scene timed to the words. Every cut on the beat. Nothing boring. Nothing wasted."
6. "Create, scale, automate. Try Vidnets Studio today."

## Input check

- Presenter image: `presenter/vidnets-presenter.png` — present.
- Brand logo: `brand/vidnets-logo.png` — present.
- UI kit components, fonts (Plus Jakarta Sans, JetBrains Mono), audio (modern_cinematic.mp3 + 5 SFX wavs), card thumbnails — present.
- Previous skill read: `saas-explainer-presenter` — its model is one continuous voiceover over motion graphics, presenter only for attention. Taken as the base model here.
- MISSING: no real Vidnets product screenshots — all app UI is code-drawn, by design.
- MISSING: no Hindi voiceover — the script and voiceover are English, so the Hindi sync check does not apply. Flagged explicitly, not pretended otherwise.

## Voiceover analysis (measured with faster-whisper, silencedetect, and audio-energy onsets — not guessed)

- One continuous voiceover track, `public/audio/voiceover-100.mp3`, **27.63 s at 1.0x natural speed**, rebuilt from the same 6 presenter clips (same voice, same prompts). **No atempo, no speed change anywhere**: the 1.1x build's speed-up disturbed the presenter, so this build only removes silence. No Atlas TTS audio anywhere.
- Silence removal: `silenceremove` at −45 dB, keep 0.02 s, on `voiceover-master.mp3` (34.69 s). 46 silences detected, 6.80 s total, removed; track 34.69 s → 27.63 s. `silencedetect` on the stripped track at −45 dB finds zero silences ≥ 0.10 s; at −35 dB the longest is 0.076 s.
- Word timings are ENERGY-MEASURED onsets (RMS ≥ −35 dB sustained 30 ms, `scripts/measure_onsets_100.py`), not Whisper timestamps and not the silence-map alone: Whisper's timestamps lag up to ~0.3 s on soft onsets ("Type", "It"), and the silence-map drifts up to −0.16 s from micro-pauses below the 0.05 s detection floor. Measured onsets run 0.00–0.16 s earlier than the map (mean −0.15 s); Whisper's starts agree with the measured onsets within ±0.21 s (mean +0.02 s).
- Sentence timings in the 1.0x voiceover: S1 0.02–2.04, S2 2.05–4.19, S3 4.20–6.47, S4 6.48–9.77, S5 9.84–12.67, S6 12.74–14.54, S7 14.55–17.09, S8 17.14–20.16, S9 20.17–22.13, S10 22.14–23.32, S11 23.33–23.92, S12 23.93–24.57, S13 24.58–26.27, S14 26.28–27.56.
- Sentence-boundary gaps in the stripped track: 0.01–0.07 s (10 boundaries). One intra-sentence pause remains: "have" → "not" (S2), 0.15 s of −44 dB room tone — the speaker's emphatic pause inside the sentence, just above the −45 dB removal threshold. Left in place: a −40 dB threshold would have risked clipping soft word onsets ("Type" was −44.5 dB before its +20 dB boost in the fast re-edit).
- Presenter clips re-cut at WORD boundaries at 1.0x (`scripts/build_presenter_clips_100.py`, same method as the 1.1x build minus the speed-up): `presenter/hook-100.mp4` (4.20 s, 126f), `presenter/mid-100.mp4` (2.60 s, 78f), `presenter/cta-100.mp4` (3.00 s, 90f). Segment lengths come from the silence-map word spans (mouth-moving frames only); placement comes from the measured onsets; inter-word gaps are freeze-filled. The clips are forced to their exact scene lengths.

## Storyboard (1.0x rebuild — same unique per-scene motion graphics as the 1.1x rebuild, re-timed to 1.0x)

| Scene | Timing | On-Screen Text | UI Elements | Animation | Transition | Sound | Assets |
|---|---|---|---|---|---|---|---|
| 1 Hook, presenter | 0.02–4.20 s (f0–126) | "Your next video is already written." / "You just have not made it yet." | Presenter clip (hook-100), VIDNETS STUDIO pill, logo corner mark, chapter tag "01 · THE HOOK" | Word-by-word kinetic captions (active word cyan + glow), zoom punches on "video" (f8), "already" (f29), "yet." (f102) | Hard cut | Whoosh, music bed | presenter/hook-100.mp4 |
| 2 Prompt bar | 4.20–6.48 s (f126–194) | "Type one script into Vidnets Studio," | REAL [UI-01] VidnetsPromptBar — script typed live, snap-cut zoom 1.12 at f37 as "Vidnets" is typed, ready chip at f58 | Typewriter 1.66 f/char, blinking caret | Hard cut | Whoosh, typing burst | — |
| 3 Doc preview | 6.48–9.84 s (f194–295) | "and it becomes a full documentary in minutes." | Glass browser window, 3-frame filmstrip, live render strip "Rendering… 47%" → "✓ Rendered" | Frames stagger up, progress bar fills to 100% as "in minutes" is spoken | Hard cut | Whoosh | cards/documentary.jpg, map-animation.jpg, 2d-doodle.jpg |
| 4 Style picker | 9.84–12.74 s (f295–382) | "Documentary, doodle, stickman, map, or Minecraft." | REAL [UI-02B] VidnetsStyleGridModal — six engines, selection sweep cycling as the voice names them, settles on Documentary; title "Pick a style" is the on-screen text for the never-spoken line | Sweep cycles ~15f per engine | Hard cut | Whoosh | — |
| 5 One click | 12.74–14.55 s (f382–436) | "One click changes everything." | "ONE CLICK" slam type, pressing "Apply style ✓" button, ring burst, Documentary thumbnail scaling in as the frame re-skins | Spring slam, button press, expanding ring | Hard cut | Impact | — |
| 6 Mid presenter | 14.55–17.14 s (f436–514) | "It writes the shots, finds the footage," | Presenter clip (mid-100), headline, chapter tag "06 · THE ENGINE" | Word captions, zoom punches on "shots," (f21) and "footage," (f60) | Hard cut | Whoosh | presenter/mid-100.mp4 |
| 7 Pipeline | 17.14–20.17 s (f514–605) | "cuts the edit, and adds voice, captions, and music." | REAL [UI-06] VidnetsTimelineTrack (playhead + cues) with 4 step chips (Cut / Voice / Captions / Music) lighting on their words (f0 / f36 / f56 / f76) | Chips light + glow, playhead sweeps | Hard cut | Data ticks x4 | — |
| 8 Ruler | 20.17–22.14 s (f605–664) | "Every scene timed to the words." | Words drop as markers onto a timeline ruler with second labels, playhead sweeping | Word drop + pop, active word cyan | Hard cut | Whoosh | — |
| 9 Beat | 22.14–23.33 s (f664–700) | "Every cut on the beat." | One word at a time slammed huge (150 px) with expanding pulse rings | Slam + pulse ring per word | Hard cut | Whoosh | — |
| 10 Cross-out | 23.33–24.58 s (f700–737) | "Nothing boring." / "Nothing wasted." | Each bad word struck through in red the moment it is spoken, dims, gets a "✗ CUT" label | Strike-through sweep, dim | Hard cut | Whoosh | — |
| 11 CTA presenter | 24.58–27.56 s (f737–827) | "Create, scale, automate." / "Try Vidnets Studio today." | Presenter clip (cta-100), headline, chapter tag "11 · THE ASK" | Word captions, zoom punches on "automate." (f36) and "today." (f78) | Hard cut | Whoosh | presenter/cta-100.mp4 |
| 12 Outro lockup | 27.56–28.07 s (f827–842) | "VIDNETS STUDIO" / "Try Vidnets Studio today" / "CREATE · SCALE · AUTOMATE" | Logo, CTA button | Spring scale, glow pulse, 0.50 s hold | End | Reveal chime | brand/vidnets-logo.png |

## Locked style

Apple-inspired, clean, minimal, generous whitespace, large typography, premium hierarchy. Glassmorphism cards with rounded corners, soft shadows, depth, subtle glow. Every element has an animated entry, hold, and exit. Fast-paced editing, quick hard cuts, motion-cut transitions. Music and SFX stay below the voiceover; music ducked under speech. No Three.js: @remotion/three is not installed, and the glow and depth come from Remotion radial gradients instead.

## Quality check

- Stills rendered at one frame per scene and inspected (`work/stills-100/`): hook f60, prompt f160, doc f240, styles f335, one click f405, mid f475, pipeline f555, ruler f630, beat f680, cross-out f718, CTA f780, outro f835. All readable, no overlaps, captions in sync with the spoken word at each frame (e.g. hook f60: "written." active cyan while the presenter says it; mid f475: "shots," active with his mouth open; CTA f780: "automate." active). One text fix made from the stills: the caption showed "Type 1 script into" (Whisper heard "one" as the digit "1") — fixed to "one" in `timings.ts` and re-rendered stills were not needed (text-only change, verified in the file).
- English text accuracy: on-screen text matches the script sentences. The caption shows "foot" then "footage," for ~0.16 s (Whisper split the word) — same as the 1.1x build, audio carries "footage" correctly.
- Hindi sync check: not applicable (English voiceover, flagged above).
- Voiceover runs over the graphics sections too: verified by transcribing the rendered audio (below).
- Rendered-video verification for the 1.0x rebuild (final render, 2026-12-13 ~08:27 PKT): ffprobe 1920 by 1080, 28.139 s container (842 frames at 30 fps = 28.07 s), h264 video plus AAC audio, 14,539,785 bytes, md5 `afe50c628b27846e944fea212eb42ce9`. All 842 frames rendered, exit 0, in about 3.5 minutes at concurrency 3. Rendered audio transcribed with faster-whisper (base): the full 14-sentence script in order, 75 words (Whisper merges "Every cut" into "Recut"), one voice, no other voice. Voice ends ~27.54 s. Silencedetect on the rendered mix at −45 dB finds zero silences ≥ 0.10 s; at −35 dB also zero. Blackdetect finds 0 black frames. Lip-sync spot-checked from the finished video at 1.2 s (hook: "already" active, mouth open mid-word) and 25.9 s (CTA: "automate." active, mouth open mid-word).
- Speed confirmation: no atempo anywhere in the 1.0x build scripts (grep confirms only comments saying "No atempo"); voiceover-100.mp3 measures 27.63 s from the 34.69 s source by silence removal alone; rendered voice ends 27.54 s versus 25.66 s in the 1.1x build — the presenter is at natural speed.
- CameraMotionBlur stays OUT (it blanked the last frame of every scene in the 41 s Master and the first fast re-edit render — verified defect, wrapper removed). Presenter clips play through plain Video, never OffthreadVideo (its proxy fetch failed twice at frame 137 on this VM).

## Final report (1.0x rebuild)

- Timing adjustments: voiceover rebuilt by silence removal only, from the same 6 presenter-clip chunks, at 1.0x. Sentence-boundary gaps cut from 0.33–0.54 s (plus the 1.65 s S1→S2 gap) in the 41 s build to 0.01–0.07 s. Trailing dead air trimmed. Outro lockup hold 0.50 s. Every scene re-timed to its sentence from energy-measured onsets: hook 126f, prompt bar 68f, doc preview 101f, style picker 87f, one click 54f, mid presenter 78f, pipeline 91f, ruler 59f, beat 36f, cross-out 37f, CTA presenter 90f, outro 15f. Total 842 frames, 28.07 s.
- Silence removed: 7.06 s total (34.69 s → 27.63 s voiceover; 46 silences, 6.80 s detected, plus ~0.26 s of micro-pauses below the 0.05 s detection floor). Video 35.20 s (fast re-edit) → 28.07 s; 26.23 s (1.1x) → 28.07 s — the 1.84 s difference from the 1.1x build is exactly the speed-up being undone (1.1x ≈ ÷1.1).
- Speed: 1.0x, confirmed — no atempo in any 1.0x script; the user asked for natural speed after the 1.1x build disturbed the presenter.
- Caption fix: "Type 1 script into" → "Type one script into" (Whisper digit artifact).
- Estimates that proved wrong: the brief estimated 29–31 s for this rebuild; the measured video is 28.07 s, because the silence removal (7.06 s) was larger than the 1.1x build's equivalent (6.39 s at 1.0x scale — atempo shrinks sub-0.05 s silences below the detection floor, so the 1.1x track had less removable silence). Files are named for their real durations.
- Additions beyond the script: on-screen text "Pick a style." (spoken in the raw clip's garbled lead, kept as a title), logo corner mark on every scene, chapter tags on every scene, 0.50 s outro lockup hold after the voice ends.
- Unused assets: bundle UI kit components not used in this composition, the old presenter-intro/outro and thriller clips, the 1.1x voiceover and clips (`voiceover-110.mp3`, `hook-110.mp4`, `mid-110.mp4`, `cta-110.mp4` — kept on disk, superseded).
- Still untested: phoneme-level lip-sync accuracy (word-level energy onsets + frame spot-checks only). Motion blur is intentionally absent (wrapper removed for the black-frame defect); a samples-6 final render was never run. The style-picker sweep alignment is approximate (at frame 40 of the styles scene "2D Doodle" is ACTIVE while "stickman" is spoken — same as the 1.1x build; Documentary/doodle/map align, Minecraft lands on Stickman). The [UI-06] TimelineTrack's "Kokoro Voice" track label is the bundle's own label and renders as-is.
