import React from 'react';
import {AbsoluteFill,Audio,Composition,Img,Sequence,spring,staticFile,useCurrentFrame} from 'remotion';
import job from './job.json';

// Professional SaaS explainer renderer. Muse designs each beat as data
// (component + background + accent + layers); this file owns the component
// library. No component repeats consecutively and backgrounds are unique
// per beat (enforced in adapters/adaptiveExplainer.js enforceVariety).

type Layer={type:string; x:number;y:number;w:number;h:number;motion:string;text:string;d:string;color:string;cue:number};
type Scene={from:number;end:number;words:{text:string;at:number}[];layers:Layer[];
 component?:string;background?:string;accent?:string;
 screen?:{file:string;host:string};logo?:{file:string;host:string;name:string}};
const {width,height,scenes,composition}=job as unknown as
 {width:number;height:number;scenes:Scene[];composition:string;music?:boolean};
const tall=height>width, fps=30, frames=scenes[scenes.length-1].end;
const font=`@font-face{font-family:Display;src:url("${staticFile('fonts/PlusJakartaSans-Bold.ttf')}")}`;
const clamp=(x:number)=>Math.min(1,Math.max(0,x));
const ACCENTS=['#5EEAD4','#A78BFA','#FBBF24','#38BDF8','#FB7185','#A3E635','#F472B6','#60A5FA'];
const accentOf=(s:Scene,i:number)=>s.accent||ACCENTS[i%ACCENTS.length];
const readable=(c:string)=>{const m=/^#([0-9A-Fa-f]{6})$/.exec(c||'');if(!m)return c;
 const n=parseInt(m[1],16),r=n>>16&255,g=n>>8&255,b=n&255;
 return (0.299*r+0.587*g+0.114*b)<45?'#CBD5E1':c;};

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
 const text=l.text||'';
 return <div style={{position:'absolute',left:w*l.x/100-x/2,top:h*l.y/100-y/2,width:x,height:y,
  opacity:clamp(entry*2)*(1-exit*.8),transform:`translate(${dx}px,${dy}px) rotate(${a==='spin'?t*1.65:0}deg) scale(${scale}) scaleX(${a==='grow'?entry:1})`,
  color:readable(l.color),display:'grid',placeItems:'center',fontSize:Math.min(y*.85,x/(.61*Math.max(1,text.length))),
  whiteSpace:'nowrap',letterSpacing:'-.035em',filter:`drop-shadow(0 7px 14px ${l.color}26)`}}>
  {l.type==='text'?(a==='type'?text.slice(0,Math.ceil(text.length*progress)):text):
   <svg width={x} height={y} viewBox="0 0 100 100" preserveAspectRatio="none" style={{overflow:'visible'}}>
    {line||l.type==='path'?<path d={line?'M0 50 H100':l.d} fill="none" stroke={readable(l.color)} strokeLinecap="round"
      strokeWidth={line?Math.min(y,12):8} vectorEffect="non-scaling-stroke" pathLength={1} strokeDasharray={1}
      strokeDashoffset={a==='draw'?1-progress:0}/>:
     circle?<ellipse cx={50} cy={50} rx={47} ry={47} fill={l.type==='disk'?l.color:'none'} stroke={readable(l.color)}
      vectorEffect="non-scaling-stroke" strokeWidth={8} pathLength={1} strokeDasharray={1} strokeDashoffset={a==='draw'?1-progress:0}/>:
     <rect width={100} height={100} rx={Math.min(18,1800/x)} ry={Math.min(18,1800/y)} fill={readable(l.color)}/>}
   </svg>}
 </div>;
}

