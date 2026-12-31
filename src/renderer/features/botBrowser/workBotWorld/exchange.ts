import { type Frame, type Ink, sequence, TAU } from './ink';
import { arm, metabot } from './metabot';
import { gantry, signal, stars, twinkle } from './horizon';

const mint = '#63ffdf';
function gateway(p: Ink,x: number,y: number) {
  p.oval(x,y,36,11,'#050e25');
  p.oval(x,y-3,35,10,'#3f7490');
  p.oval(x,y-4,32,8,'#081d37');
  p.oval(x,y-4,26,6,mint,1.5);
  p.oval(x,y-4,18,4,'#54fff7ab');
}

export function background(p: Ink) {
  p.gradient(0,0,360,208,'#040f2b','#113d68','#0d737b','#14304d');
  stars(p,6941,114,179);
  p.glow(94,86,90,'#61ebed4d');
  p.glow(246,38,68,'#4276ff53');
  const r=sequence(897);
  // A crescent horizon and the illuminated edge of the atmosphere.
  for (let x=0;x<360;x++) {
    const top = Math.round(60+.00148*(x-172)**2);
    p.gradient(x,top-16,1,17,'#52fff500','#89fbeccc');
    p.gradient(x,top,1,65,'#c2fff8','#3198b6','#1b557e','#152f5b','#102746');
    if (r(3)===0) p.rect(x,top+5+r(10),r(8),1,'#eaffff65');
  }
  for(let i=0;i<93;i++) {
    const x = r(360);
    const y = 78+r(53)+.0012*(x-172)**2;
    p.rect(x,y,1+r(4),1,r(2)?'#ffeeaa9b':'#68c3ff99');
  }
  for(const x of [46,319]) {
    p.rect(x,3,4,112,'#142341');
    p.rect(x-1,50,1,72,'#83e1ff');
    p.rect(x-2,26,8,17,'#1f4066');
    p.rect(x,29,4,10,'#78ffe7');
  }
  p.rect(0,116,360,5,'#0e2742');
  p.rect(0,115,360,1,'#a4fcff');
  p.gradient(0,121,360,87,'#1e5068','#1e3650','#10172f');
  for (let i=0;i<18;i++) p.line(i*20,121,i*40-160,208,'#5071858f');
  for(const y of [127,144,172,202]) p.rect(0,y,360,1,'#5ba6a673');
  gantry(p,'#0a1c35','#275375','#8dfdf5');
  p.oval(206,178,130,22,'#050f24af');
  p.rect(151,157,111,29,'#0b1e38');
  p.oval(206,183,55,10,'#0b1e38');
  for(const y of [174,179]) p.oval(206,y,57,10,'#327a91',1.4);
  p.oval(206,188,29,4,'#38c8cb5e');
  // Meeting surface and radial edge lamps.
  p.rect(92,137,228,13,'#142f4d');
  p.oval(206,150,114,32,'#08172e');
  p.oval(206,149,113,28,'#32808e',2);
  p.oval(206,144,114,30,'#244560');
  for(let i=0;i<22;i++) {
    const x = 206 + 113*Math.cos(i*Math.PI/21);
    const y = 146 + 30*Math.sin(i*Math.PI/21);
    p.rect(x-2,y-1,5,3,i%3===0?mint:'#45769e');
  }
  p.oval(206,136,114,31,'#0a1833');
  p.oval(206,136,112,30,'#4796a9');
  p.oval(206,136,110,29,'#143854');
  p.oval(206,136,94,24,'#275c78',1);
  p.oval(206,136,65,17,'#206788',1);
  p.oval(206,135,49,13,'#103450');
  p.oval(206,135,48,12,mint,1);
  p.oval(206,135,34,8,'#3c9aaf');
  p.oval(206,135,28,6,'#81fff7');
  for (const [x,y] of [[159,152],[251,152],[234,157]]) {
    p.rect(x,y,14,1,'#5db1c5');
    p.rect(x+2,y+2,7,1,mint);
  }
  p.oval(78,175,38,8,'#0a193bc9');
  gateway(p,282,125);
  p.glow(201,95,76,'#30eedd69');
  // Ceiling anchor and the near end of a second deck.
  p.shape('#142239',110,0,257,0,226,18,142,18);
  p.oval(184,14,46,8,'#293f5d');
  p.oval(184,15,37,6,'#74efff');
  p.oval(184,14,34,5,'#0b233d');
  p.shape('#0b1129',0,169,82,208,0,208);
  p.shape('#0b1129',360,154,285,208,360,208);
  p.line(0,175,66,206,'#318094',3);
  p.line(304,206,358,166,'#318094',3);
  for(let i=0;i<4;i++) p.rect(337+i*4,191-i*3,2,7,'#61d8ef');
}

