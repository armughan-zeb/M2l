# M2l setup — full VM setup runbook

<!-- ============================================================
     HOW TO USE THIS FILE
     The user hands this whole file to a Muse agent on a VM that
     needs the Vidzeo/M2l pipeline set up (fresh VM, or an existing
     VM whose code is stale / whose daemon is down). The agent
     follows it top to bottom and reports back. Fill in the five
     values below first. Nothing else is needed from the user
     unless a step fails — and every failure says what to do.
     Written Dec 8, 2026. Ground truth: repo docs/fresh-vm-onboarding.md,
     scripts/install-recovery.sh, setup-muse.sh, and the live
     scheduled jobs on the AG1 VM (daemon-liveness, pool-selfheal,
     vidnets-health-monitor, youtube-session-watch).
     ============================================================ -->

# FILL IN (the user supplies these five values — nothing else)

- REPO: `https://github.com/armughan-zeb/M2l.git`
- CMS URL: `https://cms.vidnets.com`
- PAIRING CODE: `MUSE-XXXX-XXXX` — the code the user generated in the CMS for THIS worker. Codes last 24 hours.
- INTENDED WORKER: `AG2` — the worker this VM must pair to (name or id as it appears in CMS → Muse agents, e.g. `Muse Agent 2`). The code belongs to exactly one worker; the pair step verifies the match.
- LATEST ZIP LINK: ask the main agent for the fresh link before you start. Repo-zip links expire after 48 hours, so a link printed here goes stale — the main agent always has the current one for the latest commit. Never start from an expired link.

# Your job

On this VM: stop whatever is currently running, install the M2l repo
from GitHub, make the LATEST code live, pair the VM to the CMS as the
INTENDED WORKER, install the systemd unit and recovery wiring, and set
up all four scheduled jobs below. When you finish, this VM's daemon
must be running the latest code, the worker must be visible in the CMS
as the intended worker, and all four scheduled jobs must be enabled.

# Hard rules — do not break these

1. **Use ONLY the pairing code above.** Never invent a code, never guess
   one, never reuse a code from another VM or an old chat. If the code is
   missing or you suspect it is wrong, STOP and ask the user for a fresh one.
2. **Never print the pairing code or the worker token** — not in chat, not
   in a log, not in a file, not in an error message. The token lives only
   in `.muse-agent.json` (mode 0600, gitignored). Report the worker NAME
   and ID, never the token.
3. **Never copy `.muse-agent.json`, `work/`, or any job state from another
   VM.** Clone the repo fresh (step 1). Each VM generates its own deviceId
   (`muse-dev-…`) on first run; copying the config would clone another
   worker's identity and the CMS would see two VMs as one worker.
4. **Never pair this VM to a different worker.** If the code belongs to a
   worker other than INTENDED WORKER, STOP and tell the user — do not
   proceed with the wrong worker.
5. **Worker identity comes from pairing, not from the unit file.** The
   systemd unit runs `start-daemon.sh` with no worker environment; the
   daemon reads its own pairing from `.muse-agent.json`. Do NOT hand-edit
   the unit to point at a worker, and do NOT edit `scripts/ensure-unit.sh`
   or the startup scripts. If the user tells you this VM needs a different
   worker config, ask him for the exact value and the matching repo change
   — never guess it, and never invent a worker-dir path.
6. **Stop the daemon with `systemctl stop muse-daemon`, NEVER SIGTERM.**
   A bare stop means pause and preserve, never cancel. Never delete
   `work/`, `active-job.json`, or any job state to "clean up".
7. **Never `git stash` in the repo.** Other sessions work in the same
   repo concurrently; their uncommitted changes get swept into your stash
   and stranded by a failed pop. Use a separate worktree or compare
   per-file with `git show HEAD:<path>`.
8. One video at a time; never ship a solid-colour + sine-tone placeholder;
   no AI footage; Muse TTS is the primary voice. Google Drive delivery
   never shrinks, transcodes, or re-encodes the master, at any size.
