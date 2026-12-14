# Vidnets Studio — 1-Minute SaaS Explainer (Remotion)

60-second (1800 frames @ 30fps, 1920x1080) SaaS product explainer built with the `saas-demo-remotion` skill architecture:

1. **Hook & Glowing Prompt Bar (`src/scenes/HookPrompt.tsx`)** — 9.0s
2. **Semantic Editorial Brain (`src/scenes/PipelineScene.tsx`)** — 12.0s
3. **3D Style Coverflow Carousel (`src/scenes/StyleCarousel.tsx`)** — 11.0s
4. **Remotion Studio & Multi-Track Timeline (`src/scenes/StudioPreview.tsx`)** — 12.0s
5. **Create · Scale · Automate Pillars (`src/scenes/ScaleAutomate.tsx`)** — 11.0s
6. **White Cross-Mask Shutter & CTA Lockup (`src/scenes/CrossMaskOutro.tsx`)** — 10.0s

All foreground scenes and slide transitions live inside a single `<CameraMotionBlur>` subtree over a shared static backdrop (`src/Main.tsx`), accompanied by a 60s background score and synchronized UI/transition SFX (`public/audio/`).

## Commands

```bash
npm install
npm run studio
npm run render
```