function network(p: Ink, t: number) {
  p.local(201,85,()=>{
    p.shape('#41fff626',-33,-1,-18,50,20,50,33,-1);
    p.oval(0,0,32,32,'#052d51eb');
    p.oval(0,0,32,32,'#89ffe1',1);
    p.oval(0,0,30,30,'#1cd8df3b');
    const c=p.ctx;
    c.save();
    c.rotate(.28);
    for (let j=-2;j<=2;j++) {
      p.oval(0,j*11,Math.sqrt(32*32-(j*11)**2),5,'#4adede86',.85);
    }
    for(let j=0;j<5;j++) p.oval(0,0,Math.abs(32*Math.sin(t*.29+Math.PI*j/5)),32,'#4dffe385',.8);
    c.restore();
    p.oval(0,1,44,9,'#7cffeaab',1,-.42);
    const angle=t*.9;
    const a=Math.cos(angle)*39;
    const b=Math.sin(angle)*9;
    p.spark(a+b*.4,b-a*.44,'#fff1a1',3);
    for(const [i,[x,y]] of [[-10,-13],[17,-5],[2,20],[-18,7]].entries()) {
      const v=1.5+.6*Math.sin(t*3+i);
      p.oval(x,y,v,v,'#efffff');
      p.glow(x,y,6,'#83fdefaa');
    }
    p.path('#94ffebe6',1,-10,-13,17,-5,2,20,-18,7,-10,-13);
  });
}

export function foreground(p: Ink, f: Frame) {
  const {time:t,busy} = f;
  twinkle(p,t,[76,45,142,23,258,34,204,43]);
  // One symbolic projection, never a count of people or an assertion of attendance.
  const yy = Math.round(Math.sin(t*1.8)*2);
  p.glow(282,94,47,'#60ffef45');
  p.shape('#71fff540',253,62,311,62,301,121,263,121);
  p.local(282,92+yy,()=>{
    p.ctx.globalAlpha=.88;
    metabot(p,f,0,0,{farHand:[34,2]});
    arm(p,[-16,13],[4,23]);
    // Tint the completed hologram once, instead of filtering every pixel primitive.
    p.ctx.globalAlpha=1;
    p.ctx.globalCompositeOperation='color';
    p.rect(-34,-55,68,95,'#2cabb7');
  },.72,true);
  p.rect(257,52+yy,49,67,'#13efec36');
  for (let i=0;i<17;i++) p.rect(258,53+yy+i*4,47,1,'#67fff544');
  p.path(mint,1,255,65,255,51,267,51);
  p.path(mint,1,297,51,309,51,309,65);
  p.path(mint,1,309,103,309,116,300,116);
  p.path(mint,1,255,103,255,116,264,116);
  network(p,t);
  const lift = busy ? (Math.sin(t*2)+1)*5 : 0;
  metabot(p,f,77,111,{feet:true,farHand:[119,103-lift]});
  arm(p,[61,126],[101,138]);
  p.path('#0a243f',9,98,135,128,128);
  p.line(98,134,128,127,mint,5);
  p.line(105,133,118,130,'#166383',2);
  if (busy) {
    const progress=(1-Math.cos(t*TAU/5))*.5;
    const x=131+116*progress;
    const y=87-56*Math.sin(progress*Math.PI);
    for(let i=0;i<=28;i++) {
      const a=i/28;
      p.dot(131+116*a,87-56*Math.sin(a*Math.PI),i%2?'#99fff5':'#c9fff883');
    }
    p.glow(x,y,14,'#ffe899a6');
    p.rect(x-6,y-7,13,15,'#295567');
    p.rect(x-5,y-6,11,13,'#ffefb4');
    for(let j=-3;j<=3;j+=3) p.rect(x-3,y+j,6,1,'#af7342');
  }
  signal(p,111,55,f);
}
