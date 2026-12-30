import { type Frame, type Ink, sequence } from './ink';
import { arm, metabot } from './metabot';
import { signal } from './horizon';

const navy = '#0a243b';
const ice = '#a3ffef';
const amber = '#ffae63';
const samples = [23,38,16,29,42,25,39,49,33,24,36];

// Fixed illustrative readings. The moving probe and the robot's stylus share
// a position, not a percentage or a live reading from the user's spreadsheet.
export function background(p: Ink) {
  p.gradient(0,0,360,208,'#8fe6d4','#1698ac','#0c517c','#101830');
  const r = sequence(221);
  for (let i=0;i<18;i++) {
    const x=r(420);
    p.shape('#cefff414',x,0,x+4+r(41),0,x-84,132,x-109,132);
  }
  for(let i=0;i<100;i++) p.rect(r(360),r(14),r(30),1,'#e6fff855');
  for(let i=0;i<128;i++) p.dot(r(360),r(136),'#c8fff797',i%7 ? 1:2);
  for(let i=0;i<28;i++) {
    const x=r(360);
    const y=103+r(32);
    p.shape('#09446a',x-28,150,x,y,x+15,y+9,x+25,150);
  }
  for (const flip of [false,true]) p.local(flip?360:0,0,()=>{
    for(let i=0;i<11;i++) {
      const x=16+r(31), y=148-r(57);
      p.path(i%2 ? '#073457' : '#1c6682',4,x,145,x-4,y+16,x+5,y+8,x,y);
    }
    p.shape(navy,0,0,63,0,26,30,15,54,15,150,0,150);
    p.path('#426a89',4,47,0,20,23,9,48,9,150);
    p.path(ice,2,33,18,20,34,18,43);
    p.rect(0,69,22,56,navy);
    for (let y=75;y<116;y+=7) p.rect(2,y,13,3,y%2 ? '#37556d' : '#68d5ce');
  },1,flip);
  p.rect(0,0,360,6,navy);
  p.rect(140,5,80,2,ice);
  p.rect(0,139,360,69,navy);
  p.gradient(0,145,360,39,'#29627b','#458a98','#17364f');
  for(let i=0;i<11;i++) p.line(i*36,145,i*40-20,184,'#9ff8fc33');
  p.rect(0,183,360,2,'#81e4ec');
  p.rect(0,187,360,2,'#497483');
  for(let x=28;x<340;x+=80) {
    p.rect(x,193,65,11,'#071e37');
    for(let j=0;j<9;j++) p.rect(x+4+6*j,196,3,4,j<2?amber:'#1e586f');
  }
  p.rect(152,62,151,99,navy);
  p.rect(155,64,145,94,'#5ca1b2');
  p.rect(157,66,141,90,'#072841');
  for(let i=0;i<8;i++) p.rect(164,80+i*9,127,1,'#214659');
  for(let i=0;i<11;i++) p.rect(169+i*11,81,1,60,'#214659');
  p.rect(165,72,32,3,ice);
  p.rect(201,72,8,3,'#279390');
  for(let i=0;i<3;i++) p.dot(276+i*6,71,i===2?amber:'#457b87',3);
  for (const [i,h] of samples.entries()) {
    const x=166+i*11;
    p.rect(x,139-h,7,h,i%3 ? '#2fb5a6' : '#ff8863');
    p.rect(x,139-h,7,2,'#ffecac');
    p.rect(x,144,5,2,'#77cbd7');
  }
  p.path('#fff09c',1,165,111,189,104,215,118,246,87,267,104,288,93);
  p.shape(navy,150,160,306,160,317,178,137,178);
  for(let i=0;i<13;i++) for(let j=0;j<3;j++) p.rect(155+i*11-j*2,163+j*4,8,2,j===2&&i<3?ice:'#42869c');
  p.oval(81,162,53,9,'#0b334d88');
}

function ocean(p: Ink,t: number) {
  p.local(164+22*Math.sin(t*.24),35+4*Math.sin(t*.81),()=>{
    const tail=5*Math.sin(t*1.6);
    p.shape('#19678a',-63,-2,-44,-10,-9,-11,4,-17,6,-9,49,0,64,tail,72,6+tail,43,6,5,12,-35,12,-57,8);
    p.shape('#19678a',62,tail+4,77,-8+tail,91,-9+tail,81,tail+1,72,tail+3,91,tail+9,78,tail+12);
    p.shape('#6ac3c8',-60,3,-34,8,3,9,-18,14,-42,12,-55,8);
    p.shape('#0f4c75',-15,4,1,5,16,18,-2,14);
    p.path('#8cddd7',1,-57,-4,-43,-9,-12,-10);
    p.dot(-41,1,ice,2);
  });
  for(let i=0;i<12;i++) {
    const x=28+(i*29+t*7)%302, y=53+8*Math.sin(i*1.3+t);
    p.oval(x,y,3.7,1.5,'#115678');
    p.shape('#115678',x-2,y,x-7,y-2,x-7,y+2);
    p.dot(x+1,y-1,ice);
  }
  for(let i=0;i<13;i++) {
    const x=35+(i%3)*7+(i%2)*276+3*Math.sin(t+i);
    p.oval(x,130-(i*47+13*t)%104,2,2,'#aafbf3a0',1);
  }
}

export function foreground(p: Ink,f: Frame) {
  const t=f.time;
  ocean(p,t);
  const u=f.busy ? (1-Math.cos(t*1.45))*.5 : .4;
  const column=Math.round(u*10);
  const px=169+column*11;
  p.rect(px-5,81,11,59,'#f8fff634');
  p.glow(px,139-samples[column],11,'#fff1a86a');
  p.oval(px,139-samples[column],3,3,'#ffecac');
  p.line(px,82,px,138,ice);
  metabot(p,f,95,119,{farHand:[134,129]});
  p.shape(navy,58,144,133,144,143,175,46,175);
  p.shape('#21586d',61,147,130,147,138,171,51,171);
  for(let i=0;i<11;i++) p.rect(64+i*6,153,4,12,i===column?amber:'#75d3d1');
  const x=65+60*u;
  arm(p,[78,132],[x+5,145]);
  p.line(x+11,133,x,158,navy,4);
  p.line(x+11,133,x,158,ice,2);
  p.spark(x,158,'#fff8bc',2);
  signal(p,62,70,f);
}
