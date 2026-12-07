# SETUP.md — Vidzeo / M2l on a fresh Muse (fresh VM, fresh agent)

This repo is the Vidzeo documentary pipeline (Muse Agent worker) on the
PDF media pipeline: beat-first planning, Muse web search for research,
Muse image search for stills, yt-dlp direct-URL downloads (Wikimedia
Commons first, YouTube CC-stock second), curl, ffprobe verification,
ffmpeg 8–12s 1920×1080/30fps muted cuts, provenance log of every source
URL. No ytsearch, no direct engines, no agent-recovery bridge, no
ledger, no impersonation.

Branch in this zip: `fix/cms-flow` (PDF pipeline + CMS job-flow fixes —
see "What changed in this branch" at the end).

## 0. What you need from the user (nothing else)

- The repo: this zip already contains the code. If you are not starting
  from the zip, clone `https://github.com/armughan-zeb/M2l.git` on the
  branch named above.
- CMS URL: `https://cms.vidnets.com`
- A pairing code `MUSE-XXXX-XXXX` generated in the CMS for THIS worker.
  Codes last 24 hours. Never invent, guess, or reuse a code.
- The intended worker name/id (e.g. `AG2`, as it appears in CMS → Muse
  agents). The code belongs to exactly one worker.

Hard rules: never print the pairing code or the worker token anywhere
(chat, logs, files, errors). The token lives only in `.muse-agent.json`
(mode 0600, gitignored). Never copy `.muse-agent.json`, `work/`, or job
state from another VM — each VM generates its own deviceId
(`muse-dev-…`); copying the config would clone another worker's
identity. If the code belongs to a different worker than intended, STOP
and tell the user — never pair to the wrong worker.

## 1. Prerequisites (Ubuntu VM)

- Node 24, Python 3.12, ffmpeg, git.
- Repo Node deps: `npm install` in the repo root (symlinked
  `node_modules` from another checkout will not survive a fresh VM —
  install for real).
- Python venv with yt-dlp: create `vidnets/.venv` and install yt-dlp
  into it. System python3 has no yt-dlp and cannot substitute. The
  adapter calls the venv python (`VIDNETS_PYTHON`).
- Remotion + Chrome Headless Shell (the renderer needs the headless
  shell binary; see `REMOTION_BROWSER_EXECUTABLE` in `.env.example`).
- Muse TTS binary (`/opt/hatch/bin/tts`) is the primary narration
  voice; Edge TTS is fallback only.
- The Remotion template deps install offline (`npm install --offline`
  in `one_minute_documentary/templates/remotion-project/`). If the npm
  cache is empty on the fresh VM, populate it first (copy `~/.npm`
  from a working VM, or run the install once where the registry
  answers and copy the cache).

Verify with the repo's check script (dry run, installs nothing):

```bash
./setup-muse.sh --check
```

It must end with `CHECK PASSED`. Fix what it lists, then re-run.

## 2. Configuration

```bash
cp .env.example .env   # then fill in what applies; never commit .env
```

- `MUSE_CMS_URL` — the CMS address (pairing writes it into
  `.muse-agent.json`).
- `MUSE_INFERENCE_COMPULSORY=1` — narration, shot plans, and
  choreography go through Muse, never OpenRouter.
- `VIDZEO_SKIP_THUMBNAILS=1` — thumbnails are skipped by default.
- YouTube session: `cookies.json` (0600, gitignored) plus the pool in
  `cookies.d/`. Without it, YouTube downloads run anonymous.
- No API keys belong in the repo. Pexels/Pixabay keys, if the user
  supplies them, go through secure entry only, never in a file that
  is committed.

## 3. Pair this VM to the CMS

```bash
node muse-agent.js pair --cms https://cms.vidnets.com --code MUSE-XXXX-XXXX --expect "AG2"
```

Replace the code and `"AG2"` with the real values. `--expect` is what
stops a wrong-worker pairing: the pair refuses if the code belongs to
anyone else. It accepts the worker's CMS name, its id, or the short
form.

Success prints JSON with `"ok": true` plus the line
`Paired as "<worker name>" (<worker id>)`. Record the name and id.

If pairing fails, read the error: CMS unreachable means the CMS/tunnel
is down (check `curl -s -o /dev/null -w "%{http_code}"
https://cms.vidnets.com/api/muse`, wait, re-run); expired/wrong code
means ask the user for a FRESH code; "belongs to X, not the expected
worker" means STOP and tell the user; "already paired" means run
`node muse-agent.js unpair` first (only if the user confirms) or
re-pair deliberately — never force blindly on a VM that may already be
a working worker.

## 4. Prove the pairing

```bash
node muse-agent.js doctor
```

`Paired worker` must read PASS (CMS confirms this token belongs to
the worker recorded locally). A WARN on `Active worker` is fine — it
just means the worker is not selected as Active yet. `Muse inference
(compulsory)` reads FAIL until the inference pool is running on this
VM; that does not block pairing or the daemon — media runs on the
direct engines until then. Do not proceed until `Paired worker` is
PASS. Doctor takes a couple of minutes; do not kill it.

## 5. Install and start the daemon

```bash
./setup-muse.sh
```

Run as root. This installs the Remotion template deps (offline),
creates the repo venv with yt-dlp, installs the systemd unit from
`systemd/muse-daemon.service`, and starts `muse-daemon`. It refuses
to run on an unpaired VM and refuses to start on top of stale job
state. It ends with `SETUP COMPLETE — muse-daemon is active`.

Verify:

```bash
systemctl is-active muse-daemon
node muse-agent.js status
```