// Unique background per beat: variant pattern + per-index hue/angle shift.
function Background({s,index}:{s:Scene;index:number}){
 const f=useCurrentFrame();
 const accent=accentOf(s,index);
 const kind=(s.background||'mesh-gradient').replace(/-\d+$/,'');
 const angle=115+index*37;
 const base=`linear-gradient(${angle}deg,#0B1226 0%,#101A38 52%,#0A0F22 100%)`;
 const pattern:Record<string,React.CSSProperties>={
  'mesh-gradient':{background:`radial-gradient(ellipse at ${30+index*7%45}% 28%,${accent}33,transparent 55%),radial-gradient(ellipse at 78% 82%,#3B82F62E,transparent 55%),${base}`},
  'dot-grid':{backgroundImage:'radial-gradient(#CBD5FF38 1.6px,transparent 2px)',backgroundSize:'42px 42px',backgroundPosition:`${f*.21}px 0`},
  'glow-orbs':{background:`radial-gradient(circle at ${18+index*11%60}% 22%,${accent}40,transparent 34%),radial-gradient(circle at 84% 76%,#F472B633,transparent 36%),${base}`},
  'diagonal':{backgroundImage:`repeating-linear-gradient(${angle}deg,#FFFFFF08 0 2px,transparent 2px 46px)`},
  'rings':{backgroundImage:`repeating-radial-gradient(circle at ${70-index*6%40+30}% 30%,transparent 0 68px,${accent}1F 68px 70px)`},
  'blueprint-grid':{backgroundImage:'linear-gradient(#7DD3FC14 1px,transparent 1px),linear-gradient(90deg,#7DD3FC14 1px,transparent 1px)',backgroundSize:'54px 54px'},
  'aurora':{background:`linear-gradient(${angle+40}deg,#0B1226,#123B3A 45%,#2A1B4D 78%,#0B1226)`},
  'spotlight':{background:`radial-gradient(ellipse at 50% ${18+index*5%30}%,#FFFFFF26,transparent 52%),${base}`},
  'contour':{backgroundImage:`repeating-radial-gradient(ellipse at 22% 88%,transparent 0 54px,#FFFFFF12 54px 56px)`},
  'halftone':{backgroundImage:`radial-gradient(${accent}30 2.4px,transparent 3px)`,backgroundSize:'30px 30px',backgroundPosition:`0 ${f*.14}px`},
  'beam':{background:`linear-gradient(${angle}deg,transparent 42%,${accent}2B 50%,transparent 58%),${base}`},
  'vignette-grid':{backgroundImage:'linear-gradient(#FFFFFF0D 1px,transparent 1px),linear-gradient(90deg,#FFFFFF0D 1px,transparent 1px)',backgroundSize:'72px 72px'}
 };
 return <AbsoluteFill style={{background:base}}>
  <AbsoluteFill style={pattern[kind]||pattern['mesh-gradient']}/>
  <AbsoluteFill style={{background:'radial-gradient(ellipse at center,transparent 55%,#05070F99 100%)'}}/>
 </AbsoluteFill>;
}

const glass=(accent:string):React.CSSProperties=>({position:'absolute',inset:0,borderRadius:34,
 background:'linear-gradient(155deg,#FFFFFF14,#FFFFFF06)',border:`1.5px solid ${accent}55`,
 boxShadow:`0 30px 70px #00000066,inset 0 1px 0 #FFFFFF2A`,backdropFilter:'blur(6px)'});

