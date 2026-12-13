// YoutubePolicies2027 -- NEW composition, NOT a re-edit of VidnetsMaster.
// "YouTube New Policies 2027 Explained -- secure your channel from
// demonetization." One continuous presenter-clip voiceover
// (public/audio/voiceover-youtube-2027.mp3, 122.91 s, natural speed, all
// silence removed) runs over the whole video; the presenter appears on
// screen for attention at the hook (scenes 01-02), the mid beat (scene 12,
// the activity test) and the CTA (scenes 33-34) only -- never as
// picture-in-picture during graphics. Hard cuts only, no scene over 5 s
// except the CTA scenes (each under 5 s here too). No CameraMotionBlur.
// Every scene is designed for its own sentence: YouTube Studio-style
// dashboards, checklists, meters and stamps drawn in code in the locked
// Apple glassmorphism style -- never a screenshot. All facts come from
// the verified sources listed in the storyboard; nothing invented.
import React from 'react';
import {
  AbsoluteFill,
  Img,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion';
import { T, bgStyle, glassStyle, useEnter } from './theme';
import { TimedWord } from './timings-yp27';
import {
  WORDS_YP27_AFFECTS,
  WORDS_YP27_ACT_1M,
  WORDS_YP27_ACT_2VID,
  WORDS_YP27_ACT_5SH,
  WORDS_YP27_AI_OK,
  WORDS_YP27_AI_TMPL,
  WORDS_YP27_APPEAL_A,
  WORDS_YP27_APPEAL_B,
  WORDS_YP27_BAR,
  WORDS_YP27_DASH8K,
  WORDS_YP27_DISCLOSE,
  WORDS_YP27_FIX1,
  WORDS_YP27_FIX2_A,
  WORDS_YP27_FIX2_B,
  WORDS_YP27_INAUTH_A,
  WORDS_YP27_INAUTH_B,
  WORDS_YP27_KEEP,
  WORDS_YP27_POOL_A,
  WORDS_YP27_POOL_B,
  WORDS_YP27_REAL_A,
  WORDS_YP27_REAL_B,
  WORDS_YP27_RECORDS,
  WORDS_YP27_REUSED_A,
  WORDS_YP27_REUSED_B,
  WORDS_YP27_ROADMAP,
  WORDS_YP27_SHORTS20M,
  WORDS_YP27_STRIKES_A,
  WORDS_YP27_STRIKES_B,
  WORDS_YP27_TERMS,
} from './timings-yp27';

// Local shell (same locked style as the Master Shell, own copy so the
// Master file is never touched): glass bg, chapter tag top-left, Vidnets
// corner mark, zoom punch-ins on emphasis frames.
const YpShell: React.FC<{
  children: React.ReactNode;
  total: number;
  chapter?: string;
  punchAt?: number[];
}> = ({ children, total, chapter, punchAt = [] }) => {
  const frame = useCurrentFrame();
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
    <AbsoluteFill>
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

// Word-by-word kinetic captions, synced to the measured word timings.
// Each word springs in at its start (scale 0.6 -> 1, damping 12, mass
// 0.6), the active word is cyan with a glow, spoken words stay white.
const YpCaptions: React.FC<{ words: TimedWord[]; fontSize?: number; bottom?: number }> = ({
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

// Content area: centred, kept clear of the bottom captions.
const Stage: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div
    style={{
      position: 'absolute',
      inset: 0,
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 26,
      padding: '110px 120px 230px',
    }}
  >
    {children}
  </div>
);

const Kicker: React.FC<{ children: React.ReactNode; color?: string }> = ({
  children,
  color = T.cyan,
}) => (
  <div
    style={{
      fontFamily: T.mono,
      fontSize: 22,
      fontWeight: 700,
      letterSpacing: 5,
      color,
    }}
  >
    {children}
  </div>
);

const BigLine: React.FC<{ children: React.ReactNode; fontSize?: number }> = ({
  children,
  fontSize = 110,
}) => {
  const enter = useEnter(0);
  return (
    <div
      style={{
        fontFamily: T.font,
        fontSize,
        fontWeight: 800,
        letterSpacing: -2,
        lineHeight: 1.02,
        color: T.text,
        textAlign: 'center',
        opacity: enter,
        transform: `scale(${interpolate(enter, [0, 1], [1.25, 1])})`,
        textShadow: '0 0 80px rgba(124,92,255,0.55)',
      }}
    >
      {children}
    </div>
  );
};

// Scene 03 AFFECTS: "from your channel, this affects you." -- the money
// warning lands as giant type over a glass channel card whose earnings
// figure pulses red.
export const YpAffectsScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const pulse = 0.55 + 0.45 * Math.sin((frame / 30) * Math.PI * 2);
  const enter = useEnter(6);
  return (
    <YpShell total={total} chapter="03 · THIS AFFECTS YOU" punchAt={[30]}>
      <Stage>
        <BigLine fontSize={120}>THIS AFFECTS YOU</BigLine>
        <div
          style={{
            ...glassStyle,
            width: 980,
            padding: '26px 34px',
            display: 'flex',
            alignItems: 'center',
            gap: 24,
            opacity: enter,
            transform: `translateY(${interpolate(enter, [0, 1], [24, 0])}px)`,
          }}
        >
          <div
            style={{
              width: 84,
              height: 84,
              borderRadius: '50%',
              background: `linear-gradient(135deg, ${T.violet}, ${T.sky})`,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: 40,
              fontWeight: 800,
              color: '#fff',
            }}
          >
            ▶
          </div>
          <div style={{ flex: 1 }}>
            <div style={{ fontFamily: T.font, fontSize: 34, fontWeight: 800, color: T.text }}>
              Your Channel
            </div>
            <div style={{ fontFamily: T.mono, fontSize: 20, color: T.muted }}>
              monetized · Partner Program
            </div>
          </div>
          <div
            style={{
              fontFamily: T.mono,
              fontSize: 26,
              fontWeight: 700,
              color: `rgba(239,68,68,${0.65 + pulse * 0.35})`,
              border: '2px solid rgba(239,68,68,0.7)',
              borderRadius: 12,
              padding: '10px 18px',
            }}
          >
            $ EARNINGS AT RISK
          </div>
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_AFFECTS} />
    </YpShell>
  );
};

// Scene 04 ROADMAP: "is actually changing, and how to keep your channel
// safe." -- the video's map: three changes on the left, three fixes on
// the right, each row lighting up in turn.
export const YpRoadmapScene: React.FC<{ total: number }> = ({ total }) => {
  const changes = ['The bar doubles', 'Shorts pool tightens', 'Activity test arrives'];
  const fixes = ['Accept the terms', 'Be original', 'Disclose AI'];
  return (
    <YpShell total={total} chapter="04 · THE MAP" punchAt={[20]}>
      <Stage>
        <Kicker>WHAT CHANGES — AND HOW TO STAY SAFE</Kicker>
        <div style={{ display: 'flex', gap: 28 }}>
          {[
            { title: '3 CHANGES', rows: changes, accent: '#f59e0b' },
            { title: '3 FIXES', rows: fixes, accent: '#34d399' },
          ].map((col, ci) => (
            <div key={col.title} style={{ ...glassStyle, width: 560, padding: 30 }}>
              <div
                style={{
                  fontFamily: T.mono,
                  fontSize: 22,
                  fontWeight: 700,
                  letterSpacing: 3,
                  color: col.accent,
                  marginBottom: 20,
                }}
              >
                {col.title}
              </div>
              {col.rows.map((r, i) => {
                const e = useEnter(8 + ci * 12 + i * 10);
                return (
                  <div
                    key={r}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 14,
                      padding: '13px 0',
                      opacity: e,
                      transform: `translateX(${interpolate(e, [0, 1], [-18, 0])}px)`,
                      borderTop: i ? '1px solid rgba(255,255,255,0.08)' : 'none',
                    }}
                  >
                    <span
                      style={{
                        width: 34,
                        height: 34,
                        borderRadius: '50%',
                        background: col.accent,
                        color: '#050508',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontWeight: 800,
                        fontSize: 19,
                        flexShrink: 0,
                      }}
                    >
                      {i + 1}
                    </span>
                    <span style={{ fontFamily: T.font, fontSize: 29, fontWeight: 700, color: T.text }}>
                      {r}
                    </span>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_ROADMAP} />
    </YpShell>
  );
};

// Scene 05 BAR: "First, the bar to join the Partner Program doubles." --
// one word slammed huge with a 2x badge.
export const YpBarScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const slam = spring({ frame: frame - 4, fps, config: { damping: 11 } });
  const badge = spring({ frame: frame - 22, fps, config: { damping: 12 } });
  return (
    <YpShell total={total} chapter="05 · THE BAR DOUBLES" punchAt={[8]}>
      <Stage>
        <div
          style={{
            fontFamily: T.font,
            fontSize: 170,
            fontWeight: 800,
            letterSpacing: -3,
            lineHeight: 0.95,
            color: T.text,
            textAlign: 'center',
            opacity: slam,
            transform: `scale(${interpolate(slam, [0, 1], [1.5, 1])})`,
            textShadow: '0 0 90px rgba(124,92,255,0.65)',
          }}
        >
          THE BAR
          <br />
          DOUBLES
        </div>
        <div
          style={{
            fontFamily: T.font,
            fontSize: 64,
            fontWeight: 800,
            color: '#050508',
            background: 'linear-gradient(135deg, #f59e0b, #ef4444)',
            padding: '14px 44px',
            borderRadius: 999,
            opacity: badge,
            transform: `scale(${interpolate(badge, [0, 1], [0.6, 1])}) rotate(-3deg)`,
            boxShadow: '0 0 70px rgba(245,158,11,0.5)',
          }}
        >
          2× HARDER TO JOIN
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_BAR} />
    </YpShell>
  );
};

// Scene 06 DASH8K: YouTube Studio-style glass dashboard. The watch-hours
// bar grows from the old 4,000 to the new 8,000 as the voice names them.
export const YpDash8kScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const enter = useEnter(0);
  // "eight thousand" lands ~frame 52 (word 51 starts 20.50s, scene 17.80s).
  const fill = interpolate(frame, [8, 62], [0.5, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  return (
    <YpShell total={total} chapter="06 · 4,000 → 8,000 HOURS" punchAt={[52]}>
      <Stage>
        <div style={{ ...glassStyle, width: 1280, padding: 36, opacity: enter }}>
          <div style={{ display: 'flex', alignItems: 'center', marginBottom: 26 }}>
            <span style={{ fontFamily: T.mono, fontSize: 20, color: T.muted }}>
              YouTube Studio — Monetization
            </span>
            <span
              style={{
                marginLeft: 'auto',
                fontFamily: T.mono,
                fontSize: 19,
                fontWeight: 700,
                color: T.cyan,
                border: '1px solid rgba(0,224,255,0.5)',
                borderRadius: 999,
                padding: '8px 16px',
              }}
            >
              PARTNER PROGRAM · NEW APPLICANTS
            </span>
          </div>
          <div style={{ display: 'flex', gap: 22, marginBottom: 28 }}>
            <div style={{ ...glassStyle, flex: 1, padding: '22px 26px' }}>
              <div style={{ fontFamily: T.mono, fontSize: 19, color: T.muted }}>SUBSCRIBERS</div>
              <div style={{ fontFamily: T.font, fontSize: 58, fontWeight: 800, color: T.text }}>
                1,000
              </div>
            </div>
            <div style={{ ...glassStyle, flex: 1, padding: '22px 26px' }}>
              <div style={{ fontFamily: T.mono, fontSize: 19, color: T.muted }}>QUALIFIED WATCH HOURS · 365 DAYS</div>
              <div style={{ fontFamily: T.font, fontSize: 58, fontWeight: 800, color: '#f59e0b' }}>
                8,000
              </div>
            </div>
          </div>
          <div style={{ fontFamily: T.mono, fontSize: 19, color: T.dim, marginBottom: 10 }}>
            QUALIFIED WATCH HOURS — OLD BAR vs NEW BAR
          </div>
          <div style={{ height: 34, borderRadius: 999, background: 'rgba(255,255,255,0.10)', overflow: 'hidden', marginBottom: 14 }}>
            <div style={{ width: '50%', height: '100%', background: 'rgba(148,163,184,0.7)' }} />
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontFamily: T.mono, fontSize: 19, color: T.muted, marginBottom: 22 }}>
            <span>OLD · 4,000 hours</span>
            <span>was enough</span>
          </div>
          <div style={{ height: 44, borderRadius: 999, background: 'rgba(255,255,255,0.10)', overflow: 'hidden' }}>
            <div
              style={{
                width: `${fill * 100}%`,
                height: '100%',
                background: `linear-gradient(90deg, ${T.violet}, #f59e0b)`,
                boxShadow: '0 0 40px rgba(245,158,11,0.6)',
              }}
            />
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontFamily: T.mono, fontSize: 19, color: T.dim, marginTop: 12 }}>
            <span>NEW · 8,000 hours</span>
            <span style={{ color: '#f59e0b', fontWeight: 700 }}>DOUBLE</span>
          </div>
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_DASH8K} />
    </YpShell>
  );
};

