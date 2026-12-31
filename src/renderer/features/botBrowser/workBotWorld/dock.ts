import { type Frame, type Ink, sequence } from './ink';
import { arm, metabot } from './metabot';
import { cloud, plant, signal, skyline } from './horizon';

function ferry(p: Ink,x: number,y: number) {
  p.local(x,y,()=>{
    p.shape('#224763',-47,-3,-42,-6,20,-6,39,-2,45,4,30,8,-45,8);
    p.shape('#fff3cd',-46,-3,-42,-5,20,-5,38,0,41,4,-45,4);
    p.rect(-45,5,84,2,'#fb814a');
    for (let u=-40;u<21;u+=7) p.rect(u,-2,5,4,'#33669a');
    p.shape('#254269',24,-4,36,0,39,2,29,2);
    p.rect(-27,-9,17,3,'#487a90');
  });
}

export function background(p: Ink) {
  p.gradient(0,0,360,145,'#1f6290','#53bed2','#aee6cc','#fce1a9');
  p.glow(229,62,81,'#fff5afda');
  p.oval(229,59,25,25,'#fff6c8');
  p.oval(230,59,84,10,'#f9ffc695',2,-.45);
  for (const [x,y,s] of [[34,51,1.5],[80,66,.73],[172,71,.74],[299,52,1.3],[230,88,1.1],[348,78,1.1]]) {
    cloud(p,x,y,s,'#fff3d1','#b0e2df');
  }
  skyline(p,69,122,42,['#75b4c0','#c9dfcc','#e0ffdd','#ffedc3']);
  skyline(p,44,145,50,['#39607b','#4d9aa6','#67cfce','#ffd291']);
  p.rect(0,101,360,4,'#36507a');
  p.rect(0,102,360,1,'#ffdea2');
  for(const x of [44,186,307]) {
    p.path('#36507a',7,x,136,x,114,x-14,104);
    p.line(x,114,x+14,104,'#36507a',6);
  }
  p.gradient(0,145,360,63,'#2c4660','#666583','#172643');
  for(let x=0;x<360;x+=37) p.line(x,148,x*1.6-102,208,'#28324b');
  p.rect(0,134,360,4,'#162a45');
  p.rect(0,133,360,1,'#ffe5ab');
  for(const x of [14,54,268,346]) p.rect(x,135,5,19,'#162a45');
  p.oval(174,174,122,21,'#122444');
  p.oval(174,167,122,22,'#6785a2');
  p.oval(174,166,119,21,'#294c69');
  p.oval(174,166,111,16,'#7bc1c6',1.5);
  p.rect(124,187,96,2,'#ffa05d');
  p.rect(150,187,40,2,'#ffeda5');
  // An overhead light rail with a loop of power cable.
  p.shape('#12203b',0,0,360,0,360,19,305,19,293,9,96,9,88,16,0,16);
  p.rect(0,10,85,2,'#63828d');
  p.rect(102,7,73,2,'#ffdd94');
  p.rect(270,7,19,2,'#f69952');
  p.path('#182943',2,29,14,37,29,52,35,68,32,82,11);
  for(const x of [12,342]) {
    p.rect(x,0,8,150,'#243554');
    p.rect(x+1,31,2,85,'#507093');
    p.rect(x-1,85,10,30,'#314b66');
    p.rect(x+2,92,4,10,'#f5ab70');
  }
  for (const [x,y] of [[20,145],[298,154],[275,163]]) {
    p.rect(x-2,y-2,43,33,'#0e1830');
    p.rect(x,y,39,29,'#4e5064');
    p.rect(x,y,39,5,'#f39d51');
    p.rect(x+5,y+10,28,15,'#332e44');
    p.line(x+6,y+11,x+32,y+24,'#766675',3);
    p.line(x+6,y+24,x+32,y+11,'#766675',3);
  }
  plant(p,26,187,1.34,true);
  plant(p,323,154,.9);
  p.oval(129,175,30,5,'#18304f');
  p.oval(225,170,30,8,'#132340');
  p.rect(198,152,54,17,'#0a1a31');
  p.rect(201,154,48,13,'#305572');
  p.oval(225,152,27,7,'#528298');
  p.oval(225,151,19,5,'#234563');
  p.oval(225,151,16,4,'#96fff6');
  p.rect(215,161,20,2,'#61eae2');
}

export function foreground(p: Ink, f: Frame) {
  const {time:t, busy} = f;
  p.clip(20,80,322,21,()=>ferry(p,Math.round((t*25+56)%420)-32,93));
  const r=sequence(192);
  for(let i=0;i<8;i++) {
    const x=100+r(80),y=30+r(30);
    p.path('#356384',1,x,y,x+3,y+Math.round(Math.sin(t*3+i)*2),x+6,y);
  }
  metabot(p,f,132,117,{feet:true,farHand:[170,busy ? 112+Math.round(Math.sin(t*3)*3) : 126]});
  arm(p,[115,133],[148,148]);
  p.line(141,147,173,139,'#13203d',8);
  p.line(142,144,173,136,'#91fff0',4);
  const dy=busy ? 5*Math.sin(t*1.85) : 0;
  p.shape('#5af9f936',203,89+dy,247,89+dy,238,150,212,150);
  p.glow(225,109,50,'#41ffff7e');
  p.local(225,99+dy,()=>{
    p.oval(0,16,33,8,'#b6fff7',1.5);
    p.oval(0,21,26,5,'#63f7ffb0',1);
    p.shape('#112543',-21,-11,0,-22,21,-11,21,11,0,22,-21,11);
    p.shape('#fff1cc',-18,-10,0,-19,18,-10,0,-1);
    p.shape('#ff8c48',-19,-8,-1,1,-1,18,-19,9);
    p.shape('#fbc567',1,1,19,-8,19,9,1,18);
    p.path('#31758c',4,-10,-14,10,-4,10,5);
    for(const x of [-1,1]) {
      p.path('#ddffff',2,x*16,-26,x*27,-26,x*27,-16);
      p.path('#ddffff',2,x*16,26,x*27,26,x*27,16);
    }
  });
  if(busy) for (let i=0;i<9;i++) p.dot(201+r(50),151-((t*18+i*6)%48),'#fffacb',i%3===0?2:1);
  signal(p,166,65,f);
}
