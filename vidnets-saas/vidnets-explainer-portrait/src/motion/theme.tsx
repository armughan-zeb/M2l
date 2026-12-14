// Fresh motion-graphics design system for the Vidnets Master rebuild.
// LOCKED STYLE: Apple-inspired, clean, minimal, generous whitespace, large
// typography, premium hierarchy. Glassmorphism cards: rounded corners, soft
// shadows, depth, subtle glow. Every element has an animated entry, hold
// and exit. No Three.js: @remotion/three is not installed, and the glow and
// depth here come from Remotion radial gradients instead.
import React from 'react';
import { interpolate, spring, useCurrentFrame, useVideoConfig } from 'remotion';

export const T = {
  bg: '#050508',
  violet: '#7c5cff',
  sky: '#38bdf8',
  cyan: '#00e0ff',
  text: '#ffffff',
  dim: 'rgba(237,237,242,0.72)',
  muted: '#94a3b8',
  glass: 'rgba(255,255,255,0.07)',
  glassStrong: 'rgba(255,255,255,0.11)',
  border: 'rgba(255,255,255,0.14)',
  font: "'Plus Jakarta Sans', 'Inter', -apple-system, sans-serif",
  mono: "'JetBrains Mono', monospace",
} as const;

export const bgStyle: React.CSSProperties = {
  position: 'absolute',
  inset: 0,
  background:
    'radial-gradient(900px 520px at 78% 12%, rgba(124,92,255,0.28), transparent 65%), radial-gradient(800px 500px at 12% 88%, rgba(56,189,248,0.20), transparent 65%), radial-gradient(600px 400px at 50% 50%, rgba(0,224,255,0.07), transparent 70%), #050508',
};

export const glassStyle: React.CSSProperties = {
  background: `linear-gradient(135deg, ${T.glassStrong}, ${T.glass})`,
  border: `1px solid ${T.border}`,
  borderRadius: 24,
  boxShadow: '0 24px 70px rgba(0,0,0,0.55), inset 0 1px 0 rgba(255,255,255,0.18)',
};

export function useEnter(delay = 0, damping = 200): number {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  return spring({ frame: frame - delay, fps, config: { damping } });
}

// Enter, hold, exit: HARD CUTS ONLY (2026-12-13). The old fade (opacity 0 at
// frame 0, 1 early, 1 until the last few frames, then 0) dimmed the first
// and last frames of every scene and made every cut look like a dissolve.
// Scenes now appear at full brightness on their first frame; element-level
// springs give the entry and exit. Kept as a function so call sites do not
// change.
export function useSceneOpacity(_totalFrames: number): number {
  return 1;
}

// Words that reveal one by one across the scene, so captions move with the
// voiceover instead of appearing as one static block.
export const Caption: React.FC<{ words: string[]; startFrame?: number; step?: number; fontSize?: number }> = ({
  words,
  startFrame = 6,
  step = 5,
  fontSize = 44,
}) => {
  const frame = useCurrentFrame();
  return (
    <div
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        gap: '0.35em',
        justifyContent: 'center',
        maxWidth: 920,
        fontFamily: T.font,
        fontSize,
        fontWeight: 700,
        lineHeight: 1.25,
        color: T.text,
        textAlign: 'center',
      }}
    >
      {words.map((w, i) => {
        const on = interpolate(frame, [startFrame + i * step, startFrame + i * step + 6], [0.25, 1], {
          extrapolateLeft: 'clamp',
          extrapolateRight: 'clamp',
        });
        const y = interpolate(frame, [startFrame + i * step, startFrame + i * step + 6], [14, 0], {
          extrapolateLeft: 'clamp',
          extrapolateRight: 'clamp',
        });
        return (
          <span key={i} style={{ opacity: on, transform: `translateY(${y}px)` }}>
            {w}
          </span>
        );
      })}
    </div>
  );
};
