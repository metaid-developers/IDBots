import { type Frame, type Ink, sequence } from './ink';
import { arm, metabot } from './metabot';
import { cloud, plant, signal, skyline } from './horizon';

const wood = '#411f30';
const gilt = '#f6af56';

function bookcase(p: Ink, x: number, w: number, seed: number) {
  const r=sequence(seed);
  p.rect(x,0,w,151,wood);
  for(let y=1;y<144;y+=32) {
    for(let i=x+4;i<x+w-6;) {
      const height=13+r(14);
      const width=4+r(4);
      p.rect(i,y+28-height,width,height,['#794060','#8f3944','#315563','#b45246','#9e6260','#ca753b'][r(6)]);
      p.rect(i+1,y+28-height,1,height,'#ffeaa550');
      p.rect(i+1,y+31-height,width-2,1,gilt);
      p.rect(i+1,y+24,width-2,1,'#f7cd79');
      i+=width+1;
    }
    p.rect(x,y+28,w,4,'#74383b');
    p.rect(x,y+28,w,1,'#d67e46');
  }
  for(const u of [x,x+w-4]) {
    p.rect(u,0,4,147,'#673338');
    p.rect(u+1,0,1,146,'#cc7548');
  }
}

function folio(p: Ink, x: number, y: number, w: number, color: string) {
  p.rect(x,y,w,10,wood);
  p.rect(x,y+1,w,7,color);
  p.rect(x+5,y+2,w-6,5,'#ffc98a');
  p.rect(x+6,y+3,w-8,1,'#d9956d');
  p.rect(x+1,y,w-1,1,'#ffca78');
}

export function background(p: Ink) {
  p.gradient(0,0,360,208,'#211830','#864949','#5b2c36');
  p.gradient(76,0,207,132,'#6b388b','#ef756e','#ffd166','#ffdb9f');
  p.oval(213,60,37,37,'#ffe7a5');
  cloud(p,121,57,.8,'#ffdb8b','#ffb068');
  cloud(p,261,69,.81,'#ffde9c','#ffbf6d');
  skyline(p,67,113,31,['#aa5570','#e5895c','#fca066','#fbea99']);
  p.rect(72,113,213,14,wood);
  p.oval(181,109,99,106,wood,12);
  p.oval(181,109,92,99,gilt,2);
  for (const x of [97,126,180,234,262]) {
    p.rect(x,0,5,116,wood);
    p.rect(x+4,0,1,116,gilt);
  }
  p.rect(82,71,202,3,'#934630');
  for(const flip of [false,true]) p.local(flip?360:0,0,()=>{
    p.shape(wood,76,0,180,0,140,10,114,30,92,65,83,96,75,96);
    p.path('#d4783f',2,89,58,115,21,142,4);
    p.path('#672739',12,79,-6,88,17,107,47,93,75,107,134);
    p.path('#b44237',5,77,-6,86,17,105,47,91,75,105,134);
    p.rect(81,68,20,4,gilt);
  });
  bookcase(p,0,81,356);
  bookcase(p,281,79,2902);
  p.glow(209,75,86,'#ffe28696');
  for (const x of [63,269]) {
    p.rect(x,0,2,37,wood);
    p.oval(x,37,5,6,gilt,2);
    p.shape(wood,x-10,42,x+11,42,x+8,65,x-7,65);
    p.rect(x-6,44,13,18,'#ffdc80');
    p.rect(x-3,46,6,14,'#fff8c6');
    p.rect(x-12,41,25,3,'#c27138');
    p.glow(x,54,31,'#ffb4417a');
  }
  p.gradient(0,141,360,67,'#a5573b','#c06b41','#673343');
  for(let i=0;i<32;i++) {
    const r=sequence(i*47);
    p.rect(r(320),143+r(49),12+r(46),1,'#ffca843e');
  }
  p.rect(0,189,360,3,'#edaa55');
  p.rect(0,192,360,5,wood);
  p.rect(0,197,360,1,'#cf7d3c');
  for (let i=0;i<6;i++) folio(p,285+i%3*3,167-i*10,56-i*2,i%2?'#704573':'#118281');
  plant(p,305,117);
  folio(p,9,172,66,'#9e2d35');
  folio(p,6,162,62,'#387577');
  folio(p,16,152,55,'#c4523f');
  p.oval(45,147,13,6,'#42182e');
  p.rect(36,135,18,12,'#21253c');
  p.rect(38,133,14,4,gilt);
  p.rect(39,136,2,7,'#ae8c91');
  p.path('#efb95d',2,46,135,51,112,65,92);
  p.shape('#fee2a1',50,123,52,104,72,86,65,105);
  p.line(54,112,70,90,'#9d424b');
  p.glow(164,148,71,'#ffb24245');
}

function openBook(p: Ink,t: number) {
  p.oval(172,179,92,8,'#5b1d3566');
  for(const flip of [false,true]) p.local(175,170,()=>{
    p.shape(wood,-85,10,-64,-31,0,-26,0,15);
    p.shape('#df924d',-80,8,-62,-29,0,-25,0,13);
    p.shape('#ffe0a0',-78,6,-65,-32,-12,-31,0,-25,0,10,-10,5);
    p.shape('#fff1ba',-74,0,-65,-31,-11,-30,0,-24,-6,-1);
    p.line(-73,3,-14,2,'#ce813e');
    for(let i=0;i<6;i++) p.rect(-62-i,-26+i*4,42+(i%3)*4,1,'#ac805b');
    p.line(-4,-26,-4,6,'#eabe7f',3);
  },1,flip);
  p.rect(190,163,6,20,'#c63943');
  // A lifted corner responds to the reader's hand.
  const lift = Math.max(0,Math.sin(t*1.4)) * 11;
  p.shape('#ddac66',231,171,248,153,251,173);
  p.shape('#fff5bb',227,171,247,153,247-lift,169-lift);
}

export function foreground(p: Ink, f: Frame) {
  const t=f.time;
  metabot(p,f,144,109,{farHand:[183,143]});
  openBook(p,t);
  const tx = f.busy ? 157+7*Math.sin(t*2.2) : 157;
  const ty = 147+3*Math.cos(t*3);
  arm(p,[127,122],[tx,ty]);
  p.line(tx-6,ty-20,tx+6,ty+10,'#49243d',4);
  p.line(tx-7,ty-20,tx+6,ty+10,'#fac254');
  p.dot(tx+5,ty+9,'#49323c',2);
  const r=sequence(772);
  for(let i=0;i<22;i++) {
    const dx=60+r(239);
    const dy=(r(140)+t*5)%140;
    p.dot(dx+Math.sin(t+dy)*3,dy,'#ffed9dbe',i%4?1:2);
  }
  signal(p,112,62,f);
}
