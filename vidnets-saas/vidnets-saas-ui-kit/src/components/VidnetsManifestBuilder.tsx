import React from 'react';
import {Easing, interpolate, spring, useCurrentFrame, useVideoConfig} from 'remotion';
import {vidnetsTokens} from '../theme';

export type VidnetsManifestStep = {
  index: string;
  title: string;
  detail: string;
  accent: string;
  startFrame: number;
};

export const DEFAULT_MANIFEST_STEPS: VidnetsManifestStep[] = [
  {
    index: '01',
    title: 'Kokoro Narration & Whisper Sync',
    detail: 'Word-level timings locked to ±12ms',
    accent: vidnetsTokens.accent,
    startFrame: 42,
  },
  {
    index: '02',
    title: 'YouTube-First & Mixed Media',
    detail: 'Grounded clips · frame-verified crops',
    accent: vidnetsTokens.accentMid,
    startFrame: 105,
  },
  {
    index: '03',
    title: 'Editorial Director & 80+ SFX',
    detail: 'Kinetic typography, charts & sound cues',
    accent: vidnetsTokens.accent2,
    startFrame: 168,
  },
];

export type VidnetsManifestBuilderProps = {
  title?: string;
  statusBadge?: string;
  steps?: VidnetsManifestStep[];
};

/**
 * @component [UI-04] VidnetsManifestBuilder
 * @category Editorial Brain / SemanticEditManifest Panel
 * @motionBlurSafe true
 */
export const VidnetsManifestBuilder: React.FC<VidnetsManifestBuilderProps> = ({
  title = 'SemanticEditManifest',
  statusBadge = 'AUTO-BUILDING',
  steps = DEFAULT_MANIFEST_STEPS,
}) => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();

  return (
    <div
      style={{
        flex: 1,
        borderRadius: 28,
        background: vidnetsTokens.bg.surfaceGlass,
        border: `1px solid ${vidnetsTokens.surfaceBorder}`,
        boxShadow: '0 32px 80px rgba(0,0,0,0.45)',
        padding: 36,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        gap: 20,
      }}
    >
      <div style={{display: 'flex', alignItems: 'center', justifyContent: 'space-between'}}>
        <span
          style={{
            fontFamily: vidnetsTokens.fontDisplay,
            fontSize: 24,
            fontWeight: 700,
            color: vidnetsTokens.textBright,
          }}
        >
          {title}
        </span>
        <span
          style={{
            fontFamily: vidnetsTokens.fontMono,
            fontSize: 14,
            color: vidnetsTokens.success,
            padding: '6px 14px',
            borderRadius: 999,
            background: 'rgba(52, 211, 153, 0.12)',
            border: '1px solid rgba(52, 211, 153, 0.28)',
          }}
        >
          {statusBadge}
        </span>
      </div>

      <div style={{display: 'flex', flexDirection: 'column', gap: 18}}>
        {steps.map((step) => {
          const s = spring({
            frame: Math.max(0, frame - step.startFrame),
            fps,
            config: {damping: 22, stiffness: 140},
          });
          const cardOpacity =
            frame < step.startFrame ? 0.18 : interpolate(s, [0, 1], [0.2, 1]);
          const cardX = frame < step.startFrame ? 30 : interpolate(s, [0, 1], [30, 0]);
          const progress = interpolate(
            frame,
            [step.startFrame + 8, step.startFrame + 72],
            [0, 100],
            {
              easing: Easing.out(Easing.cubic),
              extrapolateLeft: 'clamp',
              extrapolateRight: 'clamp',
            },
          );

          return (
            <div
              key={step.index}
              style={{
                opacity: cardOpacity,
                transform: `translateX(${cardX}px)`,
                padding: '20px 24px',
                borderRadius: 18,
                background: vidnetsTokens.bg.surfaceDeep,
                border: '1px solid rgba(255, 255, 255, 0.07)',
                display: 'flex',
                flexDirection: 'column',
                gap: 12,
              }}
            >
              <div style={{display: 'flex', alignItems: 'center', justifyContent: 'space-between'}}>
                <div style={{display: 'flex', alignItems: 'center', gap: 14}}>
                  <span
                    style={{
                      fontFamily: vidnetsTokens.fontMono,
                      fontSize: 16,
                      fontWeight: 700,
                      color: step.accent,
                      padding: '4px 10px',
                      borderRadius: 8,
                      background: 'rgba(255,255,255,0.05)',
                    }}
                  >
                    {step.index}
                  </span>
                  <span
                    style={{
                      fontFamily: vidnetsTokens.fontDisplay,
                      fontSize: 22,
                      fontWeight: 700,
                      color: vidnetsTokens.textBright,
                    }}
                  >
                    {step.title}
                  </span>
                </div>
                <span
                  style={{
                    fontFamily: vidnetsTokens.fontMono,
                    fontSize: 15,
                    color: progress >= 99 ? vidnetsTokens.success : vidnetsTokens.textMuted,
                  }}
                >
                  {Math.round(progress)}%
                </span>
              </div>

              <div style={{fontFamily: vidnetsTokens.font, fontSize: 17, color: vidnetsTokens.textMuted}}>
                {step.detail}
              </div>

              <div
                style={{
                  width: '100%',
                  height: 5,
                  borderRadius: 999,
                  background: 'rgba(255,255,255,0.07)',
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    width: `${progress}%`,
                    height: '100%',
                    borderRadius: 999,
                    background: `linear-gradient(90deg, ${step.accent}, ${vidnetsTokens.accent2})`,
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
