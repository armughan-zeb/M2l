---
name: drive-queue-production
description: Autonomous Google Drive folder & spreadsheet queue production skill for Muse (`M2l`). Verifies channel folders, deduplicates fresh vs completed titles across Sheet + Videos folder, renders full queue runs via `one_minute_documentary` or `2d-stickman` (even when laptop/CMS is offline), saves `<Title> - <TaskID>.mp4` into `<Channel>/Videos/`, updates `Titles & Production Queue`, and reports live bridge progress when connected.
---

# Drive Queue Production (`drive-queue-production`)

Run end-to-end queue production from Google Drive spreadsheets on the Muse VM (`M2l`), either **live with the CMS bridge** (streaming step/frame progress) or **autonomously while the user's laptop / CMS is off** so finished videos wait cleanly in Google Drive for one-click **Saved in Drive -> Start Uploading Selected** (Pikgen thumbnail + UploadIT) later.

---

## 1. Google Drive Access & Folder Hierarchy

The worker connects to Google Drive via OAuth Connector credentials on the Muse VM — either the **main Google account** that owns the root folder or a **shared collaborator Google account** granted Editor access to the root `Channels` folder.

Expected hierarchy inside the root `Channels` folder:

```
Channels/                              (root folder shared with / owned by Muse Drive account)
└── <Channel Name>/                    (exact per-channel isolated folder)
    ├── Titles & Production Queue      (Google Spreadsheet or CSV-backed Google Sheet)
    └── Videos/                        (folder where finished MP4s are saved)
        └── <Title> - <TaskID>.mp4     (title-first naming; the legacy `<TaskID>_video.mp4` form is still recognised on read)
```

Exact Spreadsheet columns (Row 1 header, 15 columns synced both ways with YT CMS):
`Task ID | Title | Status | Assigned Worker | Claim Time | Lease Expiry | Attempts | Video Link | Error | Completed At | Scheduled Date | Description | Category | Muse Action | YouTube URL`

**Queue lifecycle (Nov 30, 2026 — QUEUE + RESILIENCE):** the sheet is the source of truth for titles and queue state. Every video is marked `QUEUED → PROCESSING → COMPLETED` in its row, and the title is read from the sheet — never invented. If a job payload arrives without a title, the sheet row is what recovers it before the Drive file is named. A transient failure (network down, Drive 5xx/429) puts the row back to `QUEUED` for retry instead of failing the job; only a real failure marks it `UNCOMPLETED`. A finished master is never re-rendered: a reboot mid-upload resumes the upload from the finished master at the server's byte offset.

---

## 2. Strict Channel Verification (Before Claiming Any Work)

Whenever starting a batch (from CMS dispatch `job.drive` OR direct operator instruction such as *"produce 4 or 15 fresh titles for Channel X from Drive"*):

1. **Resolve exact channel folder**:
   - If `job.drive.channelFolderId` is provided by CMS, verify `GET /drive/v3/files/{channelFolderId}` exists, is not trashed, is a folder, and matches the target channel name.
   - Otherwise, locate the `<Channel Name>` subfolder inside the configured `Channels` root folder (`name = '<Channel Name>'` and `'rootId' in parents and trashed = false`).
   - Fail closed if ambiguous (multiple folders with same name) or missing.
2. **Resolve BOTH required children inside that exact `channelFolderId`**:
   - Spreadsheet named `Titles & Production Queue` (`mimeType = 'application/vnd.google-apps.spreadsheet'`, `parent = channelFolderId`).
   - Subfolder named `Videos` (`mimeType = 'application/vnd.google-apps.folder'`, `parent = channelFolderId`).
3. **Never cross channel boundaries**:
   - Only read rows from that channel's `Titles & Production Queue` and only scan/upload `.mp4` files inside that channel's own `Videos` folder.

---

## 3. Canonical Categorization & Zero-Duplication Inspection

Even if requested to produce `N` videos (e.g. `4` or `15` videos) from Drive, **always inspect BOTH the Spreadsheet (`Category`, `Status`, `Muse Action`, `Video Link`, `YouTube URL`) AND the `Videos/` folder before claiming each title**.