9. If a step fails, do not work around it by skipping the step. Read the
   failure section for that step, fix the cause, re-run the step.

# Step 0. Stop the current process (only if a daemon is already running here)

If this VM already runs a daemon (fresh VM: skip to step 1):

```bash
systemctl is-active muse-daemon        # active = something is running
systemctl stop muse-daemon             # deliberate stop, never SIGTERM
```

Then confirm zero render processes before touching the repo — never
kill by a pattern that appears in your own command string (it matches
your own shell and kills it mid-command). Kill by exact pid only:

```bash
systemctl show muse-daemon -p MainPID -p ActiveState
pgrep -af 'ffmpeg|remotion' | grep -F "$HOME/workspace/M2l/work" || echo "no render child"
```

If a render child is still running, wait for it to finish or for the
user to say stop it — do not start step 1 while a render is live.
Preserve everything under `work/`; the new code resumes jobs from
their checkpoints, it does not restart them.

# Step 1. Install the repo from GitHub, then make the LATEST code live

```bash
git clone https://github.com/armughan-zeb/M2l.git ~/workspace/M2l
cd ~/workspace/M2l
git log -1 --format="%H %ci %s"   # record this commit in your report
```

If the clone asks for credentials, STOP and ask the user — repo access
comes from him, never invent it. Do not copy the repo directory from
another VM (see rule 3).

**GitHub lags the live code.** As of Dec 8, 2026, `origin/main` is
`ed999af` (Dec 4, 2026, "Add autonomous CMS reconnect watchdog…"),
while the live code is `5e82a48` (Dec 7) plus the autocontinue build
`96f33b1` (Dec 8, "Autocontinue + hungry queue claiming"). The fix
branches are NOT on GitHub — only `main` exists there. So a fresh
clone is stale by default. Fix that before pairing:

```bash
git log -1 --format=%H   # if this is NOT the latest commit the user named,
                         # apply the latest repo zip over the tree:
unzip -o <latest-zip> -d ~/workspace/M2l
git log -1 --format="%H %s"   # must now read the latest commit
```

The zip holds tracked files only; `.muse-agent.json`, `work/`,
cookies, and other untracked state on that VM are untouched by the
extract. If the user did not give you a zip link and GitHub is behind
the commit he named, STOP and ask him for the fresh zip link — do not
run stale code and call it latest.

# Step 2. Prerequisites

```bash
./setup-muse.sh --check
```

This is a dry run: it verifies only, installs nothing. It must end
with `CHECK PASSED`. If it fails, fix the listed items (usually:
install Node 18.17+, python3, ffmpeg, or run as root) and re-run.

Two things the check cannot do for you:

- **Remotion template deps need a populated npm cache.** The npm
  registry is not reliably reachable from these VMs, so the template is
  installed OFFLINE (`npm install --offline`). If the check reports an
  empty npm cache, populate it first — either copy `~/.npm` from a
  working VM (~700 MB) or run `npm install` once in
  `one_minute_documentary/templates/remotion-project/` on a machine
  where the registry answers, then copy that machine's `~/.npm` here —
  and re-run the check.
- **yt-dlp needs PyPI access** (`pip install yt-dlp` into
  `vidnets/.venv`). If that fails, check the VM's network/proxy and
  re-run; system python3 has no yt-dlp and cannot substitute.

# Step 3. Pair this VM to the CMS (the step that makes it a worker)

Run exactly this, with the FILL-IN values:

```bash
node muse-agent.js pair --cms https://cms.vidnets.com --code MUSE-XXXX-XXXX --expect "AG2"
```

Replace `MUSE-XXXX-XXXX` with the real code and `"AG2"` with the
intended worker name or id. `--expect` is what stops a wrong-worker
pairing: the pair refuses if the code belongs to anyone else. It
accepts the worker's CMS name (`Muse Agent 2`), its id, or the short
form (`AG2`).

Success looks like this (JSON on stdout):

