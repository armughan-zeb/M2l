# Vidnets SaaS presenter — M2l integration

The Vidnets SaaS presenter skill lives in this repo under `vidnets-saas/`
(copied from the `vidnets-saas` custom skill; the skill itself stays the
source of truth for the locked style rules in `SKILL.md`). It lets the
pipeline generate tech videos with the Vidnets brand presenter in **every**
mode — documentary, 2D Stickman, and the new SaaS presenter style — as
both **Longs** (1920x1080) and **Shorts** (1080x1920).

## How a job selects style + orientation

Style and orientation are independent job fields (see `lib/videoStyle.js`):

| Field | Values | Default |
|---|---|---|
| `productionEngine` / `videoStyle` (or `styleProfile.*`, `videoOptions.style`, channel variants) | `documentary`, `2d_stickman`, `saas-presenter` (aliases: `saas`, `vidnets-saas`, `presenter`) | `documentary` |
| `orientation` / `aspect` (on the job, `videoOptions`, `saasOptions`, `documentaryOptions`, `stickmanOptions`, or channel `videoOptions`) | `long` / `16:9` → 1920x1080, `shorts` / `9:16` → 1080x1920 | `long` |

Conflicting or unknown style / orientation values fail closed — the job
is refused instead of rendering under the wrong engine.

## The presenter in every mode

- **saas-presenter jobs** always use the presenter: the video's voice is
  the presenter-clip voice, and he appears on screen at the hook, one
  mid beat, and the CTA (vanishing during motion graphics by intent).
- **documentary / stickman jobs** opt in with `presenter: true` (or
  `videoOptions.presenter`, `documentaryOptions.presenter`,
  `stickmanOptions.presenter`). When enabled:
  - the voiceover is built from the job's presenter clips instead of
    TTS, and
  - the hook / mid / CTA presenter clips are spliced into the finished
    master (video only — the audio underneath IS the presenter-clip
    voiceover, so lip-sync holds).
- Existing jobs without the flag behave exactly as before.

## Per-job presenter clips (agent-generated)

Presenter clips are generated per job by the agent, following
`vidnets-saas/SKILL.md` (`media.generate_video` from
`vidnets-saas/presenter/vidnets-presenter.png`, one clip per script
chunk), and placed in the job work dir:

```
<workDir>/presenter-clips/
  hook.mp4 | mid.mp4 | cta.mp4      (or chunk-01.mp4, chunk-02.mp4, ...)
  voiceover.mp3                     (optional: pre-built, sentence-cut)
  presenter-timings.json            (required for stickman presenter jobs:
                                     { sentences: [{ text, start, end }] })
```

Rules the pipeline enforces:

- **Natural speed only** — no `atempo` anywhere. Silence is removed
  with `silenceremove`; the voice is never sped up.
- **Shorts framing** — Shorts clips must be AI-generated vertical 9:16
  full-bleed framing. The splice refuses a landscape clip on a vertical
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

`lib/presenter.js` is the one place for presenter logic used by all
three engines: clip discovery, voiceover build (concat +
silenceremove), sentence/word timings, stickman `lines.json` /
`words.json` shaping, segment planning (hook / mid / CTA), and the
ffmpeg splice (video-only, audio copied untouched).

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

- `tests/video-style-presenter.test.js` — style aliases, orientation
  resolution, presenter flag, TTS-voice guard.
- `tests/presenter.test.js` — clip discovery, timings, segment
  planning, splice filter graph, and a real end-to-end ffmpeg splice
  on synthetic clips (including the framing-mismatch refusal).
