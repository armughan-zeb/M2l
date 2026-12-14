---
name: vidnets-saas-video
description: >-
  Create Vidnets Studio SaaS explainer and product demo videos in Remotion using the
  labeled Vidnets UI Component Kit ([UI-00] through [UI-17]), including the Vidnets
  Studio presenter visual. Use whenever an agent needs to build a Vidnets feature
  spotlight, launch trailer, or 60-second SaaS explainer.
---

# Vidnets SaaS Video Builder

Build high-craft Remotion explainer and product demo videos for **Vidnets Studio** using the labeled UI component library in `vidnets-saas-ui-kit/` (bundled in `./resources/vidnets-saas-ui-kit/`).

## Attached Brand & Studio Assets (`resources/vidnets-saas-ui-kit/assets/`)

- **Presenter Host Visual**: `assets/presenter/vidnets-presenter.jpg` (rendered via `[UI-13] VidnetsPresenterCard`)
- **Logo Mark**: `assets/brand/vidnets-icon-glow.png`
- **6 Visual Engine Thumbnails**: `assets/cards/` (`documentary.jpg`, `doodle-verse.jpg`, `2d-doodle.jpg`, `map-animation.jpg`, `stickman.jpg`, `minecraft.jpg`)
- **Offline Fonts**: `assets/fonts/` (`PlusJakartaSans`, `JetBrainsMono`)
- **Synchronized UI SFX**: `assets/audio/` (`whoosh_soft.wav`, `impact_soft.wav`, `data_tick.wav`, `typing_burst.wav`, `reveal_chime.wav`)

## Labeled Vidnets UI Components (`[UI-00]` – `[UI-17]`)

Consult [CATALOG.md](./resources/vidnets-saas-ui-kit/CATALOG.md) for full prop signatures:

- `[UI-00]` `VidnetsBackdrop` — Static obsidian glow + white feathered grid (render **outside** `<CameraMotionBlur>`).
- `[UI-01]` `VidnetsPromptBar` — Glowing script/topic bar with typewriter, snap-cut zoom, and caret follow pan.
- `[UI-02]` `VidnetsStyleCarousel` — 3D coverflow carousel of Vidnets's 6 production engines.
- `[UI-02B]` `VidnetsStyleGridModal` — 6-card style picker modal (`#videoStyleModal`).
- `[UI-03]` `VidnetsSpeechAnalyzer` — Whisper word-level highlight sweep, voice waveform, and semantic beat tags.
- `[UI-04]` `VidnetsManifestBuilder` — Staggered `SemanticEditManifest` pipeline builder.
- `[UI-05]` `VidnetsStudioWindow` — Desktop Studio v1 window shell with sidebar inspector and viewport slot.
- `[UI-06]` `VidnetsTimelineTrack` — Multi-track production timeline (`Video + Motion`, `Kokoro Voice`, `SFX + Score`) with scrubbing playhead.
- `[UI-07]` `VidnetsKineticPreview` — Documentary preview stage with Ken Burns motion, animated KPI count-up, and word-highlighted captions.
- `[UI-08]` `VidnetsAuthLanding` — Sign-in card with Google OAuth, `Purchase Lifetime Pro — $149`, backend phase bar, and live Boot Log.
- `[UI-09]` `VidnetsRenderQueue` — Background render queue job cards (`Completed`, `Rendering`, `Queued`).
- `[UI-10]` `VidnetsAgentCliPanel` — `VIDNETS_AGENT.cmd` headless automation CLI terminal.
- `[UI-11]` `VidnetsPillarCards` — `CREATE · SCALE · AUTOMATE` (`10×`, `4K`, `$149`) hero metric cards.
- `[UI-12]` `VidnetsCrossMaskOutro` — White cross-mask `+` shutter converging into the Vidnets Studio Lifetime Pro CTA lockup.
- `[UI-13]` `VidnetsPresenterCard` — Studio host / PIP presenter frame using `assets/presenter/vidnets-presenter.jpg`.
- `[UI-14]` `VidnetsSettingsPanel` — Video Settings & Captions inspector (`#videoSettingsModal`).
- `[UI-15]` `VidnetsProjectsGallery` — Projects gallery & export player cards (`#section-gallery`).
- `[UI-16]` `VidnetsEditorialOverlays` — Documentary motion-graphics showcase (`AdaptiveChart`, `QuoteCard`, `AnimatedMap`, `ChapterTitle`).
- `[UI-17]` `VidnetsSfxAudioBed` — Drop-in synchronized SFX cue scheduler (`whoosh_soft`, `data_tick`, `impact_soft`, `reveal_chime`).

## How Any Agent Can Build a Vidnets SaaS Video

1. **Copy Essential Assets**: Copy `resources/vidnets-saas-ui-kit/assets/` (`brand/`, `presenter/`, `cards/`, `fonts/`, `audio/`) into your Remotion project's `public/` directory.
2. **Compose Timeline**:
   - Place `<VidnetsBackdrop whiteTransitionStart={...} />` outside `<CameraMotionBlur>`.
   - Wrap `<TransitionSeries>` in `<CameraMotionBlur shutterAngle={190} samples={6}>`.
   - Connect scenes with `slide({direction: 'from-right'})` and `linearTiming({durationInFrames: 30, easing: Easing.inOut(Easing.cubic)})`.
   - Use `<VidnetsPresenterCard />` (`[UI-13]`) for studio host intros or corner PIP overlays, and `[UI-01]`..`[UI-17]` for UI walkthroughs.
3. **Verify & Render**:
   - Run `npx tsc --noEmit`
   - Render keyframe stills (`npx remotion still <CompId> out/check.png --frame=...`) and visually inspect them
   - Render final MP4 (`npx remotion render <CompId> out/vidnets.mp4 --codec=h264 --crf=16`)
