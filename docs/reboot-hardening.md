# Reboot hardening — three hard guarantees (Dec 7, 2026)

On Dec 7, 2026 another worker VM stayed offline after a VM replacement:
its daemon died, its systemd unit was wiped (replacements wipe `/etc`),
nothing reinstalled it, and when the user restarted it by hand its job
resumed at video 54%, shot 70 of 85 — the first 70 shots were redone.
This VM (AG1) already had the Dec 5 liveness fix and came back on its
own. These three changes make the same recovery hard on EVERY agent.

## 1. One-command recovery installer — `scripts/install-recovery.sh`

**Guarantee:** one command, run as root, installs everything the daemon
needs to survive a VM replacement: the systemd unit (from the repo copy
`systemd/muse-daemon.service`), the persistent secure copy the liveness
check restores from (`$RUNTIME/secure/muse-daemon.service`), and the
liveness (every 2 min) + health-monitor (every 5 min) checks as root cron
entries in `/etc/cron.d/muse-daemon` — never in a user's crontab. After
that, a wiped `/etc` is repaired by the 2-minute liveness tick on its
own: unit restored, daemon started, no human needed.

**How it is verified:**
- `tests/install-recovery.test.js` (4 tests): dry-run installs the unit +
  secure copy + both cron entries with the right schedules (`*/2`,
  `*/5`) and repo-derived script paths; re-running is a byte-identical
  no-op (one cron line each, mtimes unchanged); `--dry-run` never calls
  systemctl; a missing repo unit exits non-zero with `FAIL unit`.
- Live: `sudo bash scripts/install-recovery.sh` prints PASS/FAIL/SKIP per
  piece and exits non-zero on any FAIL.
- The vendored unit is the live unit plus 5 repo-only lines
  (`StartLimitIntervalSec=0`, `KillMode=mixed`, `TimeoutStopSec=30`,
  `MUSE_RENDER_MIN_FREE_MB=256`, `MUSE_AUTO_DRIVE_QUEUE=1`); it
  contains no secrets (verified by grep).

**Limits:** proven only in fake-root / stub-systemctl harnesses — a real
`sudo` run on a fresh VM is still unproven. The vendored unit hardcodes
`/home/hatch/workspace/M2l` paths, so a VM with a different username
needs the same path substitution `setup-muse.sh` already assumes. The
installer deliberately never starts the daemon; a stopped daemon after
install needs a separate `systemctl start muse-daemon`.

## 2. Startup self-verify — `start-daemon.sh` + `scripts/ensure-unit.sh`

**Guarantee:** on every daemon start, the unit file is checked against
the repo-vendored copy. If it is missing or stale, it is reinstalled +
`daemon-reload` best-effort. The check can never fail the start: every
failure mode (missing repo copy, unwritable `/etc`, no systemd) warns on
stderr and returns 0. When in sync the check is one `cmp` (<1s).

**How it is verified:**
- `tests/ensure-unit.test.js` (6 tests): missing unit installed in a
  fake root (+ reload called); stale unit refreshed; in-sync unit
  untouched (mtime unchanged, no reload, no warning); install failure
  returns 0 with a WARNING and no reload; missing repo copy warns,
  returns 0, installs nothing; `start-daemon.sh` sources the helper and
  calls it with `|| true`.
- `tests/daemon-liveness.test.js` still passes (6/6) — the liveness
  check itself is unchanged.

## 3. Resume across re-claim — `lib/driveQueue.js`

**Guarantee:** when a Drive job's sheet claim was released (reboot,
restart, lease expiry) and the same title is re-claimed, the new attempt
resumes from the previous attempt's verified checkpoints — media
checkpoint, shots plan, voiceover, finished render chunks — instead of
redoing media/render from scratch. The previous attempt's work dir
survives on disk; the fresh claim adopts its files into the new work dir
and the existing checkpoint-resume machinery honors them.

**How it is verified:**
- `tests/resume-across-reclaim.test.js` (10 tests): end-to-end re-claim
  at a new row adopts 70 verified shots + voiceover + 2 render chunks
  and completes; media resumes from the checkpoint prefix through the
  real `resolveDocumentaryMedia` (shots 1–3 never re-fetched, ladder
  only for shots 4–5); rival-held lease → no claim, no reuse, old dir
  untouched; different title / edited title / digest mismatch → no
  adoption, job completes fresh.
- `tests/sheet-claim-strict.test.js` + `tests/resume-reuse.test.js` +
  `tests/drive-fallback-loud.test.js`: 40/40 — the strict-claim
  guarantees (fresh re-read, single write, handshake, rival-held lease
  blocks) are intact. The re-claim still goes through the strict claim;
  adoption happens only after it.
- Identity is verified in tiers before any file is adopted: `drive-job.json`
  (taskId + title, + channel when known), else a recomputed documentary
  digest from the job's title + the candidate's saved narration, else
  script-only adoption on the taskId slug (never media). `video.mp4`,
  `drive-upload-session.json`, `lease-lost.json`, `progress-outbox.json`,
  `job.json` and the old `drive-job.json` are never copied; the source dir
  is never modified; the active-job dir is never adopted from.

**Limits:** a VM replacement that wipes the disk leaves nothing to
adopt — this only helps when the prior attempt's work dir survives on
this VM. The finished `video.mp4` is deliberately not adopted; the render
reproduces it from the adopted chunks (a prior attempt that rendered via
a non-chunked path and kept only `video.mp4` is redone). The adopted
progress checkpoint is overwritten by the new attempt's first report — a
cosmetic step-back in sheet progress; script/media/chunks are preserved.
Tier 3 trusts the taskId slug alone for the narration, so a title edited
in place with the same taskId, where the prior attempt died between
script save and render start, would reuse the old narration; jobs started
after this build carry `drive-job.json`, closing even that window.
Voice/aspect/target-length changes between attempts fail closed (digest
mismatch → fresh start). Adoption copies rather than links (disk doubles
for the adopted attempt). Only the documentary path is test-proven;
stickman dirs copy wholesale but are unproven. CMS-job (`r_*`) resume
behavior is untouched.

## Updating an existing agent

See "Updating an EXISTING agent" in `docs/fresh-vm-onboarding.md`:

```bash
cd ~/workspace/M2l
git pull --ff-only origin fix/reboot-hardening   # or extract M2l-latest-repo.zip over this directory
sudo bash scripts/install-recovery.sh
sudo systemctl restart muse-daemon
systemctl is-active muse-daemon
```

Then watch the daemon log for the first `[DriveFallback]` lines and the
next Drive re-claim resuming from checkpoints.
