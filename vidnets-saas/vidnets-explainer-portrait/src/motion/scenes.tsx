// Vidnets Master — PORTRAIT recomposition (1080x1920, 9:16), FAST 1.1x cut.
// Same script, same presenter, same locked Apple glassmorphism style, same
// one matched voice (presenter-clip audio at 1.1x, all silence removed).
// This is a real vertical recomposition, not a crop: full-bleed vertical
// presenter, glass cards full-width and stacked vertically, kinetic type
// large and centred, nothing within 80 px of any edge. Presenter clips
// play muted here; their audio runs as the single continuous voiceover
// track in Main.tsx, so the mouth is in sync with the voice only while
// the presenter is on screen.
// Voiceover: public/audio/voiceover-110.mp3 (25.02 s) — the restored
// voiceover (38.66 s, chunks 1/4/6 from the new portrait clips, chunks
// 2/3/5 from the verified old clips, no silence joins) sped to 1.1x with
// atempo and stripped of all silence with silenceremove. Scene cuts
// follow the measured fast-track timings (work/scene-plan.json), never
// guesses. No scene longer than 5 s except the CTA pair. Hard cuts only
// (no scene fades: useSceneOpacity returns 1). Presenter clips play
// through plain Video, never OffthreadVideo. No CameraMotionBlur.
// EVERY SCENE HAS ITS OWN VISUAL: no template is reused across scenes.
// The PIPELINE scene uses the real bundle component VidnetsTimelineTrack
// (from @vidnets/ui-kit) as the editor timeline; the other scenes draw
// their UI in code in the locked style because the kit's fixed landscape
// widths and long-scene timings do not fit 9:16 short scenes.
import React from 'react';
import {
  AbsoluteFill,
  Img,
  Video,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion';
import { VidnetsTimelineTrack } from '@vidnets/ui-kit';
import { Caption, T, bgStyle, glassStyle, useEnter, useSceneOpacity } from './theme';

// Portrait safe margins: 80 px from every edge, 96 px from the top,
// captions clear of the bottom home-indicator zone.
export const MARGIN = 80;

const Shell: React.FC<{ children: React.ReactNode; total: number }> = ({ children, total }) => {
  const opacity = useSceneOpacity(total);
  return (
    <AbsoluteFill style={{ opacity }}>
      <div style={bgStyle} />
      {children}
      <Img
        src={staticFile('brand/vidnets-logo.png')}
        style={{ position: 'absolute', top: 96, right: MARGIN, width: 72, height: 72, opacity: 0.95 }}
      />
    </AbsoluteFill>
  );
};

const BottomCaption: React.FC<{ words: string[]; step?: number }> = ({ words, step }) => (
  <div style={{ position: 'absolute', left: 0, right: 0, bottom: 140, display: 'flex', justifyContent: 'center', padding: '0 80px' }}>
    <Caption words={words} step={step} fontSize={40} />
  </div>
);

// Words that light up one by one as they are spoken: the active word goes
// cyan with a glow and a small lift, the rest sit at full brightness once
// revealed. Used for presenter headlines and kinetic scenes so the type
// moves WITH the voiceover instead of sitting static.
const ActiveCaption: React.FC<{ words: string[]; step?: number; fontSize?: number; startFrame?: number }> = ({
  words,
  step = 5,
  fontSize = 76,
  startFrame = 6,
}) => {
  const frame = useCurrentFrame();
  const active = Math.min(words.length - 1, Math.max(0, Math.floor((frame - startFrame) / step)));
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
        const isActive = i === active;
        return (
          <span
            key={i}
            style={{
              opacity: on,
              transform: `translateY(${y}px) scale(${isActive ? 1.1 : 1})`,
              color: isActive ? T.cyan : T.text,
              textShadow: isActive ? '0 0 44px rgba(0,224,255,0.85)' : 'none',
            }}
          >
            {w}
          </span>
        );
      })}
    </div>
  );
};

