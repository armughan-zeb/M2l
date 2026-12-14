import React from 'react';
import {interpolate, useCurrentFrame} from 'remotion';
import {vidnetsTokens} from '../theme';

export type VidnetsSpeechAnalyzerProps = {
  title?: string;
  badge?: string;
  words?: string[];
  beatTags?: string[];
  sweepStart?: number;
  sweepEnd?: number;
};

const DEFAULT_WORDS = [
  'Every',
  'empire',
  'rises',
  'on',
  'logistics,',
  'and',
  'collapses',
  'when',
  'supply',
  'lines',
  'snap.',
];

/**
 * @component [UI-03] VidnetsSpeechAnalyzer
 * @category Editorial Brain / Whisper Sync Card
 * @motionBlurSafe true
 */
export const VidnetsSpeechAnalyzer: React.FC<VidnetsSpeechAnalyzerProps> = ({
  title = 'Script & Speech Analyzer',
  badge = 'WHISPER SYNC',
  words = DEFAULT_WORDS,
  beatTags = ['Beat 01 · Hook', 'Stat · 400 Years', 'Cut · Map Zoom'],
  sweepStart = 38,
  sweepEnd = 250,
}) => {
  const frame = useCurrentFrame();

  const activeWord = Math.floor(
    interpolate(frame, [sweepStart, sweepEnd], [0, words.length], {
      extrapolateLeft: 'clamp',
      extrapolateRight: 'clamp',
    }),
  );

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
        gap: 28,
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
            color: vidnetsTokens.accentMid,
            padding: '6px 14px',
            borderRadius: 999,
            background: 'rgba(56, 189, 248, 0.12)',
            border: '1px solid rgba(56, 189, 248, 0.28)',
          }}
        >
          {badge}
        </span>
      </div>

      <div
        style={{
          padding: 26,
          borderRadius: 20,
          background: vidnetsTokens.bg.surfaceDeep,
          border: '1px solid rgba(255, 255, 255, 0.06)',
          display: 'flex',
          flexWrap: 'wrap',
          gap: '10px 12px',
          lineHeight: 1.45,
        }}
      >
        {words.map((word, idx) => {
          const isActive = idx === activeWord;
          const isPast = idx < activeWord;
          return (
            <span
              key={`${word}-${idx}`}
              style={{
                fontFamily: vidnetsTokens.font,
                fontSize: 28,
                fontWeight: isActive ? 700 : 500,
                padding: '2px 10px',
                borderRadius: 10,
                color: isActive
                  ? '#050508'
                  : isPast
                  ? vidnetsTokens.textBright
                  : 'rgba(237,237,242,0.42)',
                background: isActive
                  ? `linear-gradient(90deg, ${vidnetsTokens.accentMid}, ${vidnetsTokens.accent2})`
                  : isPast
                  ? 'rgba(56,189,248,0.12)'
                  : 'transparent',
              }}
            >
              {word}
            </span>
          );
        })}
      </div>

      <div
        style={{
          height: 82,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 6,
          padding: '0 8px',
        }}
      >
        {Array.from({length: 36}).map((_, i) => {
          const wave =
            0.28 +
            0.72 *
              Math.abs(
                Math.sin(frame * 0.14 + i * 0.52) * Math.cos(frame * 0.07 - i * 0.23),
              );
          const passed = i / 36 <= frame / Math.max(1, sweepEnd);
          return (
            <div
              key={i}
              style={{
                flex: 1,
                height: `${Math.round(wave * 100)}%`,
                borderRadius: 999,
                background: passed
                  ? `linear-gradient(180deg, ${vidnetsTokens.accent2}, ${vidnetsTokens.accent})`
                  : 'rgba(255, 255, 255, 0.12)',
              }}
            />
          );
        })}
      </div>

      <div style={{display: 'flex', gap: 12, flexWrap: 'wrap'}}>
        {beatTags.map((tag) => (
          <span
            key={tag}
            style={{
              fontFamily: vidnetsTokens.fontMono,
              fontSize: 15,
              color: vidnetsTokens.text,
              padding: '7px 14px',
              borderRadius: 10,
              background: 'rgba(124, 92, 255, 0.14)',
              border: '1px solid rgba(124, 92, 255, 0.30)',
            }}
          >
            {tag}
          </span>
        ))}
      </div>
    </div>
  );
};
