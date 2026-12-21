# Explainer Video (slim vendor in M2l)

132 deterministic Three.js/Canvas explainer styles (Vox, Kurzgesagt, Fern,
3Blue1Brown, LEMMiNO, TED-Ed, Mac Mave, SaaS/CLI/Shorts, …), vendored slim
from [doorlessai/explainer-video](https://github.com/doorlessai/explainer-video)
(MIT, see `LICENSE`). Upstream `docs/` (208MB previews/gallery) and
`node_modules` are excluded; everything needed to author + render is here:

| Path | What |
|---|---|
| `styles/<style-id>/` | `STYLE.md` + `style.json` + `demo/index.html` for all 132 styles |
| `previews/<style-id>.webp` | Compressed preview card per style (always available) |
| `core/` | Render engine: `build-film.mjs`, `render/` (readcheck, renderer), `runtime/`, `audio/` |
| `scripts/extract-reference-frames.mjs` | 8 reference frames + contact sheet from a style demo (cached, gitignored) |
| `../skills/explainer-video/SKILL.md` | Workflow + Armughan's mandatory production rules |

## Setup (per worker)

```bash
npm --prefix explainer-video install   # playwright-core + three; node_modules gitignored
```

Needs Node 20+, Chromium (headless), ffmpeg, Python 3.

## Quality pipeline (mandatory, see skill)

8-frame reference → 5–8 acts → narration first (Muse TTS, silence removed) →
deterministic scene authoring, match materials not markers (real geo/photo/
screenshot assets) → readcheck both aspects → render → -14 LUFS mix, captions
→ side-by-side ref-vs-output contact sheet delivered with the video.

## Modes: long/short, landscape/portrait

- Long landscape: `16:9`, 1920×1080. Short portrait: `9:16`, 1080×1920.
- Duration parameterised: 30s default, `--duration <sec>` (60/90s longs fine;
  author the scene at target duration).
- CMS naming: `videoStyle: "explainer-video"` + `explainerOptions.styleId`,
  or single value `videoStyle: "explainer:<style-id>"`; mode via the usual
  `orientation|mode|format|aspect` fields. Unknown style/mode fails closed
  (`lib/videoStyle.js`); rendering routes via `adapters/explainerVideo.js`.

```bash
node explainer-video/scripts/extract-reference-frames.mjs vox-halftone
node explainer-video/core/build-film.mjs vox-halftone --aspect 16:9 --duration 30 --out out/vox.mp4
node explainer-video/core/build-film.mjs vox-halftone --aspect 9:16 --duration 30 --out out/vox-short.mp4
node explainer-video/core/render/readcheck.mjs vox-halftone --aspect both
node explainer-video/core/cli.mjs list
```
