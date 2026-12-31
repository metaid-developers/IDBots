import { type Ink, type Frame, TAU } from './ink';
import { arm, metabot } from './metabot';
import { plant, signal, skyline, stars } from './horizon';

function speaker(p: Ink,x: number,y: number) {
  p.rect(x-3,y-3,55,95,'#160e24');
  p.rect(x,y,49,89,'#8e4b4b');
  p.rect(x+3,y+2,43,85,'#261a30');
  for (const [v,r] of [[22,14],[61,20]]) {
    p.oval(x+24,y+v,r,r,'#65506b');
    p.oval(x+24,y+v,r-2,r-2,'#120f25');
    p.oval(x+24,y+v,r-5,r-5,'#433049');
    p.oval(x+24,y+v,r-9,r-9,'#190f23');
    p.oval(x+25,y+v-1,3,3,'#dd8250');
  }
}

export function background(p: Ink) {
  p.gradient(0,0,360,208,'#171135','#94344e','#ffa752','#1e172c');
  stars(p,430,59);
  p.oval(119,63,35,35,'#ffdf9b');
  skyline(p,726,112,62,['#532e55','#9a4764','#fa9278','#ffa166']);
  skyline(p,44,130,43,['#1e1c3c','#472855','#d47593','#f7a34d']);
  p.rect(0,0,360,8,'#1e1633');
  p.rect(74,6,212,3,'#ef9a68');
  for (const x of [0,293]) {
    p.rect(x,0,67,144,'#241632');
    for(let y=8;y<110;y+=7) p.rect(x+4,y,58,4,'#503451');
    speaker(p,x+10,48);
  }
  p.rect(176,8,6,100,'#2d1531');
  p.rect(174,45,114,81,'#1a1026');
  p.rect(176,47,110,77,'#715469');
  p.rect(178,49,106,73,'#18162f');
  p.rect(182,54,96,2,'#403358');
  p.rect(182,54,26,2,'#ff8852');
  p.rect(182,82,96,1,'#463351');
  p.rect(182,105,96,1,'#463351');
  p.gradient(0,124,360,84,'#763845','#38223d','#1d1931');
  p.rect(0,173,360,3,'#ec8656');
  p.rect(0,178,360,3,'#1d1028');
  p.rect(63,184,239,19,'#130f22');
  for(let i=0;i<26;i++) {
    p.rect(66+i*9,185,8,15,'#fff1ce');
    if (![2,6].includes(i%7)) p.rect(71+i*9,185,6,8,'#20152b');
  }
  p.rect(74,135,99,35,'#201630');
  for(let i=0;i<7;i++) for(let j=0;j<3;j++) {
    p.rect(80+13*i,139+j*10,10,8,'#be6062');
    p.rect(80+13*i,139+j*10,10,5,i%2===j%2?'#ffa067':'#d680ca');
  }
  plant(p,317,43,.9);
  p.glow(126,98,90,'#ff925036');
}

export function foreground(p: Ink,f: Frame) {
  const t = f.time;
  for(let i=0;i<31;i++) {
    const h = Math.round(9+7*Math.sin(i*.6+t*3)*Math.cos(t*6+i*.7));
    p.rect(184+i*3,69-h*.5,2,h,'#84efd0');
    const v= 11+Math.cos(i*.26+t*4)*4+Math.sin(i+t*6)*4;
    p.rect(184+i*3,104-v,2,v,'#ffa865');
    p.rect(184+i*3,101-v,2,2,'#ff737b');
  }
  const x=124,y=107;
  metabot(p,f,x,y,{farHand:[153,139+2*Math.sin(t*9)]});
  p.local(x,y,()=>{
    p.path('#1e1728',7,-24,-22,-25,-40,-17,-51,5,-56,16,-52,26,-42,26,-26);
    p.path('#e7635c',3,-24,-22,-25,-40,-17,-51,5,-56,16,-52,26,-42,26,-26);
    p.rect(-31,-31,14,21,'#20132c');
    p.rect(-29,-29,10,17,'#d2544d');
    p.rect(-27,-27,4,12,'#ffbe63');
    p.path('#291927',2,-26,-12,-30,4,-36,12,-41,36,-32,48);
  });
  arm(p,[108,120],[111+6*Math.sin(t*3),147+Math.cos(t*9)*2]);
  p.rect(185,132,108,38,'#150e29');
  p.rect(187,134,104,33,'#624361');
  p.oval(231,150,38,16,'#120e25');
  for (let i=1;i<5;i++) p.oval(231,150,16+i*4,6+i*2,'#4c3455',.8);
  p.oval(231,150,12,5,'#ff825b');
  for (let i=0;i<3;i++) p.line(231+13*Math.cos(t*2+i*TAU/3),150+6*Math.sin(t*2+i*TAU/3),
    231+34*Math.cos(t*2+i*TAU/3),150+13*Math.sin(t*2+i*TAU/3),'#f3bece78',2);
  p.oval(277,143,8,5,'#bfa9bc');
  p.path('#e5c8b2',3,277,143,269,155,251,157);
  p.rect(247,155,8,5,'#ff793c');
  p.dot(283,159,'#ffff99',4);
  p.path('#181126',5,74,163,74,94,85,90);
  p.oval(73,164,12,4,'#221730');
  p.oval(84,85,7,11,'#23152e');
  p.rect(80,79,8,11,'#aea1b2');
  for(let i=0;i<4;i++) p.rect(80,81+i*2,8,1,'#533852');
  signal(p,88,55,f);
}
