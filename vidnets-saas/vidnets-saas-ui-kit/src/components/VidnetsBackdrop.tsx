import React from 'react';
import {AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig} from 'remotion';
import {vidnetsTokens} from '../theme';

export type VidnetsBackdropProps = {
  /** Frame at which white cross-fade begins (e.g. outro start). Omit for dark-only scenes. */
  whiteTransitionStart?: number;
  /** Duration of the white fade-in in frames (default 26). */
  whiteTransitionDuration?: number;
};

/**
 * @component [UI-00] VidnetsBackdrop
 * @category Backdrop / Stage
 * @motionBlurSafe Must be rendered OUTSIDE <CameraMotionBlur> and <TransitionSeries>
 * so the background remains static and sharp while foreground scenes pan across it.
 */
export const VidnetsBackdrop: React.FC<VidnetsBackdropProps> = ({
  whiteTransitionStart,
  whiteTransitionDuration = 26,
}) => {
  const frame = useCurrentFrame();
  const {durationInFrames} = useVideoConfig();

  const whiteIn =
    whiteTransitionStart === undefined
      ? 0
      : interpolate(
          frame,
          [whiteTransitionStart, whiteTransitionStart + whiteTransitionDuration],
          [0, 1],
          {extrapolateLeft: 'clamp', extrapolateRight: 'clamp'},
        );

  const gridScale =
    whiteTransitionStart === undefined
      ? 1
      : interpolate(frame, [whiteTransitionStart, durationInFrames], [1, 1.09], {
          extrapolateLeft: 'clamp',
          extrapolateRight: 'clamp',
        });

  return (
    <AbsoluteFill>
      <AbsoluteFill
        style={{
          background: `radial-gradient(1100px 760px at 50% 42%, ${vidnetsTokens.bg.glowCenter} 0%, ${vidnetsTokens.bg.base} 74%)`,
        }}
      />
      <AbsoluteFill
        style={{
          background:
            'radial-gradient(ellipse at 50% 50%, rgba(0,0,0,0) 55%, rgba(0,0,0,0.55) 100%)',
        }}
      />
      {whiteTransitionStart !== undefined && (
        <AbsoluteFill style={{background: '#ffffff', opacity: whiteIn}}>
          <AbsoluteFill style={{transform: `scale(${gridScale})`}}>
            <AbsoluteFill
              style={{
                backgroundImage: `
                  repeating-linear-gradient(to right, rgba(178,184,194,0.55) 0px, rgba(178,184,194,0.55) 1.5px, transparent 1.5px, transparent 96px),
                  repeating-linear-gradient(to bottom, rgba(178,184,194,0.55) 0px, rgba(178,184,194,0.55) 1.5px, transparent 1.5px, transparent 96px)
                `,
                WebkitMaskImage:
                  'radial-gradient(ellipse 64% 64% at 50% 50%, black 30%, transparent 78%)',
                maskImage:
                  'radial-gradient(ellipse 64% 64% at 50% 50%, black 30%, transparent 78%)',
              }}
            />
          </AbsoluteFill>
        </AbsoluteFill>
      )}
    </AbsoluteFill>
  );
};