```json
{ "ok": true, "mode": "pairing_code",
  "agent": { "id": "<worker id>", "name": "<worker name>", "active": true|false } }
```

plus the line `Paired as "<worker name>" (<worker id>)`. Record the
name and id for your report. If `active` is false, the worker is
paired but not the Active Worker yet — that is fine; the user selects
it in CMS → Muse agents (or switches to Distributed Pool), then the
daemon receives jobs.

**If pairing fails, read the error — it says what to do:**

| Error | Cause | What to do |
|---|---|---|
| `Could not reach the CMS at … after 3 attempt(s)` | CMS down or this VM has no route to it | Check the CMS URL, check the VM can reach the internet (`curl -s -o /dev/null -w "%{http_code}" https://cms.vidnets.com/api/muse`), wait a few minutes, re-run the same command. Nothing was saved. |
| `the pairing code is expired` | Codes last 24 hours | Ask the user for a FRESH code generated in the CMS for the intended worker, then re-run with the new code. Nothing was saved. |
| `Pairing failed: … code is wrong, expired, or already used` | Wrong code, or the code was already claimed | Ask the user for a fresh code for the intended worker. Never retry the same code. |
| `This pairing code belongs to "X" (…), not the expected "AG2"` | The code is for a different worker | STOP. Tell the user which worker the code belongs to and ask for the code for the intended worker. Do not pair to the wrong worker. |
| `This VM is already paired as "…" (…)` | A pairing already exists here | Run `node muse-agent.js unpair` first (only if the user confirms the old pairing is unwanted), then pair again — or re-run with `--force` to replace it deliberately. Never `--force` blindly on a VM that may already be a working worker. |

## 3b. Prove the pairing with doctor

```bash
node muse-agent.js doctor
```

These lines must all read PASS (a WARN on `Active worker` is fine —
it just means the worker is not selected as Active yet):

```
PASS  Worker credential: Stored in .muse-agent.json as "<worker name>" (<worker id>)
PASS  CMS reachable: https://cms.vidnets.com
PASS  Authenticated heartbeat: Muse mode: …
PASS  Paired worker: "<worker name>" — CMS confirms this token belongs to the worker recorded locally
```

If `Paired worker` reads FAIL, the stored pairing does not match the
credential — re-pair with a fresh code (step 3). If it reads WARN, the
CMS did not answer the verification heartbeat — wait for the CMS and
run doctor again. Do not proceed to step 4 until `Paired worker` is PASS.

Two things that look like failures but are not, on a fresh VM: doctor
takes a couple of minutes (the Muse-inference probe waits for pool
workers that do not exist yet — do not kill it), and `Muse inference
(compulsory)` reads FAIL until the inference pool is running on this
VM. That check does not block pairing or the daemon; the pool is set
up in step 6, and until then media runs on the direct engines. Only
`Paired worker` PASS gates this step.

# Step 4. Full setup — install, enable, start the daemon

```bash
./setup-muse.sh
```

Run as root. This installs the Remotion template deps (offline),
creates the repo venv with yt-dlp, installs the systemd unit from the
repo copy (`systemd/muse-daemon.service`), and starts `muse-daemon`.
It refuses to run on an unpaired VM (step 2 of the script) and refuses
to start on top of stale job state — on a fresh VM there is none. It
ends with `SETUP COMPLETE — muse-daemon is active`.

**On an already-set-up VM** (the daemon exists but the recovery wiring
is missing or stale — e.g. a worker that stayed offline after a VM
replacement until someone restarted it by hand), use the recovery
installer instead of a full setup. No new pairing code is needed; the
VM keeps its own `.muse-agent.json`, its own deviceId, and its own job
state. Do this between jobs when you can — the last step restarts the
daemon:

```bash
cd ~/workspace/M2l
sudo bash scripts/install-recovery.sh
sudo systemctl restart muse-daemon
systemctl is-active muse-daemon     # must read: active
```

