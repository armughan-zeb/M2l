// YoutubePolicies2027 -- NEW composition, NOT a re-edit of VidnetsMaster.
// "YouTube New Policies 2027 Explained -- secure your channel from
// demonetization." 34 scenes, 3702 frames (123.40 s at 30 fps).
// One continuous presenter-clip voiceover
// (public/audio/voiceover-youtube-2027.mp3, 122.91 s, natural speed, all
// silence removed) runs over the whole video; the presenter appears on
// screen for attention at the hook (scenes 01-02), the mid beat (scene 12,
// the activity test) and the CTA (scenes 33-34) only -- never as
// picture-in-picture during graphics. Hard cuts only; no scene over 5 s.
// No CameraMotionBlur, no OffthreadVideo (plain Video for presenter).
// Scene boundaries from the energy-measured voiceover timings
// (src/motion/timings-yp27.ts / work/yp27/plan-yp27.json).
import React from 'react';
import { AbsoluteFill, Audio, Sequence, interpolate, staticFile, useCurrentFrame } from 'remotion';
import { OutroScene, PresenterScene } from './motion/scenes';
import {
  YpAct1mScene,
  YpAct2vidScene,
  YpAct5shScene,
  YpAffectsScene,
  YpAiOkScene,
  YpAiTmplScene,
  YpAppealAScene,
  YpAppealBScene,
  YpBarScene,
  YpDash8kScene,
  YpDiscloseScene,
  YpFix1Scene,
  YpFix2AScene,
  YpFix2BScene,
  YpInauthAScene,
  YpInauthBScene,
  YpKeepScene,
  YpPoolAScene,
  YpPoolBScene,
  YpRealAScene,
  YpRealBScene,
  YpRecordsScene,
  YpReusedAScene,
  YpReusedBScene,
  YpRoadmapScene,
  YpShorts20mScene,
  YpStrikesAScene,
  YpStrikesBScene,
  YpTermsScene,
} from './motion/youtube-policies';
import {
  WORDS_YP27_HOOK_A,
  WORDS_YP27_HOOK_B,
  WORDS_YP27_MID,
  WORDS_YP27_CTA_A,
  WORDS_YP27_CTA_B,
} from './motion/timings-yp27';

export const FPS_YP27 = 30;
export const TOTAL_DURATION_YP27 = 3702; // 123.40 s at 30 fps

const CUTS_YP27 = [145, 248, 351, 450, 533, 676, 800, 927, 1041, 1176, 1320, 1463, 1552, 1619, 1704, 1798, 1886, 1947, 2058, 2162, 2221, 2326, 2373, 2511, 2587, 2670, 2785, 2920, 3061, 3179, 3314, 3415, 3553, 3686];

