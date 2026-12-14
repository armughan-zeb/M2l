# Vidnets SaaS Master skill

Build a fast-paced Vidnets Studio SaaS video in Remotion under the AI Motion
Graphics Master Prompt: one continuous voiceover built from the presenter
speaking clips themselves, running over fresh code-drawn motion graphics in
the locked glassmorphism style, with the presenter on screen for attention
at the hook, one mid beat, and the CTA.

## Modes — state the mode first

| Mode | Canvas | Presenter framing | Project |
|---|---|---|---|
| Long | 1920x1080 landscape | Landscape clips, presenter in landscape framing | `vidnets-explainer/` |
| Shorts | 1080x1920 portrait | AI-generated vertical 9:16 portrait clips, presenter head-to-waist filling the FULL frame (objectFit cover, no letterbox, no contained box) | `vidnets-explainer-portrait/` |

Every future video must state its mode first; the presenter framing follows
the mode. Shorts presenter clips are generated with media.generate_video
from the presenter PNG — never an ffmpeg crop of a landscape clip.

## Portrait version (2026-12-13, full-bleed presenter)

- First portrait attempt used the landscape presenter clips contained in a
  box over a blurred still backdrop. The user corrected this: the presenter
  must be scaled and cropped to the full portrait frame, using AI. Do not
  ship a portrait version with a landscape presenter in it.