`install-recovery.sh` is idempotent and safe to re-run: it installs
the systemd unit from the repo copy, refreshes the persistent secure
copy the liveness check restores from
(`~/workspace/vidnets-runtime/secure/muse-daemon.service`), installs
the 2-minute liveness + 5-minute health-monitor checks as root cron
entries in `/etc/cron.d/muse-daemon`, and enables the unit. It prints
PASS/FAIL/SKIP per piece and exits non-zero on any FAIL. It never
starts or restarts the daemon and never touches job state — that is
why the restart above is a separate step. Dry-run first if you want to
see what it would install without touching `/etc`:
`bash scripts/install-recovery.sh --dry-run`.

# Step 5. Verify the daemon and the worker

```bash
systemctl is-enabled muse-daemon    # must read: enabled
systemctl is-active muse-daemon     # must read: active
systemctl show muse-daemon -p MainPID
node muse-agent.js status
```

`status` must show `paired: true`, the intended `agentId`/`agentName`,
and `connected: true`. Then check in the CMS (Muse agents) that the
worker shows as connected — and, if the user wants this VM to take
jobs, that it is the Active Worker (or in the Distributed Pool).

VM replacements wipe `/etc/systemd/system/muse-daemon.service`. That
is expected: the liveness check (step 6) restores the unit from the
persistent secure copy and starts a dead daemon within about 2
minutes. If the daemon is down after a replacement and the unit is
missing, do NOT hand-write a unit — run
`sudo bash scripts/install-recovery.sh` again, or let the liveness
check restore it.

# Step 6. Scheduled jobs — daemon liveness, pool self-heal, health monitor, session watch

The daemon and the unit are only half the system. Four scheduled jobs
keep it alive and producing. They run through the Muse runtime
crons — **not** a user crontab and **not** `/etc/cron.d` (the runtime
crons survive VM replacements; `/etc` does not). The main agent creates
them with the cron tools, one per job, each owned by the goal
`documentary-video-render-pipeline`. `/etc/cron.d/muse-daemon` (from
step 4) is a second layer that runs the same two scripts as root cron
on VMs where it exists — keep both, they do not conflict.

Create each job exactly as below (id, title, schedule, owner, body).
After creating all four, verify with the cron list: all four enabled,
with the right intervals. If a job with the same id already exists,
update it instead of creating a duplicate.

## 6a. Daemon liveness — every 2 minutes

- id: `daemon-liveness`
- title: `Daemon liveness (auto-restart after VM reboot)`
- schedule: interval, every `2m`, timezone `Asia/Karachi`
- owner: `goal:documentary-video-render-pipeline`
- body:

> Every 2 minutes, run `bash ~/workspace/M2l/scripts/daemon-liveness.sh` (Vidzeo/M2l daemon auto-restart check, Dec 5 2026 fix). The script restores the wiped systemd unit after a VM replacement and starts the daemon ONLY when the daemon is actually dead; it never touches a live daemon, never starts on a deliberate stop (marker file ~/workspace/vidnets-runtime/secure/daemon-stopped-by-user), and defers while a render child runs. After running it, check the last lines of ~/hooks/state/daemon-liveness/liveness.log: if the script restored the unit or started the daemon in this run, append one line to the daily log ~/memory/YYYY-MM-DD.md noting what it did and stay silent. If the script reports a failed start, do NOT message the user — the 5-minute health monitor is the alerting channel for a dead daemon. If the script itself fails to run (missing file, error), report that failure. Observations go to the daily log, never MEMORY.md edits.

Healthy ticks stay silent. A restore/start is a silent log line, not a
message.

## 6b. Pool self-heal — every 2 minutes

- id: `pool-selfheal`
- title: `Pool self-heal (inference pool executor)`
- schedule: interval, every `2m`, timeout 300s, timezone `Asia/Karachi`
- owner: `goal:documentary-video-render-pipeline`
- body:

