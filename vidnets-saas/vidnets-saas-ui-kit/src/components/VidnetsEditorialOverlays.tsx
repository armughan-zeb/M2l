import React from 'react';
import {Easing, interpolate, spring, useCurrentFrame, useVideoConfig} from 'remotion';
import {vidnetsTokens} from '../theme';

export type VidnetsEditorialOverlaysProps = {
  chartTitle?: string;
  quoteText?: string;
  quoteSource?: string;
};

const BARS = [
  {label: '2022', value: 32, color: vidnetsTokens.accent},
  {label: '2023', value: 58, color: vidnetsTokens.indigo},
  {label: '2024', value: 84, color: vidnetsTokens.accentMid},
  {label: '2026', value: 98, color: vidnetsTokens.accent2},
];

/**
 * @component [UI-16] VidnetsEditorialOverlays
 * @category Motion Graphics / Documentary Overlays Showcase
 * (mirrors src/remotion/components: AdaptiveChart + QuoteCard + DeclassifiedDocument)
 * @motionBlurSafe true
 */
export const VidnetsEditorialOverlays: React.FC<VidnetsEditorialOverlaysProps> = ({
  chartTitle = 'AdaptiveChart · Growth Trajectory',
  quoteText = '“Supply chains decide empires long before armies clash.”',
  quoteSource = 'QuoteCard · Verified Source Citation',
}) => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();

  const enter = spring({frame, fps, config: {damping: 22, stiffness: 130}});

  return (
    <div
      style={{
        width: 1360,
        opacity: enter,
        display: 'grid',
        gridTemplateColumns: '1fr 1fr',
        gap: 28,
      }}
    >
      {/* AdaptiveChart Card */}
      <div
        style={{
          borderRadius: 24,
          background: vidnetsTokens.bg.surfaceGlass,
          border: `1.5px solid ${vidnetsTokens.surfaceBorder}`,
          padding: 32,
          display: 'flex',
          flexDirection: 'column',
          gap: 22,
        }}
      >
        <span style={{fontFamily: vidnetsTokens.fontMono, fontSize: 13, color: vidnetsTokens.accent2}}>
          {chartTitle}
        </span>

        <div style={{height: 220, display: 'flex', alignItems: 'flex-end', gap: 22, paddingTop: 12}}>
          {BARS.map((bar, i) => {
            const grow = interpolate(frame, [14 + i * 10, 56 + i * 10], [0, bar.value], {
              easing: Easing.out(Easing.cubic),
              extrapolateLeft: 'clamp',
              extrapolateRight: 'clamp',
            });
            return (
              <div
                key={bar.label}
                style={{
                  flex: 1,
                  height: '100%',
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'flex-end',
                  alignItems: 'center',
                  gap: 8,
                }}
              >
                <span style={{fontFamily: vidnetsTokens.fontMono, fontSize: 14, color: vidnetsTokens.textBright}}>
                  {Math.round(grow)}%
                </span>
                <div
                  style={{
                    width: '100%',
                    height: `${grow}%`,
                    borderRadius: '12px 12px 4px 4px',
                    background: `linear-gradient(180deg, ${bar.color}, rgba(14,20,36,0.4))`,
                    border: `1px solid ${bar.color}`,
                  }}
                />
                <span style={{fontFamily: vidnetsTokens.fontMono, fontSize: 13, color: vidnetsTokens.textMuted}}>
                  {bar.label}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {/* QuoteCard + DeclassifiedDocument Card */}
      <div
        style={{
          borderRadius: 24,
          background: vidnetsTokens.bg.surfaceGlass,
          border: `1.5px solid ${vidnetsTokens.surfaceBorder}`,
          padding: 32,
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          gap: 20,
        }}
      >
        <span style={{fontFamily: vidnetsTokens.fontMono, fontSize: 13, color: vidnetsTokens.accentMid}}>
          {quoteSource}
        </span>

        <div
          style={{
            padding: 26,
            borderRadius: 18,
            background: vidnetsTokens.bg.surfaceDeep,
            borderLeft: `4px solid ${vidnetsTokens.accent2}`,
            fontFamily: vidnetsTokens.fontDisplay,
            fontSize: 28,
            fontWeight: 700,
            lineHeight: 1.35,
            color: vidnetsTokens.textBright,
          }}
        >
          {quoteText}
        </div>

        <div style={{display: 'flex', gap: 10, flexWrap: 'wrap'}}>
          {['ChapterTitle', 'AnimatedMap', 'StatCard', 'EvidencePinboard', 'WordHighlighter'].map(
            (badge) => (
              <span
                key={badge}
                style={{
                  fontFamily: vidnetsTokens.fontMono,
                  fontSize: 13,
                  color: vidnetsTokens.text,
                  padding: '6px 12px',
                  borderRadius: 8,
                  background: 'rgba(124, 92, 255, 0.14)',
                  border: '1px solid rgba(124, 92, 255, 0.30)',
                }}
              >
                {badge}
              </span>
            ),
          )}
        </div>
      </div>
    </div>
  );
};
