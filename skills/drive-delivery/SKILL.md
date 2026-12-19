# Drive Delivery — lease, auto-pick, never-timeout upload

## Shared Production Queue

The CMS can maintain a compact index in the Drive root. Turn it on in Muse Production after updating workers. The CMS publishes the Sheet ID through the existing worker config and refreshes the index during channel sync. The worker caches the ID and channel catalog so it can continue when CMS is unavailable. Confirm a worker has received the configuration before disconnecting the CMS.

Read this Sheet first for normal discovery. Only follow task, channel, folder, mode and spreadsheet IDs that agree with the configured catalog and live scope. Always read the channel row and verify its lease and destination. Use the existing channel row for claim, renewal, progress and completion. The index can lag while CMS is offline. An index entry alone never permits production. Each worker takes one job at a time. Missing or unreadable indexes fall back to channel discovery. Periodic full scans and explicit recovery still find interrupted work. Disabling the index preserves all jobs and channel history.

## 1. Lease never expires while the work is ours

- Lease = 45 minutes on the sheet row (worker + claimTime + nonce
  fingerprint). Renewal timer ticks every lease/3 (15 min).
- Renewal covers the WHOLE job: claim → production → upload →
  receipt verification → sheet COMPLETED write → failure settle.
  The timer stops only in the final settle, never at render end
  and never before the completion write.
- Delivery-recovery / orphan / parked-master delivery establishes
  (or renews) the lease BEFORE uploading and renews through the
  upload and sheet completion, with `expectOwner` on sheet writes.
- Transient renewal failure (network, `terminated`, 5xx): retry
  sooner than the next lease/3 tick — short backoff ladder
  (base interval/10, doubling, capped interval/2). Never wait a
  full tick after a failed renewal.
- Definitive loss (row stolen / closed / not found): stop THAT job
  only, abort its upload, leave the row untouched, park local
  state. Never steal a live lease; a row live-held by another
  worker is never uploaded to or completed — park with a clear log.

## 2. Upload never times out overall

- Save the resumable session beside the master. Bound each transient operation to three attempts with backoff. Query the acknowledged offset before resending bytes after a lost response. Keep the session and release stalled deliveries for recovery on a later pass. Authentication failures and terminal errors need attention.
- Session expired (404/410 on status query or mid-upload chunk):
  re-initialise a new resumable session and continue. Session
  sidecar (`drive-upload-session.json`) survives reboot/restart;
  a restart resumes from the server offset, never re-renders.
- Duplicate guard before upload: exact name + exact size already
  in the target Videos folder = adopt that receipt, do not
  re-upload. Receipt is verified after upload by Drive file
  id / name / size / parent before the sheet is completed.
- When Drive quota is full, park with
  backoff and retry when space frees; the master is preserved.
- Delivery-phase transient failure never burns a sheet attempt:
  the row returns to QUEUED with the claim attempt refunded, so a
  finished master can never strand at max-attempts because of
  upload weather. (Production-phase failures still count.)

## 3. Auto-pick from sheet or pool, CMS up or down

- QUEUED rows and expired-lease UNCOMPLETED rows auto-pick from
  the sheet even when the CMS is down (502/530); pool-claimed jobs
  likewise. CMS-offline is never a reason to sit idle when the
  sheet has pickable work.
- Partial channel scan failures (`terminated`, one broken sheet)
  never block candidates from channels that scanned; failed
  channels are logged by name, never silently skipped.
- A finished master is delivered before any new claim
  (autocontinue priority), and delivery actually attempts the
  upload each recovery cycle (respecting park backoff) — listing
  orphans without attempting is a bug.
- Orphan identity is recovered even without `drive-job.json`:
  taskId/title/fileName parse from the progress detail
  (`Uploading <Title> - <TASK>.mp4`) and the `drv_<task>_<row>`
  jobId. Identity-less orphans must never be unmatchable forever.
- Receipt reconciliation runs before orphan upload: a master
  already in Drive (exact name+size) or whose sheet row is
  COMPLETED/PUBLISHED with a Drive link adopts its receipt
  locally (`drive-delivered.json` + progress 100%) and stops
  being listed. A different-size local master is preserved on
  disk and NEVER uploaded over a published Drive copy.
- Max-attempts (3/3) rows and PLANNED rows stay human/CMS-gated:
  never auto-picked, never attempt-reset by the worker. Log them
  plainly with counts every scan.

## 4. Connector verification (read-only)