> Every 2 minutes, heal the resident inference pool. You are a TOP-LEVEL agent run: you CAN spawn subagents. You are the pool's executor for this run.
>
> 1. Run the planner (read-only — it changes nothing): `python3 ~/workspace/M2l/scripts/resident-inference-worker/pool_selfheal.py --check`. It prints a JSON plan: parked?, render_active, live workers, target (idle 2, media floor 4, ceiling 8), loop state, lock state, spawns (workerId + brief path + task line), mark_done / mark_cancelled.
> 2. If `parked` is true: do nothing and exit. A deliberate parent stop is never healed over.
> 3. If the lock is held by another executor: do nothing and exit (do not double-spawn). Otherwise acquire it: `pool_selfheal.py --acquire-lock --agent-id <your-agent-id>` and release it at the end (`--release-lock`). If the lock is stale (> 300s) the planner already reports it free.
> 4. If the loop needs restarting (`loop.restart_needed`): start it DETACHED in its own session with `setsid` — never as the run's own tracked background exec, and never with plain `nohup` alone (proven: a nohup-started loop dies within ~1 minute of its run finishing). Command: `cd ~/workspace/vidnets-runtime && POOL_SUPERVISOR_AGENT_ID=<your-agent-id> setsid nohup python3 ~/workspace/M2l/scripts/resident-inference-worker/pool_supervisor.py >> ~/workspace/vidnets-runtime/logs/supervisor-loop.log 2>&1 < /dev/null & disown`. Append (`>>`) to the log, never truncate (`>`). Verify the pid file is fresh and the pid is alive (`kill -0 <pid>`). If the loop exits at once with a handover note, a loop is already live — do not start a second one. NEVER start a second loop while `loop.alive` is true. KNOWN LIMIT (proven 2026-11-21): even `setsid` does NOT save a loop started by a cron run — the runtime kills cron-run descendants when the run ends regardless of session, so a cron-started loop only lives ~1-2 min and the next run restarts it (churn mode). The STABLE loop is started by the parent agent directly; your restart here is a fallback that keeps supervision going in churn mode until the parent restarts it stably. Restart it once per run when needed; do not loop on it.
> 5. If `render_active` is true: spawn NOTHING. (The loop may still be restarted — it respects the gate itself.) Exit after the loop check.
> 6. Execute every `spawns` entry, lowest workerId first, one at a time: spawn a subagent whose task is the FULL text of `WORKER_BRIEF.md` (read it fresh from the `briefPath` in the plan — never a pasted or remembered copy) plus the `taskLine` from the plan (`Your workerId is worker-N. Spool dir is <spool-dir>.`). Confirm the worker's heartbeat file appears (`worker-alive-<workerId>.json` fresh < 90s) before spawning the next. Never spawn more than 8 workers, never two with the same workerId, never a workerId with a fresh heartbeat (adopt it instead), never a held slot. For a spawn with `after_stop: true` (replace_stuck / rotate): first run its `pkill_detached_heartbeat` commands (if any), then wait until the old worker's heartbeat goes stale (or 60s, whichever comes first), then spawn the replacement with the SAME workerId.
> 7. Mark each executed action done (only after its effect is visible): `pool_selfheal.py --mark-done <action-id> --agent-id <your-agent-id>`, and each `mark_cancelled` entry: `pool_selfheal.py --mark-cancelled <action-id> --agent-id <your-agent-id> --reason "<reason>"`. Never mark a spawn done before its worker heartbeat is fresh.
> 8. Log one line to `<spool>/worker.log` with a `[selfheal]` prefix: what you spawned, restarted, or marked, and the pool state after. Release the lock. Report briefly (spawned workerIds, loop state, live/target/pending) — stay silent to the user unless the pool could NOT be healed (spawns failed twice in a row, loop will not start, or the plan says parked).
>
> Never answer an inference request yourself. Never touch job work dirs, never restart the server or daemon, never dispatch a job, never stop a worker mid-answer (stops are self-executing: workers poll the action queue; you only mark them done once their heartbeat goes stale).

