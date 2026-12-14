---
name: vidzeo-muse-worker
description: Unified Muse video production worker supporting One-Minute Documentary (`skills/documentary/SKILL.md`), 2D Stickman Cartoon Studio (`skills/stickman/SKILL.md`), and Vidnets SaaS Presenter (`skills/vidnets-saas/SKILL.md`), strictly routed by CMS channel style without Vidnets or OpenRouter.
---

# Vidzeo Muse Production Worker — Combined Skills

This repository combines **three isolated video production styles** (index: `skills/README.md`) and the **Google Drive Queue Production workflow** for the Vidzeo CMS Muse worker (`muse-agent.js`), all driven dynamically by CMS channel settings (`targetDurationMinutes` from 1 min to 20+ min, neural voice, aspect ratio, captions, and script rules) with full stage/shot checkpoints:

1. **Documentary Style (`documentary`)** — implemented by [`one_minute_documentary/SKILL.md`](./one_minute_documentary/SKILL.md)
   - Scales shot counts and narration cleanly to the full CMS `targetDurationMinutes` (e.g. ~9 shots for 1 min, ~170 shots for 20 min).
   - Sources real video clips (`yt-dlp`, Wikimedia Commons, Creative Commons, Pexels) and verified still images with per-shot resume checkpoints (`media-checkpoint.json`).
   - Generates spoken narration (`script.txt`) and voiceover (`voiceover.mp3` via `edge-tts` using the CMS channel voice, or `/opt/hatch/bin/tts`).
   - Uses **zero-template procedural documentary editing & motion graphics** (`lib/documentaryEditor.js`): synthesizes a contrast-validated HSL palette, typography pair, color grade, opener grammar (`cold_open_pure`, `staggered_kinetic_reveal`, `archival_plate_zoom`, `stat_shock_hook`, `map_zoom_establish`, `editorial_title_slate`), and editorial chrome per run with persistent anti-resemblance separation (`.editor-history.json`). Routes **all motion graphics AND all animations** (including animated images & camera-move clips) through Remotion, while sending **only idle B-roll clips & static still holds** (`media_hold` + `static`) to fast FFmpeg (`lib/hybridRender.js`). Places overlays dynamically across broadcast safe zones (`upper_left`, `upper_right`, `mid_left`, `mid_right`, `center`, `lower_left`, `lower_right`) — never repetitive bottom bars — and renders source-bound `data_chart`, Natural Earth `map_route`, spatial `process_diagram`, `word_highlight_marker`, `stat_counter`, `chronology_timeline`, `contrast_comparison`, `evidence_bracket`, `kinetic_title`, `impact_slab`, `outline_type`, `framed_archival`, `corner_ident`, and `chapter_slate`.
   - Renders with **no total wall-clock timeout** via 30-second checkpointed Remotion sections (`render-chunks/`, `render-checkpoint.json`), bounded adaptive Chromium concurrency (`adaptiveRemotionConcurrency`), 20-minute advancing-progress inactivity supervision, persistent retries, and automatic VM-reboot recovery.
   - Adapter: `adapters/documentary.js` (checkpoints: `documentary-input.json`, `checkpoint.json`, `media-checkpoint.json`, `shots-plan.json`, `render-checkpoint.json`, sidecar `video.mp4.documentary-manifest.json`).

2. **2D Stickman Style (`2d_stickman`)** — implemented by [`2d-stickman/SKILL.md`](./2d-stickman/SKILL.md)
   - Structures narration into `script.json`, synthesizes Edge TTS (`tools/voice_edge.py`), plans phrase captions (`tools/plan_captions.mjs`), choreographs procedural HTML5 Canvas 2D scenes (`src/shots.js`), passes `capture.mjs check` and `lint`, mixes SFX + ambience (`tools/mix_audio.py`), and renders 1080p MP4 via headless Chrome CDP (`tools/capture.mjs video`).
   - Adapter: `adapters/stickman.js` (checkpoints: `data/stickman-input.json`, `data/checkpoint.json`, `script.json`, `data/mix.wav`, `data/shots-plan.json`, `data/mixed.wav`, sidecar `video.mp4.stickman-manifest.json`).

3. **Vidnets SaaS Presenter Style (`saas-presenter`)** — implemented by [`skills/vidnets-saas/SKILL.md`](./skills/vidnets-saas/SKILL.md) + [`INTEGRATION.md`](./skills/vidnets-saas/INTEGRATION.md)
   - Long 1920x1080 or Shorts 1080x1920 glassmorphism motion graphics; per-job presenter clips in `presenter-clips/` carry the only voice (never Atlas TTS); presenter appears at hook, one mid beat, and CTA.
   - Adapter: `adapters/saasPresenter.js` + `lib/presenter.js`; missing presenter clips fail closed, shipped demo clips are smoke-test only (`saasOptions.useShippedDemoAssets`).
   - The presenter is SaaS-only: a presenter flag on documentary/stickman jobs is refused.

4. **Drive Queue Production (`drive-queue-production`)** — implemented by [`drive-queue-production/SKILL.md`](./drive-queue-production/SKILL.md)
   - Connects the Muse VM via Google Drive OAuth Connector (main account or shared access to the `Channels` root folder).
   - Strictly verifies each `<Channel Name>` subfolder, its `Titles & Production Queue` spreadsheet, and its `Videos/` subfolder.
   - Deduplicates fresh vs completed titles across both Sheet rows and `Videos/<TaskID>_video.mp4`, claims fresh rows with atomic lease locks, renders full queue batches (online with live CMS bridge progress or offline when laptop/CMS is off), saves validated 1080p MP4s as `<TaskID>_video.mp4` into `<Channel>/Videos/`, and marks `COMPLETED` with the Drive link so CMS **Saved in Drive -> Start Uploading Selected** can generate Pikgen thumbnails and upload later.

## Daemon & Durable Checkpoints
- `muse-agent.js start` maintains live CMS heartbeats, streams real-time step/frame logs to the CMS, and resumes in-flight work (`active-job.json`, `progress.json`, `execution-retries.json`, stage & per-shot checkpoints, and `render-chunks/`) across transient render interruptions, worker crashes, network drops, or VM reboots (`vidzeo-muse.service` / `start-daemon.sh`) without regenerating finished audio/plans/media/sections.

## Style Isolation Rules
- `lib/videoStyle.js` resolves every job strictly to `documentary`, `2d_stickman` (`stickman`), or `saas-presenter` (`saas`, `vidnets-saas`, `presenter`), failing closed on conflicting or unsupported styles.
- `lib/masterManifestGuard.js` rejects mixed-engine deliveries.
- **No OpenRouter / No Vidnets**: all LLM planning and narration run strictly via compulsory Muse inference (`lib/museInference.js` / `lib/museBridgeInfer.js`) or direct agent `claim` + `deliver`.
