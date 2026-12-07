# Fresh-VM worker onboarding — paste-ready prompt
<!-- ============================================================
     HOW TO USE THIS FILE
     The user hands this whole file to a NEW Muse agent on a FRESH VM,
     with only the four FILL-IN values below replaced. The agent follows
     it top to bottom and reports back. Nothing else is needed from the
     user unless a step fails — and every failure says what to do.
     This is the same path the AG1 VM took on Nov 7, 2026, now written
     down so AG2, AG3, ... pair exactly the same way.
     ============================================================ -->

# FILL IN (the user supplies these four values — nothing else)

- REPO: `https://github.com/armughan-zeb/M2l.git`, branch `fix/media-round14`
- CMS URL: `https://cms.vidnets.com`
- PAIRING CODE: `MUSE-XXXX-XXXX` ← the code the user generated in the CMS for THIS worker. Codes last 24 hours.
- INTENDED WORKER: `AG2` ← the worker this VM must pair to (name or id as it appears in CMS → Muse agents, e.g. `Muse Agent 2`). The code belongs to exactly one worker; the pair step verifies the match.

# Your job

Set up the Vidzeo/M2l documentary pipeline on this fresh VM and pair it to
the CMS as the INTENDED WORKER above — nothing else, no other worker.
When you finish, this VM's daemon must be running and the worker must be
visible in the CMS under Muse agents as the intended worker.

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
5. One video at a time; never ship a solid-colour + sine-tone placeholder;
   no AI footage; Muse TTS is the primary voice. Do not start any render,
   claim any job, or touch any other VM's work.
6. If a step fails, do not work around it by skipping the step. Read the
   failure section for that step, fix the cause, re-run the step.

# Steps

## 1. Clone the repo (branch `fix/media-round14`)

```bash
git clone --branch fix/media-round14 https://github.com/armughan-zeb/M2l.git
cd M2l
git log -1 --format="%H %s"   # record this commit in your report
```

If the clone asks for credentials, STOP and ask the user — the repo
access comes from him, never invent it. Do not copy the repo directory
from another VM (see rule 3).

## 2. Prerequisites

```bash
./setup-muse.sh --check
```

This is a dry run: it verifies only, installs nothing. It must end with
`CHECK PASSED`. If it fails, fix the listed items (usually: install Node
18.17+, python3, ffmpeg, or run as root) and re-run. The check also
verifies step 3–4 below are possible on this VM.

Two things the check cannot do for you:

- **Remotion template deps need a populated npm cache.** The npm registry
  is not reliably reachable from these VMs, so the template is installed
  OFFLINE (`npm install --offline`). If the check reports an empty npm
  cache, populate it first — either copy `~/.npm` from a working VM
  (~700 MB) or run `npm install` once in
  `one_minute_documentary/templates/remotion-project/` on a machine where
  the registry answers, then copy that machine's `~/.npm` here — and
  re-run the check.
- **yt-dlp needs PyPI access** (`pip install yt-dlp` into `vidnets/.venv`).
  If that fails, check the VM's network/proxy and re-run; system python3
  has no yt-dlp and cannot substitute.

## 3. Pair this VM to the CMS (the step that makes it a worker)

Run exactly this, with the FILL-IN values:

```bash
node muse-agent.js pair --cms https://cms.vidnets.com --code MUSE-XXXX-XXXX --expect "AG2"
```

Replace `MUSE-XXXX-XXXX` with the real code and `"AG2"` with the intended
worker name or id. `--expect` is what stops a wrong-worker pairing: the
pair refuses if the code belongs to anyone else. It accepts the worker's
CMS name (`Muse Agent 2`), its id, or the short form (`AG2`).

Success looks like this (JSON on stdout):

```json
{ "ok": true, "mode": "pairing_code",
  "agent": { "id": "<worker id>", "name": "<worker name>", "active": true|false } }
```

plus the line `Paired as "<worker name>" (<worker id>)`. Record the name
and id for your report. If `active` is false, the worker is paired but
not the Active Worker yet — that is fine; the user selects it in
CMS → Muse agents (or switches to Distributed Pool), then the daemon
receives jobs.

**If pairing fails, read the error — it says what to do:**

| Error | Cause | What to do |
|---|---|---|
| `Could not reach the CMS at … after 3 attempt(s)` | CMS down or this VM has no route to it | Check the CMS URL, check the VM can reach the internet (`curl -s -o /dev/null -w "%{http_code}" https://cms.vidnets.com/api/muse`), wait a few minutes, re-run the same command. Nothing was saved. |
| `the pairing code is expired` | Codes last 24 hours | Ask the user for a FRESH code generated in the CMS for the intended worker, then re-run with the new code. Nothing was saved. |
| `Pairing failed: … code is wrong, expired, or already used` | Wrong code, or the code was already claimed | Ask the user for a fresh code for the intended worker. Never retry the same code. |
| `This pairing code belongs to "X" (…), not the expected "AG2"` | The code is for a different worker | STOP. Tell the user which worker the code belongs to and ask for the code for the intended worker. Do not pair to the wrong worker. |
| `This VM is already paired as "…" (…)` | A pairing already exists here | Run `node muse-agent.js unpair` first (only if the user confirms the old pairing is unwanted), then pair again — or re-run with `--force` to replace it deliberately. Never `--force` blindly on a VM that may already be a working worker. |

