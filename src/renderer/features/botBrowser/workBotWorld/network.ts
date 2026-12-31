import { type Frame, type Ink, type Point, TAU } from './ink';
import { arm, metabot } from './metabot';
import { signal, skyline, stars, twinkle } from './horizon';

const ink = '#161632';
const gold = '#ffcc75';
const teal = '#74ffdc';
const links: Point[] = [[35,71],[84,32],[156,61],[202,37],[227,91],[175,123],[76,105]];

// A signal seen from a high rooftop. The packets below carry no actual
// addresses and do not indicate approval, signing or payment progress.
function relay(p: Ink, x: number, y: number, size: number) {
  p.local(x,y,()=>{
    p.path(ink,4,-14,98,0,0,14,98);
    for(let i=1;i<7;i++) p.path('#442d58',2,-i*2,14*i,i*2,14*i-9,-i*2,14*i-14);
    p.rect(-4,-8,8,30,ink);
    p.rect(-1,-17,2,24,'#df8aaa');
    p.oval(0,-17,2,2,'#fff2bc');
    p.glow(0,-17,11,'#ff776ca4');
    for (const d of [-1,1]) {
      p.line(0,8,d*13,-2,ink,4);
      p.oval(d*12,0,6,11,'#1c1838',0,-d*.68);
      p.oval(d*15,-3,3.5,11,'#926490',0,-d*.68);
      p.oval(d*15,-3,3.5,11,'#ffc891',1,-d*.68);
      p.line(d*15,-3,d*22,-9,'#fd9d91',2);
    }
  },size);
}

export function background(p: Ink) {
  p.gradient(0,0,360,162,'#111639','#392256','#97416e','#e4797c','#ffbf89');
  stars(p,3127,86,140);
  for(let i=0;i<120;i++) {
    const x=i*3;
    const y=26+16*Math.cos(i*.058)+6*Math.sin(i*.079);
    p.gradient(x,0,3,y+1,'#0aa7af00','#2acbb73a','#57ffd35c');
    p.rect(x,y,3,1,'#a4ffef5b');
  }
  p.glow(291,44,45,'#ffca9a50');
  p.oval(291,44,18,18,'#ffda9a');
  p.oval(284,40,16,16,'#432859');
  skyline(p,21,146,32,['#6e3863','#b64e71','#fea276','#ffd172']);
  skyline(p,16,153,22,['#38274d','#6d4064','#ec706a','#fcaa79']);
  relay(p,16,100,.76);
  relay(p,333,89,1.05);
  relay(p,249,108,.66);
  p.gradient(0,153,360,55,'#44345c','#282749','#151732');
  for(let i=0;i<10;i++) p.line(i*40,153,i*58-84,208,'#6d4368');
  p.rect(0,165,360,1,'#b7627b');
  for(const x of [6,34,193,214,325,349]) p.rect(x,138,4,21,ink);
  p.rect(0,138,360,3,ink);
  p.rect(0,138,360,1,'#ffb17b');
  p.rect(0,146,360,2,ink);
  p.oval(120,181,97,13,ink);
  p.rect(37,159,166,21,ink);
  p.oval(120,174,86,13,'#503455');
  p.oval(120,170,86,13,ink);
  p.oval(120,164,86,13,'#77405e');
  p.oval(120,161,87,14,'#241934');
  p.oval(120,161,79,11,'#f39089',1.5);
  p.oval(120,161,42,6,'#813c64');
  p.oval(120,161,28,4,gold);
  p.oval(120,161,20,3,'#fff7bf');
  for(let i=0;i<6;i++) p.rect(104+i*6,180,3,3,i%2?gold:'#d66c66');
  p.oval(277,183,35,6,ink);
  // Braided cables lead to the hand-operated tuner.
  p.path(ink,5,69,176,48,193,61,200,167,200,199,184);
  p.path('#a76b79',1,69,174,48,191,61,198,167,198,199,182);
}

function mesh(p: Ink,t: number,busy: boolean) {
  const points = links.map(([x,y],i) => [x+3*Math.sin(t+i*2),y+4*Math.cos(t+i)] as const);
  p.shape('#ffce6c27',82,81,162,81,139,162,100,162);
  p.glow(120,97,71,'#ff925768');
  points.forEach(([x,y],i)=>{
    const [a,b]=points[(i+1)%points.length];
    p.line(x,y,a,b,'#e8fffa9b');
    p.line(x,y,120,82,'#ffdc9e');
    if(busy) {
      const u=(t*.32+i*.37)%1;
      p.spark(x+(120-x)*u,y+(82-y)*u,'#fff0a8',2);
      p.dot(a+(x-a)*u,b+(y-b)*u,teal,3);
    }
  });
  for(const [x,y] of points) {
    p.glow(x,y,12,'#79ffeb68');
    p.shape(ink,x,y-8,x+9,y,x,y+8,x-9,y);
    p.shape(teal,x,y-6,x+7,y,x,y+6,x-7,y);
    p.dot(x-1,y-1,'#ffffff',3);
  }
  p.local(120,82+3*Math.sin(t*1.6),()=>{
    p.oval(0,0,30,30,gold,1.5);
    p.oval(0,0,33,33,'#fff9c97d',1);
    for(let i=0;i<3;i++) {
      const a=t*.7+TAU*i/3;
      p.spark(30*Math.cos(a),30*Math.sin(a),'#fff4b8',3);
    }
    for (const y of [9,0,-9]) {
      p.shape(ink,-23,y,0,y-13,23,y,0,y+13);
      p.shape(y===-9 ? '#ffe695' : '#ff9462',-19,y,0,y-10,19,y,0,y+10);
      p.line(-17,y,0,y+8,'#fff5cb',2);
      p.line(0,y+8,16,y,'#f36b53',2);
    }
  });
}

export function foreground(p: Ink,f: Frame) {
  const t=f.time;
  twinkle(p,t,[40,33,212,14,312,67,183,80,344,38]);
  mesh(p,t,f.busy);
  const angle=f.busy ? Math.sin(t*1.69)*1.15 : 0;
  p.local(278,123,()=>{
    metabot(p,f,0,0,{feet:true,farHand:[51,-7+5*Math.sin(t*1.69)]});
  },1,true);
  p.rect(184,154,55,29,ink);
  p.rect(187,157,49,18,'#704863');
  p.rect(187,157,49,2,'#ffbf8c');
  for(let i=0;i<6;i++) p.rect(191+i*7,164,4,5,i<3+angle*2?teal:'#33284a');
  p.oval(211,153,18,7,ink);
  p.oval(211,150,15,6,'#865273');
  p.oval(211,149,13,4,gold);
  const x=211+10*Math.sin(angle),y=149-4*Math.cos(angle);
  p.line(211,149,x,y,ink,3);
  arm(p,[292,138],[253,152]);
  p.path(ink,9,258,154,238,144,x,y);
  p.path('#7b657f',5,258,154,238,144,x,y);
  p.oval(x,y,6,6,ink);
  p.oval(x,y,4,4,teal);
  signal(p,310,74,f);
}
