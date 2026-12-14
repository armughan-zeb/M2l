import React from 'react';
import {AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig} from 'remotion';
import {vidnetsTokens} from '../theme';

export type VidnetsPillarItem = {
  step: string;
  title: string;
  metric: string;
  metricLabel: string;
  bullets: string[];
  accent: string;
  delay: number;
};

export const DEFAULT_VIDNETS_PILLARS: VidnetsPillarItem[] = [
  {
    step: '01 · CREATE',
    title: 'Turn scripts into studio videos',
    metric: '10×',
    metricLabel: 'faster than manual editing',
    bullets: ['AI Script & Beat Analyzer', '15+ Genre Presets'],
    accent: vidnetsTokens.accent,
    delay: 18,
  },
  {
    step: '02 · SCALE',
    title: 'Local Remotion + FFmpeg render',
    metric: '4K',
    metricLabel: 'spring physics & kinetic type',
    bullets: ['Zero Cloud Bottlenecks', 'Multi-Track Audio Mixing'],
    accent: vidnetsTokens.accentMid,
    delay: 54,
  },
  {
    step: '03 · AUTOMATE',
    title: 'Headless queue & Agent CLI',
    metric: '$149',
    metricLabel: 'Lifetime Pro · one payment',
    bullets: ['VIDNETS_AGENT.cmd Protocol', 'No Monthly Subscriptions'],
    accent: vidnetsTokens.accent2,
    delay: 90,
  },
];

export type VidnetsPillarCardsProps = {
  eyebrow?: string;
  headline?: string;
  pillars?: VidnetsPillarItem[];
};

/**
 * @component [UI-11] VidnetsPillarCards
 * @category Value Proposition / Create · Scale · Automate Metrics
 * @motionBlurSafe true
 */
export const VidnetsPillarCards: React.FC<VidnetsPillarCardsProps> = ({
  eyebrow = 'Create · Scale · Automate',
  headline = 'Your documentary studio. One payment.',
  pillars = DEFAULT_VIDNETS_PILLARS,
}) => {
  const frame = useCurrentFrame();
  const {fps, durationInFrames} = useVideoConfig();

  const fadeIn = interpolate(frame, [0, 12], [0, 1], {extrapolateRight: 'clamp'});
  const driftScale = interpolate(frame, [0, durationInFrames], [0.97, 1.03], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const headerEnter = spring({frame, fps, config: {damping: 24, stiffness: 130}});
  const headerY = interpolate(headerEnter, [0, 1], [24, 0]);

  return (
    <AbsoluteFill style={{justifyContent: 'center', alignItems: 'center', opacity: fadeIn}}>
      <div
        style={{
          width: 1560,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 50,
          transform: `scale(${driftScale})`,
        }}
      >
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 14,
            transform: `translateY(${headerY}px)`,
          }}
        >
          <div
            style={{
              fontFamily: vidnetsTokens.fontMono,
              fontSize: 16,
              fontWeight: 600,
              letterSpacing: '0.18em',
              textTransform: 'uppercase',
              color: vidnetsTokens.accent2,
            }}
          >
            {eyebrow}
          </div>
          <div
            style={{
              fontFamily: vidnetsTokens.fontDisplay,
              fontSize: 56,
              fontWeight: 700,
              letterSpacing: '-0.03em',
              color: vidnetsTokens.textBright,
              textAlign: 'center',
            }}
          >
            {headline}
          </div>
        </div>

        <div style={{width: '100%', display: 'flex', gap: 32}}>
          {pillars.map((card, idx) => {
            const s = spring({
              frame: Math.max(0, frame - card.delay),
              fps,
              config: {damping: 20, stiffness: 130},
            });
            const cardOpacity = frame < card.delay ? 0 : s;
            const cardY = interpolate(s, [0, 1], [48, 0]);
            const floatY = Math.sin(frame * 0.045 + idx * 1.4) * 5;

            return (
              <div
                key={card.step}
                style={{
                  flex: 1,
                  opacity: cardOpacity,
                  transform: `translateY(${cardY + floatY}px)`,
                  borderRadius: 28,
                  padding: 38,
                  background: vidnetsTokens.bg.surfaceGlass,
                  border: `1.5px solid ${vidnetsTokens.surfaceBorder}`,
                  boxShadow:
                    '0 30px 80px rgba(0,0,0,0.55), 0 0 40px rgba(56,189,248,0.06)',
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'space-between',
                  gap: 28,
                }}
              >
                <div style={{display: 'flex', flexDirection: 'column', gap: 14}}>
                  <div
                    style={{
                      fontFamily: vidnetsTokens.fontMono,
                      fontSize: 15,
                      fontWeight: 700,
                      letterSpacing: '0.12em',
                      color: card.accent,
                    }}
                  >
                    {card.step}
                  </div>
                  <div
                    style={{
                      fontFamily: vidnetsTokens.fontDisplay,
                      fontSize: 28,
                      fontWeight: 700,
                      lineHeight: 1.2,
                      color: vidnetsTokens.textBright,
                    }}
                  >
                    {card.title}
                  </div>
                </div>

                <div
                  style={{
                    padding: '22px 24px',
                    borderRadius: 20,
                    background: vidnetsTokens.bg.surfaceDeep,
                    border: '1px solid rgba(255,255,255,0.07)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <div
                    style={{
                      fontFamily: vidnetsTokens.fontDisplay,
                      fontSize: 64,
                      fontWeight: 800,
                      letterSpacing: '-0.04em',
                      color: card.accent,
                      lineHeight: 1.0,
                    }}
                  >
                    {card.metric}
                  </div>
                  <div
                    style={{
                      fontFamily: vidnetsTokens.font,
                      fontSize: 17,
                      color: vidnetsTokens.textMuted,
                    }}
                  >
                    {card.metricLabel}
                  </div>
                </div>

                <div style={{display: 'flex', flexDirection: 'column', gap: 10}}>
                  {card.bullets.map((b) => (
                    <div
                      key={b}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 10,
                        fontFamily: vidnetsTokens.font,
                        fontSize: 18,
                        color: vidnetsTokens.text,
                      }}
                    >
                      <span
                        style={{
                          width: 8,
                          height: 8,
                          borderRadius: '50%',
                          background: card.accent,
                        }}
                      />
                      {b}
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </AbsoluteFill>
  );
};
