import React from 'react';
import {Easing, Img, interpolate, spring, staticFile, useCurrentFrame, useVideoConfig} from 'remotion';
import {vidnetsTokens} from '../theme';

export type VidnetsAuthLandingProps = {
  brandName?: string;
  versionTag?: string;
  priceLabel?: string;
  backendPhase?: string;
  bootLogs?: string[];
};

const DEFAULT_LOGS = [
  '[boot] Initializing bundled Python 3.10 runtime...',
  '[remotion] Headless renderer verified (v4.0)',
  '[kokoro] Local neural TTS model warm',
  '[auth] Lifetime Pro license verified',
];

/**
 * @component [UI-08] VidnetsAuthLanding
 * @category Onboarding / Auth & Boot Card (mirrors src/landing.html)
 * @motionBlurSafe true
 */
export const VidnetsAuthLanding: React.FC<VidnetsAuthLandingProps> = ({
  brandName = 'Vidnets Studio',
  versionTag = 'v1',
  priceLabel = 'Purchase Lifetime Pro — $149',
  backendPhase = 'Ready',
  bootLogs = DEFAULT_LOGS,
}) => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();

  const enter = spring({frame, fps, config: {damping: 24, stiffness: 130}});
  const progress = interpolate(frame, [10, 120], [18, 100], {
    easing: Easing.out(Easing.cubic),
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });

  const visibleLogs = Math.min(
    bootLogs.length,
    Math.max(1, Math.floor(interpolate(frame, [12, 110], [1, bootLogs.length + 0.5]))),
  );

  return (
    <div
      style={{
        width: 520,
        opacity: enter,
        transform: `translateY(${interpolate(enter, [0, 1], [24, 0])}px)`,
        display: 'flex',
        flexDirection: 'column',
        gap: 18,
        padding: 32,
        borderRadius: 24,
        background: vidnetsTokens.bg.surfaceGlass,
        border: `1px solid ${vidnetsTokens.surfaceBorder}`,
        boxShadow: '0 24px 60px rgba(0, 0, 0, 0.45)',
      }}
    >
      <div style={{display: 'flex', alignItems: 'center', gap: 12}}>
        <Img
          src={staticFile('brand/vidnets-icon-glow.png')}
          style={{width: 42, height: 42, objectFit: 'contain'}}
        />
        <span
          style={{
            fontFamily: vidnetsTokens.fontDisplay,
            fontSize: 28,
            fontWeight: 800,
            letterSpacing: '-0.03em',
            color: vidnetsTokens.textBright,
          }}
        >
          {brandName}
        </span>
        <span
          style={{
            fontFamily: vidnetsTokens.fontMono,
            fontSize: 12,
            fontWeight: 700,
            padding: '3px 9px',
            borderRadius: 999,
            background: 'rgba(56, 189, 248, 0.14)',
            border: '1px solid rgba(56, 189, 248, 0.28)',
            color: vidnetsTokens.accentMid,
          }}
        >
          {versionTag}
        </span>
      </div>

      <div style={{fontFamily: vidnetsTokens.font, fontSize: 15, color: vidnetsTokens.textMuted, lineHeight: 1.45}}>
        Sign in with your purchase account to unlock Lifetime Pro.
      </div>

      <div style={{display: 'flex', flexDirection: 'column', gap: 10}}>
        <div
          style={{
            padding: '13px 18px',
            borderRadius: 12,
            background: 'rgba(255,255,255,0.06)',
            border: '1px solid rgba(255,255,255,0.14)',
            textAlign: 'center',
            fontFamily: vidnetsTokens.font,
            fontSize: 15,
            fontWeight: 600,
            color: vidnetsTokens.textBright,
          }}
        >
          Continue with Google
        </div>
        <div
          style={{
            padding: '13px 18px',
            borderRadius: 12,
            background: 'rgba(56, 189, 248, 0.14)',
            border: '1px solid rgba(56, 189, 248, 0.42)',
            textAlign: 'center',
            fontFamily: vidnetsTokens.fontDisplay,
            fontSize: 15,
            fontWeight: 700,
            color: vidnetsTokens.accent2,
          }}
        >
          {priceLabel}
        </div>
      </div>

      <div
        style={{
          background: vidnetsTokens.bg.surfaceDeep,
          border: '1px solid rgba(255,255,255,0.07)',
          borderRadius: 14,
          padding: 16,
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        <div style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center'}}>
          <span style={{fontFamily: vidnetsTokens.font, fontSize: 13, fontWeight: 600, color: vidnetsTokens.textMuted}}>
            Backend
          </span>
          <span
            style={{
              fontFamily: vidnetsTokens.fontMono,
              fontSize: 12,
              fontWeight: 700,
              padding: '3px 9px',
              borderRadius: 6,
              background: progress >= 99 ? 'rgba(52,211,153,0.14)' : 'rgba(56,189,248,0.14)',
              color: progress >= 99 ? vidnetsTokens.success : vidnetsTokens.accentMid,
            }}
          >
            {progress >= 99 ? backendPhase : 'Starting'}
          </span>
        </div>
        <div style={{height: 5, borderRadius: 999, background: 'rgba(255,255,255,0.07)', overflow: 'hidden'}}>
          <div
            style={{
              width: `${progress}%`,
              height: '100%',
              background: `linear-gradient(90deg, ${vidnetsTokens.accentMid}, ${vidnetsTokens.indigo})`,
            }}
          />
        </div>
      </div>

      <div
        style={{
          background: vidnetsTokens.bg.surfaceDeep,
          border: '1px solid rgba(255,255,255,0.07)',
          borderRadius: 14,
          padding: 14,
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            fontFamily: vidnetsTokens.font,
            fontSize: 12,
            fontWeight: 600,
            color: vidnetsTokens.textMuted,
            paddingBottom: 6,
            borderBottom: '1px solid rgba(255,255,255,0.06)',
          }}
        >
          <span>Boot Log</span>
          <span style={{fontFamily: vidnetsTokens.fontMono, color: vidnetsTokens.accentMid}}>
            {visibleLogs}
          </span>
        </div>
        {bootLogs.slice(0, visibleLogs).map((line, idx) => (
          <div
            key={idx}
            style={{
              fontFamily: vidnetsTokens.fontMono,
              fontSize: 12,
              color: idx === visibleLogs - 1 ? vidnetsTokens.accent2 : vidnetsTokens.textMuted,
            }}
          >
            {line}
          </div>
        ))}
      </div>
    </div>
  );
};
