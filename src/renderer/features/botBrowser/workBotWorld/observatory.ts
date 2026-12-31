import { type Frame, type Ink, sequence } from './ink';
import { arm, metabot } from './metabot';
import { planet, signal, stars, twinkle } from './horizon';

export function background(p: Ink) {
  p.gradient(0,0,360,208,'#080f35','#323481','#bd72c2','#f9be7e');
  const r=sequence(122);
  for (let i=0;i<78;i++) {
    const x=r(340);
    const y=101-x*.38+r(30);
    p.glow(x,y,9+r(29),i%2?'#dc75eb15':'#3eabfd23');
  }
  for(let i=0;i<380;i++) {
    const x=r(337);
    p.dot(x,90-x*.38+r(50),'#fbdbff6b');
  }
  stars(p,29,123,170);
  planet(p,261,48,33,['#a9f9ff','#668bff','#c670d3'],-.39);
  p.oval(301,67,7,7,'#fecf98');
  p.oval(298,69,6.5,6.5,'#9064af');
  p.path('#a6efef87',1,64,57,92,38,113,41,131,29,159,38,148,57,115,69,113,41);
  for (const [x,y] of [[64,57],[92,38],[113,41],[131,29],[159,38],[148,57],[115,69]]) {
    p.glow(x,y,5,'#aef2ff8f');
    p.dot(x-1,y-1,'#fbf2c8',2);
  }
  p.shape('#453779',0,121,32,87,64,117,97,101,117,123,165,106,228,125,262,96,283,110,305,101,360,69,360,175,0,175);
  p.shape('#f69cbe',219,133,262,96,275,104,262,100,258,106,253,106);
  p.shape('#282657',0,128,46,116,67,131,126,109,173,134,211,115,243,121,271,108,300,118,336,88,360,103,360,171,0,171);
  p.oval(180,162,172,196,'#111432',14);
  p.oval(180,162,163,186,'#dfa465',2);
  p.oval(180,162,160,183,'#9172bc',2);
  for(const flip of [false,true]) p.local(flip?360:0,0,()=>{
    p.shape('#101333',0,0,81,0,42,41,19,95,8,170,0,170);
    p.path('#654772',3,1,101,14,58,30,28,56,0);
    p.line(25,59,56,11,'#ebac7e',3);
    p.line(16,83,22,68,'#eec055',3);
    p.rect(0,126,63,25,'#2b2048');
    p.rect(0,126,63,2,'#e08c72');
    p.rect(6,133,46,1,'#65538c');
  });
  p.rect(0,148,360,61,'#28244a');
  p.oval(174,181,168,39,'#191c3a');
  p.oval(174,176,160,37,'#89516f',2);
  p.oval(174,176,151,34,'#483364');
  p.oval(174,176,140,31,'#7363a0',1);
  for(let i=0;i<13;i++) {
    const a=i*Math.PI/12;
    p.line(174+133*Math.cos(a),176+29*Math.sin(a),174+144*Math.cos(a),176+33*Math.sin(a),'#d88a6e');
  }
  p.oval(116,183,43,8,'#25173796');
  p.oval(203,174,54,11,'#25173796');
  // Tripod and declination axis.
  for (const [x,y] of [[161,173],[210,162],[241,182]]) {
    p.line(198,116,x,y,'#11182c',8);
    p.line(197,116,x-1,y-1,'#e3a352',4);
    p.line(196,116,x-2,y-1,'#ffe79b');
    p.rect(x-6,y-2,11,5,'#221837');
  }
  p.rect(190,84,17,42,'#16223e');
  p.rect(194,92,9,32,'#ac633e');
  p.oval(198,109,14,14,'#171936');
  p.oval(198,109,11,11,'#e78944');
  p.oval(198,109,7,7,'#fdda7b');
  // A scroll with a small star chart in the foreground.
  p.shape('#bc755c',271,151,339,158,358,188,283,184);
  p.shape('#f9dfac',271,151,337,159,352,185,284,182);
  p.path('#975668',1,288,162,302,171,312,160,322,174,337,172);
  for(const [x,y] of [[288,162],[302,171],[312,160],[322,174],[337,172]]) p.spark(x,y,'#594a7b',2);
  p.line(270,149,285,184,'#623451',6);
  p.line(270,149,285,184,'#f3bc7d',3);
  // Small auxiliary dome.
  p.oval(36,150,26,23,'#121735');
  p.oval(36,150,23,19,'#726990');
  p.oval(28,149,13,17,'#bcb2c2');
  p.rect(33,131,5,21,'#1e2440');
  p.rect(8,149,57,5,'#e7a46d');
  p.rect(12,154,48,22,'#303159');
  for(let x=18;x<50;x+=10) p.rect(x,160,6,9,'#ffb45a');
}

export function foreground(p: Ink, f: Frame) {
  const t=f.time;
  twinkle(p,t,[64,57,113,41,148,57,173,31,95,21,205,21,259,88,313,85]);
  const mt=t%8;
  if(mt<1.8 && f.busy) {
    const x=190-mt*55;
    const y=10+mt*37;
    p.line(x,y,x+17,y-11,'#f7dfff88');
    p.spark(x,y,'#ffffeb',2);
  }
  const active = f.busy;
  const tilt = -.43+(active ? .052*Math.sin(t*1.5) : -.06);
  p.local(196,77,()=>{
    p.ctx.rotate(tilt);
    p.rect(-52,-5,49,12,'#241b37');
    p.rect(-51,-3,23,6,'#9c5360');
    p.rect(-32,-9,61,19,'#151a38');
    p.rect(-31,-7,61,15,'#e69043');
    p.rect(-30,-6,59,5,'#ffda76');
    p.rect(-28,-5,60,2,'#fff3b0');
    p.rect(9,-14,57,29,'#1a1835');
    p.rect(11,-12,53,25,'#ca6d39');
    p.rect(12,-9,51,17,'#fdb949');
    p.rect(13,-9,51,5,'#ffe798');
    p.rect(13,-8,48,2,'#fffbdb');
    for (const x of [15,49,57]) p.rect(x,-13,4,28,'#502e45');
    p.rect(60,-15,9,31,'#131c37');
    p.oval(68,0,5,14,'#568ec3');
    p.oval(69,-2,3,11,'#86f8fb');
    p.glow(69,0,24,'#6fffff5b');
    p.rect(-56,-7,7,16,'#1f2135');
    p.rect(-55,-6,4,14,'#d58c4b');
    p.oval(-4,10,8,8,'#332541');
    p.oval(-4,10,5,5,'#ffcd64');
  });
  const x=active?121:109;
  metabot(p,f,x,122,{feet:true,farHand:[158,105]});
  arm(p,[x-18,135],[x+20,144]);
  p.line(x+13,144,x+40,133,'#442c4a',9);
  p.line(x+13,142,x+40,131,'#ffce7c',5);
  signal(p,78,79,f);
}