// Scene 07 SHORTS20M: the Shorts threshold jumps 10M → 20M, a big
// count-up over a Shorts phone strip.
export const YpShorts20mScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const enter = useEnter(0);
  const count = Math.round(interpolate(frame, [6, total - 10], [10, 20], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  }));
  return (
    <YpShell total={total} chapter="07 · 10M → 20M SHORTS VIEWS" punchAt={[44]}>
      <Stage>
        <Kicker color="#f59e0b">OR — THE SHORTS ROUTE</Kicker>
        <div style={{ display: 'flex', alignItems: 'center', gap: 30 }}>
          <div
            style={{
              fontFamily: T.font,
              fontSize: 170,
              fontWeight: 800,
              letterSpacing: -3,
              color: 'rgba(148,163,184,0.55)',
              textDecoration: 'line-through',
              textDecorationThickness: 8,
            }}
          >
            10M
          </div>
          <div style={{ fontFamily: T.font, fontSize: 90, fontWeight: 800, color: T.cyan }}>→</div>
          <div
            style={{
              fontFamily: T.font,
              fontSize: 200,
              fontWeight: 800,
              letterSpacing: -4,
              color: T.text,
              opacity: enter,
              transform: `scale(${interpolate(enter, [0, 1], [1.2, 1])})`,
              textShadow: '0 0 90px rgba(0,224,255,0.6)',
            }}
          >
            {count}M
          </div>
        </div>
        <div style={{ ...glassStyle, padding: '20px 36px', fontFamily: T.mono, fontSize: 24, color: T.dim }}>
          QUALIFIED SHORTS VIEWS · IN <span style={{ color: T.text, fontWeight: 700 }}>90 DAYS</span>
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_SHORTS20M} />
    </YpShell>
  );
};

