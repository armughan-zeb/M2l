---
name: stickman
description: M2l 2D Stickman engine — procedural Canvas cartoon scenes, Muse-planned choreography, TTS/SFX mix, headless-Chrome render.
---

# 2D Stickman

Implementation: `adapters/stickman.js`; runtime/assets in `2d-stickman/`
(its own `SKILL.md`/`STYLE.md` remain the detailed studio docs). Select
with `productionEngine` / `videoStyle: 2d_stickman` (alias `stickman`).

## Rules as implemented

- Narration is structured into `script.json` lines, synthesized with
  Muse TTS primary (Edge TTS fallback), phrase captions planned, then
  scenes are choreographed as procedural HTML5 Canvas 2D in
  `src/shots.js` — every narration line tagged with at least one shot.
- All LLM planning/repair (`stickman_script_json`,
  `stickman_shots_plan`, `stickman_shots_repair`) goes through
  compulsory Muse inference; no OpenRouter.
- QA is mandatory before render: Canvas scene check + lint gate, with
  Muse repair attempts on failure.
- SFX cues and an ambience bed are mixed under the voice; rendering is
  1080p (wide 1920x1080 or vertical 1080x1920) through headless Chrome.
- Stage checkpoints (script, audio, plan, QA, mix) are digest-keyed and
  reused across restarts; the finished master carries a
  `video.stickman-manifest.json` provenance sidecar.
- **Presenter**: none. A presenter flag on a stickman job fails closed;
  the presenter belongs to `skills/vidnets-saas/` only.

## Modes (all styles, CMS decides)

Every style renders in exactly one CMS-selected mode:

| Mode | Canvas | Aspect | Accepted values |
|---|---|---|---|
| `long` (default) | 1920x1080 landscape | 16:9 | `long`, `landscape`, `horizontal`, `wide`, `16:9` |
| `shorts` | 1080x1920 portrait | 9:16 | `shorts`, `short`, `portrait`, `vertical`, `reel`, `9:16` |

CMS sends the mode as `orientation`, `mode`, `format`, or `aspect`
(or explicit `width`+`height` = 1920x1080 / 1080x1920), at job level
or under `videoOptions` / the style's options / channel options.
No mode field = `long` (historical behavior). Conflicting or unknown
values fail closed — a shorts job never silently renders landscape.
Resolution: `resolveVideoMode` in `lib/videoStyle.js`; the manifest
and render meta record `mode`/`orientation`/`aspect`/`width`/`height`.

Stickman specifics: `shorts` = reel profile / vertical format
(1080x1920), `long` = wide/long profile (1920x1080); Canvas scenes
adapt via W/H in both modes.
