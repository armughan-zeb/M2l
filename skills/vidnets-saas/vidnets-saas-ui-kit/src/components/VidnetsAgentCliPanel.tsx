import React from 'react';
import {interpolate, spring, useCurrentFrame, useVideoConfig} from 'remotion';
import {vidnetsTokens} from '../theme';

export type VidnetsCliLine = {
  cmd: string;
  out: string;
  atFrame: number;
};

const DEFAULT_LINES: VidnetsCliLine[] = [
  {
    cmd: 'VIDNETS_AGENT.cmd start',
    out: '✓ Headless backend ready on http://127.0.0.1:5050 (no Electron GUI)',
    atFrame: 12,
  },
  {
    cmd: 'VIDNETS_AGENT.cmd submit "video-request.json"',
    out: '✓ Queued job_89f1c2 · mode=external_agent · style=vox-editorial',
    atFrame: 65,
  },
  {
    cmd: 'VIDNETS_AGENT.cmd pending',
    out: '→ req_01: editorial_beat_plan · req_02: vision_crop_check',
    atFrame: 120,
  },
  {
    cmd: 'VIDNETS_AGENT.cmd job job_89f1c2',
    out: '✓ DONE · output/empires-1080p.mp4 (Remotion 30fps)',
    atFrame: 180,
  },
];

export type VidnetsAgentCliPanelProps = {
  title?: string;
  lines?: VidnetsCliLine[];
};

/**
 * @component [UI-10] VidnetsAgentCliPanel
 * @category Automation / Local Agent CLI Terminal (mirrors VIDNETS_AGENT.cmd)
 * @motionBlurSafe true
 */
export const VidnetsAgentCliPanel: React.FC<VidnetsAgentCliPanelProps> = ({
  title = 'VIDNETS_AGENT.cmd · Headless Agent Protocol',
  lines = DEFAULT_LINES,
}) => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();

  const enter = spring({frame, fps, config: {damping: 24, stiffness: 130}});

  return (
    <div
      style={{
        width: 940,
        opacity: enter,
        transform: `translateY(${interpolate(enter, [0, 1], [22, 0])}px)`,
        borderRadius: 24,
        background: '#060911',
        border: `1.5px solid ${vidnetsTokens.surfaceBorder}`,
        boxShadow: '0 32px 90px rgba(0, 0, 0, 0.6)',
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          height: 46,
          padding: '0 20px',
          background: 'rgba(14, 20, 36, 0.85)',
          borderBottom: '1px solid rgba(255,255,255,0.08)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
        }}
      >
        <div style={{display: 'flex', gap: 8}}>
          <span style={{width: 11, height: 11, borderRadius: '50%', background: '#ef4444'}} />
          <span style={{width: 11, height: 11, borderRadius: '50%', background: '#fbbf24'}} />
          <span style={{width: 11, height: 11, borderRadius: '50%', background: '#34d399'}} />
        </div>
        <span style={{fontFamily: vidnetsTokens.fontMono, fontSize: 13, color: vidnetsTokens.textMuted}}>
          {title}
        </span>
        <span style={{fontFamily: vidnetsTokens.fontMono, fontSize: 12, color: vidnetsTokens.accent2}}>
          DPAPI SCOPED
        </span>
      </div>

      <div style={{padding: 28, display: 'flex', flexDirection: 'column', gap: 18}}>
        {lines.map((item, idx) => {
          const visible = frame >= item.atFrame;
          const s = spring({
            frame: Math.max(0, frame - item.atFrame),
            fps,
            config: {damping: 22, stiffness: 160},
          });
          if (!visible) return null;

          return (
            <div
              key={idx}
              style={{
                opacity: s,
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div style={{fontFamily: vidnetsTokens.fontMono, fontSize: 17, color: vidnetsTokens.textBright}}>
                <span style={{color: vidnetsTokens.accentMid}}>&gt; </span>
                {item.cmd}
              </div>
              <div
                style={{
                  fontFamily: vidnetsTokens.fontMono,
                  fontSize: 15,
                  color: item.out.startsWith('✓') ? vidnetsTokens.success : vidnetsTokens.accent2,
                  paddingLeft: 18,
                }}
              >
                {item.out}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