// Scene 08 KEEP: "If you are already in, you keep your place, but you
// must" -- a green kept-status card for existing partners.
export const YpKeepScene: React.FC<{ total: number }> = ({ total }) => {
  const enter = useEnter(0);
  const check = spring({ frame: useCurrentFrame() - 18, fps: 30, config: { damping: 12 } });
  return (
    <YpShell total={total} chapter="08 · ALREADY IN? YOU KEEP IT" punchAt={[30]}>
      <Stage>
        <div
          style={{
            ...glassStyle,
            width: 1100,
            padding: 40,
            display: 'flex',
            alignItems: 'center',
            gap: 30,
            opacity: enter,
            border: '2px solid rgba(52,211,153,0.55)',
            boxShadow: '0 24px 70px rgba(0,0,0,0.55), 0 0 80px rgba(52,211,153,0.25)',
          }}
        >
          <div
            style={{
              width: 110,
              height: 110,
              borderRadius: '50%',
              background: '#34d399',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: 62,
              fontWeight: 800,
              color: '#050508',
              transform: `scale(${interpolate(check, [0, 1], [0.4, 1])})`,
              flexShrink: 0,
            }}
          >
            ✓
          </div>
          <div>
            <div style={{ fontFamily: T.font, fontSize: 64, fontWeight: 800, color: T.text, lineHeight: 1.05 }}>
              You keep your place
            </div>
            <div style={{ fontFamily: T.mono, fontSize: 23, color: T.dim, marginTop: 10 }}>
              EXISTING PARTNERS STAY IN — ONE JOB LEFT:
            </div>
            <div style={{ fontFamily: T.font, fontSize: 32, fontWeight: 700, color: '#34d399', marginTop: 6 }}>
              accept the new terms
            </div>
          </div>
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_KEEP} />
    </YpShell>
  );
};

// Scene 09 TERMS: the three updated modules as a checklist that ticks
// off, under a red 31 JAN 2027 deadline chip and an earnings-stop warning.
export const YpTermsScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const modules = [
    'Watch Page Monetization',
    'Shorts Monetization',
    'Commerce Product',
  ];
  const warn = interpolate(frame, [total - 30, total - 8], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  return (
    <YpShell total={total} chapter="09 · ACCEPT BY 31 JAN 2027" punchAt={[52]}>
      <Stage>
        <div
          style={{
            fontFamily: T.mono,
            fontSize: 26,
            fontWeight: 700,
            letterSpacing: 2,
            color: '#fff',
            background: '#ef4444',
            padding: '14px 34px',
            borderRadius: 999,
            boxShadow: '0 0 70px rgba(239,68,68,0.55)',
          }}
        >
          ⏰ ACCEPT IN YOUTUBE STUDIO BY 31 JAN 2027
        </div>
        <div style={{ ...glassStyle, width: 1080, padding: 32 }}>
          {modules.map((m, i) => {
            const e = useEnter(10 + i * 14);
            return (
              <div
                key={m}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 18,
                  padding: '14px 0',
                  borderTop: i ? '1px solid rgba(255,255,255,0.08)' : 'none',
                  opacity: e,
                  transform: `translateX(${interpolate(e, [0, 1], [-20, 0])}px)`,
                }}
              >
                <span
                  style={{
                    width: 40,
                    height: 40,
                    borderRadius: 10,
                    background: '#34d399',
                    color: '#050508',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: 24,
                    fontWeight: 800,
                    flexShrink: 0,
                  }}
                >
                  ✓
                </span>
                <span style={{ fontFamily: T.font, fontSize: 33, fontWeight: 700, color: T.text }}>
                  {m}
                </span>
                <span style={{ marginLeft: 'auto', fontFamily: T.mono, fontSize: 19, color: T.muted }}>
                  updated terms
                </span>
              </div>
            );
          })}
        </div>
        <div
          style={{
            fontFamily: T.font,
            fontSize: 34,
            fontWeight: 800,
            color: '#ef4444',
            opacity: warn,
          }}
        >
          MISS IT — AND EARNINGS FROM THOSE FEATURES STOP
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_TERMS} />
    </YpShell>
  );
};

// Scene 10 POOL_A: "Second, from February, a channel only earns from
// the Shorts pool in" -- the pool as a glass tank, still empty.
export const YpPoolAScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const fill = interpolate(frame, [10, total - 6], [0, 0.12], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  return (
    <YpShell total={total} chapter="10 · THE SHORTS POOL" punchAt={[20]}>
      <Stage>
        <Kicker>FROM FEBRUARY — THE SHORTS CREATOR POOL</Kicker>
        <div
          style={{
            ...glassStyle,
            width: 900,
            height: 300,
            padding: 30,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'flex-end',
          }}
        >
          <div
            style={{
              height: `${fill * 100}%`,
              borderRadius: 16,
              background: `linear-gradient(180deg, ${T.cyan}, ${T.violet})`,
              boxShadow: '0 0 60px rgba(0,224,255,0.5)',
            }}
          />
        </div>
        <div style={{ fontFamily: T.font, fontSize: 44, fontWeight: 800, color: T.text, textAlign: 'center' }}>
          A channel only earns from the pool…
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_POOL_A} />
    </YpShell>
  );
};

