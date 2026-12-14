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
import {DEFAULT_VIDNETS_STYLES, VidnetsStyleCardItem} from './VidnetsStyleCarousel';

export type VidnetsStyleGridModalProps = {
  styles?: VidnetsStyleCardItem[];
  title?: string;
  subtitle?: string;
  selectedIndex?: number;
};

/**
 * @component [UI-02B] VidnetsStyleGridModal
 * @category Style Picker / Desktop Modal (mirrors #videoStyleModal + #videoStyleGrid)
 * @motionBlurSafe true
 */
export const VidnetsStyleGridModal: React.FC<VidnetsStyleGridModalProps> = ({
  styles = DEFAULT_VIDNETS_STYLES,
  title = 'Select a style',
  subtitle = 'Choose a visual engine for your video generation',
  selectedIndex = 0,
}) => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();

  const modalEnter = spring({frame, fps, config: {damping: 22, stiffness: 140}});
  const modalScale = interpolate(modalEnter, [0, 1], [0.92, 1]);

  // Animated selection sweep before settling on selectedIndex
  const activeIdx =
    frame < 75 ? Math.floor(frame / 15) % styles.length : selectedIndex;

  return (
    <AbsoluteFill
      style={{
        justifyContent: 'center',
        alignItems: 'center',
        opacity: modalEnter,
      }}
    >
      <div
        style={{
          width: 1420,
          borderRadius: 28,
          background: 'rgba(12, 17, 29, 0.92)',
          border: `1.5px solid ${vidnetsTokens.surfaceBorder}`,
          padding: 40,
          transform: `scale(${modalScale})`,
          display: 'flex',
          flexDirection: 'column',
          gap: 28,
        }}
      >
        <div style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center'}}>
          <div style={{display: 'flex', flexDirection: 'column', gap: 6}}>
            <div
              style={{
                fontFamily: vidnetsTokens.fontDisplay,
                fontSize: 38,
                fontWeight: 700,
                color: vidnetsTokens.textBright,
              }}
            >
              {title}
            </div>
            <div
              style={{
                fontFamily: vidnetsTokens.font,
                fontSize: 18,
                color: vidnetsTokens.textMuted,
              }}
            >
              {subtitle}
            </div>
          </div>

          <div
            style={{
              fontFamily: vidnetsTokens.fontMono,
              fontSize: 14,
              color: vidnetsTokens.accentMid,
              padding: '8px 16px',
              borderRadius: 999,
              background: 'rgba(56, 189, 248, 0.12)',
              border: '1px solid rgba(56, 189, 248, 0.28)',
            }}
          >
            {styles.length} BUILT-IN ENGINES
          </div>
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(3, 1fr)',
            gap: 22,
          }}
        >
          {styles.map((styleItem, i) => {
            const cardSpring = spring({
              frame: Math.max(0, frame - i * 6),
              fps,
              config: {damping: 22, stiffness: 150},
            });
            const isSelected = i === activeIdx;

            return (
              <div
                key={styleItem.name}
                style={{
                  opacity: cardSpring,
                  transform: `translateY(${interpolate(cardSpring, [0, 1], [18, 0])}px)`,
                  borderRadius: 18,
                  overflow: 'hidden',
                  background: isSelected
                    ? 'rgba(56, 189, 248, 0.12)'
                    : 'rgba(6, 9, 17, 0.72)',
                  border: isSelected
                    ? `2px solid ${vidnetsTokens.accent2}`
                    : '1px solid rgba(255,255,255,0.08)',
                  display: 'flex',
                  flexDirection: 'column',
                }}
              >
                <div style={{position: 'relative', height: 210}}>
                  <Img
                    src={staticFile(styleItem.src)}
                    style={{width: '100%', height: '100%', objectFit: 'cover'}}
                  />
                  {isSelected && (
                    <div
                      style={{
                        position: 'absolute',
                        top: 12,
                        right: 12,
                        padding: '4px 12px',
                        borderRadius: 999,
                        background: vidnetsTokens.accent2,
                        color: '#050508',
                        fontFamily: vidnetsTokens.fontMono,
                        fontSize: 12,
                        fontWeight: 800,
                      }}
                    >
                      ACTIVE
                    </div>
                  )}
                </div>

                <div style={{padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: 4}}>
                  <div
                    style={{
                      fontFamily: vidnetsTokens.fontDisplay,
                      fontSize: 22,
                      fontWeight: 700,
                      color: vidnetsTokens.textBright,
                    }}
                  >
                    {styleItem.name}
                  </div>
                  <div
                    style={{
                      fontFamily: vidnetsTokens.fontMono,
                      fontSize: 14,
                      color: isSelected ? vidnetsTokens.accent2 : vidnetsTokens.textMuted,
                    }}
                  >
                    {styleItem.tag}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </AbsoluteFill>
  );
};
