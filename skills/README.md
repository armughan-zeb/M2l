# Video production skills

One hierarchy for the isolated M2l production engines. The skill
documents describe the production rules; the adapters are the executable
implementation. A job selects exactly one engine through
`productionEngine` / `videoStyle` (see `lib/videoStyle.js`); conflicting or
unknown styles fail closed instead of rendering under the wrong engine.

| Skill | Job style values | Implementation | Canvas |
|---|---|---|---|
| [Documentary](documentary/SKILL.md) | `documentary` (default) | `adapters/documentary.js`, assets in `one_minute_documentary/` | Job aspect (1920x1080 or 1080x1920) |
| [2D Stickman](stickman/SKILL.md) | `2d_stickman` (`stickman`) | `adapters/stickman.js`, assets in `2d-stickman/` | Wide 1920x1080 or vertical 1080x1920 |
| [Vidnets SaaS](vidnets-saas/SKILL.md) | `saas-presenter` (`saas`, `vidnets-saas`, `presenter`) | `adapters/saasPresenter.js`, `lib/presenter.js`, projects in `skills/vidnets-saas/` | Long 1920x1080 or Shorts 1080x1920 |
| [Adaptive Explainer](adaptive-explainer/SKILL.md) | `adaptive-explainer` | `adapters/adaptiveExplainer.js`, Muse speech and original graphics | Long 1920x1080 or Shorts 1080x1920 |
| [Explainer Video](explainer-video/SKILL.md) | `explainer-video` or `explainer:<style-id>` (132 catalog styles) | `adapters/explainerVideo.js`, engine + styles + previews in `explainer-video/` | Long 1920x1080 or Shorts 1080x1920, duration parameterised (30s default) |

Delivery for every engine: [Drive Delivery](drive-delivery/SKILL.md)
— sheet/pool auto-pick (CMS up or down), lease renewal through
upload and sheet completion, never-timeout resumable upload with
receipt adoption, orphan recovery. Max-attempts and PLANNED rows
stay human/CMS-gated.

The optional shared Production Queue indexes jobs across channel Sheets. Workers verify each job against its channel before claiming. See [Drive Delivery](drive-delivery/SKILL.md) for rollout and recovery.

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

Routing lives in `adapters/video.js`. The Vidnets presenter is SaaS-only:
a presenter flag on a documentary or stickman job is refused. Documentary
and stickman keep their existing media and voice behavior in both modes.
