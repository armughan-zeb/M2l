import React from 'react';
import {Audio, Sequence, staticFile} from 'remotion';

export type VidnetsSfxAudioBedProps = {
  /** Frame indices where transition whoosh_soft.wav cues fire. */
  transitionFrames?: number[];
  /** Frame indices where data_tick.wav UI cues fire. */
  tickFrames?: number[];
  /** Frame index where impact_soft.wav fires (e.g. snap-cut). */
  impactFrame?: number;
  /** Frame index where reveal_chime.wav fires (e.g. final CTA lockup). */
  revealFrame?: number;
};

/**
 * @component [UI-17] VidnetsSfxAudioBed
 * @category Audio / Synchronized UI & Transition SFX Layer
 * @motionBlurSafe true
 */
export const VidnetsSfxAudioBed: React.FC<VidnetsSfxAudioBedProps> = ({
  transitionFrames = [],
  tickFrames = [],
  impactFrame,
  revealFrame,
}) => {
  return (
    <>
      {transitionFrames.map((from) => (
        <Sequence key={`whoosh-${from}`} from={from} durationInFrames={35}>
          <Audio src={staticFile('audio/whoosh_soft.wav')} volume={0.28} />
        </Sequence>
      ))}
      {tickFrames.map((from) => (
        <Sequence key={`tick-${from}`} from={from} durationInFrames={30}>
          <Audio src={staticFile('audio/data_tick.wav')} volume={0.22} />
        </Sequence>
      ))}
      {impactFrame !== undefined && (
        <Sequence from={impactFrame} durationInFrames={30}>
          <Audio src={staticFile('audio/impact_soft.wav')} volume={0.34} />
        </Sequence>
      )}
      {revealFrame !== undefined && (
        <Sequence from={revealFrame} durationInFrames={70}>
          <Audio src={staticFile('audio/reveal_chime.wav')} volume={0.36} />
        </Sequence>
      )}
    </>
  );
};
