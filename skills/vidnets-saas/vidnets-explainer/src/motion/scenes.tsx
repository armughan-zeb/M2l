// Vidnets Master 1.0x — motion-graphics rebuild at natural speed. One
// continuous voiceover (presenter-clip audio, 27.63 s at 1.0x, all silence
// removed) runs over the whole video; the presenter appears on screen for
// attention at hook, mid beat, and CTA only -- never as picture-in-picture
// during graphics.
// Every scene is designed for its own sentence: no template is reused
// across scenes. Real bundle-kit components are used where the sentence is
// about the product: [UI-01] VidnetsPromptBar (type a script), [UI-02B]
// VidnetsStyleGridModal (pick a style), [UI-06] VidnetsTimelineTrack (the
// edit timeline). Presenter clips play muted here; their audio runs as the
// single continuous voiceover track in Main.tsx. The clips were re-cut at
// WORD boundaries at 1.0x (scripts/build_presenter_clips_100.py), so
// the mouth matches the natural voice while he is visible.
// Presenter clips play through plain Video, never OffthreadVideo (its proxy
// fetch failed twice at frame 137 on this VM). No CameraMotionBlur: its
// <Freeze> renders each scene at frame+0.47, which falls past every
// <Sequence>'s endThreshold on the scene's last frame -- 10 black frames,
// one per cut, in the 41 s Master (verified 2026-12-13).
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
import { VidnetsPromptBar } from '@vidnets/ui-kit';
import { VidnetsStyleGridModal } from '@vidnets/ui-kit';
import { VidnetsTimelineTrack } from '@vidnets/ui-kit';
import { T, bgStyle, glassStyle, useEnter, useSceneOpacity } from './theme';
import {
  TimedWord,
  WORDS_BEAT,
  WORDS_CROSSOUT,
  WORDS_CTA,
  WORDS_DOC,
  WORDS_HOOK,
  WORDS_MID,
  WORDS_ONECLICK,
  WORDS_PIPELINE,
  WORDS_PROMPT,
  WORDS_RULER,
  WORDS_STYLES,
} from './timings';

