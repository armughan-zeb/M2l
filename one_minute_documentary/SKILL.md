# One-Minute Documentary

## Confirm the topic

- Ask the user which topic the documentary covers when they have not named one.

- Offer a short list of example topics with `muse.create_options` and wait for the answer before you source footage.

- Accept any topic, such as a sport, a person, a place, an animal, an invention, a science idea, a food or a historic event.

- Agree the title and the five beats before you build anything.

- Use the five beats Hook 0 to 8 seconds, Background 8 to 20 seconds, Development 20 to 35 seconds, Impact 35 to 48 seconds and Closing 48 to 60 seconds.

- Adapt the beats to the topic, so Background can be origins for a sport, early life for a person or the first discovery for a science idea.

## Source footage and images

- Install yt-dlp with `pip3 install --break-system-packages yt-dlp` when the command is missing.

- Build search terms from the topic, such as the topic name plus history, highlights, nature, cooking or street scenes.

- Prefer Wikimedia Commons, Creative Commons and free stock footage over full broadcasts, films or matches.

- Download 4 to 6 clips with `yt-dlp` and keep the source URL for every clip.

- Use `--impersonate chrome --extractor-args youtube:player_client=android --no-check-certificates` for YouTube when a plain download fails with a bot check.

- Trim each clip with `ffmpeg` to 8 to 12 seconds at 1920 by 1080 and 30 frames per second with no audio.

- Check every clip with `ffprobe` and confirm it has video, a sensible duration and a real file size.

- Find 3 to 4 still images with `/opt/hatch/bin/image-search` and download each one with `curl`.

- Check each image with `file` and keep only real JPEG or PNG files.

- Record every footage and image source URL in the final report.

## Write the script and record the voiceover

- Write a script of 135 to 150 words in natural spoken English.

- Follow the five beats in order and give each beat one clear idea.

- Spell numbers and dates as they should sound.

- Save the script as `script.txt` in the project folder.

- Generate the voiceover with `/opt/hatch/bin/tts speak --output <path>/voiceover.mp3 --text-stdin` and pass the script through stdin.

- Check the voiceover with `ffprobe` and aim for 52 to 60 seconds.

- Shorten the script and record it again when the voiceover runs long.

- Add a sentence and record it again when the voiceover runs under 50 seconds.

## Build unique zero-template Remotion edits & motion graphics

- **No saved templates govern look**: Every video synthesizes a unique, non-resembling Remotion Composition in code (`lib/documentaryEditor.js` -> `synthesizeUniqueDesignSystem` + `generateEditorialCompositionTsx`). The `templates/` directories only provide Remotion's clean build/dependency shell — never copy hardcoded `#ff7a1a` accents, bottom progress bars, permanent corner watermarks, bottom 3-card strips, or TV news-chyron boxes.
- **Anti-resemblance & anti-AI-slop intro diversity**: `.editor-history.json` tracks recent `hueDeg`, `fontId`, `gradeId`, `openerGrammar`, `openerLayout`, and `styleGrammar`. Each new video automatically shifts accent hue `>= 38°`, rotates typography pairs (`DISPLAY_FONTS`), switches color grades (`GRADE_PROFILES`), and picks a fresh opening grammar (`cold_open_pure`, `staggered_kinetic_reveal`, `archival_plate_zoom`, `stat_shock_hook`, `map_zoom_establish`, `editorial_title_slate`) so consecutive videos never start identically or share a template fingerprint.
- **Honest FFmpeg + Remotion Hybrid Split (`lib/hybridRender.js`)**:
  - **Remotion** renders ALL motion graphics AND ALL animations — including animated images (`ken_burns_push`, `pan_*`, `cinematic_parallax`, etc.), animated camera clips, animated transitions, and every graphic layout.
  - **FFmpeg** renders ONLY idle video clips and un-animated static still images (`layout: "media_hold"`, `motion: "static"`, `'cut' | 'cross_dissolve'`).
- **Specified Multi-Zone Documentary Editing & Motion Graphics Rules for the Agent**:
  1. **Editorial restraint (~55–68% `media_hold`)**: Keep most shots pure footage/stills (mixing `static` idle FFmpeg holds cleanly with animated Remotion camera choreography). Let strong imagery breathe without text clutter.
  2. **Broadcast Safe Multi-Zone Positioning (Never pin every graphic to the bottom)**: Place overlays across `upper_left`, `upper_right`, `mid_left`, `mid_right`, `center`, `lower_left`, and `lower_right` opposite subject `focalSide`, preventing consecutive lower-edge clutter.
  3. **Deploy motion graphics ONLY when narration & verified data justify them (~30–40%, never back-to-back graphics in body)**:
     - **Verified quantitative comparisons/series**: `data_chart` (`editorial_bar`, `ranked_bars`, `trend_line`, `delta` — requires `>=2` factual items or before/after values; never invent numbers).
     - **Geographic context / journeys**: `map_route` (`lib/worldGeo110m.js` Natural Earth 1:110m offline vector zoom + animated bezier arc & city pins; only when real locations resolve).
     - **Mechanism / sequence**: `process_diagram` (spatial SVG curved connector diagram in center canvas — never a bottom horizontal strip).
     - **Verbal claim / key phrase**: `word_highlight_marker`, `kinetic_title`, `impact_slab`, or `outline_type`.
     - **Single verifiable metric / year**: `stat_counter` with `callout` (`1863`, `$4.2B`, `140 MPH`).
     - **Historical progression**: `chronology_timeline` (centered mid-canvas progressive spline with `timelineEvents`).
     - **Opposing forces**: `contrast_comparison` (`compareLeft` vs `compareRight`, center split).
     - **Primary quote / source record**: `evidence_bracket` or archival plate `framed_archival` / quiet `corner_ident`.
  3. **Craft timing & legibility**: All overlays fade cleanly out `~12 frames` (`0.4s`) *before* shot cuts (`safeFadeOutRange`), honor WCAG contrast (`>= 4.5:1`), use optional `entryDelaySec` so typography snaps precisely to spoken words, and omit `<Caption />` JSX completely when `captionsEnabled` is false.