// Scene 11 POOL_B: "...in months where it had ten million qualified
// Shorts views in the last ninety days." -- the gauge fills to 10M and
// the 90-day window lights up.
export const YpPoolBScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const enter = useEnter(0);
  const fill = interpolate(frame, [8, total - 14], [0.12, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const pct = Math.round(fill * 10);
  return (
    <YpShell total={total} chapter="11 · 10M IN 90 DAYS, OR NOTHING" punchAt={[60]}>
      <Stage>
        <div style={{ ...glassStyle, width: 1180, padding: 34, opacity: enter }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
            <span style={{ fontFamily: T.mono, fontSize: 21, color: T.muted }}>
              QUALIFIED SHORTS VIEWS · TRAILING 90 DAYS
            </span>
            <span style={{ fontFamily: T.font, fontSize: 64, fontWeight: 800, color: T.text }}>
              {pct}M <span style={{ fontSize: 30, color: T.muted }}>/ 10M</span>
            </span>
          </div>
          <div style={{ height: 40, borderRadius: 999, background: 'rgba(255,255,255,0.10)', overflow: 'hidden', marginTop: 18 }}>
            <div
              style={{
                width: `${fill * 100}%`,
                height: '100%',
                background: `linear-gradient(90deg, ${T.violet}, ${T.cyan})`,
                boxShadow: '0 0 50px rgba(0,224,255,0.55)',
              }}
            />
          </div>
          <div style={{ display: 'flex', gap: 14, marginTop: 24 }}>
            {['-90d', '-60d', '-30d', 'TODAY'].map((d, i) => (
              <div
                key={d}
                style={{
                  flex: 1,
                  textAlign: 'center',
                  fontFamily: T.mono,
                  fontSize: 19,
                  color: i === 3 ? T.cyan : T.muted,
                  border: `1px solid ${i === 3 ? 'rgba(0,224,255,0.5)' : 'rgba(255,255,255,0.12)'}`,
                  borderRadius: 12,
                  padding: '10px 0',
                }}
              >
                {d}
              </div>
            ))}
          </div>
        </div>
        <div style={{ fontFamily: T.font, fontSize: 40, fontWeight: 800, color: '#f59e0b' }}>
          BELOW 10M THAT MONTH? NO POOL PAYOUT.
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_POOL_B} />
    </YpShell>
  );
};

// Scene 13 ACT_1M: activity test, option 1 -- 1,000 watch hours a year.
export const YpAct1mScene: React.FC<{ total: number }> = ({ total }) => {
  const enter = useEnter(0);
  return (
    <YpShell total={total} chapter="13 · STAY ACTIVE — 1 OF 3" punchAt={[30]}>
      <Stage>
        <Kicker color="#34d399">OPTION 1 — STAY ACTIVE WITH</Kicker>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 22 }}>
          <span
            style={{
              fontFamily: T.font,
              fontSize: 200,
              fontWeight: 800,
              letterSpacing: -4,
              color: T.text,
              opacity: enter,
              textShadow: '0 0 90px rgba(52,211,153,0.55)',
            }}
          >
            1,000
          </span>
          <span style={{ fontFamily: T.font, fontSize: 54, fontWeight: 800, color: T.dim }}>
            watch hours / year
          </span>
        </div>
        <div style={{ ...glassStyle, padding: '18px 34px', fontFamily: T.mono, fontSize: 23, color: T.dim }}>
          ANY ONE OF THREE KEEPS THE CHANNEL ACTIVE
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_ACT_1M} />
    </YpShell>
  );
};

// Scene 14 ACT_2VID: activity test, option 2 -- two long videos every
// 90 days, as two glass video tiles.
export const YpAct2vidScene: React.FC<{ total: number }> = ({ total }) => {
  return (
    <YpShell total={total} chapter="14 · STAY ACTIVE — 2 OF 3" punchAt={[24]}>
      <Stage>
        <Kicker color="#34d399">OPTION 2 — OR JUST POST</Kicker>
        <div style={{ display: 'flex', gap: 26 }}>
          {[1, 2].map((n) => {
            const e = useEnter(6 + (n - 1) * 12);
            return (
              <div
                key={n}
                style={{
                  ...glassStyle,
                  width: 430,
                  height: 250,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 12,
                  opacity: e,
                  transform: `scale(${interpolate(e, [0, 1], [0.85, 1])})`,
                }}
              >
                <span style={{ fontSize: 64 }}>🎬</span>
                <span style={{ fontFamily: T.font, fontSize: 32, fontWeight: 800, color: T.text }}>
                  LONG VIDEO {n}
                </span>
                <span style={{ fontFamily: T.mono, fontSize: 19, color: T.muted }}>long-form</span>
              </div>
            );
          })}
        </div>
        <div style={{ fontFamily: T.font, fontSize: 44, fontWeight: 800, color: T.text }}>
          TWO LONG VIDEOS · EVERY 90 DAYS
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_ACT_2VID} />
    </YpShell>
  );
};

// Scene 15 ACT_5SH: activity test, option 3 -- five Shorts every 90 days.
export const YpAct5shScene: React.FC<{ total: number }> = ({ total }) => {
  return (
    <YpShell total={total} chapter="15 · STAY ACTIVE — 3 OF 3" punchAt={[28]}>
      <Stage>
        <Kicker color="#34d399">OPTION 3 — OR FIVE SHORTS</Kicker>
        <div style={{ display: 'flex', gap: 18 }}>
          {[1, 2, 3, 4, 5].map((n) => {
            const e = useEnter(4 + (n - 1) * 8);
            return (
              <div
                key={n}
                style={{
                  ...glassStyle,
                  width: 190,
                  height: 300,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 10,
                  opacity: e,
                  transform: `translateY(${interpolate(e, [0, 1], [30, 0])}px)`,
                  border: '1px solid rgba(0,224,255,0.35)',
                }}
              >
                <span style={{ fontSize: 44 }}>📱</span>
                <span style={{ fontFamily: T.mono, fontSize: 20, fontWeight: 700, color: T.text }}>
                  SHORT {n}
                </span>
              </div>
            );
          })}
        </div>
        <div style={{ fontFamily: T.font, fontSize: 44, fontWeight: 800, color: T.text }}>
          FIVE SHORTS · EVERY 90 DAYS
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_ACT_5SH} />
    </YpShell>
  );
};