`status` must show `paired: true`, the intended `agentId` /
`agentName`, and `connected: true`. Then check in the CMS (Muse
agents) that the worker shows as connected — and, if the user wants
this VM to take jobs, that it is the Active Worker (or in the
Distributed Pool).

## 6. How a CMS job flows through this worker

1. **Poll.** The daemon polls `GET /api/muse/agent/jobs/next` every
   3s (with backoff to 60s when the CMS is down) and heartbeats every
   20s. A circuit breaker opens after 3 consecutive transport/5xx
   failures (30s, doubling to 120s, one trial call) so a dead tunnel
   is never hammered.
2. **Claim.** Same job ID = same job: a re-dispatch resumes existing
   work (finished master gets delivered, mid-run work resumes) —
   never a restart from scratch. The claim is stamped in
   `work/active-job.json`.
3. **Script + voiceover.** Muse writes the script; Muse TTS narrates
   it in chunks (Edge TTS only as fallback).
4. **Media (PDF pipeline).** Beat-first planning, Muse search for
   research/stills, yt-dlp direct-URL downloads, ffprobe verification.
   No ytsearch, no ledger, no agent lane.
5. **Render.** Hybrid: plain sections via ffmpeg, animated sections
   (motion graphics) via Remotion. One render at a time on this VM —
   two renders do not fit in memory. The render memory gate waits for
   1500 MB free (up to 900s) before starting.
6. **Deliver.** CMS jobs: the master uploads to the CMS (capped at
   30 MB — Cloudflare kills responses at 100s). Drive jobs: the
   ORIGINAL master uploads as-is to Google Drive, never shrunk,
   transcoded, or re-encoded, via resumable 8 MB chunks. The 720p
   link goes to the user the moment the render finishes; the CMS
   upload runs on its own track and never holds it up.
7. **Settle.** `complete` (idempotent, retried) or `fail`. A transient
   CMS error never fails a job — progress is queued in a durable
   outbox beside the job and replays in order on reconnect, even
   across a daemon restart.

Rules that always hold: no-template (never the same text, position,
timings, or structure across videos; never render beat/section labels
on screen); no AI footage (scraped YouTube clips + web images +
stock + Remotion graphics; never ship a solid-colour/sine-tone
placeholder); VM-only (no PC relay, no offloading); a render never
fails for being short.

## 7. Drive queue (when the CMS is down)

The `drive-queue-production` skill runs production straight from a
Google Drive queue: it verifies the channel folder, dedupes titles
across the sheet and the Videos folder, renders even when the
laptop/CMS is offline, and saves `<Title> - <TaskID>.mp4` into
`<Channel>/Videos/`. The channel's Google Sheet is the source of
truth (`QUEUED → PROCESSING → COMPLETED`). Claims carry a 45-minute
lease, verified by worker + claim time + lease expiry + per-claim
nonce, and the lease is renewed while the job runs (see below), so a
live job cannot be stolen and a dead job's lease still expires.

Drive setup notes: credentials resolve from env, then saved local
config, then the CMS; the channel target (channel folder, Videos
folder, titles sheet) is resolved once per channel and cached;
sheet state changes are single-row updates, never whole-sheet
rewrites, so concurrent workers never clobber each other's rows.

## 8. Operating notes

- **Memory:** this VM has ~7.7 GB shared RAM. A render needs a
  1500 MB window. If the gate blocks, wait for a window or restart
  the VM before the render — never lower the gate, and never kill
  the runtime to free memory. The memory janitor clears only stale
  `/tmp` scratch, never the active job's files.
- **Stop:** a stop pauses the running job with its work preserved
  (never a cancel). Resume only the job the user names.
- **Health:** `node muse-agent.js doctor` for a full check;
  `node muse-agent.js status` for pairing/connection state.
  The health monitor alerts; it does not restart the daemon on its
  own. The deliberate-stop marker
  (`vidnets-runtime/secure/daemon-stopped-by-user`) stops the
  monitor from auto-starting the daemon — remove it before
  `systemctl start muse-daemon` when the user says go.
- **Tests:** `npm test` runs the JS suite (serial run is the true
  signal; parallel runs flake on timing tests under load).

## What changed in this branch (fix/cms-flow)

CMS job-flow fixes on top of the PDF pipeline (942236d):

- **Drive setup is no longer re-resolved per job.** Credentials and
  channel targets are cached in-process (10-minute TTL), and sheet
  row updates use the known row number instead of re-reading the
  whole sheet. Measured with a 400 ms/call stub harness
  (`tests/drive-setup-timing.test.js`): a repeat delivery setup went
  from 1 CMS call + 3 Drive metadata calls + 1 full-sheet read
  (2,409 ms) to 0 CMS calls + 0 metadata calls + 1 row-range read
  (823 ms). First run per process is unchanged (cold cache).
- **Drive lease renewal.** A job outlives its 45-minute lease, so
  the lease is now renewed on a timer (every lease/3) while the job
  runs — Drive queue jobs and CMS Drive jobs — fingerprint-checked
  (worker + claim time + nonce), so a live job cannot be stolen and
  a dead job's lease still expires. Progress reporting no longer
  carries the renewal as a silent side effect; a failed renewal
  logs a loud warning.
- **CMS-down hardening.** The CMS artifact upload goes through the
  circuit breaker (a dead tunnel gets no file bytes), and the
  pre-upload progress report no longer blocks the Drive upload
  start. Poll loop, heartbeat, breaker, and progress outbox were
  verified sound and left unchanged.
- Full JS suite on this branch: 308/309. The one failure
  (`old-vidnets-removal.test.js`) is pre-existing on the base commit
  too: it asserts on `vidnets/server/cookies.txt` and the repo venv,
  which exist only in a lived-in checkout, not a fresh worktree.
