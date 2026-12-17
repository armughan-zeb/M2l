import React from 'react';
import {AbsoluteFill, Audio, Composition, Img, Sequence, staticFile, useCurrentFrame, spring} from 'remotion';
import {Host} from './Host';
import {Panel, Scene} from './Panels';
import job from './job.json';

const {width,height,fps,composition,scenes,envelope,captions,music}=job;
const frames=scenes[scenes.length-1].end;
const portrait=height>width;
const lime='#cbff69';
const mono={fontFamily:'Mono, monospace',letterSpacing:2};
const fonts = `@font-face{font-family:Jakarta;src:url("${staticFile('fonts/PlusJakartaSans-Bold.ttf')}")}
 @font-face{font-family:Mono;src:url("${staticFile('fonts/JetBrainsMono-Bold.ttf')}")}`;

const Beat=({scene,index}:{scene:Scene;index:number})=>{
 const f=useCurrentFrame(), global=scene.from+f;
 const len=scene.end-scene.from;
 const p=f/len;
 const entrance=spring({frame:f,fps,config:{damping:17,stiffness:165}});
 const exit=Math.pow(Math.max(0,(p-.84)/.16),2);
 const solo=!scene.screen && (index===0||index===scenes.length-1||(index%5===0&&index>0));
 const showHost=solo||!portrait;
 const level=(envelope[global]||0)*.7+(envelope[global-1]||0)*.3;
 const scale=portrait?1.02:1.12;
 const stageY=portrait?795:449;
 const heroSize=portrait?880:730;
 const size=solo?heroSize:538;
 const hostX=portrait?540:solo?972:360;
 const hostY=portrait?768:solo?436:501;
 const x=portrait?540:1215;
 const words=scene.words;
 let active=0;
 for(let i=1;i<words.length;i++)if(words[i].at<=global)active=i;
 const pages: {text:string;idx:number}[][]=[[]];
 words.forEach(({text},idx)=>{
   const page=pages[pages.length-1];
   if(page.length&&(page.length>=4||page.map(w=>w.text).join(' ').length+text.length>24))pages.push([]);
   pages[pages.length-1].push({text,idx});
 });
 const group=pages.find(a=>a.some(w=>w.idx===active))||pages[0];
 const widthCap=portrait?858:1630;
 const chars=group.map(w=>w.text).join(' ').length;
 const fontSize=Math.floor(Math.min(portrait?88:82,widthCap/(Math.max(...group.map(w=>w.text.length),portrait?12:chars)*.63)));
 const pop=spring({frame:Math.max(0,global-words[group[0].idx].at),fps,config:{damping:17}});
 const cue=index===0?'reveal_chime':index%3?'data_tick':'whoosh_soft';
 return <AbsoluteFill>
   <div style={{position:'absolute',top:stageY,left:solo?width/2:x}}>
     {[0,1,2].map(i=><div key={i} style={{position:'absolute',width:590+165*i,height:590+165*i,borderRadius:'50%',
      border:'2px solid #acb7ff32',transform:`translate(-50%,-50%) rotate(${global*.24+i*70}deg)`}}>
      <div style={{position:'absolute',left:'50%',top:-8,borderRadius:22,width:i===1?36:16,height:16,background:i===1?lime:'#927dff'}}/>
     </div>)}
   </div>
   {showHost&&<div style={{position:'absolute',left:hostX-size/2,top:hostY-size/2,width:size,height:size,
     transform:`translateY(${(1-entrance)*65-exit*28}px) scale(${.9+.1*entrance+.035*p})`}}>
     <Host frame={global} level={level} point={!solo||index===scenes.length-1}/>
   </div>}
   {!solo&&<div style={{position:'absolute',left:x-450,top:stageY-290,transformOrigin:'center',
     transform:`perspective(1550px) translateY(${(1-entrance)*76-exit*30}px) rotateX(${(1-entrance)*7}deg) rotateY(${scene.screen?0:(index%2?1:-1)*(2+5*(1-entrance)-3*p)}deg) scale(${scale*(.93+.07*entrance+.025*p)})`}}>
     <Panel scene={scene} progress={p} frame={global}/>
   </div>}
   {captions&&<div style={{position:'absolute',width:widthCap,left:(width-widthCap)/2,top:portrait?1360:871,
     transform:`translateY(calc(-50% + ${(1-pop)*18}px))`,textAlign:'center',fontSize,lineHeight:1.32,letterSpacing:'-.045em',
     textShadow:'0 4px 15px #04051366'}}>
     {group.map(({idx,text})=><React.Fragment key={idx}><span style={{color:active===idx?lime:'white'}}>{text}</span>{' '}</React.Fragment>)}
   </div>}
   <Audio src={staticFile(`audio/${cue}.wav`)} volume={.08}/>
 </AbsoluteFill>;
};

const Master=()=>{
 const frame=useCurrentFrame();
 return <AbsoluteFill style={{background:'#0c0d21',color:'white',fontFamily:'Jakarta, sans-serif',overflow:'hidden'}}>
   <style>{fonts}</style>
   <AbsoluteFill style={{background:`radial-gradient(ellipse at ${42+16*Math.sin(frame/95)}% 32%, #433593, transparent 58%),radial-gradient(ellipse at 100% 90%,#122e49,transparent 56%)`}}/>
   <AbsoluteFill style={{backgroundImage:'radial-gradient(#b4bfff35 1.5px, transparent 1.8px)',backgroundSize:'40px 40px',opacity:.66,backgroundPosition:`${frame*.13}px 0`}}/>
   <div style={{position:'absolute',left:72,top:portrait?141:57,display:'flex',alignItems:'center',gap:17,...mono,fontSize:23}}>
     <Img src={staticFile('brand/vidnets-logo.png')} style={{height:58,width:205,objectFit:'contain'}}/>
   </div>
   <div style={{position:'absolute',right:portrait?105:83,top:portrait?151:69,display:'flex',gap:8,alignItems:'center',...mono,fontSize:23}}>
     <div style={{height:13,width:13,borderRadius:9,background:lime,marginRight:8}}/>{String(Math.floor(frame/fps/60)).padStart(2,'0')}:{String(Math.floor(frame/fps)%60).padStart(2,'0')}
   </div>
   <Audio src={staticFile('audio/speech.wav')}/>
   {music&&<Audio loop src={staticFile('audio/modern_cinematic.mp3')} volume={Math.min(.046,Math.max(0,frames-frame)*.002)}/>}
   {scenes.map((scene,index)=><Sequence key={scene.from} from={scene.from} durationInFrames={scene.end-scene.from}>
     <Beat scene={scene} index={index}/>
   </Sequence>)}
   <div style={{position:'absolute',height:6,background:'#ffffff26',left:'10%',width:'80%',bottom:portrait?270:66,borderRadius:6}}>
     <div style={{background:lime,height:'100%',width:`${100*(frame+1)/frames}%`,borderRadius:6}}/>
   </div>
 </AbsoluteFill>;
};
export const RemotionRoot=()=><Composition id={composition} component={Master} fps={fps} width={width} height={height} durationInFrames={frames}/>;
