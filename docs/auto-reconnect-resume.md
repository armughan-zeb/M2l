# Auto-reconnect, resume, and next-task selection

How this repo keeps producing through a CMS outage, a VM reboot, and a
daemon restart — and what each piece proves. Written Dec 7, 2026 after
the VE031 incident on another agent's VM (CMS down 08:55–13:17 UTC,
daemon stopped 10:02 UTC, VM rebooted 11:33 UTC, unit wiped, 3h15m
down) and the VE016 incident on this VM (watchdog restarted the daemon
mid-upload at 95%, marker gone, new job claimed instead of resuming).

## The four guarantees

### 1. The daemon reconnects to the CMS by itself when the CMS comes back

- Heartbeat every 20s, forever. A failed heartbeat keeps saved state,
  marks the CMS offline, and schedules an out-of-band probe a few
  seconds later — it never kills the job and never exits.
- The CMS circuit breaker (`lib/circuitBreaker.js`, via `lib/cms.js`)
  opens after 3 consecutive transport/5xx failures, rests the host
  5s (doubling, capped at 15s for the CMS), then allows one trial call.
  A 4xx is an answer from a live CMS and never counts as a failure.
  `probeHealth()` clears the breaker the moment the CMS answers with
  any sub-500 status, so polling resumes right away.
- A 10s watchdog (`muse-agent.js`) probes `/api/health` while the CMS
  is offline; on recovery it wakes the heartbeat and poll loop at once
  and replays the queued progress outbox in order.
- Progress posted while the CMS is down is never dropped: it goes to
  `progress-outbox.json` beside the job and replays on reconnect, in
  order, even across a daemon restart.

### 2. A VM reboot brings the daemon back by itself

- `scripts/install-recovery.sh` (one command, idempotent, never
  restarts the daemon or touches job state) installs:
  - `systemd/muse-daemon.service` in `/etc` (with `Restart=always`),
  - a persistent secure copy of the unit the liveness check restores
    from after a VM replacement wipes `/etc`,
  - a 2-minute liveness cron and a 5-minute health-monitor cron in
    `/etc/cron.d/muse-daemon`.
  - Verified by `bash scripts/install-recovery.sh --dry-run`.
- The daemon-liveness check (`scripts/daemon-liveness.sh`, every
  2 min) restores a wiped unit and starts the daemon ONLY when it is
  actually dead; it never touches a live daemon, never starts on a
  deliberate stop, and defers while a render child runs.
- On every daemon start, `scripts/ensure-unit.sh` cmp-checks the
  installed unit against the repo copy and reinstalls it if missing
  or stale.
- Proven live on this VM Dec 7: VM replacements at 04:50, 09:06,
  10:36, 14:56 and 16:52 PKT each auto-recovered in minutes with no
  work lost. The other agent's VM stayed down 3h15m the same day
  because it was still on 77663a6 and had never run the installer.

### 3. The current job resumes — and is never killed by the watchdog

- Resume reuses media, script, voiceover, shot-plan and render
  checkpoints. Drive claims re-stamp in place. A restart never
  re-renders a finished master and never fails a job on a transient
  error.
- The Drive upload is resumable: the session URI + byte offset live
  in `drive-upload-session.json` beside the job, so a reboot
  mid-upload resumes from the server's offset. Before re-uploading,
  the delivery verifies whether the master is already in Drive and
  records the receipt instead of uploading twice.
- **Proven by test, not just by design** (`tests/drive-upload-resume.test.js`,
  Dec 7): against a fake Google resumable-upload server, a kill
  mid-upload leaves the session file with the confirmed offset, and
  the next call asks the server for its offset and sends only the
  remaining bytes — chunk 1 is never uploaded twice, no fresh session
  is created, and the session file clears on completion.
- Watchdog idle is a multi-signal decision (`lib/watchdogIdle.js`).
  The Dec 7 VE016 kill happened because the old test used two flags
  only (`current` + active-job marker) while the poll loop had been
  blocked inside the job for 30 minutes. Now a restart requires ALL
  of: no current job, no marker, no Drive pass running, claims NOT
  paused, and no job progress written in the last 10 minutes. A
  restart while claims are paused is refused outright — a restart
  cannot create inference workers, so it only churns.
- If a finished master still ends up orphaned (stage Drive in
  `progress.json`, real `video.mp4`, no receipt, no lease loss),
  the poll loop gives the Drive queue first shot at it before
  claiming a new CMS job (`findOrphanedDriveDeliveries`). The queue
  still decides pickability (lease expiry, attempts, ownership), so
  this can never double-claim or resurrect another worker's job.

### 4. Next tasks come from the sheets, even with the CMS down

- The Drive fallback (`lib/driveQueue.js`) scans every channel sheet
  on its own 5-minute timer, only while idle, independent of CMS poll
  failures. Every pass logs a per-channel census — never silent.
- **The first scan starts at daemon startup**, in the background, so
  a restarted daemon knows what the sheets hold at once instead of
  waiting up to 5 minutes for the first timer tick or CMS poll
  failure. A failed startup scan only logs; it never blocks startup
  or the CMS poll loop.
- Strict sheet claims (`fix/strict-sheet-claims`): one write
  (status + worker + claim time + lease expiry + nonce), fresh
  re-read before, handshake after, renewal verifies ownership, lease
  loss halts the job and parks `lease-lost.json`, never retried.
- Blank-lease stuck rows and 0-attempt UNCOMPLETED rows are
  pickable; `planned` rows never are; MAX 3 attempts.
- The sheet is the source of truth (QUEUED → PROCESSING →
  COMPLETED). The CMS queue still reaches the CMS through the
  heartbeat body while per-job `/sync` is rejected with 409
  (CMS-side gap: the CMS must expose the current attempt).

## What this repo does NOT fix

- The CMS dashboard's `connected: true` reads saved state, not a
  live heartbeat — it can show connected while the daemon is down.
  That display lives in the CMS on the operator's PC, not in this
  repo. Trust the daemon process + a live API response instead.
- The CMS per-job `/sync` 409 gap (CMS must expose the current
  attempt) — heartbeat body carries the queue meanwhile.
- `StartLimitIntervalSec` was in the wrong unit section (`[Service]`
  instead of `[Unit]`) and was ignored by systemd; fixed here.
