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

// Fast-cut rule (2026-12-13): scene-level opacity is always 1. The old
// version faded in over 10 frames and out over the last 12, which dimmed
// 0.73 s of every scene (nearly half of a 51-frame scene) and crashed on
// scenes shorter than 22 frames because [0, 10, total - 12, total] is not
// monotonic. Cuts are hard: the next scene appears at full brightness on
// its first frame. Element-level springs still give every element its
// animated entry; the cut itself is the exit.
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
        maxWidth: 1500,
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