- Rebuilt with 3 new AI-generated vertical 9:16 presenter clips
  (720x1280, `public/presenter/master-{1-hook,4-pipeline,6-cta}-portrait.mp4`),
  same man, same studio, same voice description, speaking the chunk lines.
  The first CTA generation garbled its first line ("Try Vidnets Studio,
  automate" instead of "Create, scale, automate") and was regenerated once
  from its snapshot with the exact lines — the retry is correct.
  Presenter scenes are now full-bleed (objectFit cover) with the headline
  as a lower-third caption. Voiceover rebuilt from the new portrait clips
  (chunks 1, 4, 6) plus the verified old clips (chunks 2, 3, 5), resampled
  to a common 44.1 kHz stereo first — mixing 24 kHz mono with 44.1 kHz
  stereo in the concat demuxer corrupts timestamps (first attempt produced
  an 86 s file). 13 scenes, 1156 frames at 30 fps, 38.53 seconds. See
  `vidnets-explainer-portrait/storyboard-portrait.md`.
- Finished portrait video: `~/workspace/your_files/Vidnets-Master-Portrait-36s.mp4`
  (same filename as the previous portrait copy, per the brief; real
  duration 38.53 s).

## Clear-out record (Master rebuild, 2026-12-12)

- The user said the thriller video was poor because the motion-graphics
  sections had no voiceover and the graphics reused the bundle kit instead
  of being designed for the script, and told me to clear the current files
  and logic. I deleted the thriller composition: `vidnets-explainer/src/
  Main.tsx`, `vidnets-explainer/src/scenes/ThrillerScenes.tsx` (plus the
  orphaned UI-kit scene copies in `src/scenes/`), and `vidnets-explainer/
  out/Vidnets-Thriller-41s.mp4` from the skill. The deleted files are kept
  only under `references/old-thriller/` for audit. The delivered copy at
  `~/workspace/your_files/Vidnets-Thriller-41s.mp4` was NOT deleted. The
  other skill `saas-explainer-presenter/` was not touched.
- The skill was rebuilt from scratch under the Master Prompt, with new
  motion components in `vidnets-explainer/src/motion/`, composition
  `VidnetsMaster`, and `vidnets-explainer/storyboard.md`.

## Fast re-edit (2026-12-13, pacing)

- The user said the Master video had too much pause between scenes. Measured first: 15 gaps over 0.15 s in the 41.30 s build (inter-sentence gaps totalling 5.87 s, trailing dead air 0.17 s, outro hold 1.54 s), plus a 10-frame fade-in and 12-frame fade-out dimming 0.73 s of every scene. Full gap list is in `vidnets-explainer/storyboard.md`.
- Fixed by rebuilding the voiceover sentence by sentence from the same 6 presenter clips, with 2-frame (0.067 s) gaps between sentences, trimming dead air, cutting the outro hold to 0.50 s, and removing the scene-level fades (hard cuts at full brightness). One extra fix: the first word of sentence 3, "Type", measured max -44.5 dB and read as a pause, so it was boosted +20 dB with a limiter.
- Finished fast video: `~/workspace/your_files/Vidnets-Master-Fast-35s.mp4` (file name carries the real duration), 1056 frames at 30 fps, 35.20 seconds. Voiceover 34.69 s, same script, same voice, no new clips, no TTS.

## Master test video

- Finished test video: `~/workspace/your_files/Vidnets-Master-41s.mp4`
  (file name carries the real duration).
- One continuous voiceover, 39.76 seconds, built from 6 presenter clips.
- 11 scenes, 1239 frames at 30 fps, 41.30 seconds. See `vidnets-explainer/
  storyboard.md` for the scene-by-scene table, timings, and final report.

## What is inside

- `skill.yaml` and `SKILL.md`: the skill itself.
- `presenter.yaml`: the permanent brand presenter image, the brand logo, and the saved Atlas voice.
- `presenter/vidnets-presenter.png`: the canonical presenter image.
- `brand/vidnets-logo.png`: the blue blob play-button logo, from the user's upload.
- `presenter-voice-sample.mp3`: a short Atlas voice sample saying the intro line.
- `vidnets-explainer/`: the working Remotion project, composition `VidnetsThriller`, 1920 by 1080, 30 fps, 1242 frames, 41.4 seconds. Nine scenes: five presenter bursts and four graphics punches.
- `vidnets-saas-ui-kit/`: the 19 labeled UI components UI-00 through UI-17, with CATALOG.md.
- `references/`: the two bundle skill files, the bundle README, and `old-composition/` with the deleted slow composition kept for audit only.

## Deletion record

- 2026-12-12: the user said the skill just copied a ready-made video and told me to delete it from the skill. I deleted `vidnets-explainer/out/Vidnets-SaaS-Presenter-Test.mp4` from the skill and replaced the old slow `VidnetsExplainer` composition (6 scenes, 75 seconds, 1-second slide transitions in `src/Main.tsx`, with its scene files) with the new thriller composition. The old files are kept only under `references/old-composition/` for audit. The delivered copy at `~/workspace/your_files/Vidnets-SaaS-Presenter-Test.mp4` was NOT deleted, because that is the user's delivered file, not part of the skill. The other skill `saas-explainer-presenter/` was not touched.

## How to make the next video

1. Keep the presenter PNG, the logo, and the Atlas voice. Do not swap any of them without telling the user.
2. Write five short presenter lines, one per clip, and generate new speaking clips from `presenter/vidnets-presenter.png` with `media.generate_video`, using the same warm British enthusiastic young male voice description in every prompt.
3. Transcribe every clip with faster-whisper before use. Trim each clip with ffmpeg to its first spoken pass only, since short clips repeat their line to fill ten seconds, and set the scene lengths in `Main.tsx` from the measured spoken lengths.
4. Build the voiceover from the presenter clips: transcribe every clip, cut it sentence by sentence, join the sentence segments with at most 0.10 seconds (2 frames) between them, and trim all leading and trailing dead air. Keep the natural pauses inside a sentence. Measure every gap over 0.15 seconds before cutting and list it in the storyboard. Check the level of the first word of every sentence: when one measures below -30 dB peak, boost just that word so it is heard instead of reading as a pause. Set every scene length in `Main.tsx` from the measured sentence lengths, so a scene lasts exactly as long as its sentence. Cut the outro logo hold to 0.50 seconds maximum. Cut hard between scenes: no scene-level fade in or out.
5. Run `npm install` once, then `node ../scripts/patch-remotion-port-check.js`, then `npx tsc --noEmit`, render stills at a presenter frame and a motion graphics frame, check them visually, then render the full video.
6. Verify with `ffprobe`, transcribe the rendered audio to confirm the presenter lines play in order with no other voice, and copy the finished file to `~/workspace/your_files/`.

## Thriller test video

- Finished test video: `~/workspace/your_files/Vidnets-Thriller-41s.mp4` (file name carries the real duration if it lands elsewhere).
- Structure, 1242 frames at 30 fps: presenter hook 3.2 s, prompt-bar punch 4.5 s, presenter line 2 4.6 s, carousel punch 4.5 s, presenter line 3 4.1 s, timeline punch 4.5 s, presenter line 4 3.9 s, pillar punch 4.5 s, presenter CTA with logo lockup 7.5 s.
- Presenter lines, each verified by faster-whisper transcription of its clip: "Stop editing like it's 2019." (ends 2.8 s), "Type a script. Vidnets builds the whole video." (ends 4.4 s), "Six styles. One click. Four K." (first pass ends 3.9 s), "It cuts, captions, and renders while you watch." (first pass ends 3.7 s), "Create, scale, automate. Try Vidnets Studio today." (retry clip, first pass ends 7.3 s). The first CTA clip said a garbled first word and was retried once; the retry says the line cleanly.
- Stills verified before the full render: `vidnets-explainer/out/check-hook.png` (frame 30, presenter mid-speech with slam text and corner logo), `out/check-prompt.png` (frame 150, prompt bar typing), `out/check-cta.png` (frame 1180, presenter with TRY VIDNETS STUDIO lockup). All three look correct.
- Finished test video: `~/workspace/your_files/Vidnets-Thriller-41s.mp4`, rendered 2026-12-12. Verified with ffprobe: 1920 by 1080, 41.47 seconds, h264 video plus AAC audio, 43,120,261 bytes. All 1242 frames rendered, exit 0, in 12 minutes 7 seconds at concurrency 3, samples 1.
- Rendered audio transcribed with faster-whisper (tiny and base): all five presenter lines play in order with no other voice. Hook "Stop editing like it's 2019." at 0.00 to 3.20 seconds, "Type a script. Vidnets builds the whole video." at 7.76 to 12.00 seconds, "Six styles. One click. Four K." at 16.96 to 20.78 seconds, "It cuts, captions, and renders while you watch." at 25.38 to 29.22 seconds, "Create, scale, automate. Try Vidnets Studio today." at 33.9 to 41.26 seconds. Volume analysis confirms the graphics punches carry music and SFX only: prompt, carousel, timeline, and pillar slices peak at -13.8 to -16.5 dB, while speech slices peak at -3.6 to -5.3 dB. Whisper mishears "Create" as "3K" and "Try" as "3K" in places, and one tiny-model segment spanning the pillars scene is a hallucination on the music bed (that slice peaks at -16.4 dB, music level only).
- Frames spot-checked from the finished video: 2 seconds (presenter mid-speech with slam text), 20 seconds (presenter line 3), 35 seconds (presenter CTA), 14 seconds (style carousel punch), 31 seconds (pillar cards slamming in). All look correct. The CTA clip framing is tighter than the presenter still, so the wall logo text is partly cropped in that clip; the lockup itself is fully visible.

## Old 75-second test video (deleted from the skill)

- The old test video `~/workspace/your_files/Vidnets-SaaS-Presenter-Test.mp4` still exists as the user's delivered file. It was rendered 2026-12-12: 1920 by 1080, 75.05 seconds, h264 plus AAC, 57,552,687 bytes, 2250 frames in 17 minutes 13 seconds at concurrency 3, samples 1. Its rendered audio transcribed with faster-whisper (tiny): intro line plays 0.00 to 8.76 seconds, outro line plays 66.08 to 74.72 seconds, each once, no double voice, no speech from 8.8 to 66.1 seconds.

## Known limits

- Generated speaking presenter clips carry their own generated voice, which will not sound identical to Atlas. That is why thriller videos use the presenter clips as the only voice track, so narration voice and presenter voice match by construction.
- The presenter is a generated visual, not a filmed person.
- FULL RENDER UNBLOCKED 2026-12-12: the two earlier failures at frame 137 and 138 were the OffthreadVideo proxy fetch failing on the presenter intro clip (Chrome net::ERR_FAILED, disk space hint wrong with 103 GB free). The fix was presenter clips through the plain `Video` component instead of `OffthreadVideo`, which avoids the proxy entirely, and `CameraMotionBlur` samples dropped from 6 to 1. Samples 1 is the fast test setting; samples 4 to 6 remain the final-delivery setting if the blur is wanted back. `Video` is less frame-accurate for seeking than `OffthreadVideo`, so re-verify lip-sync on every rendered output and do not assume it. Do not go back to `OffthreadVideo` for presenter clips on this VM without a new reason.
- Still untested: phoneme-level lip-sync accuracy (checked from word-level transcripts only), and a final-delivery render at samples 6.
- Port check patch: on this VM Remotion 4.0.246 fails every render with `No available ports found` because connecting to 0.0.0.0 or :: always succeeds here. Run `node scripts/patch-remotion-port-check.js` after every `npm install` in vidnets-explainer. It limits the port check to loopbacks only.
- The ui-kit also needed its own `npm install` before `npx tsc --noEmit` passed, because its files could not resolve react/jsx-runtime from the explainer folder.
- VidnetsBackdrop: never set whiteTransitionStart to the total duration. The backdrop interpolate then throws on a flat [1242,1242] range. Omit the prop for a dark-only backdrop.
