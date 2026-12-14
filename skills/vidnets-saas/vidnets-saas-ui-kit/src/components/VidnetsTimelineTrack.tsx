import React from 'react';
import {Easing, interpolate, useCurrentFrame, useVideoConfig} from 'remotion';
import {vidnetsTokens} from '../theme';

export type VidnetsCueTag = {
  label: string;
  at: number; // 0..1 position
  color: string;
};

export type VidnetsTimelineTrackProps = {
  cues?: VidnetsCueTag[];
  startFrame?: number;
  endFrame?: number;
};

const DEFAULT_CUES: VidnetsCueTag[] = [
  {label: 'whoosh_soft.wav', at: 0.18, color: vidnetsTokens.accent},
  {label: 'impact_soft.wav', at: 0.45, color: vidnetsTokens.accentMid},
  {label: 'data_tick.wav', at: 0.72, color: vidnetsTokens.accent2},
];

/**
 * @component [UI-06] VidnetsTimelineTrack
 * @category Editor / Multi-Track Production Timeline (mirrors #productionTimeline)
 * @motionBlurSafe true
 */
export const VidnetsTimelineTrack: React.FC<VidnetsTimelineTrackProps> = ({
  cues = DEFAULT_CUES,
  startFrame = 20,
  endFrame,
}) => {
  const frame = useCurrentFrame();
  const {durationInFrames} = useVideoConfig();

  const resolvedEnd = endFrame ?? Math.max(startFrame + 30, durationInFrames - 18);
  const playheadPct = interpolate(frame, [startFrame, resolvedEnd], [0.06, 0.94], {
    easing: Easing.inOut(Easing.quad),
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });

  const tracks = [
    {
      name: 'Video + Motion',
      blocks: [
        {left: '0%', width: '28%', color: 'rgba(124, 92, 255, 0.35)', border: vidnetsTokens.accent},
        {left: '30%', width: '34%', color: 'rgba(56, 189, 248, 0.30)', border: vidnetsTokens.accentMid},
        {left: '66%', width: '34%', color: 'rgba(0, 224, 255, 0.28)', border: vidnetsTokens.accent2},
      ],
    },
    {
      name: 'Kokoro Voice',
      blocks: [
        {left: '2%', width: '44%', color: 'rgba(52, 211, 153, 0.25)', border: vidnetsTokens.success},
        {left: '49%', width: '48%', color: 'rgba(52, 211, 153, 0.25)', border: vidnetsTokens.success},
      ],
    },
    {
      name: 'SFX + Score',
      blocks: [
        {
          left: '0%',
          width: '100%',
          color: 'rgba(148, 163, 184, 0.14)',
          border: 'rgba(148,163,184,0.35)',
        },
      ],
    },
  ];

  return (
    <div
      style={{
        height: 205,
        borderTop: '1px solid rgba(255,255,255,0.08)',
        background: 'rgba(7, 10, 18, 0.95)',
        padding: '16px 24px',
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
      }}
    >
      <div style={{position: 'relative', height: 24}}>
        {cues.map((cue) => {
          const active = playheadPct >= cue.at;
          return (
            <div
              key={cue.label}
              style={{
                position: 'absolute',
                left: `${cue.at * 100}%`,
                transform: 'translateX(-50%)',
                padding: '3px 10px',
                borderRadius: 6,
                fontFamily: vidnetsTokens.fontMono,
                fontSize: 12,
                background: active ? 'rgba(0, 224, 255, 0.18)' : 'rgba(255,255,255,0.05)',
                color: active ? vidnetsTokens.accent2 : vidnetsTokens.textMuted,
                border: `1px solid ${active ? cue.color : 'rgba(255,255,255,0.08)'}`,
              }}
            >
              {cue.label}
            </div>
          );
        })}
      </div>

      {tracks.map((track) => (
        <div key={track.name} style={{display: 'flex', alignItems: 'center', gap: 16, height: 34}}>
          <span
            style={{
              width: 140,
              fontFamily: vidnetsTokens.fontMono,
              fontSize: 13,
              color: vidnetsTokens.textMuted,
              flexShrink: 0,
            }}
          >
            {track.name}
          </span>
          <div
            style={{
              flex: 1,
              height: 28,
              position: 'relative',
              background: 'rgba(255,255,255,0.03)',
              borderRadius: 8,
            }}
          >
            {track.blocks.map((b, i) => (
              <div
                key={i}
                style={{
                  position: 'absolute',
                  left: b.left,
                  width: b.width,
                  top: 2,
                  bottom: 2,
                  borderRadius: 6,
                  background: b.color,
                  border: `1px solid ${b.border}`,
                }}
              />
            ))}
          </div>
        </div>
      ))}

      <div
        style={{
          position: 'absolute',
          top: 42,
          bottom: 14,
          left: `calc(180px + (100% - 204px) * ${playheadPct})`,
          width: 3,
          background: vidnetsTokens.accent2,
          boxShadow: `0 0 14px ${vidnetsTokens.accent2}`,
        }}
      >
        <div
          style={{
            position: 'absolute',
            top: -6,
            left: -5,
            width: 13,
            height: 13,
            borderRadius: '50%',
            background: vidnetsTokens.accent2,
          }}
        />
      </div>
    </div>
  );
};
