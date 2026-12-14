# Vidnets SaaS Master

## Locked style, do not change

- Build advanced UI with glassmorphism cards, rounded corners, soft shadows, depth, and subtle glow.

- Follow an Apple-inspired design language: clean, minimal, generous whitespace, large typography, and premium visual hierarchy.

- Make complete motion graphics. Give every element an animated entry, a hold, and an exit.

- Edit fast. Use quick cuts, motion-cut transitions, and smooth transitions where appropriate. Never leave unnecessary delays. Match every scene to the voiceover.

## Modes — state the mode first

Every video must state its mode first; the presenter framing follows the mode.

| Mode | Canvas | Presenter framing | Project |
|---|---|---|---|
| Long | 1920x1080 landscape | Landscape clips, presenter in landscape framing | `vidnets-explainer/` |
| Shorts | 1080x1920 portrait | AI-generated vertical 9:16 portrait clips, presenter head-to-waist filling the FULL frame (objectFit cover, no letterbox, no contained box, no blurred backdrop) | `vidnets-explainer-portrait/` |

- Shorts presenter clips are generated with media.generate_video from the presenter PNG with a vertical 9:16 prompt (head-to-waist, full vertical frame). Never ffmpeg-crop a landscape clip for Shorts framing — the user explicitly wants AI portrait framing. If a generated clip comes back landscape, retry once with a clearer vertical-framing prompt; only as a last resort centre-crop with ffmpeg and report that fallback honestly.
- In Shorts the headline is a lower-third caption over the bottom gradient scrim, since the presenter fills the frame.
- The voiceover model is the same in both modes: one continuous voiceover built from the presenter clips themselves, running over the motion graphics.

## Confirm the brief

- Ask the user which Vidnets Studio feature or story the video covers when they have not named one.

- Agree the product name, the audience, the main beats, and the call to action before you build anything.

- Never invent metrics, prices, or claims about Vidnets Studio. Use only numbers from the brief.

## Check the input

- List every available file before starting: presenter image, logo, UI kit components, fonts, audio, and the previous skill.

- Report any essential missing asset in the storyboard file instead of working around it silently.

- There are no real Vidnets product screenshots, so draw every app screen in code.

- There is no Hindi voiceover. The script and voiceover are English, so say the Hindi sync check does not apply instead of pretending otherwise.

## Write the script and build one matched voice

- Write a fresh script of about 85 to 140 words, sentence by sentence, designed for fast attention-grabbing editing.

- Generate presenter speaking clips with `media.generate_video` from the presenter PNG, one clip per script chunk, at most six clips per message.

- Put the same voice description in every clip prompt: warm British enthusiastic young male presenter, same man, same Vidnets studio, speaking directly to camera.

- Transcribe every clip with faster-whisper, measure pauses and sentence timings, and flag any unclear timing instead of guessing.

- Expect a short clip to repeat its line to fill ten seconds. Trim each clip with ffmpeg to the first spoken pass only.

- Expect the generator to garble a lead-in or speak a filler word. Cut garbled leads and splice out spoken fillers with ffmpeg, and record every such edit in the storyboard.

- Extract the trimmed clip audio and cut it sentence by sentence, not chunk by chunk. Join the sentence segments in order with at most 0.10 seconds (2 frames at 30 fps) between them, and trim all leading and trailing dead air. Keep the natural pauses that fall inside a sentence. Measure every gap over 0.15 seconds with silencedetect and list it in the storyboard before cutting anything.

- Use that voiceover as the only voice in the video. Never use Atlas TTS audio in a video that has presenter clips.

- Save Atlas in presenter.yaml for non-presenter narration in other videos only. Atlas is avocado_v2:atlas, British, enthusiastic, mid-range.

## Use the presenter for attention

- Use the presenter image at presenter/vidnets-presenter.png for every video made with this skill.

- Show the presenter on screen at the hook, at one mid beat, and at the CTA only.

- Play presenter clips muted through the plain Video component, never through OffthreadVideo. OffthreadVideo fetches each frame through a local proxy, and that proxy fetch fails under full render on this VM with Chrome net::ERR_FAILED.

