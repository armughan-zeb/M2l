import React from 'react';
import {Img, staticFile} from 'remotion';

export type Scene = {from:number; end:number; text:string; kind:string;
 words:{text:string;at:number}[];screen?:{file:string;host:string;width:number;height:number}};
const lime='#c5ff62';
const ice='#a1eafa';
const indigo='#8871ff';
const labels:Record<string,string>={edit:'Timeline',sound:'Audio',stack:'Workflow',frame:'Composition',script:'Script',publish:'Export'};
const mono={fontFamily:'Mono, monospace',letterSpacing:'0.06em',fontSize:23};
const block: React.CSSProperties={position:'absolute',background:'#181a32',borderRadius:22,border:'2px solid #ffffff23'};
const art = <svg width="100%" height="100%" viewBox="0 0 600 290" preserveAspectRatio="xMidYMid slice">
  <rect width="600" height="290" fill="#5042c2"/>
  <circle cx="385" cy="135" r="103" fill="#ffc687"/>
  <path d="M0 223L106 91L212 200L302 111L525 290H0Z" fill="#a5a8ff"/>
  <path d="M0 246L148 163L323 290H0Z M155 290L469 136L600 192V290Z" fill="#162855"/>
  <path d="M250 290L524 200L600 231V290" fill="#77e8d2"/>
</svg>;

const Cube = ({progress}:{progress:number})=><div style={{width:150,height:150,position:'relative',transformStyle:'preserve-3d',transform:`rotateX(-24deg) rotateY(${progress*92+26}deg)`}}>
  {['#8970ff','#cac1ff','#5431e5','#5ae2fc','#f2eeff','#432ae5'].map((c,i)=>
    <div key={i} style={{position:'absolute',inset:0,border:'3px solid #ffffff85',borderRadius:14,
      background:`linear-gradient(150deg, ${c}, ${c}cc)`,backfaceVisibility:'hidden',display:'grid',placeItems:'center',
      transform:`${i<4?'rotateY('+i*90+'deg)':'rotateX('+(i===4?90:-90)+'deg)'} translateZ(${75+Math.sin(progress*Math.PI)*16}px)`}}>
      <div style={{width:62,height:62,border:'10px solid #2b235e99',borderRadius:i%2?40:14,transform:'rotate(45deg)'}}/>
    </div>)}
</div>;

