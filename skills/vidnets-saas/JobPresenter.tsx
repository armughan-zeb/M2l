// Copied into each job's src/Root.tsx with the measured take timeline.
import React from 'react';
import {AbsoluteFill, Audio, Composition, Img, Sequence, Video, interpolate,
  spring, staticFile, useCurrentFrame} from 'remotion';
import job from './job.json';

const {composition, width, height, fps, takes} = job;
const portrait = height > width;
const durationInFrames = takes.reduce((n, take) => n + take.frames, 0);
const font = staticFile('fonts/PlusJakartaSans-Bold.ttf');

const Take: React.FC<{take: typeof takes[number], index: number}> = ({take, index}) => {
  const frame = useCurrentFrame();
  const {role, frames, text} = take;
  const enter = spring({frame, fps, config: {damping: 19}});
  const progress = frame / Math.max(1, frames - 1);
  const exit = interpolate(progress, [0.9, 1], [0, 1], {extrapolateLeft: 'clamp'});
  const y = 50 * (1 - enter) - 18 * exit;
  const words = text.split(/\s+/);
  const count = Math.ceil(words.length / (role ? 7 : 12));
  const page = Math.min(count - 1, Math.floor(progress * count));
  const caption = words.slice(Math.round(page * words.length / count), Math.round((page + 1) * words.length / count)).join(' ');
  const accent = index % 2 ? '#9aebff' : '#c5bcff';
  return <AbsoluteFill style={{background: 'radial-gradient(ellipse at 20% 20%, #353073, #090d20 78%)'}}>
    {role ? <>
      <Video muted src={staticFile(`presenter/${role}.mp4`)} style={{width: '100%', height: '100%', objectFit: 'cover'}} />
      <AbsoluteFill style={{background: 'linear-gradient(transparent 43%, rgba(3,6,20,.95) 95%)'}} />
    </> : <AbsoluteFill style={{justifyContent: 'center', alignItems: 'center'}}>
      <div style={{position: 'absolute', width: 620, height: 620, borderRadius: '50%', background: accent,
        opacity: .17, filter: 'blur(92px)', transform: `translate(${(progress - .5) * 420}px, -180px)`}}/>
      <div style={{width: '82%', height: portrait ? 810 : 580, border: '2px solid #ffffff38', borderRadius: 64,
        background: 'linear-gradient(135deg,#ffffff21,#ffffff08)', boxShadow: '0 60px 130px #0006',
        transform: `translateY(${y}px) scale(${.97 + .03 * enter})`, padding: 56, boxSizing: 'border-box'}}>
        <div style={{display: 'flex', alignItems: 'center', color: accent, gap: 12, fontSize: 32}}>
          <span style={{marginRight: 'auto'}}>Vidnets Studio</span>
          {takes.map((_, i) => <div key={i} style={{width: i === index ? 40 : 12, height: 12,
            borderRadius: 8, background: i === index ? accent : '#ffffff44'}}/>)}
        </div>
        <div style={{display: 'flex', alignItems: 'center', gap: 6, position: 'absolute', bottom: 45, height: 80, width: '84%'}}>
          {Array.from({length: 48}, (_, i) => <div key={i} style={{flex: 1, borderRadius: 10,
            background: i / 48 <= progress ? accent : '#ffffff33',
            height: 9 + 50 * Math.abs(Math.sin(i * 1.7 + progress * 5) * Math.sin(i * .2 + index))}}/>)}
        </div>
      </div>
    </AbsoluteFill>}
    <div style={{position: 'absolute', left: '14%', right: '14%', top: role ? '78%' : '50%',
      fontSize: portrait ? (caption.length > 58 ? 56 : 72) : 72, lineHeight: 1.18, letterSpacing: '-.035em',
      color: 'white', textAlign: 'center', textShadow: '0 4px 24px #080c2166', overflowWrap: 'anywhere',
      transform: `translateY(calc(-50% + ${y}px))`}}>{caption}</div>
    <Img src={staticFile('brand/vidnets-logo.png')} style={{position: 'absolute', left: 66, top: 65,
      width: role === 'hook' || role === 'cta' ? 245 : 180, filter: 'drop-shadow(0 3px 12px #07092066)'}}/>
    <Audio src={staticFile('audio/impact_soft.wav')} volume={.075}/>
  </AbsoluteFill>;
};

const Master = () => <AbsoluteFill style={{fontFamily: 'Jakarta, sans-serif'}}>
  <style>{`@font-face {font-family: Jakarta; src: url("${font}");}`}</style>
  <Audio src={staticFile('audio/voiceover.mp3')} />
  {takes.map((take, index) => <Sequence key={take.from} from={take.from} durationInFrames={take.frames}>
    <Take take={take} index={index}/>
  </Sequence>)}
</AbsoluteFill>;

export const RemotionRoot = () => <Composition id={composition} component={Master}
  width={width} height={height} fps={fps} durationInFrames={durationInFrames}/>;
