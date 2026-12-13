import React from 'react';
import {Easing, interpolate, spring, useCurrentFrame, useVideoConfig} from 'remotion';
import {vidnetsTokens} from '../theme';

export type VidnetsQueueJob = {
  id: string;
  title: string;
  style: string;
  backend: 'Remotion' | 'FFmpeg';
  status: 'Completed' | 'Rendering' | 'Queued';
  baseProgress: number;
};

const DEFAULT_JOBS: VidnetsQueueJob[] = [
  {
    id: 'job-01',
    title: 'Why Empires Collapse in 10 Minutes',
    style: 'Vox Editorial · 1080p',
    backend: 'Remotion',
    status: 'Completed',
    baseProgress: 100,
  },
  {
    id: 'job-02',
    title: 'Ancient Winter Survival Story',
    style: 'Doodle Verse · 1080p',
    backend: 'Remotion',
    status: 'Rendering',
    baseProgress: 52,
  },
  {
    id: 'job-03',
    title: 'How Semiconductor Fabs Work',
    style: 'Engineering Blueprint · 4K',
    backend: 'Remotion',
    status: 'Queued',
    baseProgress: 0,
  },
];

export type VidnetsRenderQueueProps = {
  heading?: string;
  jobs?: VidnetsQueueJob[];
};

/**
 * @component [UI-09] VidnetsRenderQueue
 * @category Background Queue / Job Monitor (mirrors #section-queue)
 * @motionBlurSafe true
 */
export const VidnetsRenderQueue: React.FC<VidnetsRenderQueueProps> = ({
  heading = 'Background Render Queue',
  jobs = DEFAULT_JOBS,
}) => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();

  return (
    <div
      style={{
        width: 820,
        borderRadius: 26,
        background: vidnetsTokens.bg.surfaceGlass,
        border: `1px solid ${vidnetsTokens.surfaceBorder}`,
        padding: 32,
        display: 'flex',
        flexDirection: 'column',
        gap: 20,
      }}
    >
      <div style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center'}}>
        <span
          style={{
            fontFamily: vidnetsTokens.fontDisplay,
            fontSize: 26,
            fontWeight: 700,
            color: vidnetsTokens.textBright,
          }}
        >
          {heading}
        </span>
        <span
          style={{
            fontFamily: vidnetsTokens.fontMono,
            fontSize: 13,
            color: vidnetsTokens.accent2,
            padding: '5px 12px',
            borderRadius: 999,
            background: 'rgba(0,224,255,0.12)',
            border: '1px solid rgba(0,224,255,0.28)',
          }}
        >
          {jobs.length} ACTIVE JOBS
        </span>
      </div>

      {jobs.map((job, idx) => {
        const s = spring({
          frame: Math.max(0, frame - idx * 14),
          fps,
          config: {damping: 22, stiffness: 140},
        });
        const pct =
          job.status === 'Rendering'
            ? interpolate(frame, [10, 160], [job.baseProgress, 98], {
                easing: Easing.out(Easing.quad),
                extrapolateLeft: 'clamp',
                extrapolateRight: 'clamp',
              })
            : job.baseProgress;

        const statusColor =
          job.status === 'Completed'
            ? vidnetsTokens.success
            : job.status === 'Rendering'
            ? vidnetsTokens.accent2
            : vidnetsTokens.textMuted;

        return (
          <div
            key={job.id}
            style={{
              opacity: s,
              transform: `translateY(${interpolate(s, [0, 1], [16, 0])}px)`,
              padding: '18px 22px',
              borderRadius: 18,
              background: vidnetsTokens.bg.surfaceDeep,
              border: '1px solid rgba(255,255,255,0.07)',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center'}}>
              <div style={{display: 'flex', flexDirection: 'column', gap: 3}}>
                <span
                  style={{
                    fontFamily: vidnetsTokens.fontDisplay,
                    fontSize: 20,
                    fontWeight: 700,
                    color: vidnetsTokens.textBright,
                  }}
                >
                  {job.title}
                </span>
                <span style={{fontFamily: vidnetsTokens.fontMono, fontSize: 13, color: vidnetsTokens.textMuted}}>
                  {job.style} · {job.backend} Engine
                </span>
              </div>

              <span
                style={{
                  fontFamily: vidnetsTokens.fontMono,
                  fontSize: 13,
                  fontWeight: 700,
                  color: statusColor,
                  padding: '5px 12px',
                  borderRadius: 999,
                  background: 'rgba(255,255,255,0.05)',
                }}
              >
                {job.status} · {Math.round(pct)}%
              </span>
            </div>

            <div style={{height: 5, borderRadius: 999, background: 'rgba(255,255,255,0.06)', overflow: 'hidden'}}>
              <div
                style={{
                  width: `${pct}%`,
                  height: '100%',
                  background:
                    job.status === 'Completed'
                      ? vidnetsTokens.success
                      : `linear-gradient(90deg, ${vidnetsTokens.accent}, ${vidnetsTokens.accent2})`,
                }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
};
