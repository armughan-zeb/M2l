// Vidnets Master — PORTRAIT (1080x1920, 9:16), 1.0x re-edit, v3.
// The presenter clips are AI-generated in vertical 9:16 (720x1280) and fill
// the whole frame with objectFit cover — no letterbox, no contained box.
// Same script, same presenter, same locked style, same one matched voice.
// Voiceover (public/audio/voiceover-100-v3.mp3, 29.25 s) is the presenter-
// clip track rebuilt from the RESTORED v2 voiceover (39.49 s:
// public/audio/voiceover-restored-v2.mp3 — chunks 1/4/6 from the new
// portrait clips, chunks 2/3/5 from the verified old clips, joined with no
// silence gaps) stripped of ALL silence with silenceremove at 1.0x speed.
// NO atempo, NO speed change: the user said 1.1x disturbed the presenter,
// so the voice stays at its natural speed and pitch. v3 fixes the one gap
// in v1: "Pick a style." is SPOKEN (spliced clean from the original
// chunk-3 clip, 0.30-1.13 s, verified by transcription as exactly "Pick a
// style."), so the full 78-word script plays in order. Scene cuts sit on
// the final 1.0x track's own Whisper starts (work/scene-plan-v3.json): the
// silence map ran ~0.4 s early for the second half (silenceremove left
// some detected silence in place), so boundaries use the final track's
// measured word starts, not the map. No scene longer than 5 s. Hard cuts
// only, outro hold 0.5 s. Presenter clips are the word-cut 1.0x v3 versions
// (public/presenter/{hook,mid,cta}-100-v3.mp4) built by
// scripts/build_presenter_clips_100_v3.py so the mouth matches the natural-
// speed voice with no silences. Presenter clips play through plain Video,
// never OffthreadVideo. NO CameraMotionBlur: its internal <Freeze> blanked
// the last frame of every scene (verified in the landscape fast re-edit).
import React from 'react';
import { AbsoluteFill, Audio, Sequence, interpolate, staticFile, useCurrentFrame } from 'remotion';
import {
  DocPreviewScene,
  HookTitleScene,
  KineticScene,
  OneClickScene,
  OutroScene,
  PipelineScene,
  PresenterScene,
  PromptBarScene,
  StyleCardsScene,
} from './motion/scenes';

export const FPS = 30;
// Voiceover sentence starts in the final 1.0x track (s): 0 / 2.08 / 3.60 /
// 5.60 / 8.78 / 12.28 / 13.82 / 16.88 / 20.94 / 22.90 / 25.48 / 27.44;
// voice ends 29.25 s. Total 892 frames = 29.73 s at 30 fps (incl. 0.5 s outro).
export const TOTAL_DURATION = 892; // 29.73 s at 30 fps

// Scene start frames: HOOK 0, HOOKTITLE 62, PROMPT 108, DOC 168, STYLES 263,
// ONECLICK 368, MID 414, PIPELINE 506, RULER 628, BEAT 687, CTA 764,
// CTAKINETIC 823, OUTRO 877.
const CUTS = [62, 108, 168, 263, 368, 414, 506, 628, 687, 764, 823, 877];

export const Main: React.FC = () => {
  const frame = useCurrentFrame();
  const musicVol = interpolate(frame, [0, 30, 847, 892], [0, 0.14, 0.14, 0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  return (
    <AbsoluteFill style={{ background: '#050508' }}>
      {/* The one voice: presenter-clip audio at natural 1.0x speed, no silence, continuous over every scene. */}
      <Audio src={staticFile('audio/voiceover-100-v3.mp3')} />
      <Audio src={staticFile('audio/modern_cinematic.mp3')} volume={musicVol} />

      {/* Whoosh on every motion cut, kept below the voiceover. */}
      {CUTS.map((f) => (
        <Sequence key={f} from={f} durationInFrames={30}>
          <Audio src={staticFile('audio/whoosh_soft.wav')} volume={0.2} />
        </Sequence>
      ))}
      {/* Pipeline step ticks. */}
      {[516, 541, 566, 591].map((f) => (
        <Sequence key={f} from={f} durationInFrames={20}>
          <Audio src={staticFile('audio/data_tick.wav')} volume={0.22} />
        </Sequence>
      ))}
      {/* Impact on the one-click slam and the outro lockup. */}
      <Sequence from={372} durationInFrames={30}>
        <Audio src={staticFile('audio/impact_soft.wav')} volume={0.3} />
      </Sequence>
      <Sequence from={877} durationInFrames={15}>
        <Audio src={staticFile('audio/reveal_chime.wav')} volume={0.32} />
      </Sequence>

      <Sequence from={0} durationInFrames={62}>
        <PresenterScene clip="presenter/hook-100-v3.mp4" headline={['Your', 'next', 'video', 'is', 'already', 'written.']} total={62} />
      </Sequence>
      <Sequence from={62} durationInFrames={46}>
        <HookTitleScene total={46} />
      </Sequence>
      <Sequence from={108} durationInFrames={60}>
        <PromptBarScene total={60} />
      </Sequence>
      <Sequence from={168} durationInFrames={95}>
        <DocPreviewScene total={95} />
      </Sequence>
      <Sequence from={263} durationInFrames={105}>
        <StyleCardsScene total={105} />
      </Sequence>
      <Sequence from={368} durationInFrames={46}>
        <OneClickScene total={46} />
      </Sequence>
      <Sequence from={414} durationInFrames={92}>
        <PresenterScene clip="presenter/mid-100-v3.mp4" headline={['It', 'writes', 'the', 'shots,', 'finds', 'the', 'footage,']} total={92} />
      </Sequence>
      <Sequence from={506} durationInFrames={122}>
        <PipelineScene total={122} />
      </Sequence>
      <Sequence from={628} durationInFrames={59}>
        <KineticScene total={59} lines={[['Every', 'scene', 'timed'], ['to', 'the', 'words.']]} accentWord="words" variant="ruler" />
      </Sequence>
      <Sequence from={687} durationInFrames={77}>
        <KineticScene
          total={77}
          lines={[['Every', 'cut', 'on', 'the', 'beat.'], ['Nothing', 'boring.', 'Nothing', 'wasted.']]}
          accentWord="beat"
          variant="beat"
        />
      </Sequence>
      <Sequence from={764} durationInFrames={59}>
        <PresenterScene clip="presenter/cta-100-v3.mp4" headline={['Create,', 'scale,', 'automate.']} total={59} />
      </Sequence>
      <Sequence from={823} durationInFrames={54}>
        <KineticScene total={54} lines={[['Try', 'Vidnets', 'Studio'], ['today.']]} accentWord="today" variant="cta" />
      </Sequence>
      <Sequence from={877} durationInFrames={15}>
        <OutroScene total={15} />
      </Sequence>
    </AbsoluteFill>
  );
};
