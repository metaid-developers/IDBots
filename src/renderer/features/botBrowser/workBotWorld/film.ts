import { type Frame, type Ink, sequence, TAU } from './ink';
import { arm, metabot } from './metabot';
import { signal, stars } from './horizon';

function reel(p: Ink,x: number,y: number,r: number,t: number) {
  p.oval(x,y,r+2,r+2,'#100e26');
  p.oval(x,y,r,r,'#e9a8ae');
  p.oval(x,y,r-1,r-1,'#86678c');
  for (let i=0;i<5;i++) {
    const a=i*TAU/5+t;
    p.oval(x+Math.cos(a)*r*.59,y+Math.sin(a)*r*.59,r*.26,r*.26,'#241332');
  }
  p.dot(x-2,y-2,'#ffc09a',4);
}

export function background(p: Ink) {
  p.gradient(0,0,360,208,'#160e2e','#43205a','#552645','#20152e');
  for(let i=0;i<12;i++) {
    p.rect(i*32,0,15,138,'#160e3291');
    p.rect(i*32+2,0,1,138,'#91567d77');
    p.rect(i*32+5,0,1,138,'#91567d44');
  }
  p.glow(146,83,128,'#ff658888');
  p.glow(315,43,60,'#842ac592');
  p.path('#fa74ab',2,16,126,16,12,337,12,337,128);
  p.rect(22,20,224,109,'#110d21');
  p.rect(25,23,218,103,'#694369');
  p.rect(27,25,214,99,'#14112b');
  p.rect(30,28,208,93,'#0d0e21');
  for (let x=33;x<239;x+=9) for(const y of [28,118]) p.rect(x,y,5,3,'#9783a3');
  p.rect(32,33,204,82,'#160829');
  stars(p,110,13,28);
  p.rect(255,24,73,26,'#160d22');
  p.rect(258,26,67,21,'#422553');
  p.rect(263,32,6,6,'#ff6483');
  for (const [x,w,c] of [[273,15,'#fa93ad'],[291,9,'#ffb460'],[304,13,'#df749f']] as const) p.rect(x,32,w,2,c);
  for(let i=0;i<17;i++) p.rect(273+i*2.7,38,1,3,'#ad68bd');
  p.rect(294,57,34,74,'#19142b');
  for (const y of [74,108]) {
    p.oval(311,y,13,13,'#66517c');
    p.oval(311,y,10,10,'#231732');
    p.oval(311,y,4,4,'#d48898');
  }
  p.rect(0,128,360,80,'#221329');
  p.shape('#563151',0,150,69,126,315,126,360,153,360,185,0,185);
  p.line(0,175,360,175,'#e97697',2);
  p.gradient(0,177,360,31,'#321339','#110c23');
  p.rect(274,180,73,21,'#150e25');
  for (let i=0;i<8;i++) p.rect(282+i*8,185,3,9,'#6e385f');
  p.glow(147,138,88,'#f564a451');
}

// A short chase with three depths of terrain. The playhead and the aircraft share
// a clock so pausing the edit also freezes the shot and both reels.
function shot(p: Ink,u: number) {
  p.clip(32,33,204,82,()=>{
    p.gradient(32,33,204,82,'#463190','#bc458a','#ff8174','#ffcf80');
    p.glow(112,72,53,'#ffad6688');
    p.oval(112,72,25,25,'#ffe8a2');
    for (let j=0;j<5;j++) p.rect(86,74+j*4,52,1+j*.46,'#ff9680');
    for(const [dy,speed,tint] of [[89,64,'#983369'],[99,128,'#532964'],[114,320,'#241947']] as const) {
      for(let i=-1;i<=5;i++) {
        const x=32+i*64-(u*speed)%64;
        p.shape(tint,x,dy+10,x,dy-7,x+9,dy-8,x+21,dy-24,x+38,dy-11,x+46,dy-15,x+64,dy-5,x+64,dy+14);
        p.shape('#e875961f',x+21,dy-24,x+38,dy-11,x+32,dy-12);
      }
    }
    const r=sequence(662);
    for (let i=0;i<24;i++) p.rect(32+((r(204)+816-u*408)%204),37+r(34),2+r(15),1,'#ffdfaf77');
    p.local(150+35*Math.sin(u*TAU),68+7*Math.cos(u*TAU*2),()=>{
      p.glow(-18,3,14,'#fd7174aa');
      p.shape('#ff9055',-16,-1,-36,7,-14,4);
      p.line(-25,3,-14,1,'#ffeeba',2);
      p.shape('#221436',-19,-10,-13,-10,-5,-5,13,-8,23,-5,19,-2,1,4,-17,5);
      p.shape('#ffdaa4',-17,-8,-12,-8,-3,-4,12,-6,20,-5,3,0,-13,2);
      p.shape('#e65752',-8,1,0,-1,-13,13,-18,13);
      p.line(7,-4,14,-5,'#757baf',2);
    });
    // Camera gate and frame guides.
    p.path('#ffefdd',1,38,45,38,39,44,39);
    p.path('#ffefdd',1,223,39,230,39,230,45);
    p.path('#ffefdd',1,38,103,38,109,44,109);
    p.path('#ffefdd',1,223,109,230,109,230,103);
  });
}

