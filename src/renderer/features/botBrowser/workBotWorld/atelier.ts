import { type Frame, type Ink, sequence } from './ink';
import { arm, metabot } from './metabot';
import { cloud, planet, plant, signal } from './horizon';

function garden(p: Ink, x: number, y: number, seed: number, size: number) {
  const r = sequence(seed);
  p.local(x,y,()=>{
    for(let i=0;i<34;i++) {
      const a = r(78)-39;
      const b = -r(35);
      p.shape('#233553',a-11,0,a-3,b-3,a+6,0);
      p.path('#3d745e',3,a+4,0,a,b,a-4,b-3);
      p.line(a-1,b,a+5,b-7,'#9abb6b',2);
      if (i%3) continue;
      p.oval(a,b-4,4,4,['#ff8779','#ffd788','#fc9ac5'][(i/3)%3]);
      p.line(a-2,b-6,a+2,b-6,'#ffe7b6',2);
      p.dot(a,b-4,'#b55867',2);
    }
  },size);
}

function island(p: Ink,x: number,y: number,s: number) {
  p.local(x,y,()=>{
    p.shape('#89598a',-28,1,26,1,20,10,12,11,5,22,0,15,-8,27,-15,13,-23,11);
    p.shape('#c37d92',-26,1,-6,1,-8,23,-15,12,-23,9);
    p.shape('#f1ac97',-15,5,-6,3,-8,15);
    p.oval(0,0,27,5,'#62698b');
    p.oval(0,-2,24,3,'#ffd8a9');
    p.shape('#fff4cc',-4,-4,-4,-21,0,-32,5,-19,5,-4);
    p.rect(0,-21,4,18,'#df9c9b');
    p.rect(-11,-11,6,9,'#ffe2ab');
    p.rect(-2,-33,2,5,'#fffad7');
    p.line(-10,-17,10,-17,'#8d5f8b',2);
    p.line(-7,-23,7,-23,'#9c6286');
    for (const a of [-21,12,18]) p.oval(a,-5,5,6,'#c4577f');
    p.gradient(11,0,3,36,'#f7fcf1','#d6e9f500');
    p.gradient(15,1,1,27,'#f9f2cc','#f8e7cd00');
  },s);
}

// An original landscape on the easel, never an invented preview of a user file.
function picture(p: Ink) {
  p.gradient(185,45,91,80,'#71478d','#f38591','#ffd993');
  p.oval(223,77,19,19,'#ffe192');
  p.oval(223,77,15,15,'#ffefba');
  p.rect(188,70,25,1,'#ffd490');
  p.rect(193,73,21,1,'#ffc790');
  p.rect(234,62,32,1,'#ffbaa0');
  p.shape('#aa5491',184,90,198,80,211,88,227,90,257,66,276,83,276,108,184,108);
  p.shape('#574782',184,91,206,85,218,94,233,90,253,75,276,87,276,108,184,108);
  p.shape('#29355f',217,100,234,90,258,79,276,95,276,108,184,108,184,92,200,95,207,91);
  p.gradient(184,100,93,25,'#f8a388','#a4629a','#525489');
  const r = sequence(3304);
  for(let i=0;i<30;i++) p.rect(213+r(17),100+r(25),r(14)+2,1,'#ffdda2');
  for(const x of [190,197,244,249,253,262,267,271]) {
    const y = 90 + r(20);
    p.shape('#202445',x-6,125,x,y,x+7,125);
    p.shape('#202445',x-5,y+15,x,y,x+6,y+15);
  }
  p.shape('#242241',184,124,185,106,218,124,244,117,262,113,278,113,278,125);
  for (const [x,y] of [[212,81],[221,76],[231,83]]) p.path('#593963',1,x-3,y,x,y+2,x+3,y-1);
}

