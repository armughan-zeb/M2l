import React from 'react';
import {Img, interpolate, spring, staticFile, useCurrentFrame, useVideoConfig} from 'remotion';
import {vidnetsTokens} from '../theme';

export type VidnetsPresenterCardProps = {
  /** Path relative to public/ (default presenter/vidnets-presenter.png, the permanent brand presenter). */
  imageSrc?: string;
  /** Presenter name or studio host badge. */
  hostTitle?: string;
  /** Subtitle / role line shown on lower-third. */
  hostSubtitle?: string;
  /** Optional headline or hook line overlaid cleanly at top-left or bottom. */
  caption?: string;
  /** Render mode: 'full' (16:9 studio frame) or 'pip' (compact corner/side card). */
  variant?: 'full' | 'pip';
};

/**
 * @component [UI-13] VidnetsPresenterCard
 * @category Presenter / Studio Host Frame (uses presenter/vidnets-presenter.png)
 * @motionBlurSafe true
 */
export const VidnetsPresenterCard: React.FC<VidnetsPresenterCardProps> = ({
  imageSrc = 'presenter/vidnets-presenter.png',
  hostTitle = 'Vidnets Studio Host',
  hostSubtitle = 'AI Video Production Walkthrough',
  caption = 'Turn any script into a full documentary in minutes.',
  variant = 'full',
}) => {
  const frame = useCurrentFrame();
  const {fps, durationInFrames} = useVideoConfig();

  const enter = spring({frame, fps, config: {damping: 24, stiffness: 130}});
  const pushIn = interpolate(frame, [0, durationInFrames], [1.0, 1.07], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });

  const isPip = variant === 'pip';

  return (
    <div
      style={{
        position: 'relative',
        width: isPip ? 520 : 1480,
        height: isPip ? 310 : 832,
        borderRadius: isPip ? 22 : 28,
        overflow: 'hidden',
        border: `1.5px solid ${vidnetsTokens.surfaceBorder}`,
        boxShadow: '0 32px 90px rgba(0,0,0,0.65)',
        opacity: enter,
        transform: `scale(${interpolate(enter, [0, 1], [0.95, 1])})`,
      }}
    >
      <Img
        src={staticFile(imageSrc)}
        style={{
          width: '100%',
          height: '100%',
          objectFit: 'cover',
          transform: `scale(${pushIn})`,
        }}
      />

      <div
        style={{
          position: 'absolute',
          inset: 0,
          background:
            'linear-gradient(180deg, rgba(5,5,8,0.08) 45%, rgba(5,5,8,0.82) 100%)',
        }}
      />

      {/* Live Studio Pill */}
      <div
        style={{
          position: 'absolute',
          top: isPip ? 16 : 26,
          left: isPip ? 16 : 28,
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          padding: isPip ? '6px 12px' : '8px 16px',
          borderRadius: 999,
          background: 'rgba(7, 10, 18, 0.78)',
          border: '1px solid rgba(56, 189, 248, 0.32)',
        }}
      >
        <span
          style={{
            width: 9,
            height: 9,
            borderRadius: '50%',
            background: vidnetsTokens.accent2,
            boxShadow: `0 0 10px ${vidnetsTokens.accent2}`,
          }}
        />
        <span
          style={{
            fontFamily: vidnetsTokens.fontMono,
            fontSize: isPip ? 12 : 14,
            fontWeight: 700,
            color: vidnetsTokens.textBright,
          }}
        >
          VIDNETS STUDIO
        </span>
      </div>

      {/* Lower-third host + caption */}
      <div
        style={{
          position: 'absolute',
          bottom: isPip ? 16 : 32,
          left: isPip ? 16 : 32,
          right: isPip ? 16 : 32,
          display: 'flex',
          alignItems: 'flex-end',
          justifyContent: 'space-between',
          gap: 20,
        }}
      >
        <div
          style={{
            padding: isPip ? '10px 14px' : '14px 22px',
            borderRadius: 16,
            background: 'rgba(7, 10, 18, 0.84)',
            border: '1px solid rgba(255,255,255,0.10)',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
          }}
        >
          <span
            style={{
              fontFamily: vidnetsTokens.fontDisplay,
              fontSize: isPip ? 17 : 24,
              fontWeight: 700,
              color: vidnetsTokens.textBright,
            }}
          >
            {hostTitle}
          </span>
          <span
            style={{
              fontFamily: vidnetsTokens.fontMono,
              fontSize: isPip ? 12 : 14,
              color: vidnetsTokens.accentMid,
            }}
          >
            {hostSubtitle}
          </span>
        </div>

        {!isPip && caption && (
          <div
            style={{
              padding: '12px 22px',
              borderRadius: 14,
              background: 'rgba(5, 5, 8, 0.86)',
              border: '1px solid rgba(56, 189, 248, 0.25)',
              fontFamily: vidnetsTokens.fontDisplay,
              fontSize: 22,
              fontWeight: 700,
              color: vidnetsTokens.textBright,
            }}
          >
            {caption}
          </div>
        )}
      </div>
    </div>
  );
};