const Shell: React.FC<{
  children: React.ReactNode;
  total: number;
  chapter?: string;
  punchAt?: number[];
}> = ({ children, total, chapter, punchAt = [] }) => {
  const frame = useCurrentFrame();
  const opacity = useSceneOpacity(total);
  // Zoom punch-ins (research: max 110-120%, never stacked): scale pulses
  // 1.00 -> 1.08 on each punch frame, then settles back.
  let punch = 1;
  for (const p of punchAt) {
    punch = Math.max(
      punch,
      interpolate(frame, [p - 3, p + 3, p + 14, p + 22], [1, 1.08, 1.08, 1], {
        extrapolateLeft: 'clamp',
        extrapolateRight: 'clamp',
      }),
    );
  }
  return (
    <AbsoluteFill style={{ opacity }}>
      <div style={bgStyle} />
      <div
        style={{
          position: 'absolute',
          inset: 0,
          transform: `scale(${punch})`,
          transformOrigin: '50% 55%',
        }}
      >
        {children}
      </div>
      {chapter && (
        <div
          style={{
            position: 'absolute',
            top: 40,
            left: 40,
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
          {chapter}
        </div>
      )}
      <Img
        src={staticFile('brand/vidnets-logo.png')}
        style={{ position: 'absolute', top: 34, right: 40, width: 62, height: 62, opacity: 0.95 }}
      />
    </AbsoluteFill>
  );
};

// Word-by-word kinetic captions, synced to the measured word timings
// (src/motion/timings.ts). Each word springs in at its start (scale
// 0.6 -> 1, damping 12, mass 0.6), the active word is cyan with a glow,
// spoken words stay white. 0.05 s lead so the pop lands on the voice.
const WordCaptions: React.FC<{ words: TimedWord[]; fontSize?: number; bottom?: number }> = ({
  words,
  fontSize = 46,
  bottom = 64,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const t = frame / fps;
  return (
    <div
      style={{
        position: 'absolute',
        left: 0,
        right: 0,
        bottom,
        display: 'flex',
        justifyContent: 'center',
        padding: '0 90px',
      }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 22, justifyContent: 'center' }}>
        {words.map((wd, i) => {
          const start = Math.max(0, wd.s - 0.05);
          const pop = spring({
            frame: Math.max(0, frame - Math.round(start * fps)),
            fps,
            config: { damping: 12, mass: 0.6 },
          });
          const active = t >= wd.s && t < wd.e + 0.05;
          const visible = t >= start;
          return (
            <span
              key={i}
              style={{
                fontFamily: T.font,
                fontSize,
                fontWeight: 800,
                letterSpacing: -0.5,
                color: active ? T.cyan : T.text,
                opacity: visible ? 1 : 0,
                transform: `scale(${interpolate(pop, [0, 1], [0.6, active ? 1.08 : 1])})`,
                textShadow: active
                  ? '0 0 40px rgba(0,224,255,0.8)'
                  : '0 2px 20px rgba(0,0,0,0.6)',
              }}
            >
              {wd.w}
            </span>
          );
        })}
      </div>
    </div>
  );
};

// Presenter for attention: hook, mid beat, CTA only. The Video is muted;
// the voiceover track in Main.tsx is the same clip's audio, word-re-cut
// and sped to 1.1x, aligned to the same start frame, so lip movement
// matches the voice while he is visible.
export const PresenterScene: React.FC<{
  clip: string;
  words: TimedWord[];
  total: number;
  chapter: string;
  punchAt: number[];
}> = ({ clip, words, total, chapter, punchAt }) => {
  const frame = useCurrentFrame();
  const zoom = interpolate(frame, [0, total], [1.04, 1.09], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  // Zoom punch-ins on emphasis words (research: 1.00 -> 1.08 max).
  let punch = 1;
  for (const p of punchAt) {
    punch = Math.max(
      punch,
      interpolate(frame, [p - 3, p + 3, p + 14, p + 22], [1, 1.06, 1.06, 1], {
        extrapolateLeft: 'clamp',
        extrapolateRight: 'clamp',
      }),
    );
  }
  const opacity = useSceneOpacity(total);
  return (
    <AbsoluteFill style={{ opacity }}>
      <Video
        muted
        src={staticFile(clip)}
        style={{
          width: '100%',
          height: '100%',
          objectFit: 'cover',
          transform: `scale(${zoom * punch})`,
        }}
      />
      <div
        style={{
          position: 'absolute',
          inset: 0,
          background:
            'linear-gradient(180deg, rgba(5,5,8,0.25) 0%, rgba(5,5,8,0.05) 40%, rgba(5,5,8,0.85) 100%)',
        }}
      />
      <div
        style={{
          position: 'absolute',
          top: 40,
          left: 40,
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
        {chapter}
      </div>
      <div
        style={{
          position: 'absolute',
          left: 90,
          bottom: 64,
          padding: '12px 22px',
          borderRadius: 14,
          background: 'rgba(7,10,18,0.72)',
          border: '1px solid rgba(255,255,255,0.14)',
          fontFamily: T.mono,
          fontSize: 18,
          color: T.dim,
        }}
      >
        <span style={{ color: T.cyan, fontWeight: 700 }}>Vidnets Studio</span> · AI video production
      </div>
      <WordCaptions words={words} fontSize={58} bottom={170} />
    </AbsoluteFill>
  );
};

// Scene 2: the real [UI-01] VidnetsPromptBar -- the script is typed into
// the product's own glowing prompt bar, with its built-in snap-cut zoom
// (closeZoom 1.12, the punch-in) as "Vidnets" is typed, and the ready chip
// once the script is in. Typing is timed to the word timings: typeStart 8,
// 1.66 frames/char finishes the 35-char query just as "Studio" is spoken.
export const PromptBarScene: React.FC<{ total: number }> = ({ total }) => {
  return (
    <Shell total={total} chapter="02 · TYPE IT" punchAt={[37]}>
      <VidnetsPromptBar
        query="Type one script into Vidnets Studio"
        headline="One script. Full documentary."
        badge="Vidnets Studio"
        ctaLabel="Create →"
        readyChip="Script ready · Style + timing locked"
        typeStart={8}
        framesPerChar={1.66}
        cutFrame={37}
        closeZoom={1.12}
        followDistance={60}
        readyChipFrame={58}
      />
      <WordCaptions words={WORDS_PROMPT} fontSize={46} bottom={64} />
    </Shell>
  );
};

// Scene 3: the script becomes a documentary -- glass browser window, three
// frames of the film assembling, and a render strip that fills to 100%
// with a live percentage as the voice says "in minutes". The progress is
// the thing happening, not decoration: script in, documentary out.
export const DocPreviewScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const enter = useEnter(0);
  const progress = interpolate(frame, [8, total - 12], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const pct = Math.round(progress * 100);
  const done = progress >= 1;
  return (
    <Shell total={total} chapter="03 · IT BECOMES A FILM">
      <div
        style={{
          position: 'absolute',
          inset: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <div
          style={{
            ...glassStyle,
            width: 1240,
            padding: 28,
            opacity: enter,
            transform: `scale(${interpolate(enter, [0, 1], [0.95, 1])})`,
          }}
        >
          <div style={{ display: 'flex', gap: 10, marginBottom: 20, alignItems: 'center' }}>
            {['#ef4444', '#fbbf24', '#34d399'].map((c) => (
              <span key={c} style={{ width: 16, height: 16, borderRadius: '50%', background: c }} />
            ))}
            <span style={{ fontFamily: T.mono, fontSize: 18, color: T.muted, marginLeft: 14 }}>
              vidnets.studio — your documentary
            </span>
            <span
              style={{
                marginLeft: 'auto',
                fontFamily: T.mono,
                fontSize: 18,
                fontWeight: 700,
                color: done ? '#34d399' : T.cyan,
              }}
            >
              {done ? '✓ Rendered' : `Rendering… ${pct}%`}
            </span>
          </div>
          <div style={{ display: 'flex', gap: 18 }}>
            {['cards/documentary.jpg', 'cards/map-animation.jpg', 'cards/2d-doodle.jpg'].map(
              (src, i) => {
                const e = useEnter(10 + i * 9);
                return (
                  <div
                    key={src}
                    style={{
                      flex: 1,
                      borderRadius: 18,
                      overflow: 'hidden',
                      opacity: e,
                      transform: `translateY(${interpolate(e, [0, 1], [24, 0])}px)`,
                      boxShadow: '0 16px 40px rgba(0,0,0,0.5)',
                    }}
                  >
                    <Img
                      src={staticFile(src)}
                      style={{ width: '100%', height: 300, objectFit: 'cover', display: 'block' }}
                    />
                  </div>
                );
              },
            )}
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
              }}
            >
              ▶
            </span>
            <div
              style={{
                flex: 1,
                height: 10,
                borderRadius: 999,
                background: 'rgba(255,255,255,0.12)',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  width: `${progress * 100}%`,
                  height: '100%',
                  background: `linear-gradient(90deg, ${T.violet}, ${T.cyan})`,
                }}
              />
            </div>
            <span style={{ fontFamily: T.mono, fontSize: 20, color: T.dim }}>4K · 60s · Auto</span>
          </div>
        </div>
      </div>
      <WordCaptions words={WORDS_DOC} fontSize={46} bottom={64} />
    </Shell>
  );
};

// Scene 4: the real [UI-02B] VidnetsStyleGridModal -- the product's own
// style picker, with its built-in selection sweep cycling the six engines
// as the voice names them, settling on Documentary. The modal title is the
// on-screen text for "Pick a style." (that line is never in the voiceover).
export const StylePickerScene: React.FC<{ total: number }> = ({ total }) => {
  return (
    <Shell total={total} chapter="04 · PICK A STYLE">
      <VidnetsStyleGridModal
        title="Pick a style"
        subtitle="Choose a visual engine for your video"
        selectedIndex={0}
      />
      <WordCaptions words={WORDS_STYLES} fontSize={46} bottom={36} />
    </Shell>
  );
};

// Scene 5: one click slams everything -- big kinetic type, the button
// physically presses, a ring bursts out, and the frame re-skins: the
// picked Documentary thumbnail scales up behind the text as the style
// applies, with a confirmation chip.
export const OneClickScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const slam = spring({ frame: frame - 4, fps, config: { damping: 11 } });
  const ring = interpolate(frame, [14, 40], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const thumb = spring({ frame: frame - 18, fps, config: { damping: 14 } });
  const chip = spring({ frame: frame - 28, fps, config: { damping: 16 } });
  return (
    <Shell total={total} chapter="05 · ONE CLICK">
      <div
        style={{
          position: 'absolute',
          inset: 0,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 28,
        }}
      >
        <div
          style={{
            fontFamily: T.font,
            fontSize: 150,
            fontWeight: 800,
            letterSpacing: -2,
            color: T.text,
            opacity: slam,
            transform: `scale(${interpolate(slam, [0, 1], [1.6, 1])})`,
            textShadow: '0 0 80px rgba(124,92,255,0.65)',
            lineHeight: 1,
          }}
        >
          ONE CLICK
        </div>
        <div
          style={{
            width: 460,
            height: 240,
            borderRadius: 20,
            overflow: 'hidden',
            opacity: thumb,
            transform: `scale(${interpolate(thumb, [0, 1], [0.8, 1])})`,
            boxShadow: '0 24px 70px rgba(0,0,0,0.55), 0 0 80px rgba(0,224,255,0.45)',
            border: '2px solid rgba(0,224,255,0.6)',
          }}
        >
          <Img
            src={staticFile('cards/documentary.jpg')}
            style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
          />
        </div>
        <div style={{ position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div
            style={{
              position: 'absolute',
              width: 340 + ring * 260,
              height: 130 + ring * 100,
              borderRadius: 999,
              border: `2px solid rgba(0,224,255,${1 - ring})`,
            }}
          />
          <div
            style={{
              fontFamily: T.font,
              fontSize: 40,
              fontWeight: 700,
              color: '#fff',
              background: `linear-gradient(135deg, ${T.violet}, ${T.sky})`,
              padding: '22px 54px',
              borderRadius: 999,
              transform: `scale(${interpolate(frame, [14, 20, 26], [1, 0.92, 1], {
                extrapolateLeft: 'clamp',
                extrapolateRight: 'clamp',
              })})`,
              boxShadow: '0 0 90px rgba(124,92,255,0.55)',
            }}
          >
            Apply style ✓
          </div>
        </div>
        <div
          style={{
            fontFamily: T.mono,
            fontSize: 20,
            color: T.cyan,
            opacity: chip,
            transform: `translateY(${interpolate(chip, [0, 1], [12, 0])}px)`,
          }}
        >
          Documentary applied — whole frame re-skinned
        </div>
      </div>
      <WordCaptions words={WORDS_ONECLICK} fontSize={46} bottom={64} />
    </Shell>
  );
};

// Scene 7: the pipeline -- four step chips light up on the words
// (Cut / Voice / Captions / Music) above the real [UI-06]
// VidnetsTimelineTrack, whose playhead sweeps the edit while the voice
// describes it. Two internal beats: the cut lands first, then voice,
// captions and music stack on.
export const PipelineScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const steps = [
    { icon: '✂', label: 'Cut', sub: 'the edit', at: 0 },
    { icon: '♪', label: 'Voice', sub: 'adds', at: 36 },
    { icon: '▤', label: 'Captions', sub: 'on screen', at: 56 },
    { icon: '♫', label: 'Music', sub: 'on the beat', at: 76 },
  ];
  return (
    <Shell total={total} chapter="07 · THE EDIT BUILDS ITSELF">
      <div
        style={{
          position: 'absolute',
          inset: 0,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 64,
          padding: '0 110px',
        }}
      >
        <div style={{ display: 'flex', gap: 64 }}>
          {steps.map((s) => {
            const lit = frame >= s.at;
            const e = useEnter(Math.max(0, s.at - 6));
            return (
              <div
                key={s.label}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  gap: 12,
                  opacity: e,
                  transform: `translateY(${interpolate(e, [0, 1], [26, 0])}px)`,
                }}
              >
                <div
                  style={{
                    ...glassStyle,
                    width: 110,
                    height: 110,
                    borderRadius: '50%',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: 46,
                    color: '#ffffff',
                    border: lit ? `2px solid ${T.cyan}` : '1px solid rgba(255,255,255,0.12)',
                    background: lit
                      ? 'linear-gradient(135deg, rgba(124,92,255,0.45), rgba(0,224,255,0.35))'
                      : 'rgba(255,255,255,0.05)',
                    boxShadow: lit ? '0 0 50px rgba(0,224,255,0.5)' : 'none',
                  }}
                >
                  {s.icon}
                </div>
                <div style={{ fontFamily: T.font, fontSize: 30, fontWeight: 700, color: lit ? T.text : T.muted }}>
                  {s.label}
                </div>
                <div style={{ fontFamily: T.mono, fontSize: 18, color: T.dim }}>{s.sub}</div>
              </div>
            );
          })}
        </div>
        <div style={{ width: '100%' }}>
          <VidnetsTimelineTrack
            startFrame={4}
            endFrame={total - 4}
            cues={[
              { label: 'edit_cut.wav', at: 0.02, color: T.violet },
              { label: 'voice_on.wav', at: 0.4, color: T.sky },
              { label: 'captions_on.wav', at: 0.63, color: T.cyan },
              { label: 'music_bed.wav', at: 0.84, color: '#34d399' },
            ]}
          />
        </div>
      </div>
      <WordCaptions words={WORDS_PIPELINE} fontSize={44} bottom={56} />
    </Shell>
  );
};

// Scene 8: "Every scene timed to the words." -- the words land as markers
// on a timeline ruler, one per spoken word, each dropping onto the ruler
// exactly when it is said. The ruler is the point: timing you can see.
export const RulerScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const t = frame / fps;
  const dur = total / fps;
  const words = WORDS_RULER;
  return (
    <Shell total={total} chapter="08 · TIMED TO THE WORDS">
      <div
        style={{
          position: 'absolute',
          inset: 0,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 90,
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 50, justifyContent: 'center', padding: '0 100px' }}>
          {words.map((wd, i) => {
            const start = Math.max(0, wd.s - 0.05);
            const pop = spring({
              frame: Math.max(0, frame - Math.round(start * fps)),
              fps,
              config: { damping: 12, mass: 0.6 },
            });
            const active = t >= wd.s && t < wd.e + 0.05;
            return (
              <span
                key={i}
                style={{
                  fontFamily: T.font,
                  fontSize: 96,
                  fontWeight: 800,
                  letterSpacing: -2,
                  color: active ? T.cyan : T.text,
                  opacity: t >= start ? 1 : 0,
                  transform: `scale(${interpolate(pop, [0, 1], [0.6, active ? 1.06 : 1])})`,
                  textShadow: active ? '0 0 50px rgba(0,224,255,0.8)' : 'none',
                }}
              >
                {wd.w}
              </span>
            );
          })}
        </div>
        <div style={{ position: 'relative', width: 1500, height: 120 }}>
          <div
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              top: 40,
              height: 4,
              borderRadius: 999,
              background: 'rgba(255,255,255,0.16)',
            }}
          />
          {Array.from({ length: 31 }).map((_, i) => (
            <div
              key={i}
              style={{
                position: 'absolute',
                left: `${(i / 30) * 100}%`,
                top: i % 5 === 0 ? 28 : 34,
                width: 2,
                height: i % 5 === 0 ? 28 : 16,
                background: 'rgba(255,255,255,0.35)',
              }}
            />
          ))}
          <div
            style={{
              position: 'absolute',
              left: `${interpolate(frame, [0, total], [0, 100], { extrapolateRight: 'clamp' })}%`,
              top: 20,
              width: 4,
              height: 44,
              background: '#fff',
              borderRadius: 4,
              boxShadow: '0 0 18px rgba(255,255,255,0.9)',
            }}
          />
          {words.map((wd, i) => {
            const x = (wd.s / dur) * 100;
            const drop = spring({
              frame: Math.max(0, frame - Math.round(wd.s * fps)),
              fps,
              config: { damping: 11 },
            });
            return (
              <div
                key={i}
                style={{
                  position: 'absolute',
                  left: `${x}%`,
                  top: 0,
                  transform: `translateX(-50%) translateY(${interpolate(drop, [0, 1], [-30, 0])}px)`,
                  opacity: drop,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  gap: 4,
                }}
              >
                <div
                  style={{
                    width: 18,
                    height: 18,
                    borderRadius: '50%',
                    background: T.cyan,
                    boxShadow: '0 0 16px rgba(0,224,255,0.9)',
                    marginTop: 32,
                  }}
                />
                <span style={{ fontFamily: T.mono, fontSize: 16, color: T.dim }}>
                  {wd.s.toFixed(1)}s
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </Shell>
  );
};

// Scene 9: "Every cut on the beat." -- one word at a time, slammed huge
// centre screen, with a glow pulse on every word. 5 words in 32 frames:
// nothing stays still, nothing lingers.
export const BeatScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const t = frame / fps;
  const words = WORDS_BEAT;
  return (
    <Shell total={total} chapter="09 · ON THE BEAT">
      <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        {words.map((wd, i) => {
          const next = words[i + 1];
          const active = t >= wd.s && (next ? t < next.s : t <= wd.e + 0.15);
          const gone = next ? t >= next.s : t > wd.e + 0.15;
          const pop = spring({
            frame: Math.max(0, frame - Math.round(wd.s * fps)),
            fps,
            config: { damping: 10, mass: 0.5 },
          });
          const hot = wd.w.toLowerCase().includes('beat');
          return (
            <span
              key={i}
              style={{
                position: 'absolute',
                fontFamily: T.font,
                fontSize: 150,
                fontWeight: 800,
                letterSpacing: -3,
                color: hot ? T.cyan : T.text,
                opacity: active ? 1 : 0,
                transform: `scale(${interpolate(pop, [0, 1], [1.7, 1])}) translateY(${
                  gone ? -60 : 0
                }px)`,
                textShadow: hot
                  ? '0 0 90px rgba(0,224,255,0.8)'
                  : '0 0 60px rgba(124,92,255,0.5)',
              }}
            >
              {wd.w}
            </span>
          );
        })}
        {words.map((wd, i) => {
          const ring = interpolate(frame, [Math.round(wd.s * fps), Math.round(wd.s * fps) + 10], [0, 1], {
            extrapolateLeft: 'clamp',
            extrapolateRight: 'clamp',
          });
          const on = frame >= Math.round(wd.s * fps) && frame <= Math.round(wd.s * fps) + 10;
          return on ? (
            <div
              key={i}
              style={{
                position: 'absolute',
                width: 500 + ring * 500,
                height: 500 + ring * 500,
                borderRadius: '50%',
                border: `3px solid rgba(0,224,255,${0.5 * (1 - ring)})`,
              }}
            />
          ) : null;
        })}
      </div>
    </Shell>
  );
};

// Scene 10: "Nothing boring. Nothing wasted." -- each bad word is struck
// through in red the moment it is spoken, then dims and drops, labelled
// CUT. The edit is the proof: boring and wasted do not survive it.
export const CrossOutScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const lines: { words: TimedWord[]; strikeWord: number; strikeAt: number }[] = [
    { words: [WORDS_CROSSOUT[0], WORDS_CROSSOUT[1]], strikeWord: 1, strikeAt: 15 },
    { words: [WORDS_CROSSOUT[2], WORDS_CROSSOUT[3]], strikeWord: 1, strikeAt: 28 },
  ];
  return (
    <Shell total={total} chapter="10 · NOTHING WASTED">
      <div
        style={{
          position: 'absolute',
          inset: 0,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 44,
        }}
      >
        {lines.map((line, li) => {
          const strike = interpolate(frame, [line.strikeAt, line.strikeAt + 6], [0, 1], {
            extrapolateLeft: 'clamp',
            extrapolateRight: 'clamp',
          });
          return (
            <div key={li} style={{ display: 'flex', gap: 40, alignItems: 'baseline' }}>
              {line.words.map((wd, i) => {
                const pop = spring({
                  frame: Math.max(0, frame - Math.round(wd.s * fps)),
                  fps,
                  config: { damping: 12, mass: 0.6 },
                });
                const struck = i === line.strikeWord;
                return (
                  <span
                    key={i}
                    style={{
                      position: 'relative',
                      fontFamily: T.font,
                      fontSize: 88,
                      fontWeight: 800,
                      letterSpacing: -2,
                      color: T.text,
                      opacity: frame >= Math.round(wd.s * fps) ? (struck ? 1 - strike * 0.6 : 1) : 0,
                      transform: `scale(${interpolate(pop, [0, 1], [0.6, 1])}) rotate(${
                        struck ? strike * -2 : 0
                      }deg)`,
                    }}
                  >
                    {wd.w}
                    {struck && (
                      <span
                        style={{
                          position: 'absolute',
                          left: '-4%',
                          top: '52%',
                          width: '108%',
                          height: 8,
                          borderRadius: 4,
                          background: '#ef4444',
                          transform: `scaleX(${strike})`,
                          transformOrigin: 'left center',
                          boxShadow: '0 0 24px rgba(239,68,68,0.7)',
                        }}
                      />
                    )}
                    {struck && strike >= 1 && (
                      <span
                        style={{
                          position: 'absolute',
                          right: '-64px',
                          top: '18%',
                          fontFamily: T.mono,
                          fontSize: 22,
                          fontWeight: 700,
                          color: '#ef4444',
                        }}
                      >
                        ✗ CUT
                      </span>
                    )}
                  </span>
                );
              })}
            </div>
          );
        })}
      </div>
    </Shell>
  );
};

// Scene 12: outro lockup -- logo, name, CTA, held on screen.
export const OutroScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const enter = spring({ frame, fps, config: { damping: 14 } });
  const glow = 0.5 + 0.3 * Math.sin((frame / fps) * Math.PI);
  return (
    <Shell total={total}>
      <div
        style={{
          position: 'absolute',
          inset: 0,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 30,
        }}
      >
        <Img
          src={staticFile('brand/vidnets-logo.png')}
          style={{
            width: 220,
            height: 220,
            opacity: enter,
            transform: `scale(${interpolate(enter, [0, 1], [0.7, 1])})`,
            filter: `drop-shadow(0 0 ${40 + glow * 40}px rgba(124,92,255,0.8))`,
          }}
        />
        <div
          style={{
            fontFamily: T.font,
            fontSize: 84,
            fontWeight: 800,
            letterSpacing: 6,
            color: T.text,
            opacity: enter,
          }}
        >
          VIDNETS STUDIO
        </div>
        <div
          style={{
            fontFamily: T.font,
            fontSize: 36,
            fontWeight: 700,
            color: '#fff',
            background: `linear-gradient(135deg, ${T.violet}, ${T.sky})`,
            padding: '20px 52px',
            borderRadius: 999,
            opacity: enter,
            boxShadow: '0 0 80px rgba(124,92,255,0.5)',
          }}
        >
          Try Vidnets Studio today
        </div>
        <div style={{ fontFamily: T.mono, fontSize: 22, letterSpacing: 4, color: T.dim, opacity: enter }}>
          CREATE · SCALE · AUTOMATE
        </div>
      </div>
    </Shell>
  );
};