// Presenter for attention: hook, mid beat, CTA. Full-bleed portrait:
// the AI-framed 9:16 clips (720x1280) fill the whole 1080x1920 frame with
// objectFit cover — no letterbox, no blurred backdrop, no contained box.
// The Video is muted; the voiceover track in Main.tsx is the same clip's
// audio, aligned to the same start frame, so lip movement matches the
// voice while he is visible. Headline is a lower-third caption over the
// bottom gradient scrim, with the word being spoken lit cyan. A zoom
// punch lands two-thirds through the scene so the frame never sits still.
export const PresenterScene: React.FC<{ clip: string; headline: string[]; total: number }> = ({ clip, headline, total }) => {
  const frame = useCurrentFrame();
  const zoom = interpolate(frame, [0, Math.floor(total * 0.55), Math.floor(total * 0.72), total], [1.0, 1.0, 1.06, 1.03], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const opacity = useSceneOpacity(total);
  const step = Math.max(4, Math.floor((total - 12) / Math.max(1, headline.length)));
  return (
    <AbsoluteFill style={{ opacity }}>
      <Video
        muted
        src={staticFile(clip)}
        style={{ width: '100%', height: '100%', objectFit: 'cover', transform: `scale(${zoom})` }}
      />
      <div
        style={{
          position: 'absolute',
          inset: 0,
          background: 'linear-gradient(180deg, rgba(5,5,8,0.25) 0%, rgba(5,5,8,0.05) 40%, rgba(5,5,8,0.85) 100%)',
        }}
      />
      <div style={{ position: 'absolute', left: MARGIN, right: MARGIN, bottom: 230 }}>
        <ActiveCaption words={headline} step={step} fontSize={76} />
      </div>
      <div
        style={{
          position: 'absolute',
          top: 96,
          left: MARGIN,
          padding: '10px 18px',
          borderRadius: 999,
          background: 'rgba(7,10,18,0.78)',
          border: '1px solid rgba(56,189,248,0.35)',
          fontFamily: T.mono,
          fontSize: 16,
          fontWeight: 700,
          letterSpacing: 3,
          color: T.text,
        }}
      >
        VIDNETS STUDIO
      </div>
    </AbsoluteFill>
  );
};

// Scene 2 — hook title. UNIQUE VISUAL: the line first types itself into
// a glass script-doc card (the script being written), then the big kinetic
// words slam in below it while a timecode chip ticks 00:01 -> 00:02.
// The active big word lights cyan, like the presenter headline.
export const HookTitleScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const text = 'You just have not made it yet.';
  const shown = Math.floor(interpolate(frame, [4, 26], [0, text.length], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }));
  const caret = Math.floor(frame / 10) % 2 === 0;
  const seconds = 1 + Math.floor(interpolate(frame, [0, total], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }));
  return (
    <Shell total={total}>
      <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 44, padding: '0 80px' }}>
        <div
          style={{
            ...glassStyle,
            width: 920,
            padding: '26px 32px',
            opacity: useEnter(0),
            transform: `scale(${interpolate(useEnter(0), [0, 1], [0.96, 1])})`,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
            <span style={{ fontFamily: T.mono, fontSize: 18, color: T.cyan, letterSpacing: 2 }}>SCRIPT.DOC</span>
            <span style={{ marginLeft: 'auto', fontFamily: T.mono, fontSize: 18, color: T.muted }}>00:0{seconds} / 00:02</span>
          </div>
          <div style={{ fontFamily: T.mono, fontSize: 30, fontWeight: 600, color: T.text, lineHeight: 1.4, minHeight: 84 }}>
            {text.slice(0, shown)}
            {caret && <span style={{ color: T.cyan }}>|</span>}
          </div>
        </div>
        <ActiveCaption words={['You', 'just', 'have', 'not', 'made', 'it', 'yet.']} step={4} fontSize={84} startFrame={24} />
        <div style={{ fontFamily: T.mono, fontSize: 24, letterSpacing: 5, color: T.cyan }}>YOUR NEXT VIDEO</div>
      </div>
    </Shell>
  );
};