## 4. Prove the pairing with doctor

```bash
node muse-agent.js doctor
```

These lines must all read PASS (a WARN on `Active worker` is fine — it
just means the worker is not selected as Active yet):

```
PASS  Worker credential: Stored in .muse-agent.json as "<worker name>" (<worker id>)
PASS  CMS reachable: https://cms.vidnets.com
PASS  Authenticated heartbeat: Muse mode: …
PASS  Paired worker: "<worker name>" — CMS confirms this token belongs to the worker recorded locally
```

If `Paired worker` reads FAIL, the stored pairing does not match the
credential — re-pair with a fresh code (step 3). If it reads WARN, the CMS
did not answer the verification heartbeat — wait for the CMS and run
doctor again. Do not proceed to step 5 until `Paired worker` is PASS.

Two things that look like failures but are not, on a fresh VM: doctor
takes a couple of minutes (the Muse-inference probe waits for pool
workers that do not exist yet — do not kill it), and `Muse inference
(compulsory)` reads FAIL until the inference pool is running on this VM.
That check does not block pairing or the daemon; the pool is set up after
the daemon is running (the main agent spawns the pool workers), and until
then media runs on the direct engines. Only `Paired worker` PASS gates
this step.

## 5. Full setup — install, enable, start the daemon

```bash
./setup-muse.sh
```

Run as root. This installs the Remotion template deps (offline), creates
the repo venv with yt-dlp, installs the systemd unit from the repo copy
(`systemd/muse-daemon.service`), and starts `muse-daemon`. It refuses to
run on an unpaired VM (step 2 of the script) and refuses to start on top
of stale job state — on a fresh VM there is none. It ends with
`SETUP COMPLETE — muse-daemon is active`.

On an already-set-up VM, `scripts/install-recovery.sh` (as root) does the
recovery part of this step on its own: it reinstalls the same unit,
refreshes the persistent copy, and installs the 2-minute liveness +
5-minute health-monitor cron checks. See "Updating an existing agent"
below.

## 6. Verify the daemon and the worker

```bash
systemctl is-active muse-daemon
node muse-agent.js status
```

`status` must show `paired: true`, the intended `agentId`/`agentName`,
and `connected: true`. Then check in the CMS (Muse agents) that the
worker shows as connected — and, if the user wants this VM to take jobs,
that it is the Active Worker (or in the Distributed Pool).

# Updating an EXISTING agent (already paired, already running)

Use this when a VM already works but does not have the reboot-hardening
fixes (Dec 7, 2026) — for example a worker that stayed offline after a
VM replacement until someone restarted it by hand. No new pairing code is
needed; the VM keeps its own `.muse-agent.json`, its own deviceId, and
its own job state. Do this between jobs when you can — the last step
restarts the daemon.

```bash
cd ~/workspace/M2l          # the repo on that VM
# Get the latest code — either:
git pull --ff-only origin fix/reboot-hardening
# ... or extract the delivered repo zip over this directory:
unzip -o M2l-latest-repo.zip -d ~/workspace/M2l
# (the zip holds tracked files only; .muse-agent.json, work/, cookies
# and other untracked state on that VM are untouched by the extract)

sudo bash scripts/install-recovery.sh
sudo systemctl restart muse-daemon
systemctl is-active muse-daemon     # must read: active
```

The installer prints PASS/FAIL/SKIP per piece and exits non-zero on any
FAIL. It installs the systemd unit from the repo copy, refreshes the
persistent secure copy the liveness check restores from, and installs the
2-minute liveness + 5-minute health-monitor cron checks in
`/etc/cron.d/muse-daemon`. It never starts or restarts the daemon and
never touches job state — that is why the restart above is a separate
step. After the restart, verify the daemon claims work and, if a Drive
title is re-claimed after a reboot, that it resumes from the previous
attempt's checkpoints instead of starting media from shot 1 (see
`docs/reboot-hardening.md`).

Dry-run first if you want to see what it would install without touching
`/etc`: `bash scripts/install-recovery.sh --dry-run`.

# Report back to the user

When all six steps pass, report — short, in this shape:

- Paired as: `<worker name>` (`<worker id>`), deviceId `<muse-dev-…>`,
  repo commit `<sha>`, CMS `https://cms.vidnets.com`
- Doctor: `Paired worker` PASS (quote the line)
- Daemon: active, pid `<MainPID>`, `status` shows connected
- Anything that needed a workaround, and anything still outstanding
  (e.g. the inference pool is not running yet on this VM, so media runs
  on direct engines until the main agent spawns pool workers; the
  5-minute health monitor is not installed on this VM yet)

If any step failed and you could not fix it, report the exact error and
where you stopped — do not claim the VM is paired until doctor proves it.
