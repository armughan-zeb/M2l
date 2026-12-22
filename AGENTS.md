# M2L Worker Rules (Mandatory — Zero Blunders)

Every Muse worker (`muse-agent.js`) and operator working in this repository MUST follow these non-negotiable rules:

## 1. Priority #1: Always Run Latest `origin/main`
- Check, pull, and restart on the latest `origin/main` commit **before** resuming pending jobs or claiming new work.
- Heartbeat `updateRequest` dispatches with `immediate: true` preempt immediately **even while a job is running**.
- On a repo-update restart, **never** fail the job, mark the Sheet row `UNCOMPLETED`, increment `attempts`, or clear `active-job.json` / Drive claim markers. Retain all saved checkpoints (`script.txt`, `voiceover.*`, `media-checkpoint.json`, `render-chunks/`) so the restarted daemon resumes right where it stopped.
- Keep worker working trees clean (no untracked patches to tracked files). If a dirty working tree blocks auto-update, report it loudly (`Dirty working tree ...`) and refuse to claim mismatched style work until the operator runs:
  ```bash
  git status && git stash push -m "pre-update" && git pull --ff-only origin main
  ```

## 2. Standard Frame Rate: `24 fps` for All Videos
- All engines render at **`24 fps`** (`STANDARD_FPS = 24` in `lib/videoStyle.js`):
  - `documentary` (`adapters/documentary.js`, `lib/hybridRender.js`, `lib/documentaryEditor.js`)
  - `explainer-video` (`adapters/explainerVideo.js`, `explainer-video/core/build-film.mjs`, `explainer-video/core/render/render-video.mjs`)
  - `saas-presenter` & `adaptive-explainer` (`lib/animatedPresenter.js`, `adapters/adaptiveExplainer.js`)
  - `2d_stickman` (`2d-stickman/src/core/lib.js`, `2d-stickman/tools/capture.mjs`)
- Legacy `30 fps` manifest sidecars remain accepted **only** for resuming already-rendered checkpoints; all new renders MUST output `24 fps`.

## 3. Strict Style Isolation (Never Silently Fall Back to Documentary)
- Every job MUST resolve through `lib/videoStyle.js` and preserve its exact requested engine and sub-style (`explainer:<style-id>`, `explainer-video`, `adaptive-explainer`, `saas-presenter`, `2d_stickman`, `documentary`).
- `buildOfflineDriveJob()` in `lib/driveQueue.js` MUST **fail closed** on unknown explicit engines and MUST propagate `explainerStyleId` and `explainerOptions` unchanged.
- Never claim an `explainer-video` or `adaptive-explainer` row if the local worker lacks the required runtime files/dependencies — leave it in the pool for a capable, updated worker.
- Every finished master MUST carry its matching provenance sidecar (`video.<engine>-manifest.json`), checked by `lib/masterManifestGuard.js` before upload. Reject mismatched/mixed-engine deliveries.

## 4. Explainer Video: Mandatory Real Voiceover, Script, Captions & Speed Rules
- **ZERO SILENT DEMO SLOP**: Never render a bare catalog demo (`doorlessai/explainer-video`, `npx explainer-video`, `30,000 stars`) without real narration and voiceover.
- Every `explainer-video` job MUST pass the generated `script.txt` (`>= 15` words), channel neural voice (`--voice`), `--require-voice`, personalized `--payload-file`, and `--burn-captions` to `build-film.mjs`.
- `tts_align.py --require-voice` MUST fail loudly if `edge-tts` fails (never silently emit `anullsrc` blank audio).
- Match output duration directly to real measured voiceover duration (`voiceDuration + 0.6s`).
- `lib/masterManifestGuard.js` rejects any `explainer-video` delivery missing `has_voice: true`, 64-hex `voice_sha256`, `narration_seconds > 0`, `narration_words >= 15`, or marked `demo_slop: true`.
- Render native demo duration once at **`24 fps`** (e.g., `20s × 24fps = 480 frames` for `macbook-3d-showcase`), then smoothly time-stretch to the target narration duration via FFmpeg `setpts` + `fps=24` so CPU WebGL workers stay fast with **zero frozen frames**.
- Always discover Chromium across `CHROME_PATH`, `REMOTION_BROWSER_EXECUTABLE`, `MUSE_REMOTION_CHROME`, `/opt/chrome-headless-shell-linux64/chrome-headless-shell`, `/home/hatch/chrome-headless-shell-linux64/chrome-headless-shell`, `<m2lRoot>/node_modules/.remotion/...`, `PATH`, and Playwright cache; auto-install `playwright-core` Chromium once if none exists.
- Always stream live stage & frame progress (`EXPL_STAGE`, `EXPL_PROGRESS`) so inactivity watchdogs never false-kill active renders.
- Use `60s` `goto` / `window.READY` timeouts for CPU WebGL scenes.

## 5. Strict Queue-Sheet-Only Execution & Zero Duplicate Re-Processing
- **Only process explicitly `QUEUED` jobs from the Shared Queue Sheet**: workers default to `queuedOnly = true`, `retryUncompleted = false`, and `strictSharedQueue = true` when a Shared Queue Sheet is configured.
- **NEVER** pick `PLANNED`, `SCHEDULED`, blank-status, or `UNCOMPLETED` rows on your own, and **NEVER** fall back to scanning channel Sheets/root Drive when the Shared Queue Sheet is empty or temporarily unreadable.
- Lock `runOfflineDriveQueue()` to `onlyPreferred: true` with the exact `Task ID` selected from the Shared Queue Sheet so a worker can never drift onto a neighbor row.
- **Terminal means terminal**: `COMPLETED`, `READY_TO_UPLOAD`, `COMPLETE`, `PUBLISHED`, `DONE`, `ARCHIVED`, or ANY row carrying `videoLink`, `completedAt`, or `youtubeUrl` MUST NEVER be auto-demoted to `UNCOMPLETED` or re-claimed by an idle worker — even if the MP4 is missing from a Drive listing.
- **Fail closed on incomplete Drive listings**: a failed `Videos/`/`Longs/`/`Shorts/` listing MUST NEVER mark rows missing or clear `videoLink`.
- **Duplicate-title & taskId fence**: `orderedSheetCandidates()` and `claimNextSheetRow()` block any candidate whose `taskId` or normalized title already appears on a `PUBLISHED`, `COMPLETED`, `ARCHIVED`, or `IN_PROGRESS` row.
- Never pre-divide queues across workers. Claim strictly one eligible job at a time with atomic lease + post-write handshake verification.
- Upload completed masters directly to the channel's Google Drive folder (`Longs/` or `Shorts/`), never to CMS.
- Never invent assets, copy competitor wording, expose credentials, or use OpenRouter / Vidnets bridges inside Muse workers.
