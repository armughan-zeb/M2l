import React from 'react';
import {Img, interpolate, spring, staticFile, useCurrentFrame, useVideoConfig} from 'remotion';
import {vidnetsTokens} from '../theme';

export type VidnetsProjectItem = {
  title: string;
  style: string;
  duration: string;
  thumb: string;
};

const DEFAULT_PROJECTS: VidnetsProjectItem[] = [
  {title: 'Why Empires Collapse', style: 'Documentary · 1080p', duration: '10:14', thumb: 'cards/documentary.jpg'},
  {title: 'Ancient Winter Survival', style: 'Doodle Verse · 1080p', duration: '04:32', thumb: 'cards/doodle-verse.jpg'},
  {title: 'Silk Road Trade Routes', style: 'Map Animation · 4K', duration: '07:45', thumb: 'cards/map-animation.jpg'},
];

export type VidnetsProjectsGalleryProps = {
  heading?: string;
  projects?: VidnetsProjectItem[];
};

/**
 * @component [UI-15] VidnetsProjectsGallery
 * @category Projects Gallery & Export Cards (mirrors #section-gallery + #projectPreviewPanel)
 * @motionBlurSafe true
 */
export const VidnetsProjectsGallery: React.FC<VidnetsProjectsGalleryProps> = ({
  heading = 'Projects & Exports',
  projects = DEFAULT_PROJECTS,
}) => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();

  return (
    <div
      style={{
        width: 1320,
        borderRadius: 26,
        background: vidnetsTokens.bg.surfaceGlass,
        border: `1.5px solid ${vidnetsTokens.surfaceBorder}`,
        padding: 34,
        display: 'flex',
        flexDirection: 'column',
        gap: 24,
      }}
    >
      <div style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center'}}>
        <span
          style={{
            fontFamily: vidnetsTokens.fontDisplay,
            fontSize: 32,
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
            color: vidnetsTokens.success,
            padding: '6px 14px',
            borderRadius: 999,
            background: 'rgba(52, 211, 153, 0.12)',
            border: '1px solid rgba(52, 211, 153, 0.28)',
          }}
        >
          MP4 READY TO PUBLISH
        </span>
      </div>

      <div style={{display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 22}}>
        {projects.map((proj, idx) => {
          const s = spring({
            frame: Math.max(0, frame - idx * 10),
            fps,
            config: {damping: 22, stiffness: 140},
          });
          return (
            <div
              key={proj.title}
              style={{
                opacity: s,
                transform: `translateY(${interpolate(s, [0, 1], [18, 0])}px)`,
                borderRadius: 20,
                overflow: 'hidden',
                background: vidnetsTokens.bg.surfaceDeep,
                border: '1px solid rgba(255,255,255,0.08)',
                display: 'flex',
                flexDirection: 'column',
              }}
            >
              <div style={{position: 'relative', height: 210}}>
                <Img
                  src={staticFile(proj.thumb)}
                  style={{width: '100%', height: '100%', objectFit: 'cover'}}
                />
                <div
                  style={{
                    position: 'absolute',
                    bottom: 10,
                    right: 10,
                    padding: '4px 10px',
                    borderRadius: 8,
                    background: 'rgba(5, 5, 8, 0.85)',
                    fontFamily: vidnetsTokens.fontMono,
                    fontSize: 13,
                    color: vidnetsTokens.textBright,
                  }}
                >
                  {proj.duration}
                </div>
              </div>
              <div style={{padding: 20, display: 'flex', flexDirection: 'column', gap: 6}}>
                <span
                  style={{
                    fontFamily: vidnetsTokens.fontDisplay,
                    fontSize: 21,
                    fontWeight: 700,
                    color: vidnetsTokens.textBright,
                  }}
                >
                  {proj.title}
                </span>
                <span style={{fontFamily: vidnetsTokens.fontMono, fontSize: 13, color: vidnetsTokens.accentMid}}>
                  {proj.style}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