1. **Read all files in `<Channel>/Videos/`** (`trashed = false`, `size > 0`, `.mp4`).
   Build a set of existing `Task ID`s from filenames matching `<Title> - <TaskID>.mp4`, `<TaskID>_video.mp4`, `<TaskID>.mp4`, `<TaskID>_*.mp4`, `<TaskID> - *.mp4`, or `appProperties.vidzeoTaskId`.
2. **Read all rows from `Titles & Production Queue`**:
   Read via Google Sheets API v4 if enabled, or automatically fall back to Drive CSV export (`files.export` `text/csv`) + CSV upload update (`multipart` PATCH) when Sheets API v4 is disabled on the Google Cloud project.
3. **Evaluate each row strictly by ecosystem Category**:
   - **`PUBLISHED` (`Muse Action = SKIP_PUBLISHED`) — SKIP PERMANENTLY**:
     `Category` is `PUBLISHED`, or `Status` is `PUBLISHED`/`published`/`done`, or `YouTube URL` contains `youtube.com/watch?v=` / `youtu.be/`. Never re-produce or overwrite.
   - **`ARCHIVED` (`Muse Action = SKIP_ARCHIVED`) — SKIP PERMANENTLY**:
     `Category` is `ARCHIVED` or `Status` is `archived`. Never pick or upload.
   - **`COMPLETED` (`Muse Action = SKIP_READY_IN_DRIVE`) — VERIFY & SKIP**:
     `<Channel>/Videos/` contains a valid non-empty `<Title> - <TaskID>.mp4` (or legacy `<TaskID>_video.mp4`) OR (`Category`/`Status` is `COMPLETED`/`ready_to_upload` AND `Video Link` points to a real file in `<Channel>/Videos/`).
     - **Repair rule**: If the video file exists in `Videos/` while `Category`/`Status` still says `PENDING`/`IN_PROGRESS`/`UNCOMPLETED`, **do NOT re-render**. Immediately update the row to `Category = COMPLETED`, `Status = COMPLETED`, `Muse Action = SKIP_READY_IN_DRIVE`, set `Video Link` & `Completed At`, clear `Lease Expiry`/`Error`, and move on.
     - **Missing MP4 rule**: If a row claims `COMPLETED` or `ready_to_upload`, **but its video file / `Video Link` file is missing from `<Channel>/Videos/`**, classify it as `UNCOMPLETED` (`Muse Action = RETRY_UNCOMPLETED`) instead of skipping it blindly!
   - **`IN_PROGRESS` (`Muse Action = SKIP_RUNNING`) — SKIP WHILE LEASE VALID**:
     `Category` or `Status` is `IN_PROGRESS`/`ASSIGNED`/`PROCESSING`/`UPLOADING TO DRIVE` AND `Lease Expiry` is in the future. If `Lease Expiry` is expired AND `Videos/` still has no video file for the `Task ID`, treat it as `UNCOMPLETED` (`RETRY_UNCOMPLETED`) so stuck runs recover cleanly.
   - **`PENDING` (`Muse Action = PICK_NEXT`) & `UNCOMPLETED` (`Muse Action = RETRY_UNCOMPLETED`) — PICK IN ORDER**:
     Pick `PENDING` rows (`planned`, `scheduled`, `idea`, empty status — ordered by `Scheduled Date` then row order) first; rows already marked `QUEUED` by the CMS are picked first of all. Then pick `UNCOMPLETED` rows if retry/recovery is needed or queue capacity remains (a row that failed 3 times is left for operator attention), verifying no video file or `YouTube URL` exists first.

---

## 4. Atomic Claim, Lease & Queue Loop

For each eligible title (up to requested count `N`, or all remaining `PENDING` / `UNCOMPLETED` rows in the channel sheet):