export function background(p: Ink) {
  p.gradient(0,0,360,160,'#7164b1','#e287a5','#ffc491','#ffeca8');
  planet(p,144,35,22,['#ffeeb0','#ffd293','#ff96ac'],-.39);
  for (const [x,y,s] of [[71,84,.73],[174,70,.73],[294,54,1.2],[95,108,1.1],[6,84,1.3],[247,97,2]]) {
    cloud(p,x,y,s,'#ffedb6','#ffc199');
  }
  island(p,66,63,.87);
  island(p,318,84,.67);
  for (const [x,y,s] of [[76,120,1.5],[348,135,1.9],[147,144,2],[23,148,1.8],[273,151,1.8]]) {
    cloud(p,x,y,s,'#fff4ca','#ffe0ae');
  }
  p.gradient(0,148,360,60,'#e49462','#ffbf79','#81415d');
  for (let i=0;i<15;i++) p.line(25*i,148,43*i-122,208,'#984564',2);
  for(const y of [156,174,199]) p.rect(0,y,360,2,'#aa5b63');
  const r=sequence(98);
  for(let i=0;i<110;i++) p.rect(r(360),149+r(59),4+r(14),1,i%2 ? '#ffdc8c99' : '#b0554d4f');
  p.rect(0,134,360,6,'#934461');
  p.rect(0,132,360,3,'#ffdf8c');
  for(const x of [14,88,295,336]) p.rect(x,131,5,21,'#88445a');
  // A sunlit roof and climbing garden frame the open terrace.
  p.shape('#522749',0,0,124,0,0,48);
  p.line(2,43,114,0,'#bc644e',5);
  p.line(0,47,117,2,'#ffcd72',2);
  p.rect(16,32,10,134,'#773449');
  p.rect(24,32,3,130,'#db7159');
  p.path('#964051',5,22,74,61,24);
  p.path('#ffcc72',1,24,75,62,26);
  for(let i=0;i<43;i++) {
    const x = i<21 ? r(96) : 298+r(65);
    const y = r(23) - (x<150 ? x*.19 : (360-x)*.26);
    p.oval(x,y,10,7,'#394858');
    p.oval(x+1,y+5,8,4,'#44795c');
    p.oval(x,y+8,4,2,'#a5b760');
    if(i%5 === 0) for(let j=0;j<r(8)+3;j++) {
      p.rect(x+r(5),y+8+j*4,4,5,j>3?'#ffc096':'#ec667c');
    }
  }
  garden(p,12,168,914,.9);
  plant(p,80,172,.85);
  garden(p,329,168,461,.8);
  p.oval(199,176,106,12,'#9e485686');
  p.oval(136,178,34,6,'#773850aa');
  // Three feet and a clamp give the easel a readable silhouette from a distance.
  p.line(233,24,236,161,'#5b2744',9);
  p.line(232,24,235,161,'#cc6b4e',5);
  for(const x of [178,279]) {
    p.line(x,180,230,27,'#582845',10);
    p.line(x-1,180,229,28,'#bb6145',5);
    p.line(x-3,179,227,28,'#ffb775',2);
  }
  p.rect(174,32,112,107,'#642b4c');
  p.rect(176,34,108,100,'#ce6b4c');
  p.rect(178,35,104,99,'#fff5ca');
  picture(p);
  p.rect(169,133,125,7,'#613051');
  p.rect(169,132,125,4,'#ffb05c');
  p.rect(218,29,28,9,'#873d49');
  p.rect(218,29,28,3,'#ffc572');
  p.dot(230,33,'#ffcf86',3);
  p.rect(253,129,20,3,'#675098');
  p.rect(251,129,9,3,'#ffa56a');
  // Jar of brushes, stacked sketchbooks and a lacquer palette.
  for (const [x,y] of [[286,117],[298,113],[313,120]]) {
    p.line(299,153,x,y,'#612a43',3);
    p.line(x,y,x-2,y-7,'#245868',4);
  }
  p.rect(288,143,23,27,'#3d365e');
  p.rect(291,145,17,22,'#47899b');
  p.rect(291,145,5,20,'#a5edca');
  p.rect(287,142,25,4,'#214565');
  for(const [i,c] of ['#e84881','#58419a'].entries()) {
    p.local(202+i*26,179,()=>{
      p.ctx.rotate(i ? .21 : -.36);
      p.rect(-11,-4,23,9,'#653450');
      p.rect(-10,-3,18,7,'#ffedca');
      p.rect(-5,-3,8,7,c);
      p.rect(9,-2,5,5,c);
    });
  }
  garden(p,35,218,863,1.55);
  garden(p,325,215,112,1.45);
}

export function foreground(p: Ink, f: Frame) {
  const t = f.time;
  const paint = f.busy && f.gesture !== 'verify';
  const u = paint ? (.5-.5*Math.cos(t*2.5)) : .45;
  const ty = paint ? 79 + Math.sin(t*2.5)*7 : 95;
  const tx = paint ? 194 + u*15 : 189;
  const hx = tx-38;
  const hy = ty+34;
  metabot(p,f,129,117,{feet:true,farHand:[hx,hy]});
  p.line(hx-8,hy+7,tx,ty,'#492140',5);
  p.line(hx-7,hy+6,tx,ty,'#ffc155',2);
  p.line(hx+26,hy-23,tx,ty,'#fff0b9',4);
  p.line(tx-6,ty+5,tx,ty,'#e94a52',5);
  p.dot(tx-1,ty-2,'#ffcc66',3);
  if (paint) {
    // Wet highlights appear along the brush trail and settle into the sky.
    for(let j=1;j<12;j++) {
      const phase = t*2.5 - j*.07;
      p.dot(194+(.5-.5*Math.cos(phase))*15,79+Math.sin(phase)*7, j < 6 ? '#fff4ac' : '#ffe79899',2);
    }
    for(let i=1;i<5;i++) p.dot(tx+i*2,ty-2-i*1.4,'#ffedd0',i%2+1);
    p.spark(tx+4,ty-5,'#fffbd2',2);
  }
  arm(p,[113,132],[144,152]);
  p.oval(153,149,15,6,'#682a48');
  p.oval(153,147,15,6,'#fff0ba');
  for(const [i,c] of ['#fd4855','#9252ba','#329cac'].entries()) p.oval(146+i*7,147,3,2,c);
  for (let i=0;i<11;i++) {
    const a = (i*47+t*9)%370;
    const b = (i*32+t*6+Math.sin(t+i)*6)%192;
    p.rect(a,b,3,1,'#ffead0');
    p.rect(a+2,b+1,2,1,'#f5848c');
  }
  signal(p,96,65,f);
}