// Scene 16 INAUTH_A: "The biggest reason is inauthentic content:
// videos" -- a red stamp slams down.
export const YpInauthAScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const slam = spring({ frame: frame - 14, fps, config: { damping: 10 } });
  return (
    <YpShell total={total} chapter="16 · REASON 1 — INAUTHENTIC" punchAt={[16]}>
      <Stage>
        <Kicker color="#ef4444">THE BIGGEST REASON</Kicker>
        <div
          style={{
            fontFamily: T.font,
            fontSize: 118,
            fontWeight: 800,
            letterSpacing: -2,
            lineHeight: 1,
            color: '#ef4444',
            textAlign: 'center',
            border: '6px solid #ef4444',
            borderRadius: 28,
            padding: '30px 56px',
            opacity: slam,
            transform: `scale(${interpolate(slam, [0, 1], [1.8, 1])}) rotate(-2deg)`,
            boxShadow: '0 0 90px rgba(239,68,68,0.45)',
          }}
        >
          INAUTHENTIC
          <br />
          CONTENT
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_INAUTH_A} />
    </YpShell>
  );
};

// Scene 17 INAUTH_B: "...that are mass-produced, generic, and
// interchangeable." -- three identical grey template cards, stamped SAME.
export const YpInauthBScene: React.FC<{ total: number }> = ({ total }) => {
  return (
    <YpShell total={total} chapter="17 · MASS-PRODUCED = SAME" punchAt={[30]}>
      <Stage>
        <div style={{ display: 'flex', gap: 24 }}>
          {['MASS-PRODUCED', 'GENERIC', 'INTERCHANGEABLE'].map((w, i) => {
            const e = useEnter(6 + i * 12);
            return (
              <div
                key={w}
                style={{
                  ...glassStyle,
                  width: 380,
                  height: 290,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 16,
                  opacity: e,
                  transform: `translateY(${interpolate(e, [0, 1], [28, 0])}px)`,
                  background: 'linear-gradient(135deg, rgba(148,163,184,0.16), rgba(148,163,184,0.05))',
                }}
              >
                <span style={{ fontSize: 56 }}>🤖</span>
                <span style={{ fontFamily: T.mono, fontSize: 22, color: T.muted }}>TEMPLATE VIDEO</span>
                <span
                  style={{
                    fontFamily: T.font,
                    fontSize: 30,
                    fontWeight: 800,
                    color: '#ef4444',
                    border: '3px solid #ef4444',
                    borderRadius: 10,
                    padding: '6px 16px',
                    transform: 'rotate(-3deg)',
                  }}
                >
                  {w}
                </span>
              </div>
            );
          })}
        </div>
        <div style={{ fontFamily: T.font, fontSize: 42, fontWeight: 800, color: T.text }}>
          SWAP THE CHANNEL NAME — NOTHING CHANGES
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_INAUTH_B} />
    </YpShell>
  );
};

// Scene 18 AI_OK: "Using AI is not the problem." -- green check, AI is fine.
export const YpAiOkScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const check = spring({ frame: frame - 10, fps, config: { damping: 12 } });
  return (
    <YpShell total={total} chapter="18 · AI IS NOT THE PROBLEM" punchAt={[14]}>
      <Stage>
        <div style={{ display: 'flex', alignItems: 'center', gap: 34 }}>
          <div
            style={{
              width: 150,
              height: 150,
              borderRadius: '50%',
              background: '#34d399',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: 84,
              fontWeight: 800,
              color: '#050508',
              transform: `scale(${interpolate(check, [0, 1], [0.4, 1])})`,
              boxShadow: '0 0 80px rgba(52,211,153,0.5)',
              flexShrink: 0,
            }}
          >
            ✓
          </div>
          <div style={{ fontFamily: T.font, fontSize: 108, fontWeight: 800, color: T.text, lineHeight: 1 }}>
            USING AI
            <br />
            <span style={{ color: '#34d399' }}>IS FINE</span>
          </div>
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_AI_OK} />
    </YpShell>
  );
};

// Scene 19 AI_TMPL: "Templated AI videos with no original insight are."
// -- a template card stamped with a red X.
export const YpAiTmplScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const x = spring({ frame: frame - 26, fps, config: { damping: 11 } });
  return (
    <YpShell total={total} chapter="19 · TEMPLATED AI IS THE PROBLEM" punchAt={[30]}>
      <Stage>
        <div style={{ display: 'flex', alignItems: 'center', gap: 40 }}>
          <div
            style={{
              ...glassStyle,
              width: 560,
              height: 300,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 14,
              background: 'linear-gradient(135deg, rgba(148,163,184,0.16), rgba(148,163,184,0.05))',
            }}
          >
            <span style={{ fontSize: 60 }}>🤖</span>
            <span style={{ fontFamily: T.mono, fontSize: 22, color: T.muted }}>AI TEMPLATE · NO HUMAN INPUT</span>
            <span style={{ fontFamily: T.font, fontSize: 34, fontWeight: 800, color: T.dim }}>
              same script · same edit
            </span>
          </div>
          <div
            style={{
              fontFamily: T.font,
              fontSize: 200,
              fontWeight: 800,
              color: '#ef4444',
              opacity: x,
              transform: `scale(${interpolate(x, [0, 1], [1.6, 1])})`,
              textShadow: '0 0 80px rgba(239,68,68,0.6)',
              lineHeight: 1,
            }}
          >
            ✕
          </div>
        </div>
        <div style={{ fontFamily: T.font, fontSize: 44, fontWeight: 800, color: '#ef4444' }}>
          NO ORIGINAL INSIGHT — NO MONETIZATION
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_AI_TMPL} />
    </YpShell>
  );
};

// Scene 20 REUSED_A: "The second reason is reused content: other
// people's" -- a clip strip labelled as someone else's.
export const YpReusedAScene: React.FC<{ total: number }> = ({ total }) => {
  const enter = useEnter(0);
  return (
    <YpShell total={total} chapter="20 · REASON 2 — REUSED" punchAt={[26]}>
      <Stage>
        <Kicker color="#f59e0b">THE SECOND REASON</Kicker>
        <div style={{ display: 'flex', gap: 20 }}>
          {[1, 2, 3].map((n) => {
            const e = useEnter(6 + (n - 1) * 10);
            return (
              <div
                key={n}
                style={{
                  ...glassStyle,
                  width: 360,
                  height: 230,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 12,
                  opacity: e,
                  transform: `translateY(${interpolate(e, [0, 1], [26, 0])}px)`,
                }}
              >
                <span style={{ fontSize: 52 }}>🎞️</span>
                <span style={{ fontFamily: T.mono, fontSize: 20, color: T.muted }}>
                  CLIP {n} · NOT YOURS
                </span>
              </div>
            );
          })}
        </div>
        <div style={{ fontFamily: T.font, fontSize: 52, fontWeight: 800, color: T.text, textAlign: 'center' }}>
          OTHER PEOPLE'S CLIPS
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_REUSED_A} />
    </YpShell>
  );
};