1. **Preserve deterministic `Task ID`**: Keep the existing sheet `Task ID` (e.g. `AD001`, `TC012`). Never overwrite or duplicate an existing `Task ID`.
2. **Write Claim BEFORE Production Starts**:
   Update that exact spreadsheet row only (a single-row update, never a whole-sheet rewrite — a whole-sheet write could clobber another worker's claim on a different row):
   - `Status` = `PROCESSING`
   - `Category` = `IN_PROGRESS`
   - `Muse Action` = `SKIP_RUNNING`
   - `Assigned Worker` = current worker name (e.g. `MuseRig-01` or hostname)
   - `Claim Time` = ISO timestamp (`YYYY-MM-DDTHH:mm:ssZ`)
   - `Lease Expiry` = `now + 45 minutes`
   - `Attempts` = previous attempts + 1
   - Clear stale `Error`; keep existing `Scheduled Date`, `Description`, and `YouTube URL` untouched.
   Re-read the row briefly after writing when multiple workers share the sheet; the claim is confirmed only when the row shows this worker **and** the same `Claim Time` + `Lease Expiry` this worker wrote **and** the same per-claim token (`#xxxxxx` in the progress text) — two workers sharing an agent name cannot both confirm the same row, because the token separates claims made within the same second. If another worker wrote first, release and move to the next eligible row.
3. **Report Progress**:
   - **When CMS bridge is connected** (job claimed via `muse-agent.js` or bridge session): stream normal bridge progress events (`queued -> running script -> voiceover -> media -> render -> uploading to Drive -> awaiting_upload`) so CMS displays live status, percentage, running/queued/completed counts, and **Saved in Drive (Ready to Upload)** seamlessly.
   - **When laptop / CMS is offline**: persist local durable checkpoints (`work/<jobId>/`) and continue uninterrupted through the queue (`N` videos sequentially). Never block waiting for the laptop CMS to return online.

---

## 5. Production Engines & Thumbnail Policy

Run the channel's configured style via existing M2l adapters (`lib/videoStyle.js` + `lib/masterManifestGuard.js`):

- **`documentary` (`one_minute_documentary/SKILL.md`)**:
  - Target duration from Sheet `Duration (min)` or channel default (scaled beats, narration word budget ~150 WPM, Edge TTS / `/opt/hatch/bin/tts` channel voice, verified `yt-dlp` clips + still images, Remotion `1920x1080@30fps` H.264/AAC render).
- **`2d_stickman` (`2d-stickman/SKILL.md`)**:
  - Narration JSON, Edge TTS + SFX mix (`tools/mix_audio.py`), procedural HTML5 Canvas 2D shots (`src/shots.js`), Chrome CDP `1920x1080` MP4 render.
- **No Thumbnail Generation on Muse (`VIDZEO_SKIP_THUMBNAILS=1`)**:
  - Do NOT spend Flow/Pikgen time on the Muse worker; CMS generates the channel's reference-guided thumbnail locally via **Pikgen** when the operator clicks **Start Uploading Selected** from **Saved in Drive**.
- **No OpenRouter**:
  - All planning, scripting, shot selection, and review use local Muse inference (`lib/museInference.js` / `lib/museBridgeInfer.js`), never OpenRouter or external paid APIs.
- **Pre-Upload Media Verification**:
  - Confirm `video.mp4` exists, `ffprobe` confirms `1920x1080`, `30fps`, valid audio stream, duration within requested runtime bounds, and full decode passes cleanly.

---

## 6. Save to Channel `Videos` Folder & Mark `COMPLETED`

1. Upload the validated `video.mp4` into `<Channel>/Videos/` with filename **`<Title> - <TaskID>.mp4`** (for example `What Happens Seconds After Death - AD007.mp4`; the title is sanitized — characters illegal in Drive filenames are replaced) and `mimeType = video/mp4`, setting `appProperties`:
   - `vidzeoType = channel_video`
   - `vidzeoTaskId = <TaskID>`
   - `vidzeoChannelFolderId = <channelFolderId>`
2. Verify the uploaded file metadata in Drive (`size > 0`, exact parent `<Videos folder ID>`, capture `webViewLink`, e.g. `https://drive.google.com/file/d/<fileId>/view`).
3. Update the row in **`Titles & Production Queue`**:
   - `Status` = `COMPLETED`
   - `Category` = `COMPLETED`
   - `Muse Action` = `SKIP_READY_IN_DRIVE`
   - `Video Link` = `https://drive.google.com/file/d/<fileId>/view`
   - `Completed At` = ISO timestamp
   - `Lease Expiry` = empty
   - `Error` = empty
4. **If production fails**:
   - Never write `COMPLETED` or upload an invalid MP4.
   - **Transient failure** (network down, Drive 5xx/429, CMS 5xx): set `Status = QUEUED`, `Category = PENDING`, `Muse Action = PICK_NEXT`, record `Error` details, clear `Claim Time`/`Lease Expiry` — the next pass retries it from the finished master (never re-rendered).
   - **Real failure**: set `Status = UNCOMPLETED`, `Category = UNCOMPLETED`, `Muse Action = RETRY_UNCOMPLETED`, record `Error` details, clear `Lease Expiry`, and proceed safely without disturbing other rows.
5. **Continue Queue Loop**:
   - Move immediately to the next `PENDING` (then `UNCOMPLETED` if retrying) row until `N` videos are saved to `<Channel>/Videos/` or no eligible rows remain, then output a crisp batch report (`Channel`, `Completed Task IDs + Drive Links`, `Skipped Published/Completed/Archived`, `Uncompleted/Failed`).
   - **Resilience**: the daemon processes the whole queue in order in one pass (`count` up to 50). A VM reboot mid-render or mid-upload resumes from the real checkpoint — a finished master is never re-rendered, and an interrupted upload resumes at the server's byte offset via the persisted resumable-upload session (`drive-upload-session.json` in the job folder). Drive/CMS/sheet calls retry transient errors with backoff. When free memory is low, the memory janitor (`node muse-agent.js janitor`) clears only stale `/tmp` scratch, old logs, and caches — never the active job's files — and never halts video processing. The heartbeat carries per-channel queue counts (videos in queue + the one processing) to the CMS, so the laptop view shows each channel's queue.

---

## 7. Nighttime CMS Upload Handoff

When the operator returns to CMS (`Production -> Muse production -> Saved in Drive (Ready to Upload)`):
- Clicking **Sync Drive** scans each channel's `<Channel>/Videos/` + `Titles & Production Queue`, automatically adopts any offline-completed `<Title> - <TaskID>.mp4` rows (the legacy `<TaskID>_video.mp4` form is still recognised — the `Task ID` is in the name either way, and in `appProperties.vidzeoTaskId`) as `Saved in Drive · Ready to upload`, and skips anything already `published` / `done` or containing a YouTube URL.
- Selecting videos and clicking **Start Uploading Selected** downloads each master MP4 from Drive, generates its thumbnail with **Pikgen**, and uploads to the verified YouTube channel via **UploadIT**.

---

## 8. Exact Commands on the Muse VM (`lib/driveClient.js` & `lib/driveQueue.js`)

When `saveToDrive: true` or `deliveryDestination: "google_drive"` is set on a CMS job, `muse-agent.js start` and `muse-agent.js deliver --save-to-drive` **never** upload the raw `.mp4` back to CMS: they stream the ORIGINAL master as-is directly to the channel's Drive `Videos/` folder (never shrunk, transcoded, or re-encoded — at any size), update `Titles & Production Queue` to `COMPLETED`, and send only the verified `driveDelivery` receipt to CMS.

```bash
# Connect Drive credentials once on the Muse VM (either copy from paired CMS OR pass a shared collaborator account)
node muse-agent.js drive-connect --from-cms
# or manually with shared account:
node muse-agent.js drive-connect --client-id <ID> --client-secret <SEC> --refresh-token <TOK> --root-folder <CHANNELS_URL_OR_ID>

# Inspect all accessible Drive channels + PENDING/UNCOMPLETED/COMPLETED/PUBLISHED counts (and repair mismatches)
node muse-agent.js drive-status --repair

# Dry-run which fresh titles would be picked for a channel (0 duplicates)
node muse-agent.js drive-queue --channel "After Death" --count 15 --dry-pick

# Run autonomous queue production across one channel or all channels while laptop / CMS is offline:
# Prioritizes CMS-submitted `QUEUED` rows first, uses race-safe Sheet claim verification across multiple workers, and writes live progress to the `Worker Progress` column:
node muse-agent.js drive-queue --channel "After Death" --count 15 --engine vidzeo --duration 8
# or auto-scan all channels in your Google Drive root folder:
node muse-agent.js drive-queue --count 15 --engine vidzeo --duration 8

# Run paired daemon with automatic Cloud Drive continuation when laptop CMS shuts down (and outbox delivery replay on reconnect):
node muse-agent.js start
```