export const YoutubePolicies2027: React.FC = () => {
  const frame = useCurrentFrame();
  const musicVol = interpolate(frame, [0, 30, 3672, 3702], [0, 0.14, 0.14, 0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  return (
    <AbsoluteFill style={{ background: '#050508' }}>
      {/* The one voice: presenter-clip audio at natural speed, silence removed. */}
      <Audio src={staticFile('audio/voiceover-youtube-2027.mp3')} />
      <Audio src={staticFile('audio/modern_cinematic.mp3')} volume={musicVol} />

      {/* Whoosh on every motion cut, kept below the voiceover. */}
      {CUTS_YP27.map((f) => (
        <Sequence key={f} from={f} durationInFrames={30}>
          <Audio src={staticFile('audio/whoosh_soft.wav')} volume={0.2} />
        </Sequence>
      ))}
      {/* Data ticks on the terms checklist, impact on the strikes slam, chime on the outro. */}
      {[927, 941, 955].map((f) => (
        <Sequence key={f} from={f} durationInFrames={20}>
          <Audio src={staticFile('audio/data_tick.wav')} volume={0.22} />
        </Sequence>
      ))}
      <Sequence from={2326} durationInFrames={30}>
        <Audio src={staticFile('audio/impact_soft.wav')} volume={0.3} />
      </Sequence>
      <Sequence from={3686} durationInFrames={16}>
        <Audio src={staticFile('audio/reveal_chime.wav')} volume={0.32} />
      </Sequence>

      <Sequence from={0} durationInFrames={145}>
        <PresenterScene
          clip="presenter/yp27-hook-a.mp4" words={WORDS_YP27_HOOK_A} chapter="01 · THE HOOK" punchAt={[62]}
          total={145}
        />
      </Sequence>
      <Sequence from={145} durationInFrames={103}>
        <PresenterScene
          clip="presenter/yp27-hook-b.mp4" words={WORDS_YP27_HOOK_B} chapter="02 · THE DATE" punchAt={[48]}
          total={103}
        />
      </Sequence>
      <Sequence from={248} durationInFrames={103}>
        <YpAffectsScene total={103} />
      </Sequence>
      <Sequence from={351} durationInFrames={99}>
        <YpRoadmapScene total={99} />
      </Sequence>
      <Sequence from={450} durationInFrames={83}>
        <YpBarScene total={83} />
      </Sequence>
      <Sequence from={533} durationInFrames={143}>
        <YpDash8kScene total={143} />
      </Sequence>
      <Sequence from={676} durationInFrames={124}>
        <YpShorts20mScene total={124} />
      </Sequence>
      <Sequence from={800} durationInFrames={127}>
        <YpKeepScene total={127} />
      </Sequence>
      <Sequence from={927} durationInFrames={114}>
        <YpTermsScene total={114} />
      </Sequence>
      <Sequence from={1041} durationInFrames={135}>
        <YpPoolAScene total={135} />
      </Sequence>
      <Sequence from={1176} durationInFrames={144}>
        <YpPoolBScene total={144} />
      </Sequence>
      <Sequence from={1320} durationInFrames={143}>
        <PresenterScene
          clip="presenter/yp27-mid.mp4" words={WORDS_YP27_MID} chapter="12 · STAY ACTIVE" punchAt={[29]}
          total={143}
        />
      </Sequence>
      <Sequence from={1463} durationInFrames={89}>
        <YpAct1mScene total={89} />
      </Sequence>
      <Sequence from={1552} durationInFrames={67}>
        <YpAct2vidScene total={67} />
      </Sequence>
      <Sequence from={1619} durationInFrames={85}>
        <YpAct5shScene total={85} />
      </Sequence>
      <Sequence from={1704} durationInFrames={94}>
        <YpInauthAScene total={94} />
      </Sequence>
      <Sequence from={1798} durationInFrames={88}>
        <YpInauthBScene total={88} />
      </Sequence>
      <Sequence from={1886} durationInFrames={61}>
        <YpAiOkScene total={61} />
      </Sequence>
      <Sequence from={1947} durationInFrames={111}>
        <YpAiTmplScene total={111} />
      </Sequence>
      <Sequence from={2058} durationInFrames={104}>
        <YpReusedAScene total={104} />
      </Sequence>
      <Sequence from={2162} durationInFrames={59}>
        <YpReusedBScene total={59} />
      </Sequence>
      <Sequence from={2221} durationInFrames={105}>
        <YpStrikesAScene total={105} />
      </Sequence>
      <Sequence from={2326} durationInFrames={47}>
        <YpStrikesBScene total={47} />
      </Sequence>
      <Sequence from={2373} durationInFrames={138}>
        <YpFix1Scene total={138} />
      </Sequence>
      <Sequence from={2511} durationInFrames={76}>
        <YpFix2AScene total={76} />
      </Sequence>
      <Sequence from={2587} durationInFrames={83}>
        <YpFix2BScene total={83} />
      </Sequence>
      <Sequence from={2670} durationInFrames={115}>
        <YpRealAScene total={115} />
      </Sequence>
      <Sequence from={2785} durationInFrames={135}>
        <YpRealBScene total={135} />
      </Sequence>
      <Sequence from={2920} durationInFrames={141}>
        <YpDiscloseScene total={141} />
      </Sequence>
      <Sequence from={3061} durationInFrames={118}>
        <YpRecordsScene total={118} />
      </Sequence>
      <Sequence from={3179} durationInFrames={135}>
        <YpAppealAScene total={135} />
      </Sequence>
      <Sequence from={3314} durationInFrames={101}>
        <YpAppealBScene total={101} />
      </Sequence>
      <Sequence from={3415} durationInFrames={138}>
        <PresenterScene
          clip="presenter/yp27-cta-a.mp4" words={WORDS_YP27_CTA_A} chapter="33 · ORIGINAL WORK" punchAt={[54]}
          total={138}
        />
      </Sequence>
      <Sequence from={3553} durationInFrames={133}>
        <PresenterScene
          clip="presenter/yp27-cta-b.mp4" words={WORDS_YP27_CTA_B} chapter="34 · CHECK TODAY" punchAt={[20, 129]}
          total={133}
        />
      </Sequence>
      <Sequence from={3686} durationInFrames={16}>
        <OutroScene total={16} />
      </Sequence>
    </AbsoluteFill>
  );
};