- Framing follows the mode (see Modes above): in Long the clips are landscape; in Shorts the clips are AI-generated vertical 9:16 and fill the whole frame with objectFit cover.

- Align each presenter clip to the same start frame as its voiceover chunk, so the mouth matches the voice while he is visible.

- Let the voiceover continue over the motion graphics while the presenter is not visible. That is the model from the previous skill, fixed so the voice is one voice throughout.

- Never present the presenter as a real filmed person. He is a generated brand visual.

## Design the motion graphics for the script

- Build new Remotion components in vidnets-explainer/src/motion/ for the script at hand. Design each scene's UI for its own sentence.

- Do not reuse a bundle-kit scene as the video. Use the kit components and assets as raw material only when a sentence needs them, and rebuild the layout around the sentence.

- Keep the locked style in every scene: glass cards, large type, generous whitespace, glow, depth.

- Give every element an animated entry, hold, and exit. Use spring and interpolate. Do not fade a scene in or out at the scene level: the old 10-frame fade-in and 12-frame fade-out dimmed 0.73 seconds of every scene and crashed on scenes shorter than 22 frames. Cuts are hard, so the next scene appears at full brightness on its first frame, and element-level springs give the entry and exit.

- Keep text large and high contrast so it stays legible at full screen.

- Try one Three.js element only when @remotion/three is already installed. When it is not installed cleanly on the first try, drop it and make the glow and depth with Remotion gradients. Never let Three.js block the render.

- Keep CameraMotionBlur at samples 1 for the test render. Samples 4 to 6 remain the final-delivery setting only.

- Use the logo at brand/vidnets-logo.png in the intro, in the outro lockup, and as a small corner mark on every scene.

## Cut to the voiceover

- Cut every scene on a measured voiceover sentence boundary from the transcription, never on a guessed total.

- Pacing rule, do not break it: no gap over 0.10 seconds between spoken sentences, a scene lasts exactly as long as its sentence, and the outro logo hold after the last word is 0.50 seconds maximum.

- Check the level of the first word of every sentence with volumedetect. When a sentence-start word measures below -30 dB peak, boost just that word with a volume filter and a limiter so it is heard instead of reading as a pause.

- Hook in the first 2 seconds. Keep no scene longer than 5 seconds, except the final CTA lockup.

- Cut hard between scenes with plain Sequences back to back and no TransitionSeries.

- Put a sound hit on every cut. Keep music and SFX below the voiceover and duck the music under speech.

## Write the storyboard

- Write vidnets-explainer/storyboard.md and copy it to ~/workspace/your_files/ with a table for every scene: Scene, Timing, On-Screen Text, UI Elements, Animation, Transition, Sound, Assets.

- Fill the timings from the measured voiceover timings, not from guesses.

- Put the input check, the voiceover analysis, the quality check, and the final report in the same file.

## Check quality

- Render a still at one frame per scene and inspect text readability, layout, overlaps, and visual consistency before the full render.

- Check English text accuracy against the script on every still.

- Verify the voiceover runs over the graphics sections too by transcribing the rendered audio.

- Treat a repeated line with identical word timestamps as a likely Whisper hallucination on the music bed, and check the volume of that slice before believing it. Music-only slices peak near -17 dB, real speech peaks near -4 dB.

## Render and verify

- Install dependencies in vidnets-explainer with npm install, then run node ../scripts/patch-remotion-port-check.js, then run npx tsc --noEmit and fix every error before rendering.

- The patch script fixes a VM quirk where Remotion 4.0.246 reports no available ports because connecting to 0.0.0.0 always succeeds here. Run it again after every npm install, since npm install replaces node_modules.

- Render the full video with the local Remotion CLI at concurrency 3, for example npx remotion render VidnetsMaster out/Vidnets-Master-41s.mp4 --codec=h264 --crf=18 --concurrency=3 --browser-executable <seeded Chrome path> --timeout=120000.

- Pass --browser-executable pointing at the seeded Chrome Headless Shell under the repo node_modules/.remotion/chrome-headless-shell (or the seeded /opt/chrome-headless-shell-linux64/chrome-headless-shell) when Remotion tries to download Chrome and fails.