function timeline(p: Ink,u: number) {
  p.shape('#100e27',68,133,227,133,246,181,52,181);
  p.shape('#4e4671',70,135,225,135,242,178,57,178);
  p.shape('#171332',71,136,224,136,240,177,59,177);
  for(let i=0;i<39;i++) p.rect(72+i*3.9,138,1,i%4===0 ? 4:2,'#bf8eb6');
  for(let i=0;i<6;i++) {
    const x=71+i*26;
    p.rect(x,144,24,13,i%2 ? '#a15cb4' : '#dc749b');
    p.oval(x+9,150,5,5,'#ffca72');
    p.shape('#553062',x,157,x+11,151,x+14,154,x+19,149,x+24,153,x+24,157);
  }
  for(let i=0;i<52;i++) {
    const h=2+Math.abs(Math.round(7*Math.sin(i*.8)*Math.sin(i*.21)));
    p.rect(71+i*3,167-h*.5,2,h,'#63e4f5');
  }
  const head = 70+154*u;
  p.line(head,140,head,174,'#fff9cb',2);
  p.shape('#fff9cb',head-4,138,head+5,138,head,144);
}

export function foreground(p: Ink,f: Frame) {
  const t=f.time;
  const u=.5-.5*Math.cos(t*TAU/8);
  shot(p,u);
  p.shape('#fff9d116',32,115,234,115,302,162,110,162);
  p.glow(258,113,43,'#ff995736');
  p.local(275,114,()=>{
    metabot(p,f,0,0,{farHand:[55,24]});
    arm(p,[-16,14],[20+Math.sin(t)*3,36]);
  },1,true);
  timeline(p,u);
  p.rect(250,151,60,22,'#11102a');
  for(let i=0;i<7;i++) {
    p.rect(255+i*8,153,3,16,'#544064');
    p.rect(253+i*8,156+Math.sin(i+t)*3,7,4,i%2 ? '#ed6393' : '#9fbced');
  }
  p.oval(251,151,11,5,'#905681');
  p.oval(251,150,8,4,'#1d162f');
  p.line(251,150,251+Math.sin(t)*4,147,'#f58182',2);
  p.rect(8,139,48,29,'#171329');
  p.rect(10,142,43,22,'#633c63');
  p.rect(15,146,31,13,'#312341');
  p.rect(21,155,10,2,'#ef796f');
  p.shape('#1a1431',52,148,67,142,67,165,52,158);
  p.rect(65,143,3,21,'#ffbf85');
  p.rect(26,166,9,16,'#120e28');
  p.line(31,175,7,208,'#120e28',5);
  p.line(31,175,51,208,'#120e28',5);
  reel(p,16,127,12,t);
  reel(p,46,123,15,-t);
  p.local(298,166,()=>{
    p.ctx.rotate(-.13);
    p.rect(0,0,56,37,'#161127');
    p.rect(0,0,56,8,'#fff0cc');
    for(let x=8;x<54;x+=14) p.shape('#242039',x,0,x+7,0,x,8,x-7,8);
    p.rect(4,15,47,1,'#b694a9');
    p.rect(4,26,47,1,'#b694a9');
    p.rect(19,11,1,22,'#b694a9');
    p.rect(36,11,1,22,'#b694a9');
  });
  if (f.busy) p.glow(265,35,10,'#ff3e6c8a');
  signal(p,317,62,f);
}
