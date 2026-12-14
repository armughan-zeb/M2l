import React from 'react';
import {Easing, Img, interpolate, staticFile, useCurrentFrame, useVideoConfig} from 'remotion';
import {vidnetsTokens} from '../theme';

export type VidnetsKineticPreviewProps = {
  imageSrc?: string;
  statLabel?: string;
  statTarget?: number;
  statSuffix?: string;
  captionBefore?: [string, string];
  captionAfter?: [string, string];
  captionSwapFrame?: number;
};

/**
 * @component [UI-07] VidnetsKineticPreview
 * @category Player / Documentary Preview Stage (mirrors StatCard + WordHighlighter + Ken Burns)
 * @motionBlurSafe true
 */
export const VidnetsKineticPreview: React.FC<VidnetsKineticPreviewProps> = ({
  imageSrc = 'cards/documentary.jpg',
  statLabel = 'KEY STAT · CHAPTER 02',
  statTarget = 412,
  statSuffix = ' YEARS',
  captionBefore = ['Every dynasty', 'scales on trade.'],
  captionAfter = ['When supply snaps,', 'empires fall.'],
  captionSwapFrame = 175,
}) => {
  const frame = useCurrentFrame();
  const {durationInFrames} = useVideoConfig();

  const previewZoom = interpolate(frame, [0, durationInFrames], [1.0, 1.12]);
  const count = Math.round(
    interpolate(frame, [45, 190], [0, statTarget], {
      easing: Easing.out(Easing.cubic),
      extrapolateLeft: 'clamp',
      extrapolateRight: 'clamp',
    }),
  );
  const showSecond = frame > captionSwapFrame;

  return (
    <div
      style={{
        position: 'relative',
        width: '100%',
        height: '100%',
        borderRadius: 18,
        overflow: 'hidden',
        border: '1px solid rgba(255,255,255,0.1)',
      }}
    >
      <Img
        src={staticFile(imageSrc)}
        style={{
          width: '100%',
          height: '100%',
          objectFit: 'cover',
          transform: `scale(${previewZoom})`,
        }}
      />
      <div
        style={{
          position: 'absolute',
          inset: 0,
          background: 'linear-gradient(180deg, rgba(5,5,8,0.22) 0%, rgba(5,5,8,0.72) 100%)',
        }}
      />

      <div
        style={{
          position: 'absolute',
          top: 28,
          left: 28,
          padding: '16px 24px',
          borderRadius: 16,
          background: 'rgba(10, 14, 24, 0.84)',
          border: '1px solid rgba(56, 189, 248, 0.35)',
          display: 'flex',
          flexDirection: 'column',
          gap: 4,
        }}
      >
        <span
          style={{
            fontFamily: vidnetsTokens.fontMono,
            fontSize: 13,
            letterSpacing: '0.1em',
            color: vidnetsTokens.accentMid,
          }}
        >
          {statLabel}
        </span>
        <span
          style={{
            fontFamily: vidnetsTokens.fontDisplay,
            fontSize: 42,
            fontWeight: 700,
            color: vidnetsTokens.textBright,
          }}
        >
          {count}
          {statSuffix}
        </span>
      </div>

      <div
        style={{
          position: 'absolute',
          bottom: 26,
          left: '50%',
          transform: 'translateX(-50%)',
          padding: '10px 24px',
          borderRadius: 12,
          background: 'rgba(5, 5, 8, 0.85)',
          border: '1px solid rgba(255,255,255,0.12)',
          fontFamily: vidnetsTokens.fontDisplay,
          fontSize: 24,
          fontWeight: 700,
          color: '#ffffff',
          whiteSpace: 'nowrap',
        }}
      >
        {showSecond ? (
          <>
            {captionAfter[0]} <span style={{color: vidnetsTokens.accent2}}>{captionAfter[1]}</span>
          </>
        ) : (
          <>
            {captionBefore[0]}{' '}
            <span style={{color: vidnetsTokens.accentMid}}>{captionBefore[1]}</span>
          </>
        )}
      </div>
    </div>
  );
};