// Scene 3 — prompt bar. UNIQUE VISUAL: a real working-looking prompt UI.
// The script types into the bar, the Create button gets pressed (dip +
// ripple ring), a "Generating..." shimmer bar runs, and the three chips
// turn into a checklist that ticks off one by one: script in, style
// picked, video out.
export const PromptBarScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const enter = useEnter(0);
  const text = 'Type one script into Vidnets Studio...';
  const shown = Math.floor(interpolate(frame, [6, total - 18], [0, text.length], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }));
  const caret = Math.floor(frame / 12) % 2 === 0;
  const pressAt = Math.floor(total * 0.55);
  const press = interpolate(frame, [pressAt, pressAt + 3, pressAt + 7], [1, 0.9, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const ring = interpolate(frame, [pressAt, pressAt + 14], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const gen = interpolate(frame, [pressAt + 4, total - 4], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const chips = ['Script in', 'Style picked', 'Video out'];
  return (
    <Shell total={total}>
      <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 34, padding: '0 80px' }}>
        <div
          style={{
            ...glassStyle,
            width: 920,
            padding: '36px 40px',
            opacity: enter,
            transform: `scale(${interpolate(enter, [0, 1], [0.94, 1])})`,
            boxShadow: '0 24px 70px rgba(0,0,0,0.55), 0 0 90px rgba(124,92,255,0.35), inset 0 1px 0 rgba(255,255,255,0.18)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 14 }}>
            <span style={{ fontSize: 30 }}>✦</span>
            <span style={{ fontFamily: T.mono, fontSize: 18, color: T.cyan, letterSpacing: 2 }}>AI PROMPT</span>
            <span style={{ marginLeft: 'auto', fontFamily: T.mono, fontSize: 18, color: T.muted }}>vidnets.studio</span>
          </div>
          <span style={{ fontFamily: T.font, fontSize: 42, fontWeight: 600, color: T.text, lineHeight: 1.3 }}>
            {text.slice(0, shown)}
            {caret && <span style={{ color: T.cyan }}>|</span>}
          </span>
        </div>
        <div style={{ position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div
            style={{
              position: 'absolute',
              width: 340 + ring * 220,
              height: 110 + ring * 90,
              borderRadius: 999,
              border: `2px solid rgba(0,224,255,${Math.max(0, 0.9 - ring)})`,
            }}
          />
          <div
            style={{
              fontFamily: T.font,
              fontSize: 30,
              fontWeight: 700,
              color: '#fff',
              background: `linear-gradient(135deg, ${T.violet}, ${T.sky})`,
              padding: '18px 48px',
              borderRadius: 999,
              opacity: useEnter(16),
              transform: `scale(${press})`,
              boxShadow: '0 0 70px rgba(124,92,255,0.55)',
            }}
          >
            Create →
          </div>
        </div>
        <div style={{ width: 920, height: 12, borderRadius: 999, background: 'rgba(255,255,255,0.10)', overflow: 'hidden', opacity: gen > 0 ? 1 : 0 }}>
          <div
            style={{
              width: `${gen * 100}%`,
              height: '100%',
              background: `linear-gradient(90deg, ${T.violet}, ${T.cyan}, ${T.violet})`,
              backgroundSize: '200% 100%',
              backgroundPosition: `${gen * 100}% 0`,
            }}
          />
        </div>
        <div style={{ fontFamily: T.mono, fontSize: 20, color: T.dim, opacity: gen > 0 ? 1 : 0, height: 26 }}>
          {gen > 0 ? `Generating… ${Math.floor(gen * 100)}%` : ''}
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, width: 920 }}>
          {chips.map((chip, i) => {
            const e = useEnter(22 + i * 8);
            const done = frame >= 22 + i * 8 + 6;
            return (
              <div
                key={chip}
                style={{
                  ...glassStyle,
                  borderRadius: 999,
                  padding: '14px 28px',
                  fontFamily: T.mono,
                  fontSize: 22,
                  color: done ? T.text : T.dim,
                  textAlign: 'center',
                  opacity: e,
                  transform: `translateY(${interpolate(e, [0, 1], [16, 0])}px)`,
                  border: done ? `1px solid rgba(0,224,255,0.45)` : glassStyle.border,
                }}
              >
                {done ? '✓ ' : '○ '}
                {chip}
              </div>
            );
          })}
        </div>
      </div>
      <BottomCaption words={['Type', 'one', 'script', 'into', 'Vidnets', 'Studio,']} />
    </Shell>
  );
};

// Scene 4 — the script becomes a documentary. UNIQUE VISUAL: a real
// working-looking browser window whose three frames KEN BURNS (slow zoom
// and pan, as if playing), with a live timecode ticking on the window, a
// RENDERING badge that flips to DONE ✓, a progress bar with a % counter,
// and a scrolling thumbnail filmstrip along the bottom of the card.
export const DocPreviewScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const enter = useEnter(0);
  const progress = interpolate(frame, [10, total - 10], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const pulse = 1 + 0.06 * Math.sin((frame / fps) * Math.PI * 2);
  const done = frame >= total - 14;
  const tc = Math.floor(interpolate(frame, [0, total], [0, 4], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }));
  const stripX = interpolate(frame, [0, total], [0, -140], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  return (
    <Shell total={total}>
      <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '0 80px' }}>
        <div style={{ ...glassStyle, width: 920, padding: 26, opacity: enter, transform: `scale(${interpolate(enter, [0, 1], [0.95, 1])})` }}>
          <div style={{ display: 'flex', gap: 10, marginBottom: 18, alignItems: 'center' }}>
            {['#ef4444', '#fbbf24', '#34d399'].map((c) => (
              <span key={c} style={{ width: 16, height: 16, borderRadius: '50%', background: c }} />
            ))}
            <span style={{ fontFamily: T.mono, fontSize: 18, color: T.muted, marginLeft: 12 }}>vidnets.studio — your documentary</span>
            <span
              style={{
                marginLeft: 'auto',
                fontFamily: T.mono,
                fontSize: 16,
                fontWeight: 700,
                letterSpacing: 1,
                color: done ? '#34d399' : T.cyan,
                border: `1px solid ${done ? 'rgba(52,211,153,0.5)' : 'rgba(0,224,255,0.5)'}`,
                borderRadius: 999,
                padding: '5px 12px',
              }}
            >
              {done ? '✓ DONE' : '◌ RENDERING'}
            </span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            {['cards/documentary.jpg', 'cards/map-animation.jpg', 'cards/2d-doodle.jpg'].map((src, i) => {
              const e = useEnter(10 + i * 9);
              const kb = 1 + 0.08 * interpolate(frame, [10 + i * 9, total], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
              const pan = interpolate(frame, [10 + i * 9, total], [0, i % 2 === 0 ? -24 : 24], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
              return (
                <div
                  key={src}
                  style={{
                    borderRadius: 18,
                    overflow: 'hidden',
                    opacity: e,
                    transform: `translateY(${interpolate(e, [0, 1], [24, 0])}px)`,
                    boxShadow: '0 16px 40px rgba(0,0,0,0.5)',
                    position: 'relative',
                  }}
                >
                  <Img src={staticFile(src)} style={{ width: '112%', height: 252, objectFit: 'cover', display: 'block', transform: `scale(${kb}) translateX(${pan}px)` }} />
                  <span
                    style={{
                      position: 'absolute',
                      right: 14,
                      bottom: 10,
                      fontFamily: T.mono,
                      fontSize: 16,
                      color: '#fff',
                      background: 'rgba(5,5,8,0.65)',
                      borderRadius: 6,
                      padding: '3px 8px',
                    }}
                  >
                    00:0{tc}:0{i * 2}
                  </span>
                </div>
              );
            })}
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 18, overflow: 'hidden', borderRadius: 12 }}>
            {['cards/documentary.jpg', 'cards/map-animation.jpg', 'cards/2d-doodle.jpg', 'cards/stickman.jpg', 'cards/minecraft.jpg', 'cards/documentary.jpg', 'cards/map-animation.jpg'].map((src, i) => (
              <Img key={i} src={staticFile(src)} style={{ width: 120, height: 68, objectFit: 'cover', display: 'block', flexShrink: 0, borderRadius: 10, transform: `translateX(${stripX}px)` }} />
            ))}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 20, marginTop: 22 }}>
            <span
              style={{
                width: 64,
                height: 64,
                borderRadius: '50%',
                background: `linear-gradient(135deg, ${T.violet}, ${T.cyan})`,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontSize: 26,
                color: '#fff',
                transform: `scale(${pulse})`,
                flexShrink: 0,
              }}
            >
              {done ? '❚❚' : '▶'}
            </span>
            <div style={{ flex: 1, height: 10, borderRadius: 999, background: 'rgba(255,255,255,0.12)', overflow: 'hidden' }}>
              <div style={{ width: `${progress * 100}%`, height: '100%', background: `linear-gradient(90deg, ${T.violet}, ${T.cyan})` }} />
            </div>
            <span style={{ fontFamily: T.mono, fontSize: 20, color: T.dim, minWidth: 150, textAlign: 'right' }}>{Math.floor(progress * 100)}% · 4K</span>
          </div>
        </div>
      </div>
      <BottomCaption words={['and', 'it', 'becomes', 'a', 'full', 'documentary', 'in', 'minutes.']} />
    </Shell>
  );
};

