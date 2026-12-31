import { type Frame, type Ink, sequence } from './ink';
import { arm, metabot } from './metabot';
import { cloud, signal } from './horizon';

const dark = '#301e31';
const brass = '#db8d47';
const wax = '#c42e38';
const paper = '#ffedbd';

function drawers(p: Ink,x: number) {
  p.rect(x,0,64,141,dark);
  const r=sequence(x+7);
  for (let j=0;j<6;j++) for(let i=0;i<2;i++) {
    const a=x+4+i*29,b=6+j*22;
    p.rect(a,b,26,20,r(3)?'#81413e':'#ab533e');
    p.rect(a,b,26,1,brass);
    p.rect(a+5,b+5,16,6,dark);
    p.rect(a+6,b+6,14,4,'#f5c375');
    p.rect(a+9,b+14,8,3,dark);
    p.rect(a+9,b+13,8,2,brass);
  }
}

export function background(p: Ink) {
  p.gradient(0,0,360,208,'#491b36','#bd5c49','#52213a');
  p.gradient(66,0,228,125,'#2e628e','#63c6cb','#ffde90');
  for(const [x,y,s] of [[80,82,1.2],[265,61,1.1],[230,103,1.4],[148,106,.9]]) {
    cloud(p,x,y,s,'#fff3d3','#a0dcda');
  }
  p.oval(180,124,116,120,dark,12);
  p.oval(180,124,111,115,brass,2);
  for(const flip of [false,true]) p.local(flip?360:0,0,()=>{
    p.shape(dark,64,0,180,0,142,9,100,35,74,73,62,107);
    p.path(brass,2,72,58,99,24,131,6);
    p.rect(57,15,14,123,dark);
    p.rect(65,18,4,119,brass);
    p.rect(125,21,4,100,'#805149');
    p.rect(125,23,1,97,'#ffcf71');
  },1,flip);
  p.rect(63,112,234,23,dark);
  p.rect(69,113,222,4,brass);
  drawers(p,0);
  drawers(p,296);
  p.gradient(0,136,360,72,'#b06347','#ec9c59','#6f2d3d');
  p.rect(0,178,360,5,dark);
  p.rect(0,179,360,1,brass);
  for(let x=0;x<360;x+=32) {
    p.rect(x,184,30,24,'#8f3842');
    p.rect(x+2,185,2,23,'#bf6145');
    p.rect(x,195,30,4,'#f6884b');
  }
  for (const x of [40,302]) {
    p.rect(x-12,0,25,149,dark);
    p.gradient(x-9,0,19,146,'#315168','#43888c','#475165');
    p.rect(x-6,0,3,146,'#97efeb');
    for(let y=14;y<147;y+=43) {
      p.rect(x-14,y,29,8,dark);
      p.rect(x-13,y,27,6,brass);
      p.rect(x-11,y+1,20,2,paper);
    }
  }
  p.oval(223,162,53,9,dark);
  p.rect(170,144,106,18,dark);
  p.rect(173,146,100,12,'#794137');
  p.rect(181,151,84,3,brass);
  p.oval(223,144,53,10,'#ffbe62');
  p.oval(223,143,48,8,'#52293b');
  p.oval(223,143,37,6,'#ffd76d');
  for(let j=0;j<3;j++) {
    p.rect(12+j*4,159-j*8,52,12,dark);
    p.rect(14+j*4,160-j*8,48,8,j===1?'#8bdcd6':paper);
    p.rect(33+j*4,160-j*8,5,9,wax);
  }
  for(let j=0;j<4;j++) p.oval(317,167-4*j,15,5,j%2?brass:dark);
  p.rect(312,132,11,21,wax);
  p.oval(317,132,9,8,'#932841');
  p.path('#ff9c4f',2,313,127,311,131,312,133);
  p.oval(110,153,41,7,'#69344070');
}

// A single sealed letter on the sender's side. No receiving actor, delivery
// status, addressee, message text or fabricated acknowledgement.
export function foreground(p: Ink,f: Frame) {
  const t=f.time;
  p.local(181+25*Math.sin(t*.51),34+4*Math.cos(t*.88),()=>{
    p.oval(0,0,33,10,'#b4553e');
    p.oval(0,-2,33,9,paper);
    p.shape(wax,-28,1,-40,7,-38,0,-41,-8,-30,-5);
    p.oval(0,0,33,3,'#ff8653');
    p.rect(-9,11,19,5,'#78505b');
    p.rect(-4,11,8,2,'#ffe688');
    p.line(-9,7,-6,12,dark);
    p.line(9,7,6,12,dark);
  });
  const a=f.busy?Math.sin(t*2.3):0;
  const y=96+4*a;
  p.glow(225,y,55,'#ffe68d91');
  p.shape('#fff2955b',194,y,252,y,246,142,201,142);
  p.local(223,y,()=>{
    p.rect(-39,-25,79,51,dark);
    p.rect(-36,-22,73,45,paper);
    p.shape('#f2bb77',-36,-21,0,8,36,-21);
    p.path('#d8814d',2,-36,21,0,-4,36,21);
    p.path('#a34b37',2,-36,-21,0,7,36,-21);
    p.shape('#fff8d9',-34,-22,0,4,34,-22);
    p.oval(0,4,8,8,'#862639');
    p.oval(0,3,7,7,wax);
    p.path('#ffb875',2,-4,4,0,-1,4,3);
  });
  if(f.busy) {
    const x=223+31*Math.sin(t*1.55);
    p.line(x,y-22,x,y+21,'#fff9b898');
    p.spark(x,y-22,'#fffddd');
  }
  metabot(p,f,116,115,{farHand:[161+3*a,112+a*4]});
  arm(p,[99,128],[132,148]);
  p.line(131,148,163,139,dark,8);
  p.line(131,146,163,137,'#66fada',4);
  signal(p,81,64,f);
}