Pool target: render active → 0 workers; idle → floor 4; pending media
work → ceiling 8. Do not raise the ceiling. Workers refuse
`muse.inbox_probe` by policy — probes are not a liveness signal. A
stale worker heartbeat does NOT mean a dead worker; check for a running
poll process before respawning. Worker heartbeat only writes inside
poll chunks; side work over ~60s outside a poll chunk risks claim
rescue after ~301s.

## 6c. Health monitor — every 5 minutes

- id: `vidnets-health-monitor`
- title: `Vidnets health monitor`
- schedule: interval, every `5m`, timezone `Asia/Karachi`
- owner: `goal:documentary-video-render-pipeline`
- body:

> Every 5 minutes, run `bash ~/hooks/scripts/vidnets-health-monitor.sh` (Vidzeo/M2l production health monitor). If its summary line says `result=ok`, stay silent — do not message the user. If it says `result=needs_user`, message the user with the exact ALERT lines from the script output and what the monitor already tried or fixed. Never claim, deliver, or restart a job; never edit the hook definition or `.muse-agent.json`; never restart Vidnets while the script reports a render may be in progress. If the script itself fails to run, report that failure. Observations go to the daily log `~/memory/YYYY-MM-DD.md`, not to MEMORY.md edits.

The health monitor is the alerting channel for a dead daemon — if
liveness fails to start the daemon, the monitor says so, not liveness.
Verify a CMS-down alert live (root + `/api/health` + daemon log)
before relaying it: the monitor's CMS counters go stale across
flaps/replacements.

## 6d. YouTube session watch — every 6 hours

- id: `youtube-session-watch`
- title: `YouTube session watch`
- schedule: interval, every `6h`, timezone `Asia/Karachi`
- owner: `goal:documentary-video-render-pipeline`
- body:

