import React from 'react';
import {Img, staticFile} from 'remotion';
import {vidnetsTokens} from '../theme';

export type VidnetsSidebarSetting = {
  label: string;
  val: string;
};

export type VidnetsStudioWindowProps = {
  appName?: string;
  badgeText?: string;
  engineStatus?: string;
  exportLabel?: string;
  sidebarSettings?: VidnetsSidebarSetting[];
  activeSettingIndex?: number;
  previewContent: React.ReactNode;
  bottomDock?: React.ReactNode;
};

const DEFAULT_SIDEBAR: VidnetsSidebarSetting[] = [
  {label: 'Visual Style', val: 'Vox Editorial'},
  {label: 'Voiceover', val: 'Kokoro Neural'},
  {label: 'Media Source', val: 'YouTube + Mixed'},
  {label: 'Sound Design', val: 'Auto SFX + Ducking'},
  {label: 'Captions', val: 'Word-Synced'},
];

/**
 * @component [UI-05] VidnetsStudioWindow
 * @category Desktop App Shell (mirrors Vidnets Studio v1 window + sidebar inspector)
 * @motionBlurSafe true
 */
export const VidnetsStudioWindow: React.FC<VidnetsStudioWindowProps> = ({
  appName = 'Vidnets Studio v1',
  badgeText = 'Documentary · 1080p / 4K',
  engineStatus = '● Remotion Engine Ready',
  exportLabel = 'Export MP4',
  sidebarSettings = DEFAULT_SIDEBAR,
  activeSettingIndex = 0,
  previewContent,
  bottomDock,
}) => {
  return (
    <div
      style={{
        width: '100%',
        height: 760,
        borderRadius: 26,
        background: 'rgba(10, 15, 26, 0.90)',
        border: `1.5px solid ${vidnetsTokens.surfaceBorder}`,
        boxShadow: '0 40px 100px rgba(0, 0, 0, 0.65)',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      {/* Topbar */}
      <div
        style={{
          height: 56,
          padding: '0 24px',
          borderBottom: '1px solid rgba(255,255,255,0.07)',
          background: 'rgba(6, 9, 17, 0.85)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
        }}
      >
        <div style={{display: 'flex', alignItems: 'center', gap: 12}}>
          <Img
            src={staticFile('brand/vidnets-icon-glow.png')}
            style={{width: 24, height: 24, objectFit: 'contain'}}
          />
          <span
            style={{
              fontFamily: vidnetsTokens.fontDisplay,
              fontSize: 17,
              fontWeight: 700,
              color: vidnetsTokens.textBright,
            }}
          >
            {appName}
          </span>
          <span
            style={{
              fontFamily: vidnetsTokens.fontMono,
              fontSize: 13,
              color: vidnetsTokens.accentMid,
              padding: '2px 10px',
              borderRadius: 999,
              background: 'rgba(56, 189, 248, 0.12)',
            }}
          >
            {badgeText}
          </span>
        </div>

        <div style={{display: 'flex', alignItems: 'center', gap: 14}}>
          <span style={{fontFamily: vidnetsTokens.fontMono, fontSize: 14, color: vidnetsTokens.success}}>
            {engineStatus}
          </span>
          <div
            style={{
              padding: '6px 16px',
              borderRadius: 10,
              background: `linear-gradient(100deg, ${vidnetsTokens.accent}, ${vidnetsTokens.accentMid})`,
              fontFamily: vidnetsTokens.fontDisplay,
              fontSize: 14,
              fontWeight: 700,
              color: '#ffffff',
            }}
          >
            {exportLabel}
          </div>
        </div>
      </div>

      {/* Main Workspace */}
      <div style={{flex: 1, display: 'flex', minHeight: 0}}>
        <div
          style={{
            width: 320,
            borderRight: '1px solid rgba(255,255,255,0.07)',
            padding: 24,
            display: 'flex',
            flexDirection: 'column',
            gap: 16,
            background: 'rgba(8, 12, 20, 0.65)',
          }}
        >
          {sidebarSettings.map((item, idx) => {
            const active = idx === activeSettingIndex;
            return (
              <div
                key={item.label}
                style={{
                  padding: '13px 16px',
                  borderRadius: 14,
                  background: active ? 'rgba(56, 189, 248, 0.10)' : 'rgba(255, 255, 255, 0.03)',
                  border: active
                    ? '1px solid rgba(56, 189, 248, 0.35)'
                    : '1px solid rgba(255, 255, 255, 0.06)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                }}
              >
                <span
                  style={{
                    fontFamily: vidnetsTokens.fontMono,
                    fontSize: 12,
                    textTransform: 'uppercase',
                    letterSpacing: '0.08em',
                    color: vidnetsTokens.textMuted,
                  }}
                >
                  {item.label}
                </span>
                <span
                  style={{
                    fontFamily: vidnetsTokens.fontDisplay,
                    fontSize: 18,
                    fontWeight: 700,
                    color: active ? vidnetsTokens.accentMid : vidnetsTokens.textBright,
                  }}
                >
                  {item.val}
                </span>
              </div>
            );
          })}
        </div>

        <div
          style={{
            flex: 1,
            padding: 26,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: '#050810',
          }}
        >
          {previewContent}
        </div>
      </div>

      {bottomDock}
    </div>
  );
};
