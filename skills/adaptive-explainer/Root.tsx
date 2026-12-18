import React from 'react';
import {AbsoluteFill,Audio,Composition,Img,Sequence,spring,staticFile,useCurrentFrame} from 'remotion';
import job from './job.json';

type Layer={type:string; x:number;y:number;w:number;h:number;motion:string;text:string;d:string;color:string;cue:number};
type Scene={from:number;end:number;words:{text:string;at:number}[];layers:Layer[];screen?:{file:string;host:string}};
const {width,height,scenes,composition}=job;
const tall=height>width, fps=30, frames=scenes[scenes.length-1].end;
const font=`@font-face{font-family:Display;src:url("${staticFile('fonts/PlusJakartaSans-Bold.ttf')}")}`;
const clamp=(x:number)=>Math.min(1,Math.max(0,x));

function Graphic({l,s,w,h,index}:{l:Layer;s:Scene;w:number;h:number;index:number}){
 const frame=useCurrentFrame();
 const length=s.end-s.from;
 const cue=Math.min((s.words[l.cue].at-s.from),length*.72);
 const t=frame-cue;
 const entry=spring({frame:Math.max(0,t),fps,config:{stiffness:190,damping:18}});
 const exit=clamp((frame-length+5)/5);
 const a=l.motion;
 const x=w*l.w/100,y=h*l.h/100;
 const scale=a==='pop'?entry:a==='shrink'?1-.48*entry:a==='pulse'?1+.045*Math.sin(t*.19):1;
 const dx=a==='slide'?(1-entry)*-w*.2:0;
 const dy=(a==='lift'?100:24)*(1-entry)-exit*22+Math.sin(t*.08+index)*2;
 const progress=clamp(t/Math.min(16,length*.27));
 const line=l.type==='line', circle=['ring','disk'].includes(l.type);
 const text=l.text || '';
 return <div style={{position:'absolute',left:w*l.x/100-x/2,top:h*l.y/100-y/2,width:x,height:y,
  opacity:clamp(entry*2)*(1-exit*.8),transform:`translate(${dx}px,${dy}px) rotate(${a==='spin'?t*1.65:0}deg) scale(${scale}) scaleX(${a==='grow'?entry:1})`,
  color:l.color,display:'grid',placeItems:'center',fontSize:Math.min(y*.85,x/(.61*Math.max(1,text.length))),
  whiteSpace:'nowrap',letterSpacing:'-.035em',filter:`drop-shadow(0 7px 14px ${l.color}26)`}}>
  {l.type==='text' ? (a==='type'?text.slice(0,Math.ceil(text.length*progress)):text) :
   <svg width={x} height={y} viewBox="0 0 100 100" preserveAspectRatio="none" style={{overflow:'visible'}}>
    {line || l.type==='path'? <path d={line?'M0 50 H100':l.d} fill="none" stroke={l.color} strokeLinecap="round"
      strokeWidth={line?Math.min(y,12):8} vectorEffect="non-scaling-stroke" pathLength={1} strokeDasharray={1}
      strokeDashoffset={a==='draw'?1-progress:0}/> :
     circle ? <ellipse cx={50} cy={50} rx={47} ry={47} fill={l.type==='disk'?l.color:'none'} stroke={l.color}
      vectorEffect="non-scaling-stroke" strokeWidth={8} pathLength={1} strokeDasharray={1} strokeDashoffset={a==='draw'?1-progress:0}/> :
     <rect width={100} height={100} rx={Math.min(18,1800/x)} ry={Math.min(18,1800/y)} fill={l.color}/>}
   </svg>}
 </div>;
}

function Beat({s,index}:{s:Scene;index:number}){
 const f=useCurrentFrame(), global=s.from+f;
 const shot=s.screen;
 const w=tall?866:shot?672:1650,h=tall?(shot?435:1050):630;
 const x=tall?79:shot?1130:135,y=tall?(shot?777:196):142;
 let active=0;
 s.words.forEach((a,i)=>{if(global>=a.at)active=i;});
 const count=tall?3:5, start=Math.floor(active/count)*count;
 const phrase=s.words.slice(start,start+count);
 const len=phrase.map(a=>a.text).join(' ').length;
 return <AbsoluteFill>
  <div style={{position:'absolute',top:tall?115:55,left:tall?85:123,color:'#bfc4df',letterSpacing:5,fontSize:24}}>
    <span style={{color:'#90ffe4'}}>{String(index+1).padStart(2,'0')}</span>　/　{shot?'SOURCE   '+shot.host:'ILLUSTRATION'}
  </div>
  {shot&&<div style={{position:'absolute',top:tall?200:159,left:tall?80:92,width:tall?866:987,height:tall?528:605,
   background:'#101425',border:'2px solid #a89aff77',borderRadius:26,overflow:'hidden',
   transform:`scale(${.965+.035*spring({frame:f,fps})})`}}>
   <Img src={staticFile(shot.file)} style={{width:'100%',height:'100%',objectFit:'contain'}}/>
  </div>}
  <div style={{position:'absolute',top:y,left:x,width:w,height:h}}>
   {s.layers.map((l,i)=><Graphic key={i} l={l} index={i} s={s} w={w} h={h}/>)}
  </div>
  <div style={{position:'absolute',top:tall?1390:894,left:tall?64:100,width:tall?900:1720,
    transform:'translateY(-50%)',textAlign:'center',letterSpacing:'-.035em',lineHeight:1.22,
    fontSize:Math.min(tall?88:85,(tall?2350:2950)/len),overflowWrap:'anywhere'}}>
    {phrase.map((word,i)=><React.Fragment key={i}><span style={{color:i+start===active?'#a1ffe0':'#ffffff'}}>{word.text}</span>{' '}</React.Fragment>)}
  </div>
  <Audio src={staticFile(index%3===0?'audio/whoosh_soft.wav':'audio/data_tick.wav')} volume={.08}/>
 </AbsoluteFill>;
}

function Master(){
 const f=useCurrentFrame();
 return <AbsoluteFill style={{background:`radial-gradient(ellipse at ${42+32*Math.sin(f/86)}% 35%,#312f65,#0c1021 68%)`,color:'white',fontFamily:'Display, sans-serif'}}>
  <style>{font}</style>
  <AbsoluteFill style={{backgroundImage:'radial-gradient(#cdd3ff35 1.6px,transparent 2px)',backgroundSize:'42px 42px',backgroundPosition:f*.21+'px 0'}}/>
  {scenes.map((s,i)=><Sequence key={s.from} from={s.from} durationInFrames={s.end-s.from}><Beat s={s} index={i}/></Sequence>)}
  <Audio src={staticFile('audio/speech.wav')}/>
  {job.music&&<Audio loop src={staticFile('audio/modern_cinematic.mp3')} volume={Math.min(.04,(frames-f)*.0016)}/>}
  <div style={{position:'absolute',bottom:tall?320:55,left:'8%',width:'84%',height:5,background:'#ffffff29'}}>
   <div style={{height:5,width:100*(f+1)/frames+'%',background:'#90ffe4'}}/>
  </div>
 </AbsoluteFill>;
}
export const RemotionRoot=()=><Composition id={composition} component={Master} fps={fps} width={width} height={height} durationInFrames={frames}/>;