// Scene 21 REUSED_B: "...clips with nothing meaningful added." -- the
// clip stamped NOTHING ADDED.
export const YpReusedBScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const stamp = spring({ frame: frame - 12, fps, config: { damping: 10 } });
  return (
    <YpShell total={total} chapter="21 · NOTHING ADDED = NO PAY" punchAt={[14]}>
      <Stage>
        <div
          style={{
            ...glassStyle,
            width: 980,
            height: 300,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 16,
            border: '3px solid rgba(239,68,68,0.7)',
            position: 'relative',
          }}
        >
          <span style={{ fontFamily: T.mono, fontSize: 23, color: T.muted }}>
            🎞️ &nbsp;someone else's clip, re-uploaded
          </span>
          <div
            style={{
              fontFamily: T.font,
              fontSize: 64,
              fontWeight: 800,
              color: '#ef4444',
              border: '5px solid #ef4444',
              borderRadius: 16,
              padding: '12px 30px',
              transform: `scale(${interpolate(stamp, [0, 1], [1.7, 1])}) rotate(-4deg)`,
              opacity: stamp,
              background: 'rgba(5,5,8,0.72)',
            }}
          >
            NOTHING ADDED
          </div>
        </div>
        <div style={{ fontFamily: T.mono, fontSize: 23, color: T.dim }}>
          EVEN WITH PERMISSION — ADD COMMENTARY, OR DON'T USE IT
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_REUSED_B} />
    </YpShell>
  );
};

// Scene 22 STRIKES_A: "And third is copyright: three strikes in ninety
// days" -- three strike slots, the first two filling red.
export const YpStrikesAScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  return (
    <YpShell total={total} chapter="22 · REASON 3 — COPYRIGHT" punchAt={[34]}>
      <Stage>
        <Kicker color="#ef4444">AND THIRD IS COPYRIGHT</Kicker>
        <div style={{ display: 'flex', gap: 26 }}>
          {[1, 2, 3].map((n) => {
            const on = frame >= 18 + (n - 1) * 22;
            return (
              <div
                key={n}
                style={{
                  width: 300,
                  height: 300,
                  borderRadius: 28,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 8,
                  background: on && n < 3 ? '#ef4444' : 'rgba(255,255,255,0.07)',
                  border: `2px solid ${on && n < 3 ? '#ef4444' : 'rgba(255,255,255,0.16)'}`,
                  boxShadow: on && n < 3 ? '0 0 70px rgba(239,68,68,0.5)' : 'none',
                  transform: on ? 'scale(1.04)' : 'scale(1)',
                }}
              >
                <span style={{ fontFamily: T.font, fontSize: 110, fontWeight: 800, color: on && n < 3 ? '#fff' : T.muted, lineHeight: 1 }}>
                  {on && n < 3 ? '✕' : n}
                </span>
                <span style={{ fontFamily: T.mono, fontSize: 21, color: on && n < 3 ? '#fff' : T.muted }}>
                  STRIKE {n}
                </span>
              </div>
            );
          })}
        </div>
        <div style={{ fontFamily: T.font, fontSize: 40, fontWeight: 800, color: T.text }}>
          THREE STRIKES · IN NINETY DAYS
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_STRIKES_A} />
    </YpShell>
  );
};

// Scene 23 STRIKES_B: "...can take the whole channel down." -- the third
// strike slams and the channel card goes dark red.
export const YpStrikesBScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const slam = spring({ frame: frame - 4, fps, config: { damping: 10 } });
  return (
    <YpShell total={total} chapter="23 · CHANNEL DOWN" punchAt={[8]}>
      <Stage>
        <div
          style={{
            fontFamily: T.font,
            fontSize: 120,
            fontWeight: 800,
            letterSpacing: -2,
            lineHeight: 1,
            color: '#fff',
            textAlign: 'center',
            background: '#ef4444',
            padding: '36px 64px',
            borderRadius: 28,
            opacity: slam,
            transform: `scale(${interpolate(slam, [0, 1], [1.5, 1])})`,
            boxShadow: '0 0 100px rgba(239,68,68,0.7)',
          }}
        >
          CHANNEL DOWN
        </div>
        <div style={{ fontFamily: T.mono, fontSize: 23, color: T.dim }}>
          THREE STRIKES IN 90 DAYS CAN TERMINATE THE WHOLE CHANNEL
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_STRIKES_B} />
    </YpShell>
  );
};

// Scene 24 FIX1: "First, accept the new terms before January the
// thirty-first." -- fix one as a giant checked step.
export const YpFix1Scene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const check = spring({ frame: frame - 16, fps, config: { damping: 12 } });
  return (
    <YpShell total={total} chapter="24 · FIX 1 — ACCEPT" punchAt={[20]}>
      <Stage>
        <div style={{ display: 'flex', alignItems: 'center', gap: 30 }}>
          <div
            style={{
              width: 130,
              height: 130,
              borderRadius: 24,
              background: '#34d399',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: 72,
              fontWeight: 800,
              color: '#050508',
              transform: `scale(${interpolate(check, [0, 1], [0.4, 1])})`,
              boxShadow: '0 0 70px rgba(52,211,153,0.5)',
              flexShrink: 0,
            }}
          >
            1
          </div>
          <div style={{ fontFamily: T.font, fontSize: 84, fontWeight: 800, color: T.text, lineHeight: 1.05 }}>
            ACCEPT THE
            <br />
            NEW TERMS
          </div>
        </div>
        <div
          style={{
            fontFamily: T.mono,
            fontSize: 26,
            fontWeight: 700,
            color: '#fff',
            background: '#ef4444',
            padding: '14px 34px',
            borderRadius: 999,
          }}
        >
          BEFORE 31 JANUARY 2027
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_FIX1} />
    </YpShell>
  );
};

// Scene 25 FIX2_A: "Second, make every video different." -- big type.
export const YpFix2AScene: React.FC<{ total: number }> = ({ total }) => {
  return (
    <YpShell total={total} chapter="25 · FIX 2 — BE DIFFERENT" punchAt={[10]}>
      <Stage>
        <BigLine fontSize={124}>
          MAKE EVERY
          <br />
          VIDEO <span style={{ color: T.cyan }}>DIFFERENT</span>
        </BigLine>
      </Stage>
      <YpCaptions words={WORDS_YP27_FIX2_A} />
    </YpShell>
  );
};

