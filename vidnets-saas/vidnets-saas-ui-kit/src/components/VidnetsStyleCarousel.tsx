import React from 'react';
import {
  AbsoluteFill,
  Easing,
  Img,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion';
import {vidnetsTokens} from '../theme';

export type VidnetsStyleCardItem = {
  name: string;
  tag: string;
  src: string;
};

export const DEFAULT_VIDNETS_STYLES: VidnetsStyleCardItem[] = [
  {name: 'Documentary', tag: 'Vox · Netflix · Noir', src: 'cards/documentary.jpg'},
  {name: 'Doodle Verse', tag: '2D Cutouts · 3D Worlds', src: 'cards/doodle-verse.jpg'},
  {name: '2D Doodle', tag: 'Hand-Drawn Explainers', src: 'cards/2d-doodle.jpg'},
  {name: 'Map Animation', tag: 'Geo Routes & Borders', src: 'cards/map-animation.jpg'},
  {name: 'Stickman', tag: 'High-Retention Story', src: 'cards/stickman.jpg'},
  {name: 'Minecraft', tag: '3D Block Narratives', src: 'cards/minecraft.jpg'},
];

export type VidnetsStyleCarouselProps = {
  cards?: VidnetsStyleCardItem[];
  eyebrow?: string;
  headline?: string;
  spinStart?: number;
  spinEnd?: number;
  revolutions?: number;
};

const CARD_W = 440;
const CARD_H = 376;
const IMG_H = 248;
const RADIUS_X = 640;
const FRONT_LIFT = 34;

/**
 * @component [UI-02] VidnetsStyleCarousel
 * @category Style Showcase / 3D Coverflow
 * @motionBlurSafe true (rotation theta computed inside subtree via useCurrentFrame)
 */
export const VidnetsStyleCarousel: React.FC<VidnetsStyleCarouselProps> = ({
  cards = DEFAULT_VIDNETS_STYLES,
  eyebrow = '15+ Genre Presets · 6 Production Engines',
  headline = 'Choose your visual universe.',
  spinStart = 12,
  spinEnd,
  revolutions = 2,
}) => {
  const frame = useCurrentFrame();
  const {fps, durationInFrames} = useVideoConfig();

  const resolvedSpinEnd = spinEnd ?? Math.max(spinStart + 30, durationInFrames - 16);
  const totalSpin = Math.PI * 2 * revolutions;

  const fadeIn = interpolate(frame, [0, 12], [0, 1], {extrapolateRight: 'clamp'});
  const titleSpring = spring({frame, fps, config: {damping: 24, stiffness: 130}});
  const titleY = interpolate(titleSpring, [0, 1], [24, 0]);

  const theta = interpolate(frame, [spinStart, resolvedSpinEnd], [0, totalSpin], {
    easing: Easing.out(Easing.poly(4)),
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });

  const step = (Math.PI * 2) / cards.length;

  return (
    <AbsoluteFill style={{opacity: fadeIn}}>
      <div
        style={{
          position: 'absolute',
          top: 92,
          left: 0,
          right: 0,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 14,
          transform: `translateY(${titleY}px)`,
        }}
      >
        <div
          style={{
            fontFamily: vidnetsTokens.fontMono,
            fontSize: 16,
            fontWeight: 600,
            letterSpacing: '0.14em',
            textTransform: 'uppercase',
            color: vidnetsTokens.accentMid,
          }}
        >
          {eyebrow}
        </div>
        <div
          style={{
            fontFamily: vidnetsTokens.fontDisplay,
            fontSize: 56,
            fontWeight: 700,
            letterSpacing: '-0.03em',
            color: vidnetsTokens.textBright,
          }}
        >
          {headline}
        </div>
      </div>

      <AbsoluteFill style={{justifyContent: 'center', alignItems: 'center', paddingTop: 150}}>
        <div style={{position: 'relative', width: 0, height: 0}}>
          {cards.map((card, i) => {
            const a = i * step - theta;
            const x = Math.sin(a) * RADIUS_X;
            const depth = Math.cos(a);
            const d = (depth + 1) / 2;

            const scale = 0.48 + 0.56 * d;
            const cardOpacity = 0.28 + 0.72 * d;
            const blurPx = (1 - d) * 5;
            const y = -FRONT_LIFT * (1 - d);
            const z = Math.round(d * 1000);
            const isHero = d > 0.92;

            return (
              <div
                key={card.name}
                style={{
                  position: 'absolute',
                  left: -CARD_W / 2,
                  top: -CARD_H / 2,
                  width: CARD_W,
                  height: CARD_H,
                  transform: `translate(${x}px, ${y}px) scale(${scale})`,
                  zIndex: z,
                  opacity: cardOpacity,
                  filter: blurPx > 0.35 ? `blur(${blurPx}px)` : undefined,
                  borderRadius: 22,
                  overflow: 'hidden',
                  background: vidnetsTokens.surfaceCard,
                  border: isHero
                    ? `2px solid ${vidnetsTokens.accentMid}`
                    : `1.5px solid ${vidnetsTokens.surfaceBorder}`,
                  boxShadow: isHero
                    ? '0 30px 70px rgba(0,0,0,0.72), 0 0 40px rgba(56,189,248,0.28)'
                    : '0 24px 60px rgba(0,0,0,0.55)',
                  display: 'flex',
                  flexDirection: 'column',
                }}
              >
                <Img
                  src={staticFile(card.src)}
                  style={{width: '100%', height: IMG_H, objectFit: 'cover', display: 'block'}}
                />
                <div
                  style={{
                    flex: 1,
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'center',
                    padding: '0 26px',
                    gap: 4,
                  }}
                >
                  <div
                    style={{
                      fontFamily: vidnetsTokens.fontDisplay,
                      fontSize: 26,
                      fontWeight: 700,
                      letterSpacing: '-0.02em',
                      color: vidnetsTokens.textBright,
                    }}
                  >
                    {card.name}
                  </div>
                  <div
                    style={{
                      fontFamily: vidnetsTokens.fontMono,
                      fontSize: 15,
                      color: isHero ? vidnetsTokens.accent2 : vidnetsTokens.textMuted,
                    }}
                  >
                    {card.tag}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};