// Scene 5 — style picker. UNIQUE VISUAL: a REAL picker, not a static
// list. Rows activate one by one (tap glow + ✓ + a tap ring), the whole
// background hue shifts to the active style's colour, and a counter chip
// counts 1/5 -> 5/5. The active row lifts forward with a glow.
export const StyleCardsScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const styles = [
    { label: 'Documentary', img: 'cards/documentary.jpg', hue: '#7c5cff' },
    { label: 'Doodle', img: 'cards/doodle-verse.jpg', hue: '#f59e0b' },
    { label: 'Stickman', img: 'cards/stickman.jpg', hue: '#38bdf8' },
    { label: 'Map', img: 'cards/map-animation.jpg', hue: '#34d399' },
    { label: 'Minecraft', img: 'cards/minecraft.jpg', hue: '#00e0ff' },
  ];
  const per = Math.max(8, Math.floor((total - 10) / styles.length));
  const active = Math.min(styles.length - 1, Math.floor(frame / per));
  const hue = styles[active].hue;
  return (
    <Shell total={total}>
      <div
        style={{
          position: 'absolute',
          inset: 0,
          background: `radial-gradient(900px 600px at 50% 30%, ${hue}30, transparent 70%)`,
          opacity: 0.9,
        }}
      />
      <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 22, padding: '0 80px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 20 }}>
          <div style={{ fontFamily: T.font, fontSize: 56, fontWeight: 800, color: T.text, letterSpacing: -1 }}>Pick a style.</div>
          <div
            style={{
              fontFamily: T.mono,
              fontSize: 22,
              fontWeight: 700,
              color: T.cyan,
              border: '1px solid rgba(0,224,255,0.45)',
              borderRadius: 999,
              padding: '8px 18px',
              background: 'rgba(7,10,18,0.7)',
            }}
          >
            {active + 1}/5
          </div>
        </div>
        {styles.map((s, i) => {
          const e = useEnter(6 + i * 7);
          const isActive = i === active;
          const isDone = i < active;
          const lift = isActive ? spring({ frame: frame - active * per, fps: 30, config: { damping: 12 } }) : 0;
          return (
            <div
              key={s.label}
              style={{
                ...glassStyle,
                width: 920,
                display: 'flex',
                alignItems: 'center',
                gap: 24,
                overflow: 'hidden',
                opacity: e,
                transform: `translateY(${interpolate(e, [0, 1], [40, 0])}px) scale(${isActive ? 1.03 + lift * 0.03 : 1})`,
                boxShadow: isActive
                  ? `0 24px 70px rgba(0,0,0,0.55), 0 0 70px ${s.hue}66, inset 0 1px 0 rgba(255,255,255,0.18)`
                  : glassStyle.boxShadow,
                border: isActive ? `1px solid ${s.hue}` : glassStyle.border,
              }}
            >
              <Img src={staticFile(s.img)} style={{ width: 260, height: 150, objectFit: 'cover', display: 'block', flexShrink: 0 }} />
              <div style={{ fontFamily: T.font, fontSize: 38, fontWeight: 700, color: T.text }}>{s.label}</div>
              <div
                style={{
                  marginLeft: 'auto',
                  marginRight: 28,
                  width: 54,
                  height: 54,
                  borderRadius: '50%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: 26,
                  fontWeight: 800,
                  color: '#fff',
                  background: isActive || isDone ? `linear-gradient(135deg, ${s.hue}, ${T.cyan})` : 'rgba(255,255,255,0.08)',
                  border: `1px solid ${isActive || isDone ? s.hue : 'rgba(255,255,255,0.14)'}`,
                  flexShrink: 0,
                }}
              >
                {isActive || isDone ? '✓' : '○'}
              </div>
            </div>
          );
        })}
      </div>
      <BottomCaption words={['Documentary,', 'doodle,', 'stickman,', 'map,', 'or', 'Minecraft.']} step={4} />
    </Shell>
  );
};