// Scene 26 FIX2_B: "Your own script, your own angle, your own edit." --
// three cards lighting up one by one on their words.
export const YpFix2BScene: React.FC<{ total: number }> = ({ total }) => {
  const cards = [
    { icon: '✍️', title: 'YOUR OWN SCRIPT', sub: 'written by you' },
    { icon: '🎯', title: 'YOUR OWN ANGLE', sub: 'your take, your view' },
    { icon: '✂️', title: 'YOUR OWN EDIT', sub: 'your cuts, your pace' },
  ];
  return (
    <YpShell total={total} chapter="26 · YOUR OWN EVERYTHING" punchAt={[20, 44, 66]}>
      <Stage>
        <div style={{ display: 'flex', gap: 24 }}>
          {cards.map((c, i) => {
            const e = useEnter(4 + i * 18);
            return (
              <div
                key={c.title}
                style={{
                  ...glassStyle,
                  width: 380,
                  height: 300,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 14,
                  opacity: e,
                  transform: `scale(${interpolate(e, [0, 1], [0.85, 1])})`,
                  border: '1px solid rgba(0,224,255,0.4)',
                  boxShadow: '0 24px 70px rgba(0,0,0,0.55), 0 0 60px rgba(0,224,255,0.18)',
                }}
              >
                <span style={{ fontSize: 62 }}>{c.icon}</span>
                <span style={{ fontFamily: T.font, fontSize: 31, fontWeight: 800, color: T.text, textAlign: 'center' }}>
                  {c.title}
                </span>
                <span style={{ fontFamily: T.mono, fontSize: 20, color: T.muted }}>{c.sub}</span>
              </div>
            );
          })}
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_FIX2_B} />
    </YpShell>
  );
};

// Scene 27 REAL_A: "Third, if a scene looks real" -- split screen: the
// same frame twice, one labelled real, one labelled AI-made.
export const YpRealAScene: React.FC<{ total: number }> = ({ total }) => {
  return (
    <YpShell total={total} chapter="27 · LOOKS REAL — OR AI?" punchAt={[24]}>
      <Stage>
        <div style={{ display: 'flex', gap: 26 }}>
          <div
            style={{
              ...glassStyle,
              width: 560,
              height: 330,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 14,
              background: 'linear-gradient(135deg, rgba(56,189,248,0.22), rgba(56,189,248,0.05))',
            }}
          >
            <span style={{ fontSize: 64 }}>🏙️</span>
            <span style={{ fontFamily: T.font, fontSize: 36, fontWeight: 800, color: T.text }}>
              LOOKS REAL
            </span>
            <span style={{ fontFamily: T.mono, fontSize: 20, color: T.muted }}>a real filmed scene</span>
          </div>
          <div
            style={{
              ...glassStyle,
              width: 560,
              height: 330,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 14,
              background: 'linear-gradient(135deg, rgba(124,92,255,0.28), rgba(124,92,255,0.06))',
              border: '2px solid rgba(124,92,255,0.6)',
            }}
          >
            <span style={{ fontSize: 64 }}>🤖</span>
            <span style={{ fontFamily: T.font, fontSize: 36, fontWeight: 800, color: T.text }}>
              MADE BY AI
            </span>
            <span style={{ fontFamily: T.mono, fontSize: 20, color: T.muted }}>same look — generated</span>
          </div>
        </div>
        <div style={{ fontFamily: T.font, fontSize: 42, fontWeight: 800, color: T.text }}>
          CAN YOU TELL WHICH IS WHICH?
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_REAL_A} />
    </YpShell>
  );
};

// Scene 28 REAL_B: "...but was made by AI, turn on the altered content
// label when you upload." -- an upload dialog with the altered-content
// toggle switching ON.
export const YpRealBScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const on = interpolate(frame, [30, 52], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const enter = useEnter(0);
  return (
    <YpShell total={total} chapter="28 · TURN THE LABEL ON" punchAt={[34]}>
      <Stage>
        <div style={{ ...glassStyle, width: 1120, padding: 36, opacity: enter }}>
          <div style={{ display: 'flex', alignItems: 'center', marginBottom: 24 }}>
            <span style={{ fontFamily: T.mono, fontSize: 20, color: T.muted }}>
              YouTube Studio — Upload
            </span>
            <span
              style={{
                marginLeft: 'auto',
                fontFamily: T.mono,
                fontSize: 19,
                fontWeight: 700,
                color: on > 0.5 ? '#34d399' : T.muted,
                border: `1px solid ${on > 0.5 ? 'rgba(52,211,153,0.6)' : 'rgba(255,255,255,0.16)'}`,
                borderRadius: 999,
                padding: '8px 16px',
              }}
            >
              {on > 0.5 ? '✓ LABEL ON' : 'LABEL OFF'}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 26 }}>
            <div style={{ flex: 1 }}>
              <div style={{ fontFamily: T.font, fontSize: 38, fontWeight: 800, color: T.text, lineHeight: 1.15 }}>
                Altered content
              </div>
              <div style={{ fontFamily: T.mono, fontSize: 21, color: T.dim, marginTop: 10, lineHeight: 1.5 }}>
                This video contains realistic content made by AI.
                <br />
                Turn the label on when you upload.
              </div>
            </div>
            <div
              style={{
                width: 150,
                height: 76,
                borderRadius: 999,
                background: on > 0.5 ? '#34d399' : 'rgba(255,255,255,0.16)',
                position: 'relative',
                flexShrink: 0,
                boxShadow: on > 0.5 ? '0 0 50px rgba(52,211,153,0.55)' : 'none',
              }}
            >
              <div
                style={{
                  position: 'absolute',
                  top: 8,
                  left: 8 + on * 66,
                  width: 60,
                  height: 60,
                  borderRadius: '50%',
                  background: '#fff',
                  boxShadow: '0 4px 16px rgba(0,0,0,0.4)',
                }}
              />
            </div>
          </div>
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_REAL_B} />
    </YpShell>
  );
};

// Scene 29 DISCLOSE: "Disclosing it does not cut your reach or your
// earnings." -- two meters that stay level after disclosure.
export const YpDiscloseScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const enter = useEnter(0);
  const wobble = interpolate(frame, [20, 40, 60], [0.86, 0.98, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  return (
    <YpShell total={total} chapter="29 · DISCLOSE — NOTHING LOST" punchAt={[40]}>
      <Stage>
        <div style={{ ...glassStyle, width: 1180, padding: 36, opacity: enter }}>
          <div style={{ display: 'flex', alignItems: 'center', marginBottom: 22 }}>
            <span style={{ fontFamily: T.font, fontSize: 34, fontWeight: 800, color: T.text }}>
              After you disclose AI
            </span>
            <span
              style={{
                marginLeft: 'auto',
                fontFamily: T.mono,
                fontSize: 20,
                fontWeight: 700,
                color: '#34d399',
                border: '1px solid rgba(52,211,153,0.55)',
                borderRadius: 999,
                padding: '8px 16px',
              }}
            >
              ✓ DISCLOSED
            </span>
          </div>
          {[
            { label: 'REACH', val: '100%', color: T.cyan },
            { label: 'EARNINGS', val: '100%', color: '#34d399' },
          ].map((m) => (
            <div key={m.label} style={{ marginBottom: 20 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontFamily: T.mono, fontSize: 20, color: T.dim, marginBottom: 8 }}>
                <span>{m.label}</span>
                <span style={{ color: T.text, fontWeight: 700 }}>{m.val} — UNCHANGED</span>
              </div>
              <div style={{ height: 30, borderRadius: 999, background: 'rgba(255,255,255,0.10)', overflow: 'hidden' }}>
                <div
                  style={{
                    width: `${wobble * 100}%`,
                    height: '100%',
                    background: m.color,
                    boxShadow: `0 0 40px ${m.color}66`,
                  }}
                />
              </div>
            </div>
          ))}
        </div>
        <div style={{ fontFamily: T.font, fontSize: 42, fontWeight: 800, color: '#34d399' }}>
          DISCLOSING DOES NOT CUT REACH OR EARNINGS
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_DISCLOSE} />
    </YpShell>
  );
};

