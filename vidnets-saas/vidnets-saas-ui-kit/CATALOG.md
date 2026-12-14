# Vidnets SaaS UI Component Catalog

Every component below is motion-blur safe (`useCurrentFrame()` runs inside the component subtree) and styled with `vidnetsTokens` (`src/theme.ts`).

| Label | Component | Category | Mirrors Real App Surface | Motion Blur Safe |
| :--- | :--- | :--- | :--- | :--- |
| `[UI-00]` | `VidnetsBackdrop` | Backdrop / Stage | Landing obsidian radial + white feathered grid | Outside `<CameraMotionBlur>` |
| `[UI-01]` | `VidnetsPromptBar` | Input / Hero Hook | Script / topic creation bar | Yes (snap-cut + pan inside) |
| `[UI-02]` | `VidnetsStyleCarousel` | Style Showcase | 6 Vidnets production engines (3D coverflow) | Yes (`theta` inside subtree) |
| `[UI-02B]` | `VidnetsStyleGridModal` | Style Picker Modal | `#videoStyleModal` + `#videoStyleGrid` | Yes |
| `[UI-03]` | `VidnetsSpeechAnalyzer` | Editorial Brain | Whisper word-level timing + waveform | Yes |
| `[UI-04]` | `VidnetsManifestBuilder` | Editorial Brain | `SemanticEditManifest` pipeline builder | Yes |
| `[UI-05]` | `VidnetsStudioWindow` | Desktop App Shell | Main Vidnets Studio v1 topbar + sidebar | Yes |
| `[UI-06]` | `VidnetsTimelineTrack` | Multi-Track Editor | `#productionTimeline` + SFX cues + playhead | Yes |
| `[UI-07]` | `VidnetsKineticPreview` | Documentary Stage | `StatCard` + `WordHighlighter` + Ken Burns | Yes |
| `[UI-08]` | `VidnetsAuthLanding` | Onboarding / Auth | `src/landing.html` (Google Auth + `$149` + Boot Log) | Yes |
| `[UI-09]` | `VidnetsRenderQueue` | Background Queue | `#section-queue` + `#queueCardsContainer` | Yes |
| `[UI-10]` | `VidnetsAgentCliPanel` | Local Agent CLI | `VIDNETS_AGENT.cmd` headless terminal | Yes |
| `[UI-11]` | `VidnetsPillarCards` | Value Proposition | `CREATE · SCALE · AUTOMATE` (`10×`, `4K`, `$149`) | Yes |
| `[UI-12]` | `VidnetsCrossMaskOutro` | Outro / CTA | Cross-mask `+` shutter & Lifetime Pro lockup | Yes |
| `[UI-13]` | `VidnetsPresenterCard` | Presenter / Host | Studio presenter frame / PIP (`presenter/vidnets-presenter.jpg`) | Yes |
| `[UI-14]` | `VidnetsSettingsPanel` | Video Settings | `#videoSettingsModal` (Aspect, Kokoro, Captions, Ducking) | Yes |
| `[UI-15]` | `VidnetsProjectsGallery` | Projects & Exports | `#section-gallery` + `#projectPreviewPanel` | Yes |
| `[UI-16]` | `VidnetsEditorialOverlays` | Motion Graphics | `AdaptiveChart`, `QuoteCard`, `ChapterTitle`, `AnimatedMap` | Yes |
| `[UI-17]` | `VidnetsSfxAudioBed` | Audio / SFX Layer | Synced `whoosh_soft`, `data_tick`, `impact_soft`, `reveal_chime` | Yes |

## Essential Assets (`assets/`)

- `assets/brand/vidnets-icon-glow.png` — Vidnets Studio logo mark
- `assets/presenter/vidnets-presenter.jpg` — Studio AI presenter host visual
- `assets/cards/*.jpg` — All 6 style thumbnails (`documentary`, `doodle-verse`, `2d-doodle`, `map-animation`, `stickman`, `minecraft`)
- `assets/fonts/` — Offline `PlusJakartaSans` + `JetBrainsMono` TTF fonts
- `assets/audio/` — Synchronized UI & transition `.wav` SFX cues

## Quick Usage Pattern (for Agents)

1. Copy `vidnets-saas-ui-kit/assets/` contents (`brand/`, `presenter/`, `cards/`, `fonts/`, `audio/`) into your Remotion project's `public/` directory.
2. Render `<VidnetsBackdrop whiteTransitionStart={...} />` **outside** `<CameraMotionBlur>`.
3. Wrap `<TransitionSeries>` in `<CameraMotionBlur shutterAngle={190} samples={6}>` and compose scenes using `slide({direction: 'from-right'})` with `linearTiming({durationInFrames: 30, easing: Easing.inOut(Easing.cubic)})`.
4. Drop any `[UI-01]`..`[UI-17]` components inside each `<TransitionSeries.Sequence>` and customize via typed props.