> Every 6 hours, run `bash ~/hooks/scripts/youtube-session-watch.sh` (YouTube session watch: verifies the operator's YouTube cookies are live and not near expiry). If its summary line says `result=ok`, stay silent — do not message the user. If it says `result=needs_user`, message the user with the exact ALERT lines from the script output (the session is dead or an auth cookie expires within 30 days — tell him to re-export fresh YouTube cookies). Never claim or deliver a job; never edit cookies.json by hand; never restart Vidnets while a render may be in progress. If the script itself fails to run, report that failure. Observations go to the daily log `~/memory/YYYY-MM-DD.md`, not to MEMORY.md edits.

Cookies live at `~/workspace/M2l/cookies.json` (mode 0600,
gitignored). If the watch says the session is dead, verify egress
first — a Nov 30 false alarm was an egress outage with cookies intact.

## 6e. Start the stable pool loop (parent agent only)

The cron in 6b keeps the pool alive in churn mode, but the STABLE
supervisor loop must be started by the parent agent directly — a
cron-started loop dies when its run ends. After the daemon is running:

```bash
cd ~/workspace/vidnets-runtime
setsid nohup python3 ~/workspace/M2l/scripts/resident-inference-worker/pool_supervisor.py >> ~/workspace/vidnets-runtime/logs/supervisor-loop.log 2>&1 < /dev/null & disown
```

Verify the pid file is fresh and the pid is alive (`kill -0 <pid>`).
Do NOT spawn inference workers while a render is active — the
planner's `render_active` gate is transient while the daemon restarts
after a reboot, so do not spawn during a post-reboot resume.

# Step 7. Verify everything, then report back

```bash
systemctl is-enabled muse-daemon && systemctl is-active muse-daemon
systemctl show muse-daemon -p MainPID
node muse-agent.js status          # paired: true, connected: true
# cron list: daemon-liveness 2m, pool-selfheal 2m,
# vidnets-health-monitor 5m, youtube-session-watch 6h — all enabled
tail -5 ~/hooks/state/daemon-liveness/liveness.log
python3 ~/workspace/M2l/scripts/resident-inference-worker/pool_selfheal.py --check   # pool plan, no changes
```

Report back to the user — short, in this shape:

- Paired as: `<worker name>` (`<worker id>`), deviceId `<muse-dev-…>`,
  repo commit `<sha>`, CMS `https://cms.vidnets.com`
- Doctor: `Paired worker` PASS (quote the line)
- Daemon: active, pid `<MainPID>`, unit enabled, `status` shows connected
- Scheduled jobs: all four enabled with their intervals (quote the cron list)
- Pool: supervisor loop pid `<pid>`, live workers `<n>` / target `<n>`
- Anything that needed a workaround, and anything still outstanding
  (e.g. the inference pool is not running yet on this VM, so media runs
  on direct engines until the pool is staffed; the 5-minute health
  monitor is not installed on this VM yet)

If any step failed and you could not fix it, report the exact error and
where you stopped — do not claim the VM is set up until doctor and the
daemon checks prove it.

# What the latest code does (so you know what "live" means)

- **Auto-reconnect/resume (live since Dec 7, 2026):** the daemon
  reconnects to the CMS when it comes back online even after a VM
  reboot, resumes its current job, and selects the next task from the
  sheets. A restart never stops an in-flight upload — the upload
  resumes from the server byte offset. Multi-signal watchdog idle test
  (a restart must never fire while a job reports progress).
- **Autocontinue + hungry queue (Dec 8, 2026, commit `96f33b1`):**
  on startup and after every job settles, the daemon runs a stuck-work
  scan: finished masters awaiting delivery first, then stuck in-progress
  jobs re-claimed as a new attempt with checkpoint adoption (resume from
  verified checkpoints, never re-render a finished master), then new
  queue claims. After delivering one video it immediately starts the
  next idle pool job. Drive quota-exceeded parks delivery for 30
  minutes instead of hot-retrying.
- **Strict sheet claims:** one claim write sets status, worker, claim
  time, lease expiry, attempts, and nonce; the handshake must show
  this worker + nonce. Expired-lease rows become re-claimable. The
  sheet is the source of truth (QUEUED → PROCESSING → COMPLETED).
- **Drive rule, strict:** delivery never shrinks, transcodes, or
  re-encodes the master, at any size. Upload the original file as-is
  the moment the render finishes.

# Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Daemon down after a VM replacement, unit missing from `/etc` | Replacements wipe `/etc` | Wait ~2 min — liveness restores the unit from the secure copy and starts the daemon. If it does not, run `sudo bash scripts/install-recovery.sh` then `sudo systemctl start muse-daemon`. Never hand-write a unit. |
| Unit installed but disabled, daemon never starts on boot | `install-recovery.sh` / `setup-muse.sh` was never run, or ran before the unit existed | Run `sudo bash scripts/install-recovery.sh` (it enables the unit) and verify `systemctl is-enabled muse-daemon` reads `enabled`. |
| Daemon runs but CMS shows the wrong worker / will not connect | Wrong pairing, or a stale login from another worker | Do NOT edit the unit. Check `node muse-agent.js status` and `doctor`. Re-pair with a fresh code for the intended worker (`--expect` the intended worker). |
| `connected: true` but no jobs | Status can read saved state, not a live heartbeat | Check the daemon log and the sheet: the sheet is the source of truth. Verify CMS root + `/api/health` live before believing any CMS-down alert. |
| Jobs lost / one video a night | Old code without autocontinue, or claims paused with no pool | Confirm `git log -1` is the latest commit; confirm the pool loop is alive and workers are staffed; confirm the daemon log shows the stuck-work scan running. |
| Drive delivery fails with quota 403 | Drive is full | Check quota first — this is not a watchdog or upload-resume bug. Do NOT empty trash or delete Drive content without the user's explicit yes. |
| `/tmp` alerts (health monitor, < 256 MB free) | Test suites leave ~300 MB of scratch | Clean only finished-run scratch (no live suite/render, no open handles). This is housekeeping, not part of the setup — no scheduled cleanup is installed by this file. |
| `git pull` / push fails | No GitHub credential on the VM | Direct push from the VM is blocked. The update path is the repo zip from the main agent — extract it over the tree (step 1), never force-push. |