// Component chrome rendered around the beat's bespoke layers.
function ComponentFrame({s,index}:{s:Scene;index:number}){
 const f=useCurrentFrame();
 const accent=accentOf(s,index);
 const len=s.end-s.from, p=clamp(f/len);
 const entry=spring({frame:f,fps,config:{stiffness:150,damping:17}});
 const kind=s.component||'hero';
 const common={position:'absolute' as const,opacity:clamp(entry*1.6)};
 if(kind==='hero')return <div style={{...glass(accent),transform:`scale(${.97+.03*entry})`}}>
  <div style={{position:'absolute',top:0,left:'8%',width:`${84*p}%`,height:6,borderRadius:3,background:accent}}/></div>;
 if(kind==='stat')return <div style={common}><svg width={170} height={170} style={{position:'absolute',right:6,top:2}}>
  <circle cx={85} cy={85} r={72} fill="none" stroke="#FFFFFF22" strokeWidth={13}/>
  <circle cx={85} cy={85} r={72} fill="none" stroke={accent} strokeWidth={13} strokeLinecap="round"
   pathLength={1} strokeDasharray={1} strokeDashoffset={1-p} transform="rotate(-90 85 85)"/></svg></div>;
 if(kind==='checklist')return <div style={common}>{[0,1,2].map(i=>
  <div key={i} style={{position:'absolute',left:2,top:`${18+i*27}%`,width:54,height:54,borderRadius:16,
   border:`2.5px solid ${accent}`,display:'grid',placeItems:'center',color:accent,fontSize:34,
   background:p>(i+1)/3.4?accent+'2E':'transparent',transform:`scale(${spring({frame:Math.max(0,f-i*9),fps})})`}}>
   {p>(i+1)/3.4?'✓':''}</div>)}</div>;
 if(kind==='comparison')return <div style={common}>
  <div style={{position:'absolute',left:'50%',top:'6%',width:3,height:'88%',background:`linear-gradient(${accent},transparent)`}}/>
  <div style={{position:'absolute',left:'50%',top:'44%',transform:'translate(-50%,-50%)',background:accent,color:'#0B1226',
   fontWeight:800,borderRadius:999,padding:'10px 22px',fontSize:30}}>VS</div></div>;
 if(kind==='workflow')return <div style={common}>
  <div style={{position:'absolute',left:'7%',right:'7%',bottom:'7%',height:4,borderRadius:2,background:'#FFFFFF26'}}/>
  <div style={{position:'absolute',left:'7%',bottom:'7%',height:4,borderRadius:2,width:`${86*p}%`,background:accent}}/>
  {[0,1,2,3].map(i=><div key={i} style={{position:'absolute',bottom:'calc(7% - 13px)',left:`calc(${7+i*28.6}% - 15px)`,
   width:30,height:30,borderRadius:'50%',background:p>=i/3?accent:'#FFFFFF',border:`3px solid ${accent}`}}/>)}</div>;
 if(kind==='browser-frame')return <div style={{...glass(accent),overflow:'hidden'}}>
  <div style={{height:52,background:'#0F172ACC',display:'flex',alignItems:'center',gap:10,padding:'0 22px'}}>
   {['#FB7185','#FBBF24','#34D399'].map(c=><div key={c} style={{width:15,height:15,borderRadius:'50%',background:c}}/>)}
   <div style={{marginLeft:14,flex:1,height:30,borderRadius:15,background:'#FFFFFF14',color:'#CBD5FF',
    fontSize:21,display:'flex',alignItems:'center',padding:'0 18px'}}>{s.screen?s.screen.host:'illustration'}</div>
  </div></div>;
 if(kind==='logo-chip')return <div style={common}>
  <div style={{position:'absolute',top:4,right:4,display:'flex',alignItems:'center',gap:14,background:'#FFFFFF',
   borderRadius:22,padding:'14px 24px',boxShadow:'0 18px 44px #00000059',transform:`translateY(${(1-entry)*-40}px)`}}>
   {s.logo?<Img src={staticFile(s.logo.file)} style={{height:56,maxWidth:230,objectFit:'contain'}}/>:
    <span style={{color:'#0B1226',fontSize:36,letterSpacing:'-.02em'}}>{s.logo?.name||'Product'}</span>}
  </div></div>;
 if(kind==='progress')return <div style={common}>
  <div style={{position:'absolute',left:'6%',right:'6%',bottom:'6%',height:16,borderRadius:8,background:'#FFFFFF26'}}>
   <div style={{height:'100%',width:`${100*p}%`,borderRadius:8,background:`linear-gradient(90deg,${accent},#38BDF8)`}}/></div></div>;
 if(kind==='callout')return <div style={common}>
  <svg width="100%" height="100%" style={{position:'absolute',inset:0}}>
   <path d="M12% 82% C 30% 60%, 42% 52%, 58% 40%" fill="none" stroke={accent} strokeWidth={7}
    strokeLinecap="round" pathLength={1} strokeDasharray={1} strokeDashoffset={1-clamp(p*1.6)}/>
   <circle cx="58%" cy="40%" r={13} fill={accent}/></svg></div>;
 if(kind==='operator-pill')return <div style={{...common,display:'flex',gap:16,justifyContent:'center',
  position:'absolute',left:0,right:0,bottom:'5%'}}>
  {['type:','owner:','after:'].map((t,i)=><div key={t} style={{fontFamily:'monospace',fontSize:32,color:accent,
   border:`2px solid ${accent}88`,borderRadius:999,padding:'10px 26px',background:'#0B1226CC',
   transform:`translateY(${(1-spring({frame:Math.max(0,f-i*7),fps}))*46}px)`,opacity:clamp((f-i*7)/8)}}>{t}</div>)}</div>;
 if(kind==='timeline')return <div style={common}>
  <div style={{position:'absolute',left:'8%',top:'10%',bottom:'10%',width:4,background:'#FFFFFF26',borderRadius:2}}/>
  <div style={{position:'absolute',left:'8%',top:'10%',width:4,height:`${80*p}%`,background:accent,borderRadius:2}}/>
  {[0,1,2].map(i=><div key={i} style={{position:'absolute',left:'calc(8% - 11px)',top:`${14+i*32}%`,width:26,height:26,
   borderRadius:'50%',background:p>i/3?accent:'#FFFFFF',border:`3px solid ${accent}`}}/>)}</div>;
 if(kind==='end-card')return <div style={{...glass(accent),transform:`scale(${.94+.06*entry})`}}>
  <div style={{position:'absolute',left:'18%',right:'18%',bottom:'9%',height:64,borderRadius:32,
   background:`linear-gradient(90deg,${accent},#38BDF8)`,display:'grid',placeItems:'center',
   color:'#0B1226',fontSize:32,letterSpacing:2}}>TRY IT NOW</div></div>;
 return <div style={glass(accent)}/>;
}

