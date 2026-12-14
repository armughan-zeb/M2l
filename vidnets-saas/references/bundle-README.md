# Vidnets SaaS UI Kit, Presenter Asset & Explainer Bundle

Complete, zero-junk package containing everything needed for any agent or developer to build and render Vidnets Studio SaaS videos in Remotion.

## Structure
- `skills/` & `.agents/skills/vidnets-saas-video/` — Antigravity skills (`vidnets-saas-video/SKILL.md` + `saas-demo-remotion/SKILL.md`).
- `vidnets-saas-ui-kit/` — All 19 labeled UI components (`[UI-00]` through `[UI-17]`), `CATALOG.md`, `vidnetsTokens`, and essential assets:
  - `assets/brand/vidnets-icon-glow.png` (Vidnets logo)
  - `assets/presenter/vidnets-presenter.jpg` (Studio presenter image)
  - `assets/cards/*.jpg` (all 6 production style thumbnails)
  - `assets/fonts/` (`PlusJakartaSans-Regular.ttf`, `PlusJakartaSans-Bold.ttf`, `JetBrainsMono-Bold.ttf`)
  - `assets/audio/` (`modern_cinematic.mp3` + 5 UI/transition `.wav` SFX cues)
- `vidnets-explainer/` — Working 60-second Vidnets SaaS explainer Remotion project wired to `@vidnets/ui-kit`.

## Quickstart
1. Copy `vidnets-saas-ui-kit/assets/*` into `vidnets-explainer/public/`.
2. Run `cd vidnets-explainer && npm install && npm run render`.
