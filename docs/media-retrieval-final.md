# Media retrieval — final system (Nov 30, 2026)

Consolidated from the user's orders 11:44–12:54 PKT, Nov 30, 2026.
This is the single source of truth for the media lane. The WhatsApp
coordinator (f2501553) is implementing it; the main-chat coordinator's
earlier agent-first draft was closed to avoid two agents editing the
same code (its uncommitted work: adapters/documentary.js, WORKER_BRIEF.md,
documentary-media-watchdog.test.js, scripts/proof-skill-media.js,
tests/documentary-skill-media.test.js).

## Goal

Guaranteed videos every time. Media fetching is the key. No stalls,
no graphics-heavy videos, speed with quality.

## Lanes — each powered by its own Muse worker

- **Clips lane:** one dedicated Muse worker fetches + verifies YT clips.
- **Images lane:** one dedicated Muse worker fetches + verifies images.
- **Brain:** Muse drives retrieval (search, pick sources, fix bot
  checks), split into the two workers so it stays smooth.

## Sources — multi-source, never rely on YT alone

- **Clips via yt-dlp**, searched properly from the internet:
  Wikimedia Commons first (720p/1080p, free/reusable), YouTube
  (CC/free-stock AND normal videos — **SKIP major copyright holders,
  they can strike**), Pexels (CDN previews; pages Cloudflare-403),
  plus other providers. Keep researching, adding and verifying
  sources so media never runs short.
- **Images via Muse image search + curl AND direct engines:**
  multiple sources, verified real JPEG/PNG (`file` check).
- Every clip ffprobe-verified, trimmed 8–12s, 1920x1080, 30fps,
  muted. Every source URL recorded.

## Retrieval order per shot

1. Direct engines (tools) are the normal path, within a budget.
2. Budget expires with no result → the Muse agent looks at the
   stalled shot: if throttling → recover it; if downloading/resolving
   (making progress) → let it continue.
3. If clips are short → fall back to **IMAGES** (direct engines +
   Muse search).
4. Graphics only as an absolute last resort (near-zero).

## Throttle-proofing — VM-only (no PC relay, no offloading)

- Fail-fast per attempt (~30s), switch lane in seconds. Never a
  180s burn ending in a graphic.
- Per-host caps, cool-downs, rotation, adaptive concurrency
  (lower on long jobs).
- Dedup cache: a verified clip is never downloaded twice.
- Long jobs must resolve media on time; a shot never waits — it
  moves to a healthy path at once.
- Bot checks are answered by moving to a non-blocking source
  (Wikimedia first), cooling down, reducing volume — never by
  disguising the request. NO `--impersonate chrome`, NO curl-cffi TLS
  impersonation anywhere (user decision 13:13). The error-class
  diagnosis is KEPT: it names the failure (bot-check vs 429 vs
  timeout vs 403 vs cert) and wires it ONLY to safe recoveries.

## Strict agent instructions

The agent MUST deliver verified candidates for every shot, never
return empty, never stall on a general web search before
yt-dlp/image-search, answer on 1–2 verified candidates and move on.

## Render deps

Chrome Headless Shell pre-provisioned/cached — never a mid-render
download behind an approval.

## Real-time recovery — Muse finds it, fixes it, recovers live

The failure class matters more than the retry count. Diagnose the
error, then apply the matching fix in real time:

- **Bot check** ("Sign in to confirm you're not a bot", ytsearch
  timeouts) — NOT a 429 throttle. Cause: datacenter VM, no cookies,
  Python's default TLS fingerprint. **USER DECISION 13:13 — diagnosis
  KEPT, impersonation DROPPED.** The diagnosis names the error; the
  recovery is to move to a non-blocking source (Wikimedia first),
  cool down, reduce volume — never disguise the request. No
  `--impersonate chrome`, no curl-cffi TLS impersonation anywhere.
  (`--no-check-certificates` stays only where the egress proxy's TLS
  chain requires it.)
- **429 throttle** — cool-down + rotation + lower concurrency, never
  hammer retries.
- **Cloudflare 403 (e.g. Pexels pages)** — STOP there, use the clips
  already fetched. Never try to bypass it.
- **Cert errors** — `--no-check-certificates` (egress proxy chain).
- **Timeouts** — fail-fast (~30s), switch lane in seconds.

Avoidance, by design: Wikimedia first, YouTube second, very low
volume (one download each, no playlists/bulk search, 720p or below).

Provisioning: yt-dlp must live in a home-persistent install
(system installs die on VM redeployment) and be verified at
startup. Verified 2026-11-30: repo venv already has yt-dlp
2026.10.26 — no reinstall needed on this VM. curl-cffi is NOT
used (Nov 30 13:13 user decision: no browser impersonation
anywhere); its presence in the venv is incidental, never invoked.

## Proof bar

Full JS suite green + a real media proof run: real clips + images
landing, graphics near-zero, per-shot times measured. If the
throttle window is hot, the proof waits/retries honestly and says so.

## Standing rules preserved

No AI footage. Muse TTS primary. No-template rules. Drive delivery
as-is. Pool ceiling 8. Daemon stays stopped until the fix lands
and the user says go; VE018 (r_mx2v788o364rpu) resumes only on his word.