- NEVER add `loop` to `<OffthreadVideo>` (Remotion 4.0.547 bug leaks into an unframed `Img` Sequence and crashes at frame 0); always pass `muted` on `<OffthreadVideo>` and supply uninterrupted narration via `<Audio src={staticFile("audio/voiceover.mp3")} />`.
- When `captionsEnabled` is false, omit `<Caption />` JSX while keeping camera motion, framing layouts (`split_dossier`, `archival_framed_matte`, `clean_full_bleed`), color grades, and transitions intact.

## Render without wall-clock timeouts & recover across VM reboots

- Do **NOT** apply any 1800s (or fixed total) wall-clock cutoff to Remotion renders (`timeoutMs: null`). Supervise strictly with an **advancing-progress inactivity guard** (`MUSE_REMOTION_INACTIVITY_MS`, default `20m`) reset only when rendered/encoded frames strictly advance (repeated lines or keepalives never extend it).
- Bound Chromium memory on VMs with adaptive concurrency (`adaptiveRemotionConcurrency` dropping toward `--concurrency=1` on retries), `--offthreadvideo-cache-size-in-bytes=268435456` (256 MB), and `--timeout=120000`.
- Render in 30-second checkpointed H.264 sections (`render-chunks/chunk_NNNN.mp4` + `render-checkpoint.json`) verified via `ffprobe`, then join video chunks (`-c:v copy`) and mux `voiceover.mp3` once with AAC at final assembly (`ffmpeg.concatVideoChunksWithAudio`).
- Clean orphaned `*.part.mp4` files on startup, persist inner render retries (`MUSE_RENDER_MAX_RETRIES=5`) and outer job retries (`execution-retries.json`, `MUSE_JOB_MAX_RETRIES=4`), keep `active-job.json` across crashes and VM reboots (`vidzeo-muse.service` / `start-daemon.sh`), and verify finished files with `ffprobe`/`ffmpeg` decode checks before delivery.

## Deliver the video

- Copy the finished file to `~/workspace/your_files/` and to the project folder.

- Attach the file in chat on its own line with a short note that names the topic, the length and the resolution.

- Offer a public link only when the user asks for one.

- Upload with `/opt/hatch/bin/remote-storage upload-file --path <path>/<name>-60s.mp4` and share the returned URL with its expiry time.

- Say that anyone with the link can open it and that the link lasts up to 48 hours.

- Invite changes to the topic, pacing, narration or music after delivery.

## Available connectors

- Use `muse.connector_search` to find other connectors and `muse.skill_search` to find related skills.

- If nothing here fits, look on the web for a maintained API or MCP server and set it up with [Custom Connectors and MCPs](/opt/muse/skills/custom-connector-setup/SKILL.md), or build a custom connector.

## Websites

- Use Wikimedia Commons for free footage and stills that can be reused.

- Use YouTube Creative Commons and free stock channels for short clips and keep the source URL.

- Use Pexels for free stock video and stills when a direct download works.

## CMS Integration, Scaling & Durable Checkpoints

- **Follow CMS runtime & settings** when invoked via `muse-agent.js` (the skill defaults to 60s when used standalone, and scales dynamically for 1m, 8m, 20m+ CMS jobs):
  - Read `targetDurationMinutes`, `targetWordCount` (`~150 words/min`), `voice`, `aspect` (`16:9` -> `1920x1080`, `9:16` -> `1080x1920`), `captionsEnabled`, and channel `scriptSettings` from the CMS payload.
  - Scale shot count proportionally (`~1 shot per 6-9s`, e.g. ~170 shots for a 20-minute video) so shots never stretch or freeze over multi-minute audio.
  - Use the channel's configured neural `voice` via `edge-tts` whenever provided (falling back to `/opt/hatch/bin/tts` only when no explicit voice is set).
- **Never lose completed work — save and resume checkpoints inside `work/<jobId>/documentary-project/`**:
  1. `script.txt` + `script-meta.json`: reuse existing narration on resume when valid for the digest.
  2. `documentary-input.json` & `checkpoint.json`: digest-keyed stage markers (`tts`, `shotsPlan`, `mediaReady`, `compositionWritten`); wipe stale outputs only if the CMS job digest changes.
  3. `public/audio/voiceover.mp3`: probe duration (`ffprobe`) on resume and skip TTS if intact.
  4. `shots-plan.json`: reuse planned shot list and queries instead of re-calling Muse inference.
  5. `media-checkpoint.json`: write atomically **after every resolved shot** (`shots[i] = { query, beat, assetType, assetPath, source }`); on restart (e.g. interruption at shot 140 of 170), verify cached files on disk (`>= 1024 bytes`) and resume cleanly at shot 141.
  6. `render-checkpoint.json` & `render-chunks/`: save and validate each 30-second H.264 render section independently; on transient errors or VM reboots, remove any corrupt `*.part.mp4`, reuse validated chunks, and step concurrency down toward `--concurrency=1`.
  7. `video.mp4.documentary-manifest.json`: stamp alongside the finished Remotion master before delivery.

## Alternatives for better results

- Ask the user for a favourite person, place or moment when the topic alone feels too broad.

- Pick one clear angle for a broad topic, such as one invention, one journey or one turning point.

- Use the `ffmpeg` fallback only when the Remotion render keeps failing after the Chrome fix and tell the user before you switch.

- Add background music only when the user asks for it and keep it low under the voiceover.