// Scene 6 — one click slams everything. UNIQUE VISUAL: a style ROULETTE —
// the background hue cycles rapidly through all five style colours, then
// lands on the chosen one with a flash; the letters of ONE CLICK slam in
// one by one; the button press fires TWO shockwave rings; the button flips
// to "Style applied ✓".
export const OneClickScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const hues = ['#7c5cff', '#f59e0b', '#38bdf8', '#34d399', '#00e0ff'];
  const roulette = frame < 18 ? hues[Math.floor(frame / 3.6) % hues.length] : '#7c5cff';
  const flash = interpolate(frame, [18, 22], [0.25, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const slam = spring({ frame: frame - 4, fps, config: { damping: 11 } });
  const ring1 = interpolate(frame, [16, 36], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const ring2 = interpolate(frame, [22, total], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const applied = frame >= 24;
  const letters = ['O', 'N', 'E', ' ', 'C', 'L', 'I', 'C', 'K'];
  return (
    <Shell total={total}>
      <div
        style={{
          position: 'absolute',
          inset: 0,
          background: `radial-gradient(900px 700px at 50% 40%, ${roulette}28, transparent 70%)`,
        }}
      />
      <div style={{ position: 'absolute', inset: 0, background: `rgba(255,255,255,${flash})` }} />
      <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 40, padding: '0 80px' }}>
        <div style={{ display: 'flex', justifyContent: 'center', opacity: slam }}>
          {letters.map((ch, i) => {
            const l = spring({ frame: frame - 4 - i * 2, fps, config: { damping: 10 } });
            return (
              <span
                key={i}
                style={{
                  fontFamily: T.font,
                  fontSize: 128,
                  fontWeight: 800,
                  letterSpacing: -2,
                  color: T.text,
                  lineHeight: 1.05,
                  opacity: l,
                  transform: `scale(${interpolate(l, [0, 1], [1.8, 1])})`,
                  textShadow: '0 0 80px rgba(124,92,255,0.65)',
                  display: 'inline-block',
                  width: ch === ' ' ? 44 : undefined,
                }}
              >
                {ch === ' ' ? '\u00a0' : ch}
              </span>
            );
          })}
        </div>
        <div style={{ position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div
            style={{
              position: 'absolute',
              width: 380 + ring1 * 260,
              height: 130 + ring1 * 100,
              borderRadius: 999,
              border: `2px solid rgba(0,224,255,${1 - ring1})`,
            }}
          />
          <div
            style={{
              position: 'absolute',
              width: 380 + ring2 * 340,
              height: 130 + ring2 * 140,
              borderRadius: 999,
              border: `2px solid rgba(124,92,255,${0.8 * (1 - ring2)})`,
            }}
          />
          <div
            style={{
              fontFamily: T.font,
              fontSize: 40,
              fontWeight: 700,
              color: '#fff',
              background: applied
                ? `linear-gradient(135deg, #34d399, ${T.cyan})`
                : `linear-gradient(135deg, ${T.violet}, ${T.sky})`,
              padding: '22px 54px',
              borderRadius: 999,
              transform: `scale(${interpolate(frame, [16, 21, 27], [1, 0.9, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' })})`,
              boxShadow: '0 0 90px rgba(124,92,255,0.55)',
            }}
          >
            {applied ? 'Style applied ✓' : 'Apply style ✓'}
          </div>
        </div>
      </div>
      <BottomCaption words={['One', 'click', 'changes', 'everything.']} />
    </Shell>
  );
};

// Scene 8 — pipeline. UNIQUE VISUAL: each step row carries a MINI
// ANIMATION that does the job — a line typing itself, thumbnails sliding
// past a magnifier, a filmstrip being cut in two, a waveform drawing
// itself — and below them the REAL bundle timeline component
// (VidnetsTimelineTrack from @vidnets/ui-kit) with its playhead sweeping
// the edit and SFX cue tags lighting up as it passes them.
export const PipelineScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const steps = [
    { icon: '✎', label: 'Shots', sub: 'written' },
    { icon: '▣', label: 'Footage', sub: 'found' },
    { icon: '✂', label: 'Edit', sub: 'cut' },
    { icon: '♪', label: 'Voice', sub: 'captions + music' },
  ];
  const line = interpolate(frame, [8, total - 30], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const typeLen = Math.floor(interpolate(frame, [10, 40], [0, 14], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }));
  const slideX = interpolate(frame, [30, 70], [120, -120], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const cutGap = interpolate(frame, [44, 62], [0, 26], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const waveBars = [0.5, 0.9, 0.65, 1.0, 0.75, 0.95, 0.55, 0.85];
  return (
    <Shell total={total}>
      <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 36, padding: '0 80px' }}>
        <div style={{ display: 'flex', flexDirection: 'column', width: 920, position: 'relative', gap: 18 }}>
          <div style={{ position: 'absolute', top: '6%', bottom: '6%', left: 51, width: 4, borderRadius: 999, background: 'rgba(255,255,255,0.12)' }}>
            <div style={{ width: '100%', height: `${line * 100}%`, borderRadius: 999, background: `linear-gradient(180deg, ${T.violet}, ${T.cyan})` }} />
          </div>
          {steps.map((s, i) => {
            const e = useEnter(8 + i * 12);
            return (
              <div key={s.label} style={{ display: 'flex', alignItems: 'center', gap: 26, opacity: e, transform: `translateX(${interpolate(e, [0, 1], [26, 0])}px)` }}>
                <div
                  style={{
                    ...glassStyle,
                    width: 104,
                    height: 104,
                    borderRadius: '50%',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: 44,
                    color: '#ffffff',
                    flexShrink: 0,
                    background: `linear-gradient(135deg, rgba(124,92,255,0.35), rgba(56,189,248,0.25))`,
                  }}
                >
                  {s.icon}
                </div>
                <div style={{ flex: 1 }}>
                  <div style={{ fontFamily: T.font, fontSize: 36, fontWeight: 700, color: T.text }}>{s.label}</div>
                  <div style={{ fontFamily: T.mono, fontSize: 22, color: T.dim }}>{s.sub}</div>
                </div>
                {i === 0 && (
                  <div style={{ width: 260, fontFamily: T.mono, fontSize: 20, color: T.cyan, overflow: 'hidden', whiteSpace: 'nowrap' }}>
                    {'SHOT 01: HOOK…'.slice(0, typeLen)}
                    <span style={{ color: T.cyan }}>|</span>
                  </div>
                )}
                {i === 1 && (
                  <div style={{ width: 260, height: 64, overflow: 'hidden', borderRadius: 12, position: 'relative' }}>
                    <div style={{ display: 'flex', gap: 8, transform: `translateX(${slideX}px)` }}>
                      {['cards/documentary.jpg', 'cards/map-animation.jpg', 'cards/2d-doodle.jpg', 'cards/stickman.jpg'].map((src) => (
                        <Img key={src} src={staticFile(src)} style={{ width: 96, height: 64, objectFit: 'cover', borderRadius: 10, flexShrink: 0 }} />
                      ))}
                    </div>
                  </div>
                )}
                {i === 2 && (
                  <div style={{ width: 260, height: 64, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: cutGap }}>
                    <div style={{ width: 110, height: 44, borderRadius: 10, background: `linear-gradient(90deg, ${T.violet}, ${T.sky})`, opacity: 0.8 }} />
                    <div style={{ width: 110, height: 44, borderRadius: 10, background: `linear-gradient(90deg, ${T.sky}, ${T.cyan})`, opacity: 0.8 }} />
                  </div>
                )}
                {i === 3 && (
                  <div style={{ width: 260, height: 64, display: 'flex', alignItems: 'flex-end', gap: 6 }}>
                    {waveBars.map((h, bi) => {
                      const wob = 0.55 + 0.45 * Math.sin((frame / 4 + bi * 1.3) * Math.PI * 0.5);
                      return <div key={bi} style={{ width: 18, height: 64 * h * wob, borderRadius: 6, background: `linear-gradient(180deg, ${T.cyan}, ${T.violet})` }} />;
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div style={{ ...glassStyle, width: 920, padding: '22px 24px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 10 }}>
            <span style={{ fontFamily: T.mono, fontSize: 18, color: T.cyan, letterSpacing: 2 }}>TIMELINE — VIDNETS EDITOR</span>
            <span style={{ marginLeft: 'auto', fontFamily: T.mono, fontSize: 18, color: T.dim }}>00:0{Math.floor(interpolate(frame, [0, total], [0, 4], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }))}</span>
          </div>
          <div style={{ width: 760, margin: '0 auto', transform: 'scale(1.15)', transformOrigin: 'top center', height: 236, overflow: 'hidden' }}>
            <VidnetsTimelineTrack
              startFrame={10}
              endFrame={100}
              cues={[
                { label: 'whoosh_soft.wav', at: 0.18, color: T.cyan },
                { label: 'impact_soft.wav', at: 0.45, color: T.violet },
                { label: 'data_tick.wav', at: 0.72, color: T.sky },
              ]}
            />
          </div>
        </div>
      </div>
      <BottomCaption words={['cuts', 'the', 'edit,', 'and', 'adds', 'voice,', 'captions,', 'and', 'music.']} step={4} />
    </Shell>
  );
};

// Kinetic type on the beat, active word lit. Three variants, one per
// sentence, so no kinetic scene looks like another:
// - ruler: a timeline ruler with tick marks and a swinging metronome
//   needle; the active word gets a drawing underline.
// - beat: pulse rings on the accent word, a jumping equalizer, and the
//   words "boring." / "wasted." struck through with a red slash.
// - cta: a breathing glow ring around the words, a drawing arrow, and a
//   VIDNETS STUDIO pill.
export const KineticScene: React.FC<{ total: number; lines: string[][]; accentWord?: string; variant?: 'ruler' | 'beat' | 'cta' }> = ({
  total,
  lines,
  accentWord,
  variant = 'ruler',
}) => {
  const frame = useCurrentFrame();
  const flat = lines.flat();
  const activeIdx = Math.min(flat.length - 1, Math.max(0, Math.floor((frame - 8) / 6)));
  const needle = Math.sin((frame / 9) * Math.PI) * 24;
  const ring = interpolate(frame % 18, [0, 17], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const ctaEnter = useEnter(30);
  return (
    <Shell total={total}>
      {variant === 'ruler' && (
        <div style={{ position: 'absolute', left: 80, right: 80, top: 210 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            {Array.from({ length: 21 }).map((_, i) => (
              <div key={i} style={{ width: 3, height: i % 5 === 0 ? 26 : 14, background: 'rgba(255,255,255,0.25)', borderRadius: 2 }} />
            ))}
          </div>
          <div
            style={{
              position: 'absolute',
              left: `${interpolate(frame, [0, total], [0, 100], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' })}%`,
              top: -8,
              width: 4,
              height: 42,
              background: T.cyan,
              borderRadius: 4,
              boxShadow: '0 0 16px rgba(0,224,255,0.9)',
            }}
          />
          <div
            style={{
              position: 'absolute',
              left: '50%',
              top: 54,
              width: 4,
              height: 90,
              background: `linear-gradient(180deg, ${T.violet}, transparent)`,
              transformOrigin: 'top center',
              transform: `rotate(${needle}deg)`,
              borderRadius: 4,
            }}
          />
        </div>
      )}
      {variant === 'beat' && (
        <div style={{ position: 'absolute', left: 0, right: 0, bottom: 300, display: 'flex', alignItems: 'flex-end', justifyContent: 'center', gap: 10, height: 70 }}>
          {[0.6, 1.0, 0.75, 0.9, 0.5].map((h, i) => {
            const jump = 0.5 + 0.5 * Math.abs(Math.sin((frame / 3 + i * 1.7) * Math.PI * 0.5));
            return <div key={i} style={{ width: 22, height: 70 * h * jump, borderRadius: 8, background: `linear-gradient(180deg, ${T.cyan}, ${T.violet})` }} />;
          })}
        </div>
      )}
      <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 28, padding: '0 80px' }}>
        {lines.map((words, li) => {
          const base = 8 + li * 26;
          return (
            <div key={li} style={{ display: 'flex', flexWrap: 'wrap', gap: 26, justifyContent: 'center', position: 'relative' }}>
              {variant === 'beat' && li === 0 && (
                <div
                  style={{
                    position: 'absolute',
                    left: '50%',
                    top: '50%',
                    width: 220 + ring * 420,
                    height: 220 + ring * 420,
                    borderRadius: '50%',
                    border: `2px solid rgba(0,224,255,${0.7 * (1 - ring)})`,
                    transform: 'translate(-50%, -50%)',
                    pointerEvents: 'none',
                  }}
                />
              )}
              {words.map((w, i) => {
                const flatIdx = lines.slice(0, li).flat().length + i;
                const on = interpolate(frame, [base + i * 5, base + i * 5 + 5], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
                const hot = w.toLowerCase().includes((accentWord ?? '').toLowerCase()) && accentWord;
                const struck = variant === 'beat' && (w.toLowerCase().includes('boring') || w.toLowerCase().includes('wasted'));
                const slash = struck ? interpolate(frame, [base + i * 5 + 10, base + i * 5 + 18], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }) : 0;
                const isActive = flatIdx === activeIdx;
                return (
                  <span
                    key={i}
                    style={{
                      fontFamily: T.font,
                      fontSize: 84,
                      fontWeight: 800,
                      letterSpacing: -1,
                      color: hot ? T.cyan : T.text,
                      opacity: struck ? 0.25 + on * 0.35 : 0.25 + on * 0.75,
                      transform: `scale(${interpolate(on, [0, 1], [1.25, 1])})`,
                      textShadow: hot ? '0 0 50px rgba(0,224,255,0.7)' : isActive && variant === 'ruler' ? '0 0 36px rgba(0,224,255,0.6)' : 'none',
                      position: 'relative',
                      display: 'inline-block',
                    }}
                  >
                    {w}
                    {variant === 'ruler' && isActive && (
                      <span style={{ position: 'absolute', left: 0, right: 0, bottom: -8, height: 6, borderRadius: 3, background: T.cyan, boxShadow: '0 0 18px rgba(0,224,255,0.8)' }} />
                    )}
                    {struck && (
                      <span
                        style={{
                          position: 'absolute',
                          left: '-4%',
                          right: '-4%',
                          top: '52%',
                          height: 7,
                          borderRadius: 4,
                          background: '#ef4444',
                          transform: `rotate(-8deg) scaleX(${slash})`,
                          transformOrigin: 'left center',
                          boxShadow: '0 0 18px rgba(239,68,68,0.7)',
                        }}
                      />
                    )}
                  </span>
                );
              })}
            </div>
          );
        })}
        {variant === 'cta' && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 16,
              marginTop: 10,
              opacity: ctaEnter,
              transform: `scale(${interpolate(ctaEnter, [0, 1], [0.9, 1])})`,
            }}
          >
            <span style={{ fontSize: 44, color: T.cyan, transform: `translateX(${interpolate(frame, [30, 44], [-30, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' })}px)` }}>→</span>
            <span
              style={{
                fontFamily: T.font,
                fontSize: 34,
                fontWeight: 800,
                letterSpacing: 3,
                color: '#fff',
                background: `linear-gradient(135deg, ${T.violet}, ${T.sky})`,
                padding: '16px 36px',
                borderRadius: 999,
                boxShadow: `0 0 ${50 + 30 * Math.sin((frame / 10) * Math.PI)}px rgba(124,92,255,0.6)`,
              }}
            >
              VIDNETS STUDIO
            </span>
          </div>
        )}
      </div>
    </Shell>
  );
};

// Outro lockup — logo, name, CTA, held briefly (0.5 s in the timeline).
// A rotating gradient ring circles the logo and a shimmer sweeps the CTA
// button so the lockup never sits still.
export const OutroScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const enter = spring({ frame, fps, config: { damping: 14 } });
  const glow = 0.5 + 0.3 * Math.sin((frame / fps) * Math.PI);
  const rot = interpolate(frame, [0, total], [0, 120], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const shim = interpolate(frame, [0, total], [-140, 140], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  return (
    <Shell total={total}>
      <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 34, padding: '0 80px' }}>
        <div style={{ position: 'relative', width: 300, height: 300, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div
            style={{
              position: 'absolute',
              inset: 0,
              borderRadius: '50%',
              background: `conic-gradient(from ${rot}deg, ${T.violet}, ${T.cyan}, ${T.sky}, ${T.violet})`,
              opacity: 0.55,
              filter: 'blur(2px)',
            }}
          />
          <div style={{ position: 'absolute', inset: 10, borderRadius: '50%', background: '#050508' }} />
          <Img
            src={staticFile('brand/vidnets-logo.png')}
            style={{ width: 240, height: 240, opacity: enter, transform: `scale(${interpolate(enter, [0, 1], [0.7, 1])})`, filter: `drop-shadow(0 0 ${40 + glow * 40}px rgba(124,92,255,0.8))`, position: 'relative' }}
          />
        </div>
        <div style={{ fontFamily: T.font, fontSize: 66, fontWeight: 800, letterSpacing: 4, color: T.text, opacity: enter, textAlign: 'center' }}>VIDNETS STUDIO</div>
        <div
          style={{
            fontFamily: T.font,
            fontSize: 34,
            fontWeight: 700,
            color: '#fff',
            background: `linear-gradient(135deg, ${T.violet}, ${T.sky})`,
            padding: '20px 46px',
            borderRadius: 999,
            opacity: enter,
            boxShadow: '0 0 80px rgba(124,92,255,0.5)',
            textAlign: 'center',
            position: 'relative',
            overflow: 'hidden',
          }}
        >
          <span
            style={{
              position: 'absolute',
              top: 0,
              bottom: 0,
              left: '50%',
              width: 90,
              background: 'linear-gradient(90deg, transparent, rgba(255,255,255,0.45), transparent)',
              transform: `translateX(${shim}%) skewX(-18deg)`,
            }}
          />
          <span style={{ position: 'relative' }}>Try Vidnets Studio today</span>
        </div>
        <div style={{ fontFamily: T.mono, fontSize: 20, letterSpacing: 4, color: T.dim, opacity: enter }}>CREATE · SCALE · AUTOMATE</div>
      </div>
    </Shell>
  );
};