export const Panel=({scene,progress,frame}:{scene:Scene;progress:number;frame:number})=>{
 const {kind,screen}=scene;
 const sweep=1-Math.pow(1-progress,3);
 const isSound=kind==='sound';
 const line=scene.words.slice(0,5).map(w=>w.text).join(' ').slice(0,38);
 return <div style={{width:900,height:580,position:'relative',boxSizing:'border-box',background:'linear-gradient(140deg,#383c68,#15172e 65%)',border:'2px solid #adb9ff75',
   boxShadow:'0 30px 70px #03021f88, inset 0 2px #ffffff44', borderRadius:40,padding:30,color:'white'}}>
   <div style={{display:'flex',alignItems:'center',height:40,gap:10,...mono}}>
     {[lime,ice,indigo].map(c=><div key={c} style={{height:14,width:14,borderRadius:20,background:c}}/>)}
     <div style={{marginLeft:18}}>{screen ? screen.host.slice(0,38) : labels[kind]}</div>
     <div style={{marginLeft:'auto',fontSize:19,color:screen?lime:'#c6bee8'}}>{screen?'SOURCE':'ILLUSTRATION'}</div>
   </div>
   {screen ? <div style={{...block,inset:'87px 24px 24px',background:'#0e1022',overflow:'hidden'}}>
      <Img src={staticFile(screen.file)} style={{width:'100%',height:'100%',objectFit:'contain'}}/>
    </div> : <>
    {kind==='edit' && <>
      <div style={{...block,inset:'90px 179px 252px',overflow:'hidden'}}>{art}</div>
      <div style={{...block,inset:'350px 28px 28px',overflow:'hidden',background:'#101127'}}>
        <svg width="100%" height="100%" viewBox="0 0 840 200">
          {Array.from({length:41},(_,i)=><path key={i} d={`M${20*i+15} 12v${i%5?8:17}`} stroke="#959cc5" strokeWidth="2"/>)}
          <g transform={`translate(${155*(1-sweep)} 0)`}>
            {[0,1,2,3].map(i=><g key={i}><rect x={15+i*209} y={44} width={201} height={80} rx="9" fill={[indigo,ice,'#ffac82',indigo][i]}/>
              <path d={`M${40+i*209} 70l24 14-24 14Z`} fill="#131637"/></g>)}
          </g>
          {Array.from({length:127},(_,i)=>{const h=5+Math.abs(Math.sin(i*.22)*Math.cos(i*1.4))*41;
            return <path key={i} d={`M${17+i*6.4} ${161-h/2}v${h}`} stroke={lime} strokeWidth="4" strokeLinecap="round"/>})}
          <path d={`M${progress*720+58} 5v190`} stroke="white" strokeWidth="4"/>
        </svg>
      </div>
    </>}
    {isSound && <div style={{...block,inset:'112px 48px 62px',display:'flex',alignItems:'center',gap:7,justifyContent:'center'}}>
      {Array.from({length:52},(_,i)=><div key={i} style={{width:7,borderRadius:20,background:i/52<progress?lime:indigo,
        height:16+237*Math.abs(Math.cos(i*.72+frame*.1)*Math.sin(i*.12+progress)*Math.sin(i*.5))}}/>)}
      <div style={{...mono,position:'absolute',bottom:28,left:36,color:ice}}>VOICE</div>
    </div>}
    {kind==='script' && <div style={{...block,inset:'106px 66px 58px',padding:48}}>
      <div style={{...mono,color:lime}}>NARRATION</div>
      <div style={{marginTop:28,height:128,fontSize:44,lineHeight:1.24,overflow:'hidden'}}>{line.slice(0,Math.ceil(line.length*sweep))}<span style={{color:lime}}>│</span></div>
      {[88,64,75].map((w,i)=><div key={w} style={{width:w+'%',height:14,borderRadius:8,marginTop:22,background:i===1?'#7663e2':'#3a4164'}}/>)}
    </div>}
    {kind==='frame' && <div style={{...block,inset:'105px 75px 52px',overflow:'hidden'}}>
      <div style={{position:'absolute',inset:0,transform:`scale(${1.1+.13*sweep}) translateX(${-4*progress}%)`}}>{art}</div>
      <div style={{position:'absolute',inset:'10% 19%',border:'3px solid white',boxShadow:'0 0 0 220px #0a0d284f',transform:`translateX(${(1-sweep)*-14}%)`}}>
        {[0,1,2,3].map(i=><div key={i} style={{position:'absolute',width:18,height:18,background:lime,left:i%2?'98%':'-2%',top:i<2?'-3%':'97%'}}/>)}
      </div>
    </div>}
    {(kind==='stack'||kind==='publish')&&<div style={{position:'absolute',inset:'85px 40px 30px',display:'flex',alignItems:'center',justifyContent:'space-around',perspective:850}}>
      <Cube progress={progress}/>
      <div style={{width:390,display:'grid',gap:17}}>
        {(kind==='stack'?['Input','Transform','Output']:['Picture','Sound','Export']).map((label,i)=>
          <div key={label} style={{display:'flex',alignItems:'center',gap:23,fontSize:35,padding:'19px 26px',borderRadius:22,
            transform:`translateX(${Math.max(0,1-sweep*2+i*.32)*62}px)`,
            background:progress*3>=i?lime:'#ffffff14',color:progress*3>=i?'#191735':'#bbbcdb'}}>
            <span style={{...mono}}>0{i+1}</span>{label}
          </div>)}
      </div>
    </div>}
    <svg style={{position:'absolute',left:180+480*sweep,top:330+70*Math.sin(progress*4),filter:'drop-shadow(0 6px 9px #14132c66)'}} width="64" height="80" viewBox="0 0 64 80">
      <path d="M6 4L55 44L33 45L46 69L34 75L21 50L6 66Z" stroke="#151631" strokeLinejoin="round" strokeWidth="4" fill="white"/>
    </svg>
   </>}
 </div>
};