- Verify the finished video with ffprobe and confirm 1920 by 1080, the expected duration, h264 video, AAC audio, and a real file size.

- Stop after two failures with the same error and report the exact error and what you tried.

## Deliver the video and report

- Copy the finished file to ~/workspace/your_files/ and attach it in chat on its own line with a short note that names the video, the length, and the resolution.

- Deliver the storyboard file with the video.

- Offer a public link only when the user asks for one.

- Report timing adjustments made, estimates that proved wrong, additions beyond the script, and unused assets.

## Available connectors

- Use `muse.connector_search` to find other connectors and `muse.skill_search` to find related skills.

- If nothing here fits, look on the web for a maintained API or MCP server and set it up with [Custom Connectors and MCPs](/opt/muse/skills/custom-connector-setup/SKILL.md), or build a custom connector.

## Alternatives for better results

- Reuse the same presenter image and the one-voice model across videos so the brand stays consistent.

- Swap only the script and the middle scenes for a new feature, and keep the presenter and voiceover pattern unchanged.

- Do NOT wrap scenes in CameraMotionBlur: its internal `<Freeze>` renders each scene at frame + 0.47, which falls past every `<Sequence>`'s endThreshold on that scene's last frame, so the last frame of every scene renders as the flat background (verified 2026-12-13: 10 black frames, one per cut, in both the fast re-edit's first render and the 41 s Master). With samples 1 it adds no blur anyway — only the shift and the defect. The wrapper was removed from `Main.tsx` on 2026-12-13. If motion blur is ever wanted, apply it inside a scene or extend sequence durations — never wrap whole sequences in it.

## What was verified

- The Master rebuild rendered end to end on 2026-12-12: 1920 by 1080, 41.30 seconds, 1239 frames, exit 0, with one continuous presenter-clip voiceover of 39.76 seconds running over the motion graphics the whole time.

- Every presenter clip was transcribed with faster-whisper, trimmed to its first spoken pass, and concatenated into the voiceover. The rendered audio was transcribed again and the full script plays in order with no other voice.

- The fast re-edit rendered end to end on 2026-12-13: 1920 by 1080, 35.20 seconds (1056 frames, container 35.285 s), h264 plus AAC, 15,911,166 bytes, exit 0 in about 6 minutes at concurrency 3. Voiceover rebuilt to 34.69 s with 13 two-frame (0.067 s) gaps between sentences; total pause removed 6.10 s versus the 41.30 s build. Rendered audio transcribed: the full 14-sentence script in order, 77 words, one voice, no other voice; silencedetect on the rendered mix at -45 dB finds no silence of 0.15 s or more anywhere.

- The first render of the fast re-edit exposed a defect: exactly 10 black frames, the last frame of every scene (154, 244, 349, 467, 518, 628, 756, 834, 916, 1040), caused by the CameraMotionBlur wrapper (see Alternatives above). The same 10 black frames were found in the delivered 41 s Master, which also had fade clusters at every cut. The wrapper was removed and the video re-rendered: the new render has zero frames with mean luma under 8, and the joins at 154/155 and 916/917 were spot-checked from the finished video — clean hard cuts at full brightness on both sides.

- Stills were rendered at one frame per scene and inspected before the full render. One fix was made: pipeline step icons were dark on dark and were recoloured white.

## What is untested

- Phoneme level frame accuracy of the lip-sync was checked from word-level transcripts only, not by watching the rendered video in motion.

- Motion blur is intentionally absent: the CameraMotionBlur wrapper was removed on 2026-12-13 because it blanked the last frame of every scene. A final-delivery render at samples 6 was never run and is not planned while the wrapper is out.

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

SaaS specifics: `long` uses `vidnets-explainer/` (VidnetsMaster),
`shorts` uses `vidnets-explainer-portrait/` (VidnetsMasterPortrait);
presenter clips must be native to the mode (landscape clips on a
shorts job are refused). Shared binary assets ship once (ui-kit
assets + `presenter/` + `brand/`) and are materialized into the
per-job project copy by the adapter.
