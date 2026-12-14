---
name: saas-demo-remotion
description: >-
  Create high-craft Remotion SaaS product demos and explainer videos (1080p or 4K, 30fps)
  with a shared static backdrop, continuous same-direction slide pans, global CameraMotionBlur,
  snap-cut search/prompt typing, 3D coverflow card carousels, and cross-mask shutter outros.
  Use when the user asks to build a Remotion SaaS explainer, product launch video, or motion-blurred UI demo.
---

# SaaS Demo — Remotion Animator

Build broadcast-grade SaaS product demos and 60-second explainers in Remotion using a shared static backdrop, continuous leftward slide transitions, and physically accurate `CameraMotionBlur`.

Starter template included at [resources/saas-demo/](./resources/saas-demo/README.md).
For Vidnets-specific SaaS videos using labeled Vidnets Studio UI components (`[UI-00]` through `[UI-12]`), see the companion `vidnets-saas-video` skill and `vidnets-saas-ui-kit/`.

## Core Architecture Rules (Critical)

1. **Static Backdrop Outside `TransitionSeries` and `CameraMotionBlur`**:
   - Keep the dark radial gradient backdrop (and any cross-fading white/grid backdrop) **outside** `<CameraMotionBlur>` and `<TransitionSeries>`.
   - Foreground scenes slide across the fixed backdrop (`slide({direction: 'from-right'})`), while backdrop mood shifts cross-fade via `interpolate(frame, ...)` so the background never slides or blurs.

2. **Global `<CameraMotionBlur>` Gotcha**:
   - `<CameraMotionBlur shutterAngle={200} samples={10}>` **only blurs motion computed via `useCurrentFrame()` inside its subtree**.
   - Never lift scene animation values (carousel rotation `theta`, zoom, pan, or shutter offset) outside the wrapper and pass them as props, or motion blur silently disappears.
   - Use `samples={4}` (or `1` when debugging stills) for fast draft renders and `samples={10}` for final delivery. Note that motion blur is inter-frame and only visible during playback or in rendered frames/video, not when scrubbing static frames in Studio.

3. **Continuous Motion & Transitions**:
   - Use `linearTiming({durationInFrames: TRANSITION, easing: Easing.inOut(Easing.cubic)})` with `slide({direction: 'from-right'})` across all transitions so the video feels like one continuous leftward camera sweep.
   - Avoid CSS `filter: blur(...)` on large animated/rescaling boxes (causes visible Chromium distortion and banding). Use pure multi-stop `radial-gradient(...)` instead for soft ambient glows.
   - Avoid scaling `borderRadius` proportionally to a shrinking container width (a square turns into a circle); keep corner radius fixed (e.g. `16px`).
   - When starting an eased animation after a `HOLD_FRAMES` plateau, use `Easing.inOut(Easing.cubic)` instead of `Easing.out(...)` to avoid a velocity discontinuity jolt at the hold boundary.

## Standard Scene Grammar

The starter template ([resources/saas-demo/](./resources/saas-demo/)) provides three foundational scenes in `src/scenes/`:

1. **Glowing Prompt / Search Bar (`SearchBar.tsx`)**:
   - Stadium pill with gradient border, multi-stop radial ambient bleed, simulated typing with blinking caret.
   - Slow camera drift -> hard `CUT_FRAME` snap-cut to close-up -> continuous horizontal pan tracking the caret through the end of the scene.
2. **Coverflow Carousel (`Carousel.tsx`)**:
   - Data-driven `CARDS` array arranged on a 3D-projected ellipse (`Math.sin(a) * RADIUS_X`, `depth = Math.cos(a)`).
   - Fast start with `Easing.out(Easing.poly(4))` decelerating to a complete stop right before the transition out so `CameraMotionBlur` tapers naturally to zero.
3. **Cross-Mask Outro (`CrossMask.tsx`)**:
   - White backdrop with a softly scaled radial-feathered grid (`FeatheredGrid`).
   - Center showcase square framed by four thin light-gray lines that hold briefly (`HOLD_FRAMES`) and converge (`Easing.inOut(cubic)`) into a `+` shutter, revealing a crisp final brand lockup or CTA.

For longer explainers (e.g. 60 seconds / 1800 frames @ 30fps), interleave additional product scenes (KPI metric cards, multi-panel UI walkthroughs, pipeline step animations, audio/SFX beds) inside the same `<TransitionSeries>` while obeying `TOTAL_DURATION = sum(scenes) - (N - 1) * TRANSITION`.

## Project Setup & Rendering Steps

1. Copy `./resources/saas-demo/` into a clean workspace directory (e.g. `<project>/`).
2. Customize `src/theme.ts` (colors, fonts, tokens) and `src/Root.tsx` (1080p `1920x1080` or 4K `3840x2160`, `fps={30}`).
3. Install dependencies:
   ```bash
   npm install
   ```
4. Preview interactively or render stills to verify composition before full render:
   ```bash
   npx remotion still SaasDemo out/check.png --frame=90
   npx remotion render SaasDemo out/video.mp4 --codec=h264 --crf=16
   ```
5. Visually inspect rendered keyframe stills to check typography, spacing, contrast, and zero overlap.