// Scene 30 RECORDS: "Fourth, keep records of your licenses, scripts,
// and sources." -- three file cards sliding into a folder.
export const YpRecordsScene: React.FC<{ total: number }> = ({ total }) => {
  const files = [
    { icon: '📄', name: 'LICENSES', sub: 'music · clips · images' },
    { icon: '📝', name: 'SCRIPTS', sub: 'every draft you wrote' },
    { icon: '🔗', name: 'SOURCES', sub: 'where each clip came from' },
  ];
  return (
    <YpShell total={total} chapter="30 · FIX 4 — KEEP RECORDS" punchAt={[24, 52, 80]}>
      <Stage>
        <Kicker>FOURTH — KEEP RECORDS OF</Kicker>
        <div style={{ display: 'flex', gap: 24 }}>
          {files.map((f, i) => {
            const e = useEnter(4 + i * 16);
            return (
              <div
                key={f.name}
                style={{
                  ...glassStyle,
                  width: 380,
                  height: 280,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 12,
                  opacity: e,
                  transform: `translateY(${interpolate(e, [0, 1], [30, 0])}px)`,
                }}
              >
                <span style={{ fontSize: 58 }}>{f.icon}</span>
                <span style={{ fontFamily: T.font, fontSize: 32, fontWeight: 800, color: T.text }}>
                  {f.name}
                </span>
                <span style={{ fontFamily: T.mono, fontSize: 19, color: T.muted, textAlign: 'center', padding: '0 20px' }}>
                  {f.sub}
                </span>
              </div>
            );
          })}
        </div>
        <div style={{ fontFamily: T.mono, fontSize: 22, color: T.dim }}>
          PROOF BEATS ARGUMENT — IF YOUTUBE EVER ASKS
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_RECORDS} />
    </YpShell>
  );
};

// Scene 31 APPEAL_A: "And if a decision goes against you, you have
// twenty-one days to appeal." -- a 21-day countdown ring.
export const YpAppealAScene: React.FC<{ total: number }> = ({ total }) => {
  const frame = useCurrentFrame();
  const left = Math.max(0, 21 - Math.floor(interpolate(frame, [8, total - 6], [0, 21], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  })));
  return (
    <YpShell total={total} chapter="31 · 21 DAYS TO APPEAL" punchAt={[30]}>
      <Stage>
        <div style={{ display: 'flex', alignItems: 'center', gap: 40 }}>
          <div
            style={{
              width: 250,
              height: 250,
              borderRadius: '50%',
              border: '14px solid rgba(255,255,255,0.12)',
              borderTopColor: '#f59e0b',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              transform: `rotate(${interpolate(frame, [8, total - 6], [0, 300], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' })}deg)`,
            }}
          >
            <span
              style={{
                fontFamily: T.font,
                fontSize: 92,
                fontWeight: 800,
                color: T.text,
                transform: `rotate(${-interpolate(frame, [8, total - 6], [0, 300], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' })}deg)`,
                lineHeight: 1,
              }}
            >
              {left}
            </span>
            <span
              style={{
                fontFamily: T.mono,
                fontSize: 20,
                color: T.muted,
                transform: `rotate(${-interpolate(frame, [8, total - 6], [0, 300], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' })}deg)`,
              }}
            >
              DAYS LEFT
            </span>
          </div>
          <div style={{ fontFamily: T.font, fontSize: 72, fontWeight: 800, color: T.text, lineHeight: 1.08 }}>
            A DECISION
            <br />
            GOES AGAINST YOU?
            <br />
            <span style={{ color: '#f59e0b' }}>APPEAL IN 21 DAYS</span>
          </div>
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_APPEAL_A} />
    </YpShell>
  );
};

// Scene 32 APPEAL_B: "...with a short video showing how you make your
// content." -- the appeal flow as a four-step timeline.
export const YpAppealBScene: React.FC<{ total: number }> = ({ total }) => {
  const steps = [
    { icon: '⚖️', label: 'DECISION' },
    { icon: '🎥', label: 'SHORT VIDEO' },
    { icon: '🛠️', label: 'SHOW HOW YOU MAKE IT' },
    { icon: '📩', label: 'SEND APPEAL' },
  ];
  return (
    <YpShell total={total} chapter="32 · APPEAL WITH A VIDEO" punchAt={[26, 52, 78]}>
      <Stage>
        <div style={{ display: 'flex', alignItems: 'center', gap: 0 }}>
          {steps.map((s, i) => {
            const e = useEnter(6 + i * 16);
            return (
              <React.Fragment key={s.label}>
                {i > 0 && (
                  <div style={{ fontFamily: T.font, fontSize: 40, color: T.cyan, margin: '0 6px', opacity: e }}>
                    →
                  </div>
                )}
                <div
                  style={{
                    ...glassStyle,
                    width: 260,
                    height: 240,
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 12,
                    opacity: e,
                    transform: `scale(${interpolate(e, [0, 1], [0.85, 1])})`,
                  }}
                >
                  <span style={{ fontSize: 52 }}>{s.icon}</span>
                  <span style={{ fontFamily: T.font, fontSize: 24, fontWeight: 800, color: T.text, textAlign: 'center', padding: '0 14px' }}>
                    {s.label}
                  </span>
                </div>
              </React.Fragment>
            );
          })}
        </div>
        <div style={{ fontFamily: T.mono, fontSize: 22, color: T.dim }}>
          UNLISTED, SHORT, AND HONEST — THEN REAPPLY AFTER 30 DAYS IF NEEDED
        </div>
      </Stage>
      <YpCaptions words={WORDS_YP27_APPEAL_B} />
    </YpShell>
  );
};
