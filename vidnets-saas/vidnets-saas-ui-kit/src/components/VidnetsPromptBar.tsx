import React from 'react';
import {
  AbsoluteFill,
  Img,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion';
import {vidnetsTokens} from '../theme';

export type VidnetsPromptBarProps = {
  /** Text typed into the glowing Vidnets prompt bar. */
  query?: string;
  /** Placeholder shown before typing begins. */
  placeholder?: string;
  /** Eyebrow badge text above the headline. */
  badge?: string;
  /** Hero headline above the prompt bar. */
  headline?: string;
  /** Button label inside the right end of the bar. */
  ctaLabel?: string;
  /** Status pill shown once typing finishes. */
  readyChip?: string;
  /** Frame when typing starts (default 34). */
  typeStart?: number;
  /** Frames per character (default 3.1). */
  framesPerChar?: number;
  /** Hard snap-cut frame (set null to disable snap-cut). */
  cutFrame?: number | null;
  /** Close-up zoom factor after cutFrame (default 1.32). */
  closeZoom?: number;
  /** Horizontal follow pan distance after cutFrame (default 110). */
  followDistance?: number;
  /** Frame when the ready status chip appears (default 178). */
  readyChipFrame?: number;
};

const BAR_W = 1040;
const BAR_H = 104;
const BORDER = 3;
const FONT_SIZE = 34;

/**
 * @component [UI-01] VidnetsPromptBar
 * @category Input / Hero Hook
 * @motionBlurSafe true (computes snap-cut zoom and follow pan inside subtree)
 */
export const VidnetsPromptBar: React.FC<VidnetsPromptBarProps> = ({
  query = 'Why empires rise and collapse in 10 minutes',
  placeholder = 'Paste your script or topic...',
  badge = 'Vidnets Studio',
  headline = 'One script. Full documentary.',
  ctaLabel = 'Generate →',
  readyChip = 'Editorial Director · Whisper Timing + Beat Map Ready',
  typeStart = 34,
  framesPerChar = 3.1,
  cutFrame = 82,
  closeZoom = 1.32,
  followDistance = 110,
  readyChipFrame = 178,
}) => {
  const frame = useCurrentFrame();
  const {fps, durationInFrames} = useVideoConfig();

  const enter = spring({frame, fps, config: {damping: 200, stiffness: 120}});
  const enterScale = interpolate(enter, [0, 1], [0.94, 1]);

  const zoom =
    cutFrame === null
      ? interpolate(frame, [0, durationInFrames], [1, 1.05], {extrapolateRight: 'clamp'})
      : frame < cutFrame
      ? interpolate(frame, [0, cutFrame], [1, 1.05], {extrapolateRight: 'clamp'})
      : closeZoom;

  const scale = enterScale * zoom;

  const followX =
    cutFrame === null || frame < cutFrame
      ? 0
      : interpolate(frame, [cutFrame, durationInFrames], [0, -followDistance], {
          extrapolateLeft: 'clamp',
          extrapolateRight: 'clamp',
        });

  const opacity = interpolate(frame, [0, 12], [0, 1], {extrapolateRight: 'clamp'});

  const chars = Math.max(
    0,
    Math.min(query.length, Math.floor((frame - typeStart) / framesPerChar)),
  );
  const typed = query.slice(0, chars);
  const doneTyping = chars >= query.length;
  const typingActive = frame >= typeStart && !doneTyping;
  const caretOn = typingActive ? true : Math.floor(frame / 16) % 2 === 0;

  const breathe = interpolate(Math.sin((frame / 30) * Math.PI * 0.9), [-1, 1], [0.86, 1.14]);
  const glowAlpha = interpolate(frame, [4, 24], [0, 0.44], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });

  const headerDim = cutFrame !== null && frame >= cutFrame ? 0.72 : 1;

  const chipEnter = spring({
    frame: Math.max(0, frame - readyChipFrame),
    fps,
    config: {damping: 22, stiffness: 160},
  });
  const chipOpacity = frame < readyChipFrame ? 0 : chipEnter;
  const chipY = interpolate(chipEnter, [0, 1], [16, 0]);

  return (
    <AbsoluteFill style={{justifyContent: 'center', alignItems: 'center', opacity}}>
      <div
        style={{
          position: 'relative',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          transform: `translateX(${followX}px) scale(${scale})`,
        }}
      >
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            marginBottom: 40,
            opacity: headerDim,
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 12,
              padding: '8px 18px',
              borderRadius: 999,
              background: 'rgba(56, 189, 248, 0.10)',
              border: '1px solid rgba(56, 189, 248, 0.28)',
              marginBottom: 20,
            }}
          >
            <Img
              src={staticFile('brand/vidnets-icon-glow.png')}
              style={{width: 26, height: 26, objectFit: 'contain'}}
            />
            <span
              style={{
                fontFamily: vidnetsTokens.fontDisplay,
                fontSize: 18,
                fontWeight: 700,
                letterSpacing: '0.08em',
                textTransform: 'uppercase',
                color: vidnetsTokens.accentMid,
              }}
            >
              {badge}
            </span>
          </div>

          <div
            style={{
              fontFamily: vidnetsTokens.fontDisplay,
              fontSize: 58,
              fontWeight: 700,
              letterSpacing: '-0.03em',
              color: vidnetsTokens.textBright,
              textAlign: 'center',
              lineHeight: 1.12,
            }}
          >
            {headline}
          </div>
        </div>

        <div style={{position: 'relative'}}>
          {/* Pure multi-stop radial glow — avoids CSS filter blur distortion */}
          <div
            style={{
              position: 'absolute',
              left: '50%',
              top: '50%',
              width: BAR_W * 1.48,
              height: BAR_H * 4.2,
              transform: `translate(-50%, -50%) scale(${breathe})`,
              background: `radial-gradient(50% 50% at 50% 50%, ${vidnetsTokens.accent} 0%, rgba(124,92,255,0.58) 26%, rgba(56,189,248,0.22) 52%, rgba(0,224,255,0.06) 72%, transparent 88%)`,
              opacity: glowAlpha,
              pointerEvents: 'none',
            }}
          />

          <div
            style={{
              position: 'relative',
              width: BAR_W,
              height: BAR_H,
              borderRadius: BAR_H / 2,
              padding: BORDER,
              background: `linear-gradient(100deg, ${vidnetsTokens.accent}, ${vidnetsTokens.accentMid}, ${vidnetsTokens.accent2})`,
              boxShadow: `0 0 ${46 * breathe}px ${8 * breathe}px rgba(124, 92, 255, ${
                glowAlpha * 0.8
              })`,
            }}
          >
            <div
              style={{
                width: '100%',
                height: '100%',
                borderRadius: BAR_H / 2,
                background: vidnetsTokens.surface,
                display: 'flex',
                alignItems: 'center',
                gap: 22,
                paddingLeft: 38,
                paddingRight: 28,
                boxSizing: 'border-box',
              }}
            >
              <svg width={34} height={34} viewBox="0 0 24 24" fill="none" style={{flexShrink: 0}}>
                <path
                  d="M12 3L14.3 8.7L20 11L14.3 13.3L12 19L9.7 13.3L4 11L9.7 8.7L12 3Z"
                  stroke={vidnetsTokens.accent2}
                  strokeWidth="2"
                  strokeLinejoin="round"
                />
              </svg>

              <div
                style={{
                  flex: 1,
                  fontFamily: vidnetsTokens.font,
                  fontSize: FONT_SIZE,
                  fontWeight: 500,
                  letterSpacing: '-0.01em',
                  color: vidnetsTokens.text,
                  whiteSpace: 'pre',
                  display: 'flex',
                  alignItems: 'center',
                  overflow: 'hidden',
                }}
              >
                {typed.length === 0 ? (
                  <span style={{color: 'rgba(237,237,242,0.34)'}}>{placeholder}</span>
                ) : (
                  typed
                )}
                <span
                  style={{
                    display: 'inline-block',
                    width: 4,
                    height: FONT_SIZE * 1.15,
                    marginLeft: 5,
                    borderRadius: 2,
                    background: vidnetsTokens.accent2,
                    opacity: caretOn ? 1 : 0,
                  }}
                />
              </div>

              <div
                style={{
                  padding: '14px 26px',
                  borderRadius: 999,
                  background: doneTyping
                    ? `linear-gradient(110deg, ${vidnetsTokens.accent}, ${vidnetsTokens.accentMid})`
                    : 'rgba(255,255,255,0.07)',
                  color: doneTyping ? '#ffffff' : vidnetsTokens.textDim,
                  fontFamily: vidnetsTokens.fontDisplay,
                  fontSize: 21,
                  fontWeight: 700,
                  letterSpacing: '-0.01em',
                  flexShrink: 0,
                }}
              >
                {ctaLabel}
              </div>
            </div>
          </div>
        </div>

        <div
          style={{
            marginTop: 30,
            opacity: chipOpacity,
            transform: `translateY(${chipY}px)`,
            display: 'flex',
            alignItems: 'center',
            gap: 14,
            padding: '10px 22px',
            borderRadius: 999,
            background: 'rgba(16, 16, 24, 0.85)',
            border: '1px solid rgba(0, 224, 255, 0.28)',
            fontFamily: vidnetsTokens.fontMono,
            fontSize: 18,
            color: vidnetsTokens.accent2,
          }}
        >
          <span
            style={{
              width: 10,
              height: 10,
              borderRadius: '50%',
              background: vidnetsTokens.success,
              boxShadow: `0 0 12px ${vidnetsTokens.success}`,
            }}
          />
          {readyChip}
        </div>
      </div>
    </AbsoluteFill>
  );
};
