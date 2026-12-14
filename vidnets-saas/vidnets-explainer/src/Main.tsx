// Vidnets Master 1.0x -- talking-head rebuild, natural speed. One
// continuous voiceover (presenter-clip audio, 27.63 s: NO speed change --
// the 1.1x atempo disturbed the presenter -- only silence removed with
// silenceremove at -45 dB) runs over the whole video; the presenter
// appears on screen for attention at hook, mid beat, and CTA only -- never
// as picture-in-picture during graphics (that was an intentional choice).
// PACING RULE: no gap over 0.05 s between sentences in the voiceover
// (silencedetect at -45 dB finds zero silences >= 0.10 s); no scene longer
// than 5 s except the CTA; hard motion cuts; a pattern interrupt at least
// every 3-5 s (zoom punch, caption pop, new layout, or sound hit).
// Scene boundaries in frames, from the energy-measured 1.0x timings
// (src/motion/timings.ts): S1+S2 0, S3 126, S4 194, S5 295, S6 382,
// S7 436, S8 514, S9 605, S10 664, S11+S12 700, S13+S14 737, outro 827.
// Voice ends frame 827; outro lockup holds 15 frames (0.50 s) and ends.
// Presenter clips were re-cut at WORD boundaries at 1.0x
// (scripts/build_presenter_clips_100.py) so the mouth matches the natural
// voice while he is visible. No TransitionSeries: hard cuts.
// Presenter clips play through plain Video, never OffthreadVideo (its
// proxy fetch failed twice at frame 137 on this VM). No CameraMotionBlur:
// its <Freeze> renders each scene at frame+0.47, which falls past every
// <Sequence>'s endThreshold on the scene's last frame -- 10 black frames,
// one per cut, in the 41 s Master (verified 2026-12-13).
import React from 'react';
import { AbsoluteFill, Audio, Sequence, interpolate, staticFile, useCurrentFrame } from 'remotion';
import {
  BeatScene,
  CrossOutScene,
  DocPreviewScene,
  OneClickScene,
  OutroScene,
  PipelineScene,
  PresenterScene,
  PromptBarScene,
  RulerScene,
  StylePickerScene,
} from './motion/scenes';
import { WORDS_CTA, WORDS_HOOK, WORDS_MID } from './motion/timings';

export const FPS = 30;
export const TOTAL_DURATION = 842; // 28.07 s at 30 fps

const CUTS = [126, 194, 295, 382, 436, 514, 605, 664, 700, 737, 827];

export const Main: React.FC = () => {
  const frame = useCurrentFrame();
  const musicVol = interpolate(frame, [0, 30, 812, 842], [0, 0.14, 0.14, 0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  return (
    <AbsoluteFill style={{ background: '#050508' }}>
      {/* The one voice: presenter-clip audio at natural speed, silence removed. */}
      <Audio src={staticFile('audio/voiceover-100.mp3')} />
      <Audio src={staticFile('audio/modern_cinematic.mp3')} volume={musicVol} />

      {/* Whoosh on every motion cut, kept below the voiceover. */}
      {CUTS.map((f) => (
        <Sequence key={f} from={f} durationInFrames={30}>
          <Audio src={staticFile('audio/whoosh_soft.wav')} volume={0.2} />
        </Sequence>
      ))}
      {/* Pipeline step ticks: cut / voice / captions / music. */}
      {[514, 550, 570, 590].map((f) => (
        <Sequence key={f} from={f} durationInFrames={20}>
          <Audio src={staticFile('audio/data_tick.wav')} volume={0.22} />
        </Sequence>
      ))}
      {/* Impact on the one-click slam and the outro lockup. */}
      <Sequence from={386} durationInFrames={30}>
        <Audio src={staticFile('audio/impact_soft.wav')} volume={0.3} />
      </Sequence>
      <Sequence from={827} durationInFrames={15}>
        <Audio src={staticFile('audio/reveal_chime.wav')} volume={0.32} />
      </Sequence>

      <Sequence from={0} durationInFrames={126}>
        <PresenterScene
          clip="presenter/hook-100.mp4"
          words={WORDS_HOOK}
          total={126}
          chapter="01 · THE HOOK"
          punchAt={[8, 29, 102]}
        />
      </Sequence>
      <Sequence from={126} durationInFrames={68}>
        <PromptBarScene total={68} />
      </Sequence>
      <Sequence from={194} durationInFrames={101}>
        <DocPreviewScene total={101} />
      </Sequence>
      <Sequence from={295} durationInFrames={87}>
        <StylePickerScene total={87} />
      </Sequence>
      <Sequence from={382} durationInFrames={54}>
        <OneClickScene total={54} />
      </Sequence>
      <Sequence from={436} durationInFrames={78}>
        <PresenterScene
          clip="presenter/mid-100.mp4"
          words={WORDS_MID}
          total={78}
          chapter="06 · THE ENGINE"
          punchAt={[21, 60]}
        />
      </Sequence>
      <Sequence from={514} durationInFrames={91}>
        <PipelineScene total={91} />
      </Sequence>
      <Sequence from={605} durationInFrames={59}>
        <RulerScene total={59} />
      </Sequence>
      <Sequence from={664} durationInFrames={36}>
        <BeatScene total={36} />
      </Sequence>
      <Sequence from={700} durationInFrames={37}>
        <CrossOutScene total={37} />
      </Sequence>
      <Sequence from={737} durationInFrames={90}>
        <PresenterScene
          clip="presenter/cta-100.mp4"
          words={WORDS_CTA}
          total={90}
          chapter="11 · THE ASK"
          punchAt={[36, 78]}
        />
      </Sequence>
      <Sequence from={827} durationInFrames={15}>
        <OutroScene total={15} />
      </Sequence>
    </AbsoluteFill>
  );
};
