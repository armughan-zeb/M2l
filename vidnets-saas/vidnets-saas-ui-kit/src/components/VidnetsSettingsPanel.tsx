import React from 'react';
import {interpolate, spring, useCurrentFrame, useVideoConfig} from 'remotion';
import {vidnetsTokens} from '../theme';

export type VidnetsSettingField = {
  group: string;
  label: string;
  value: string;
  accent?: string;
};

const DEFAULT_FIELDS: VidnetsSettingField[] = [
  {group: '⚙️ Video Settings', label: 'Aspect Ratio', value: '16:9 Landscape · 4K', accent: vidnetsTokens.accentMid},
  {group: '🎙️ Voice & Audio', label: 'Narration Engine', value: 'Kokoro Neural TTS · Whisper Word Sync', accent: vidnetsTokens.accent},
  {group: '🖼️ Visuals', label: 'Retrieval Mode', value: 'YouTube-First + Mixed Media Grounding', accent: vidnetsTokens.accent2},
  {group: '📝 Captions', label: 'Caption Style', value: 'Word-Highlighted · Plus Jakarta Sans', accent: vidnetsTokens.success},
];

export type VidnetsSettingsPanelProps = {
  title?: string;
  fields?: VidnetsSettingField[];
  musicDuckingPct?: number;
};

/**
 * @component [UI-14] VidnetsSettingsPanel
 * @category Video Settings & Captions Inspector (mirrors #videoSettingsModal)
 * @motionBlurSafe true
 */
export const VidnetsSettingsPanel: React.FC<VidnetsSettingsPanelProps> = ({
  title = 'Video Settings & Editorial Controls',
  fields = DEFAULT_FIELDS,
  musicDuckingPct = 28,
}) => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();

  const enter = spring({frame, fps, config: {damping: 24, stiffness: 130}});

  return (
    <div
      style={{
        width: 820,
        opacity: enter,
        transform: `translateY(${interpolate(enter, [0, 1], [22, 0])}px)`,
        borderRadius: 26,
        background: vidnetsTokens.bg.surfaceGlass,
        border: `1.5px solid ${vidnetsTokens.surfaceBorder}`,
        padding: 34,
        display: 'flex',
        flexDirection: 'column',
        gap: 22,
      }}
    >
      <div style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center'}}>
        <span
          style={{
            fontFamily: vidnetsTokens.fontDisplay,
            fontSize: 28,
            fontWeight: 700,
            color: vidnetsTokens.textBright,
          }}
        >
          {title}
        </span>
        <span
          style={{
            fontFamily: vidnetsTokens.fontMono,
            fontSize: 13,
            color: vidnetsTokens.accent2,
            padding: '6px 14px',
            borderRadius: 999,
            background: 'rgba(0, 224, 255, 0.12)',
            border: '1px solid rgba(0, 224, 255, 0.28)',
          }}
        >
          DIRECTOR MODE ON
        </span>
      </div>

      <div style={{display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16}}>
        {fields.map((f, idx) => {
          const s = spring({
            frame: Math.max(0, frame - idx * 10),
            fps,
            config: {damping: 22, stiffness: 150},
          });
          return (
            <div
              key={f.label}
              style={{
                opacity: s,
                transform: `translateY(${interpolate(s, [0, 1], [14, 0])}px)`,
                padding: '18px 20px',
                borderRadius: 18,
                background: vidnetsTokens.bg.surfaceDeep,
                border: '1px solid rgba(255,255,255,0.08)',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <span style={{fontFamily: vidnetsTokens.fontMono, fontSize: 12, color: f.accent ?? vidnetsTokens.accentMid}}>
                {f.group}
              </span>
              <span style={{fontFamily: vidnetsTokens.font, fontSize: 14, color: vidnetsTokens.textMuted}}>
                {f.label}
              </span>
              <span style={{fontFamily: vidnetsTokens.fontDisplay, fontSize: 19, fontWeight: 700, color: vidnetsTokens.textBright}}>
                {f.value}
              </span>
            </div>
          );
        })}
      </div>

      {/* Music Volume Slider Bar */}
      <div
        style={{
          padding: '16px 20px',
          borderRadius: 16,
          background: vidnetsTokens.bg.surfaceDeep,
          border: '1px solid rgba(255,255,255,0.07)',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        <div style={{display: 'flex', justifyContent: 'space-between'}}>
          <span style={{fontFamily: vidnetsTokens.font, fontSize: 15, fontWeight: 600, color: vidnetsTokens.text}}>
            Score Auto-Ducking Level
          </span>
          <span style={{fontFamily: vidnetsTokens.fontMono, fontSize: 14, color: vidnetsTokens.accentMid}}>
            {musicDuckingPct}%
          </span>
        </div>
        <div style={{height: 6, borderRadius: 999, background: 'rgba(255,255,255,0.08)', overflow: 'hidden'}}>
          <div
            style={{
              width: `${musicDuckingPct}%`,
              height: '100%',
              background: `linear-gradient(90deg, ${vidnetsTokens.accent}, ${vidnetsTokens.accent2})`,
            }}
          />
        </div>
      </div>
    </div>
  );
};
