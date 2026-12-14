# Vidnets SaaS presenter — M2l integration

The Vidnets SaaS presenter skill lives in this repo under `skills/vidnets-saas/`
(copied from the `vidnets-saas` custom skill; the skill itself stays the
source of truth for the locked style rules in `SKILL.md`). It lets the
pipeline generate tech videos with the Vidnets brand presenter in the
**SaaS presenter style only**, as both **Longs** (1920x1080) and
**Shorts** (1080x1920). **The presenter is Vidnets SaaS only —
documentary and 2D Stickman are unchanged from main**: no presenter
opt-in, no presenter-clip voiceover, no spliced presenter segments in
those engines, and a presenter flag on a documentary/stickman job
fails closed.

## How a job selects style + orientation

Style is a job field; orientation is a saas-presenter job field (see `lib/videoStyle.js`). Documentary/stickman keep their pre-existing aspect handling, unchanged:

| Field | Values | Default |
|---|---|---|
| `productionEngine` / `videoStyle` (or `styleProfile.*`, `videoOptions.style`, channel variants) | `documentary`, `2d_stickman`, `saas-presenter` (aliases: `saas`, `vidnets-saas`, `presenter`) | `documentary` |
| `orientation` / `aspect` (saas-presenter jobs only: on the job, `videoOptions`, `saasOptions`, or channel `videoOptions`) | `long` / `16:9` → 1920x1080, `shorts` / `9:16` → 1080x1920 | `long` |

Conflicting or unknown style / orientation values fail closed — the job
is refused instead of rendering under the wrong engine.

## The presenter is SaaS-only

- **saas-presenter jobs** always use the presenter: the video's voice is
  the presenter-clip voice, and he appears on screen at the hook, one
  mid beat, and the CTA (vanishing during motion graphics by intent).
- **documentary / stickman jobs are unchanged from main.** There is no
  presenter opt-in in those engines; `presenter: true` (in any field
  spelling) on a documentary or stickman job is refused (fail closed)
  by `isPresenterEnabled` in `lib/videoStyle.js`, checked in the
  `adapters/video.js` router. `adapters/documentary.js`,
  `adapters/stickman.js`, and `lib/masterManifestGuard.js` are
  byte-identical to main.

## Per-job presenter clips (agent-generated)

Presenter clips are generated per job by the agent, following
`skills/vidnets-saas/SKILL.md` (`media.generate_video` from
`skills/vidnets-saas/presenter/vidnets-presenter.png`, one clip per script
chunk), and placed in the job work dir:

```
<workDir>/presenter-clips/
  hook.mp4 | mid.mp4 | cta.mp4      (or chunk-01.mp4, chunk-02.mp4, ...)
  voiceover.mp3                     (optional: pre-built, sentence-cut)
  presenter-timings.json            (optional: { sentences: [{ text, start, end }] })
```

Rules the pipeline enforces:

- **Natural speed only** — no `atempo` anywhere. Silence is removed
  with `silenceremove`; the voice is never sped up.
- **Shorts framing** — Shorts clips must be AI-generated vertical 9:16
  full-bleed framing. The adapter's framing guard
  (`assertPresenterClipFraming`) refuses a landscape clip on a vertical
  canvas (and vice versa). Never ffmpeg-crop a landscape clip for
  Shorts.
- **No Atlas TTS** in any video that has presenter clips.
- **No `OffthreadVideo`, no `CameraMotionBlur` wrapper** in the
  Remotion projects (the wrapper blanked the last frame of every scene).

Missing clips fail closed with an error that says how to generate them.
The shipped Master / YouTube Policies clips in the projects speak those
videos' scripts and must never stand in for another job's voiceover.

## The SaaS presenter adapter

`adapters/saasPresenter.js` renders `saas-presenter` jobs:

1. Copies the orientation's Remotion project
   (`vidnets-explainer` for Long, `vidnets-explainer-portrait` for
   Shorts) into `<workDir>/saas-presenter-project`.
2. Materializes the job voiceover at `public/audio/voiceover.mp3` and
   the clips at `public/presenter/{hook,mid,cta}.mp4` — the canonical
   paths job compositions must reference.
3. Renders the composition named by `job.saasOptions.composition`
   (default `VidnetsMaster` / `VidnetsMasterPortrait`) with the Remotion
   CLI at concurrency 3, using the seeded Chrome Headless Shell.

Job compositions are written by the agent per the skill's
scene-by-scene storyboard (unique per-scene motion graphics in the
locked Apple glassmorphism style, real UI-kit components where a
sentence needs one). Demo mode (`saasOptions.useShippedDemoAssets`)
renders a shipped composition with shipped assets for smoke-testing
only.

## Shared presenter helpers

`lib/presenter.js` holds the saas-presenter presenter logic: clip
discovery, voiceover build (concat + silenceremove, natural speed),
sentence timings, runtime status, and the Shorts framing guard.
Documentary and stickman do not use it.

## What is in this directory

- `SKILL.md`, `README.md`, `presenter.yaml` — the skill docs and the
  saved Atlas presenter voice (Atlas is for non-presenter narration
  only; presenter videos never use it).
- `presenter/` — the permanent brand presenter image.
- `brand/` — Vidnets logo assets.
- `scripts/` — voiceover/clip build scripts and the Remotion
  port-check patch (run after every `npm install`).
- `references/talking-head-editing.md` — researched talking-head
  editing techniques and the per-scene rules they produced.
- `vidnets-saas-ui-kit/` — the Vidnets SaaS UI kit (raw material for
  real components; `src/` only — its `node_modules` are not committed).
- `vidnets-explainer/` — Long (1920x1080) Remotion project.
- `vidnets-explainer-portrait/` — Shorts (1080x1920) Remotion project.

Excluded from this copy on purpose: per-build `node_modules/`, `out/`,
`work/` (regenerated), and the superseded `references/old-composition/`
and `references/old-thriller/` renders (kept in the skill only).

## Tests

- `tests/video-style-presenter.test.js` — style aliases, saas
  orientation resolution, presenter-is-SaaS-only rejection, TTS-voice
  guard.
- `tests/presenter.test.js` — clip discovery, timings, runtime
  status, and the framing guard on synthetic clips.
