# Drive cleanup for published videos + space-aware delivery

Dec 9, 2026 — Armughan order: videos already uploaded and published
to YouTube can be deleted from Drive to free up space, and the system
picks titles, generates videos, saves them locally when the Drive has
no space, and uploads them when space is available.

## The two halves

### 1. Published videos are deleted from Drive to free space

A video that is already on YouTube does not need its Drive copy:
YouTube has the published video and the VM keeps the local master.
The Drive copy is the redundant one.

The rule (`lib/driveCleanup.js`, `lib/driveQueue.js`
`runPublishedCleanupPass`):

1. The sheet row is **PUBLISHED** — a YouTube URL is on the row, or
   its category/status is PUBLISHED. This is the existing
   `classifySheetRow` decision; the cleanup trusts it and never
   re-implements it.
2. The video file is actually in the channel's Drive Videos folder.
3. The **local master still exists** on the VM (`video.mp4` in a work
   dir whose `drive-job.json` / `job.json` carries the same task id).
   A published video is **never** deleted from Drive when the local
   master is missing — the Drive copy would be the only copy left
   besides YouTube, and a takedown would lose it.
4. Cleanup runs **only when Drive free space is below the threshold**
   (default 1 GiB). It deletes oldest-published first until free
   space reaches the target (default 2 GiB), the per-pass file cap
   (default 10), or the candidates run out.
5. Deleting a Drive file only moves it to trash — trash still counts
   against quota. The pass **empties the trash once** after deleting,
   which is what actually frees the space. That is the only trash
   operation in the repo: no other file is touched, and the local
   master is never deleted.

The pass never writes a sheet (the channel scan runs with
`repairSheet: false` — a cleanup must not touch claims), and a
per-channel scan failure skips that channel only. A cleanup failure
never blocks the Drive pass that called it.

### 2. Space-aware production and delivery (already in the repo, now with space recovery)

The production side already worked this way before this change:

- A video is picked from the sheet, produced, and the master is
  saved **locally first** (`work/<jobId>/video.mp4`).
- The Drive delivery checks quota **before** the upload starts; a
  full Drive **parks** the delivery for 30 minutes
  (`MUSE_DRIVE_QUOTA_PARK_MS`, `drive-quota-parked.json`) instead of
  failing the job, and the daemon moves on to the next job.
  Finished masters are delivered first, then stuck in-progress jobs,
  then fresh claims (autocontinue, Dec 8, 2026).
- The 5-minute Drive pass (`MUSE_DRIVE_PASS_INTERVAL_MS`, default
  5 min) retries parked deliveries when their park expires.

What this change adds is the missing half: the same Drive pass now
runs the published-video cleanup **before** producing/uploading, so
a finished master saved locally while the Drive was full goes up
the moment space is available, with no human step. The loop is:

```
every 5-min Drive pass:
  1. read Drive quota
  2. if free < 1 GiB: delete published Drive videos (local master kept)
     + empty trash  -> space freed
  3. claim/produce one job, or retry a parked delivery
  4. upload the master as-is (never shrunk/transcoded) when space allows
```

If the Drive is low and there is no published video with a local
master to delete, the pass logs that plainly and the parked
deliveries stay parked until space is freed — nothing is deleted
outside the rule to make room.

## Configuration

| Env var | Default | Meaning |
|---|---|---|
| `MUSE_DRIVE_CLEANUP_FREE_THRESHOLD_BYTES` | 1 GiB | Run cleanup only when free space is below this |
| `MUSE_DRIVE_CLEANUP_TARGET_FREE_BYTES` | 2 GiB | Delete until free space reaches this (or candidates/cap run out) |
| `MUSE_DRIVE_CLEANUP_MAX_FILES` | 10 | Max files deleted in one pass (clamped 1–50) |
| `MUSE_DRIVE_CLEANUP_DRY_RUN` | `0` | `1` = plan and log what would be deleted, delete nothing |

## What to look for in the logs

- `[DriveCleanup] Deleted published Drive video "..." (NB001, ... bytes, YouTube: ...) — local master kept in drv_nb001_2`
- `[DriveCleanup] Emptied Drive trash after deleting N published video(s) — X bytes freed`
- `[DriveCleanup] Pass done: deleted N published video(s), freed X bytes, free A -> B bytes`
- `[DriveCleanup] Drive is low (X bytes free) but no published video with a local master exists to delete — nothing freed; parked deliveries stay parked until space is freed`
- `[DriveCleanup] Could not delete published Drive video "..." (...) — leaving it in Drive` (one bad file never stops the pass)

## Safety notes

- The Drive file is deleted by id after matching task id + name;
  the sheet row is never modified by the cleanup.
- The local master (`work/<jobId>/video.mp4`) is never deleted by
  this or any other Drive code — it is the copy that authorises the
  Drive deletion in the first place.
- A video that is COMPLETED in Drive but not yet published to
  YouTube is never a candidate: only PUBLISHED rows are.
- `MUSE_DRIVE_CLEANUP_DRY_RUN=1` runs the whole pass without
  deleting anything, for checking what a pass would do.

## Tests

`tests/drive-cleanup.test.js` (8 tests): planning rules, local-master
scan, delete-until-target / dry-run / max-files / failed-delete,
and the full pass against a fake Drive (deletes + empties trash when
space is low; skips when space is fine; skips when the local master
is missing).