function Beat({s,index}:{s:Scene;index:number}){
 const f=useCurrentFrame(),global=s.from+f;
 const shot=s.screen;
 const accent=accentOf(s,index);
 const w=tall?866:shot?672:1650,h=tall?(shot?435:1050):630;
 const x=tall?79:shot?1130:135,y=tall?(shot?777:196):142;
 let active=0;
 s.words.forEach((a,i)=>{if(global>=a.at)active=i;});
 const count=tall?3:5,start=Math.floor(active/count)*count;
 const phrase=s.words.slice(start,start+count);
 const len=phrase.map(a=>a.text).join(' ').length;
 const zoom=.965+.055*spring({frame:f,fps,config:{stiffness:90,damping:16}});
 const len2=s.end-s.from;
 const layout=index%4;
 const shotBox:React.CSSProperties=tall
  ?(layout===1?{top:190,left:56,width:968,height:640}
    :layout===3?{top:230,left:110,width:860,height:560}
    :{top:200,left:64,width:952,height:600})
  :(layout===1?{top:150,left:760,width:1060,height:640}
    :layout===2?{top:140,left:120,width:1680,height:620}
    :layout===3?{top:170,left:150,width:980,height:600}
    :{top:150,left:92,width:1080,height:640});
 return <AbsoluteFill>
  <Background s={s} index={index}/>
  <div style={{position:'absolute',top:tall?115:55,left:tall?85:123,color:'#C7CDF2',letterSpacing:5,fontSize:24,zIndex:5}}>
   <span style={{color:accent}}>{String(index+1).padStart(2,'0')}</span>　/　{shot?'SOURCE   '+shot.host:'ILLUSTRATION'}
  </div>
  {s.logo&&s.component!=='logo-chip'&&<div style={{position:'absolute',top:tall?100:44,right:tall?70:110,zIndex:5,
   background:'#FFFFFF',borderRadius:18,padding:'10px 18px',boxShadow:'0 14px 36px #00000055'}}>
   <Img src={staticFile(s.logo.file)} style={{height:44,maxWidth:190,objectFit:'contain',display:'block'}}/></div>}
  {shot&&<div style={{position:'absolute',...shotBox,
   background:'#0F172A',border:`2px solid ${accent}77`,borderRadius:26,overflow:'hidden',zIndex:2,
   boxShadow:'0 34px 80px #00000073',transform:`scale(${zoom}) translateX(${Math.sin(f/38)*6}px) rotate(${layout===3?-1.2:0}deg)`}}>
   <div style={{height:44,background:'#0F172ACC',display:'flex',alignItems:'center',gap:9,padding:'0 18px'}}>
    {['#FB7185','#FBBF24','#34D399'].map(c=><div key={c} style={{width:13,height:13,borderRadius:'50%',background:c}}/>)}
    <div style={{marginLeft:12,flex:1,height:26,borderRadius:13,background:'#FFFFFF14',color:'#CBD5FF',
     fontSize:18,display:'flex',alignItems:'center',padding:'0 16px'}}>{shot.host}</div>
   </div>
   <Img src={staticFile(shot.file)} style={{width:'100%',height:'calc(100% - 44px)',objectFit:'contain',
    transform:`scale(${1.04+0.05*clamp(f/len2)}) translate(${Math.sin(f/44)*8}px,${Math.cos(f/52)*5}px)`}}/>
  </div>}
  <div style={{position:'absolute',top:y,left:x,width:w,height:h,zIndex:3}}>
   <ComponentFrame s={s} index={index}/>
   {s.layers.map((l,i)=><Graphic key={i} l={l} index={i} s={s} w={w} h={h}/>)}
  </div>
  <div style={{position:'absolute',top:tall?1390:894,left:tall?64:100,width:tall?900:1720,zIndex:6,
   transform:'translateY(-50%)',textAlign:'center',letterSpacing:'-.035em',lineHeight:1.22,
   fontSize:Math.min(tall?88:85,(tall?2350:2950)/len),overflowWrap:'anywhere',
   background:'#0B1226D9',borderRadius:36,padding:'22px 34px',boxShadow:'0 18px 44px #00000066',border:'1px solid #FFFFFF2A'}}>
   {phrase.map((word,i)=><React.Fragment key={i}>
    <span style={{color:i+start===active?accent:'#FFFFFF'}}>{word.text}</span>{' '}</React.Fragment>)}
  </div>
  <Audio src={staticFile(index%3===0?'audio/whoosh_soft.wav':'audio/data_tick.wav')} volume={.08}/>
 </AbsoluteFill>;
}

function Master(){
 const f=useCurrentFrame();
 return <AbsoluteFill style={{background:'#0B1226',color:'white',fontFamily:'Display, sans-serif'}}>
  <style>{font}</style>
  {scenes.map((s,i)=><Sequence key={s.from} from={s.from} durationInFrames={s.end-s.from}>
   <Beat s={s} index={i}/></Sequence>)}
  <Audio src={staticFile('audio/speech.wav')}/>
  {(job as {music?:boolean}).music&&
   <Audio loop src={staticFile('audio/modern_cinematic.mp3')} volume={Math.min(.04,(frames-f)*.0016)}/>}
  <div style={{position:'absolute',bottom:tall?320:55,left:'8%',width:'84%',height:5,
   background:'#FFFFFF26',borderRadius:3,zIndex:8}}>
   <div style={{height:5,width:100*(f+1)/frames+'%',background:'#5EEAD4',borderRadius:3}}/>
  </div>
 </AbsoluteFill>;
}
export const RemotionRoot=()=><Composition id={composition} component={Master} fps={fps}
 width={width} height={height} durationInFrames={frames}/>;
