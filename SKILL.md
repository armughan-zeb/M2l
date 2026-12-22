---
name: vidzeo-muse-worker
description: Unified Muse video production worker supporting One-Minute Documentary (`skills/documentary/SKILL.md`), 2D Stickman Cartoon Studio (`skills/stickman/SKILL.md`), Adaptive Explainer (`skills/adaptive-explainer/SKILL.md`), and Vidnets SaaS Presenter (`skills/vidnets-saas/SKILL.md`), strictly routed by CMS channel style without Vidnets or OpenRouter.
---

# Vidzeo Muse Production Worker — Combined Skills

This repository combines **four isolated video production styles** (index: `skills/README.md`) and the **Google Drive Queue Production workflow** for the Vidzeo CMS Muse worker (`muse-agent.js`), all driven dynamically by CMS channel settings (`targetDurationMinutes` from 1 min to 20+ min, neural voice, aspect ratio, captions, and script rules) with full stage/shot checkpoints:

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
   - A code-drawn animated host presents at 1920x1080 or 1080x1920. Use the CMS neural voice, measured word beats and Muse search for authentic product screens.
   - `adapters/saasPresenter.js` builds the job locally in Remotion. The only creative requests are narration and optional visual research. No video generation or presenter footage is needed.
   - The presenter is SaaS-only: a presenter flag on documentary/stickman jobs is refused.

4. **Adaptive Explainer (`adaptive-explainer`)** follows [the skill](./skills/adaptive-explainer/SKILL.md). Use Muse speech and a custom storyboard for each script in either canvas. The local Remotion renderer animates validated layer data. Keep every verified screenshot citation with the job.

5. **Drive Queue Production (`drive-queue-production`)** — implemented by [`drive-queue-production/SKILL.md`](./drive-queue-production/SKILL.md)
   - Connects the Muse VM via Google Drive OAuth Connector (main account or shared access to the `Channels` root folder).
   - Strictly verifies each `<Channel Name>` subfolder, its `Titles & Production Queue` spreadsheet, and its `Videos/` subfolder.
   - Deduplicates fresh vs completed titles across both Sheet rows and `Videos/<TaskID>_video.mp4`, claims fresh rows with atomic lease locks, renders full queue batches (online with live CMS bridge progress or offline when laptop/CMS is off), saves validated 1080p MP4s as `<TaskID>_video.mp4` into `<Channel>/Videos/`, and marks `COMPLETED` with the Drive link so CMS **Saved in Drive -> Start Uploading Selected** can generate Pikgen thumbnails and upload later.

## Shared Pool Mode & Hungry Worker Protocol (Mandatory)
- **Single Shared Pool only — never pre-divide queues across workers**: all queued videos sit in one shared pool (CMS Pool + connected Google Drive / Sheets queues). Never split or pre-assign batches (e.g. 5 to one worker and 6 to another).
- **One job at a time per worker (1-by-1 claim loop)**:
  1. When idle, poll CMS `/api/muse/agent/jobs/next` (and connected Google Drive Sheets when idle fallback/offline queue applies).
  2. Claim **strictly ONE eligible job** (`QUEUED` / `PENDING` / retryable `UNCOMPLETED`) and mark ownership immediately:
     - **CMS pool job**: CMS records `agentId` / `Assigned Worker = <this worker>` and `PROCESSING`.
     - **Google Sheet job**: single-write claim with `Status = PROCESSING`, `Category = IN_PROGRESS`, `Muse Action = SKIP_RUNNING`, `Assigned Worker = <this worker>`, `Claim Time`, `Lease Expiry`, `Attempts` (+1), and per-claim `#nonce`, verified by post-write handshake before any work begins.
  3. Complete production in the channel's requested style/format (`long` 16:9 or `shorts` 9:16), validate the rendered `video.mp4`, **ALWAYS upload the finished MP4 directly to the channel's Google Drive `Videos/` (or `Shorts/`) folder** as `<Title> - <TaskID>.mp4` (**mandatory Drive delivery — NEVER send completed videos to CMS**), report only metadata + `driveDelivery` receipt to CMS, and mark `Status = COMPLETED`, `Category = COMPLETED`, `Muse Action = SKIP_READY_IN_DRIVE`, `Video Link`, and `Completed At`.
  4. **Immediately return to the pool** when done to claim the next waiting job. No connected idle worker stays idle while queued jobs exist (Drive Cloud Queue stays active automatically across restarts unless `--no-drive-fallback` is set).
- **Failure & Unstuck Handling (Never Block the Pool)**:
  - **Transient errors** (network drop, Drive 429/5xx, CMS 5xx, low-memory / SIGKILL / OOM): preserve local checkpoints (`render-chunks/`, `media-checkpoint.json`, `drive-upload-session.json`), release the Sheet row back to `Status = QUEUED`, `Category = PENDING`, `Muse Action = PICK_NEXT` with cleared `Assigned Worker` and `Lease Expiry` so any free worker resumes from saved checkpoints, and clear any blocking delivery state via `delivery-parked.json` / `drive-quota-parked.json`. Finished masters already on disk (`delivery-parked.json` or orphaned `video.mp4`) continue recovering to Google Drive even across restarts or transient inference pauses.
  - **Terminal / max-retry errors**: report failure cleanly (`client.fail` or Sheet `Status = UNCOMPLETED`, `Category = UNCOMPLETED`, `Muse Action = RETRY_UNCOMPLETED`, cleared `Lease Expiry`, concise `Error`), clear the local active-job marker (`work/active-job.json`) if no further local retry applies, and **immediately return to the pool** so remaining queued videos keep running without getting stuck behind one broken job.

## Daemon & Durable Checkpoints
- `muse-agent.js start` maintains live CMS heartbeats, streams real-time step/frame logs to the CMS, and resumes in-flight work (`active-job.json`, `progress.json`, `execution-retries.json`, stage & per-shot checkpoints, and `render-chunks/`) across transient render interruptions, worker crashes, network drops, or VM reboots (`vidzeo-muse.service` / `start-daemon.sh`) without regenerating finished audio/plans/media/sections.

## Style Isolation Rules
- Read and obey [`AGENTS.md`](./AGENTS.md) — **Priority #1 repo update & restart**, **`24 fps` standard across all engines**, **strict fail-closed style routing**, and **explainer fast-render/progress rules**.
- `lib/videoStyle.js` resolves every job strictly to `documentary`, `2d_stickman` (`stickman`), `saas-presenter` (`saas`, `vidnets-saas`, `presenter`), `adaptive-explainer`, or `explainer-video` (`explainer:<style-id>`), failing closed on conflicting, unknown, or unsupported styles.
- `lib/masterManifestGuard.js` rejects mixed-engine deliveries.
- **No OpenRouter / No Vidnets**: all LLM planning and narration run strictly via compulsory Muse inference (`lib/museInference.js` / `lib/museBridgeInfer.js`) or direct agent `claim` + `deliver`.
