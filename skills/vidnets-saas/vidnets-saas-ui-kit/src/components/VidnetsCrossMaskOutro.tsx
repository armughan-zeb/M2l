import React from 'react';
import {
  AbsoluteFill,
  Easing,
  Img,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion';
import {vidnetsTokens} from '../theme';

export type VidnetsCrossMaskOutroProps = {
  brandTitle?: string;
  tagline?: string;
  ctaLabel?: string;
  subtext?: string;
  holdFrames?: number;
  closeEndFrame?: number;
};

const IMG_SIZE = 680;
const LINE_THICKNESS = 3;
const LINE_COLOR = 'rgba(168, 174, 184, 0.9)';

/**
 * @component [UI-12] VidnetsCrossMaskOutro
 * @category Outro / Cross-Mask Shutter & Brand CTA Lockup
 * @motionBlurSafe true (uses Easing.inOut(cubic) post-hold + fixed 16px borderRadius)
 */
export const VidnetsCrossMaskOutro: React.FC<VidnetsCrossMaskOutroProps> = ({
  brandTitle = 'Vidnets Studio',
  tagline = 'CREATE. SCALE. AUTOMATE.',
  ctaLabel = 'Own Lifetime Pro · $149 Once',
  subtext = 'AI Video, Fully Automated · Local 4K Rendering',
  holdFrames = 72,
  closeEndFrame = 185,
}) => {
  const frame = useCurrentFrame();
  const {width, height, fps} = useVideoConfig();

  const opacity = interpolate(frame, [0, 12], [0, 1], {extrapolateRight: 'clamp'});
  const offset = interpolate(frame, [holdFrames, closeEndFrame], [IMG_SIZE / 2, 0], {
    easing: Easing.inOut(Easing.cubic),
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const imgZoom = interpolate(frame, [0, closeEndFrame], [1.0, 1.12], {
    extrapolateRight: 'clamp',
  });

  const windowSize = Math.max(0, offset * 2);
  const windowRadius = 16;
  const cx = width / 2;
  const cy = height / 2;

  const lineStyle: React.CSSProperties = {position: 'absolute', background: LINE_COLOR};

  const lockupStart = closeEndFrame - 8;
  const lockupSpring = spring({
    frame: Math.max(0, frame - lockupStart),
    fps,
    config: {damping: 22, stiffness: 130},
  });
  const lockupOpacity = frame < lockupStart ? 0 : lockupSpring;
  const lockupScale = interpolate(lockupSpring, [0, 1], [0.92, 1]);
  const crossFade = interpolate(frame, [closeEndFrame, closeEndFrame + 24], [1, 0.25], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });

  return (
    <AbsoluteFill style={{opacity}}>
      {windowSize > 1 && (
        <div
          style={{
            position: 'absolute',
            left: cx - windowSize / 2,
            top: cy - windowSize / 2,
            width: windowSize,
            height: windowSize,
            overflow: 'hidden',
            borderRadius: windowRadius,
          }}
        >
          <div
            style={{
              position: 'absolute',
              left: windowSize / 2 - IMG_SIZE / 2,
              top: windowSize / 2 - IMG_SIZE / 2,
              width: IMG_SIZE,
              height: IMG_SIZE,
              background: 'radial-gradient(circle at 50% 42%, #151b33 0%, #070a12 72%)',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 24,
              transform: `scale(${imgZoom})`,
            }}
          >
            <Img
              src={staticFile('brand/vidnets-icon-glow.png')}
              style={{width: 260, height: 260, objectFit: 'contain'}}
            />
            <div
              style={{
                fontFamily: vidnetsTokens.fontDisplay,
                fontSize: 68,
                fontWeight: 800,
                letterSpacing: '-0.03em',
                color: '#ffffff',
              }}
            >
              Vidnets
            </div>
            <div
              style={{
                fontFamily: vidnetsTokens.fontMono,
                fontSize: 18,
                letterSpacing: '0.24em',
                color: vidnetsTokens.accentMid,
              }}
            >
              CREATE · SCALE · AUTOMATE
            </div>
          </div>
        </div>
      )}

      <div
        style={{
          ...lineStyle,
          opacity: crossFade,
          left: cx - offset - LINE_THICKNESS / 2,
          top: 0,
          width: LINE_THICKNESS,
          height,
        }}
      />
      <div
        style={{
          ...lineStyle,
          opacity: crossFade,
          left: cx + offset - LINE_THICKNESS / 2,
          top: 0,
          width: LINE_THICKNESS,
          height,
        }}
      />
      <div
        style={{
          ...lineStyle,
          opacity: crossFade,
          left: 0,
          top: cy - offset - LINE_THICKNESS / 2,
          width,
          height: LINE_THICKNESS,
        }}
      />
      <div
        style={{
          ...lineStyle,
          opacity: crossFade,
          left: 0,
          top: cy + offset - LINE_THICKNESS / 2,
          width,
          height: LINE_THICKNESS,
        }}
      />

      <AbsoluteFill
        style={{
          justifyContent: 'center',
          alignItems: 'center',
          opacity: lockupOpacity,
          transform: `scale(${lockupScale})`,
        }}
      >
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 22,
            padding: '44px 68px',
            borderRadius: 32,
            background: 'rgba(255, 255, 255, 0.96)',
            border: '1.5px solid rgba(15, 23, 42, 0.10)',
          }}
        >
          <div style={{display: 'flex', alignItems: 'center', gap: 18}}>
            <Img
              src={staticFile('brand/vidnets-icon-glow.png')}
              style={{width: 68, height: 68, objectFit: 'contain'}}
            />
            <span
              style={{
                fontFamily: vidnetsTokens.fontDisplay,
                fontSize: 64,
                fontWeight: 800,
                letterSpacing: '-0.03em',
                color: '#070a12',
              }}
            >
              {brandTitle}
            </span>
          </div>

          <div
            style={{
              fontFamily: vidnetsTokens.fontMono,
              fontSize: 20,
              fontWeight: 700,
              letterSpacing: '0.22em',
              color: '#4f46e5',
            }}
          >
            {tagline}
          </div>

          <div
            style={{
              marginTop: 8,
              padding: '16px 38px',
              borderRadius: 999,
              background: 'linear-gradient(105deg, #070a12 0%, #1e1b4b 55%, #0ea5e9 100%)',
              color: '#ffffff',
              fontFamily: vidnetsTokens.fontDisplay,
              fontSize: 26,
              fontWeight: 700,
              letterSpacing: '-0.01em',
            }}
          >
            {ctaLabel}
          </div>

          <div style={{fontFamily: vidnetsTokens.font, fontSize: 18, color: '#475569'}}>
            {subtext}
          </div>
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};