- Before re-uploading an orphan master, verify through the Google
  Drive connector whether it already exists in Drive (search by
  exact filename/taskId and verify the correct parent folder and byte size). Adopt a verified receipt,
  no re-upload, no duplicate.
- The daemon resumable path is primary for uploads. Do not
  upload/delete/share via the connector unless the daemon path is
  proven incapable and that is reported first.
- Drive delivery never shrinks/transcodes/re-encodes the master,
  at any size. Upload the original file as-is the moment the
  render finishes. Return the private Drive receipt to the CMS through its existing contract.
- Published-to-YouTube Drive copies may be deleted only under
  the built cleanup rule (low space, PUBLISHED row, Drive file
  exists, local master still exists). Local masters are never
  deleted; Drive trash is never emptied without explicit order.

## 5. Reporting

- Every scan logs: channels scanned/failed, QUEUED, planned
  (never picked), UNCOMPLETED + how many at max attempts,
  IN_PROGRESS skipped, candidate or plain no-candidate reason.
- Orphan recovery logs per master: adopted receipt / upload
  attempted + outcome / parked with reason + next retry.
- A sheet row counting COMPLETED is not a delivery receipt;
  verify file id/size/name. A finished frame count is not a
  finished video; verify the master file exists.

## CMS progress logging (documentary standard, all skills)

Real-time progress to the CMS through the existing
progress/heartbeat/outbox path (`lib/jobRunner.js` forwards every
`onProgress` event; offline events queue and replay in order). Use the
shared reporter `lib/progress.js` (`createProgressReporter`) — do not
invent per-engine copies.

- **True stage names, engine-prefixed** (`[documentary]`,
  `[adaptive-explainer]`, `[vidnets-saas]`, `[2d-stickman]`): script,
  narration/TTS, sourcing, design/choreography, render, verify, upload,
  receipt. Upload state is distinct from render (99% + live upload
  percent until the Drive receipt verifies; 100 only on verified
  master + receipt).
- **Percent tied to real work, monotonic**: counts done/total for
  sections, sentence takes, beats/shots, design batches, frames
  (`createFrameProgressReporter`), screens attempted/landed (media
  attempted/landed/on-topic kept separate), upload percent.
- **Parallel stages report workers**: sections/batches/takes done+total
  and workers in flight (cap 4), retries labelled.
- **No silent stages, no lying labels**: voice, speed, measured
  duration, shortfall, screenshot/logo landed counts and illustration
  fallback stated plainly; manifest labels match what actually ran.
- **Throttled, not spammed**: stage change, percent/count change, or
  ~2.5s heartbeat; keepalives and failures carry `advancing:false` so
  they never masquerade as progress. Errors name the stage.

## Drive media routing (Longs / Shorts)

Per channel, masters route by CMS mode only (`resolveVideoMode`:
orientation/mode/format/aspect or width+height, conflict fails closed,
never a duration guess): long/landscape saves to `<channel>/Longs`,
shorts/portrait to `<channel>/Shorts`. The mode folder is created if
missing; duplicate mode folders are a plain error, never a silent
pick. Legacy `<channel>/Videos` is read-only fallback for existing
masters, receipts and dedupe — new saves never go there and nothing
is moved or deleted. Sheet names are unchanged. Progress/CMS logs
name the destination (`<channel>/Longs` or `<channel>/Shorts`).
All engines share `resolveChannelTarget` in `lib/driveClient.js`.

## Sheets transport + duplication guards (Dec 19, 2026)

Sheet cell operations prefer the Muse Google Sheets connector
(`lib/sheetsConnector.js`, cell-level values + conditional
findReplace reservation), then CMS-credential Sheets API, then CSV
whole-sheet only as a loud last resort (`VIDZEO_SHEETS_TRANSPORT`
forces one). Every worker VM needs the Sheets connector connected
with Always-allow sheet-write permission. Fast pick: one range read
(A1:S) per sheet, in-memory classify, worker-hash rotation, claim
only the chosen row. Clean data: status enum only, taskId unique +
required (duplicate/blank/bad-status/bad-lease rows quarantined and
logged, never title-only identity), ISO UTC timestamps, integer
attempts, progress ≤140 chars with nonce suffix preserved,
videoLink only on verified receipt, cell writes preserve the
workbook. Lease watchdog stops a job at expiry-minus-margin if
renewal never lands; renewal is required immediately before upload
and COMPLETED. CMS Drive jobs fail closed when a sheet row exists
but its lease cannot be established/verified. Long-term: atomic
claim in CMS/DB with fencing token, sheet as projection.
