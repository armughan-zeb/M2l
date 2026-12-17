import React from 'react';

// An articulated studio mascot. All joint transforms use the same 600-unit stage.
export const Host = ({frame, level, point}: {frame:number; level:number; point:boolean}) => {
  const t = frame / 30;
  const nod = 5 * Math.sin(t * 3.4) + 3 * level;
  const blink = Math.min(1, .12 + Math.abs((frame + 29) % 104 - 52) / 2.6);
  const glance = (point ? 11 : -3) + 4 * Math.sin(t * 2.7);
  const wave = 12 * Math.sin(t * 6.4);
  const lift = 12 * Math.sin(t * 2.4);
  return <svg viewBox="0 0 600 600" width="100%" height="100%" fill="none">
    <defs>
      <linearGradient id="shell" x1="0" y1="0" x2=".67" y2="1">
        <stop stopColor="#fff"/><stop offset=".45" stopColor="#edf6ff"/><stop offset=".82" stopColor="#a9b5ed"/><stop offset="1" stopColor="#5b63b2"/>
      </linearGradient>
      <linearGradient id="glass" x1=".12" x2=".86" y1="0" y2="1">
        <stop stopColor="#323960"/><stop offset=".38" stopColor="#171933"/><stop offset="1" stopColor="#080c21"/>
      </linearGradient>
      <linearGradient id="trim" x1=".1" x2=".9" y1=".1" y2=".9">
        <stop stopColor="#bcadff"/><stop offset=".46" stopColor="#7354ff"/><stop offset="1" stopColor="#3923b9"/>
      </linearGradient>
      <radialGradient id="led" cx=".3" cy=".2" r=".85"><stop stopColor="#fff"/><stop offset=".34" stopColor="#ecff94"/><stop offset="1" stopColor="#abf31f"/></radialGradient>
    </defs>
    <ellipse cx="288" cy="562" rx={117+lift} ry="16" fill="#020228" opacity=".34"/>
    <g transform={`translate(0 ${lift})`}>
      <path d="M180 430 Q83 467 78 365 M399 429 Q484 470 514 359" stroke="#373469" strokeWidth="41" strokeLinecap="round"/>
      <rect x="239" y="325" width="96" height="87" rx="40" fill="#32365c"/>
      <path d="M164 409 C179 352 390 339 412 408 Q425 472 374 520 Q289 567 202 516 Q157 475 164 409Z" fill="url(#shell)" stroke="#e2e3ff" strokeWidth="3"/>
      <path d="M201 377 Q295 404 375 374" stroke="#6763ac" strokeWidth="12"/>
      <rect x="234" y="407" width="107" height="78" rx="30" fill="#666aa8"/>
      <rect x="234" y="411" width="107" height="68" rx="30" fill="url(#glass)"/>
      <path d="M264 430 L287 463 L311 430" stroke="#c8fc59" strokeWidth="12" strokeLinecap="round" strokeLinejoin="round"/>
      <g transform={`translate(0 ${nod}) rotate(${Math.sin(t*2)*3+(point?4:-3)} 288 212)`}>
        <path d="M289 101 L316 44" stroke="#c1caf6" strokeWidth="12" strokeLinecap="round"/>
        <circle cx="319" cy="40" r={24+level*5} fill="#bafe47" opacity=".15"/><circle cx="319" cy="40" r="16" fill="url(#led)"/>
        {[77,424].map(x=><g key={x}><rect x={x} y="177" width="77" height="127" rx="36" fill="url(#trim)" stroke="#b2acff" strokeWidth="3"/><path d={`M${x+15} 221 v33`} stroke="#d4cbff" strokeWidth="6" strokeLinecap="round"/></g>)}
        <rect x="103" y="78" width="368" height="285" rx="119" fill="url(#shell)" stroke="#e8f4ff" strokeWidth="4"/>
        <path d="M157 137 Q190 92 274 100" stroke="white" strokeWidth="12" strokeLinecap="round"/>
        <rect x="129" y="128" width="315" height="204" rx="91" fill="#565782"/>
        <rect x="131" y="135" width="311" height="196" rx="89" fill="url(#glass)" stroke="#11152d" strokeWidth="5"/>
        <path d="M155 211 Q165 147 251 150 H342 Q247 159 216 225Z" fill="#ced6ff" opacity=".07"/>
        <g transform={`translate(${glance} 0)`}>
          {[215,358].map(x=><g key={x} transform={`translate(${x} 217) scale(1 ${blink})`}>
            <rect x="-23" y="-37" width="46" height="74" rx="23" fill="#a8ff92" opacity=".12"/>
            <rect x="-17" y="-31" width="34" height="62" rx="17" fill="#ceff71"/>
            <ellipse cx="-5" cy="-15" rx="7" ry="10" fill="white"/>
          </g>)}
          <path d={`M258 267 Q286 ${278-level*8} 315 267 C312 ${284+level*45} 262 ${284+level*45} 258 267`} fill="#e1ff99"/>
          <path d="M179 266 h26 M367 266 h26" stroke="#fc91ac" strokeWidth="8" strokeLinecap="round"/>
        </g>
        <path d="M284 116 h18" stroke="#898fbc" strokeWidth="6" strokeLinecap="round"/>
      </g>
      <g transform={`translate(85 ${360+wave*.6}) rotate(${-16+wave})`}>
        <rect x="-33" y="-24" width="74" height="92" rx="34" fill="url(#trim)"/>
        <path d="M-35 23 Q-48 -20 -40 -43 Q-34 -56 -24 -45 L-18 -27 L-20 -63 Q-9 -82 1 -63 L6 -32 L12 -57 Q27 -65 30 -49 L30 -16 Q49 -34 55 -17 L43 12 Q28 47 -4 42 Q-24 40 -35 23" fill="url(#shell)" stroke="#e3efff" strokeWidth="3"/>
      </g>
      <g transform={`translate(508 ${367+Math.sin(t*4)*8}) rotate(${(point ? 57 : 14)+wave/2})`}>
        <rect x="-37" y="-15" width="74" height="78" rx="31" fill="url(#trim)"/>
        <path d="M-34 16 L-46 -20 Q-50 -37 -31 -30 L-19 -19 L-19 -76 Q-5 -96 7 -76 L9 -35 Q46 -36 45 -8 L39 20 Q10 50 -34 16Z" fill="url(#shell)" stroke="#e3efff" strokeWidth="3"/>
        <path d="M9 -33 v21 M25 -28 v17" stroke="#adb0da" strokeWidth="4" strokeLinecap="round"/>
      </g>
    </g>
  </svg>;
};
