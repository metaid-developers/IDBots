import { type Frame, type Ink, sequence } from './ink';
import { arm, metabot } from './metabot';
import { gantry, planet, plant, signal, skyline, stars, twinkle } from './horizon';

function rack(p: Ink, x: number, w: number) {
  p.rect(x-3,7,w+6,175,'#0b0f26');
  p.rect(x-1,8,w+2,161,'#414574');
  for (let i=0;i<10;i++) {
    const y = 12 + i*16;
    p.rect(x,y,w,15,'#0c1634');
    p.rect(x+2,y+2,w-4,6,'#282d59');
    p.rect(x+3,y+3,w-10,1,'#6674a1');
    for (let j=0;j<6;j++) p.rect(x+3+j*3,y+5,1,3,'#141635');
    p.dot(x+3,y+10,i%3 ? '#27e5cd' : '#ff7183',2);
    p.rect(x+7,y+10,5,2,'#5261a4');
    p.rect(x+w-6,y+10,4,2,'#4aa5ff');
  }
}

export function background(p: Ink) {
  p.gradient(0,0,360,137,'#100f43','#4b41a4','#eb80c9','#ffb594');
  stars(p,482,80,123);
  planet(p,89,39,18,['#ffd596','#ff87b3','#a34fac']);
  skyline(p,65,118,54,['#634398','#945eb5','#e7aaff','#ffc5ab']);
  skyline(p,934,135,61,['#2d2962','#483788','#7973ff','#f48fc1']);
  p.rect(0,120,360,35,'#191c43');
  p.rect(0,120,360,2,'#48bdd9');
  for (let i=0;i<15;i++) p.rect(i*25,125,20,3,'#485487');
  for (const x of [51,155,281]) {
    p.rect(x,0,6,121,'#191540');
    p.rect(x+5,6,1,114,'#9780cd');
    p.rect(x-2,108,10,12,'#29204c');
  }
  p.gradient(0,133,360,75,'#141631','#29264e','#10132c');
  gantry(p,'#100f30','#393469','#4fffe0');
  rack(p,6,28);
  rack(p,327,30);
  for (const x of [15,23,333]) {
    const turn = x<100 ? 1 : -1;
    p.path('#090f21',4,x,0,x,35,x+turn*10,45,x+turn*10,75,x,86,x,100);
    p.path('#615878',1,x-1,0,x-1,35,x-1+turn*10,45,x-1+turn*10,75,x-1,86,x-1,100);
  }
  p.path('#0c132c',4,213,4,201,18,177,18,165,6);
  p.path('#0c132c',3,245,4,224,24,209,24,201,16);
  p.glow(235,87,101,'#156bdb57');
  p.glow(120,94,70,'#954fbc8c');
  p.rect(223,83,12,72,'#060d20');
  p.rect(221,94,2,36,'#7e91d3');
  p.shape('#0d112b',164,27,294,37,294,120,164,130);
  p.shape('#5be1ff',166,29,292,39,292,118,166,127);
  p.shape('#0b1d3b',168,31,290,41,290,116,168,125);
  p.shape('#15335b',169,32,289,42,289,50,169,42);
  for (const [x,c] of [[173,'#ff799d'],[178,'#ffba54'],[183,'#93ffdf']] as const) p.dot(x,36,c,2);
  p.rect(203,39,27,2,'#629bd0');
  p.rect(232,39,13,2,'#3c6198');
  p.rect(175,47,1,67,'#29436e');
  p.rect(263,52,1,59,'#29436e');
  p.path('#64fff0',2,274,60,269,65,274,70);
  p.path('#64fff0',2,280,60,285,65,280,70);
  p.line(278,59,275,71,'#8efffb');
  for (let y=80;y<105;y+=4) p.rect(269,y,9+y%9,1,'#4179a6');
  // Auxiliary terminal, angled in toward the main display.
  p.shape('#0b122a',291,55,322,45,322,124,291,118);
  p.path('#7563b0',1,293,56,320,48,320,121,293,116,293,56);
  p.path('#fa92e0',2,299,64,303,67,299,70);
  p.rect(306,70,6,1,'#e4cdfc');
  for (let y=78;y<100;y+=4) p.rect(299,y,8+y%8,1,'#518bc6');
  p.rect(301,109,12,2,'#43f0df');
  p.rect(22,151,310,21,'#151735');
  p.shape('#44446f',57,133,298,126,353,159,11,168);
  p.path('#777eab',1,57,133,298,126,353,159,11,168);
  p.line(10,168,356,160,'#110f29',4);
  p.line(11,169,350,161,'#527ec7',1);
  p.shape('#1b1937',11,171,351,163,351,195,11,203);
  for (let x=33;x<323;x+=41) {
    p.line(x,175,x,201,'#0a1124',3);
    p.rect(x+4,179,20,2,'#353961');
    p.rect(x+5,185,9,1,'#4a4c71');
  }
  p.line(180,171,230,170,'#6aefff',2);
  p.shape('#181b42',104,143,189,136,213,154,124,162);
  for (let j=0;j<4;j++) for (let i=0;i<10;i++) {
    p.rect(112+i*8+j*5,144+j*4-i*.64,6,2,j===3 ? '#7276ba' : '#70d9ea');
  }
  p.rect(240,127,22,3,'#151731');
  p.oval(273,148,16,4,'#252042');
  p.rect(265,131,17,17,'#ef8143');
  p.oval(282,139,5,5,'#ffb456',2);
  p.rect(267,132,5,14,'#ffc272');
  p.oval(273,131,9,3,'#fff0c2');
  p.oval(273,131,6,2,'#381e33');
  p.rect(300,140,10,12,'#282344');
  p.rect(300,140,10,4,'#7475b8');
  plant(p,45,166,1.11,true);
  for (const x of [8,20,290,309,342]) {
    p.path('#0c0c1f',5,x,153,x+6,173,x+6,192,x-8,209);
    p.path('#42355b',1,x,153,x+6,173,x+6,192,x-8,209);
  }
  p.glow(191,175,48,'#44eeff23');
  p.oval(102,147,32,5,'#242039aa');
  p.shape('#0f1735',67,143,61,108,67,98,87,98,91,142);
  p.path('#526e99',2,69,145,63,109,68,100,88,100);
  p.rect(67,113,3,15,'#62ded7');
}

export function foreground(p: Ink, f: Frame) {
  const {time:t, busy} = f;
  twinkle(p,t,[68,19,124,28,154,35,247,16]);
  const r = sequence(83);
  const trow = Math.floor(t*2.6);
  const verify = f.gesture === 'verify' || f.gesture === 'read';
  for (let i=0; i<11; i++) {
    const y=49+6*i;
    const start = 182 + r(4)*5;
    const len = 15+r(37);
    const limit = busy && !verify && i === 10 ? Math.round(len*(t*2.6%1)) : len;
    const tone = ['#7ed9ff','#fd92c9','#5fe7bd','#feca88'][r(4)];
    p.rect(171,y,2,1,'#6989bb');
    if ((verify || f.gesture === 'run') && i === trow%11) p.rect(179,y-2,81,6,'#32cdea56');
    for(let j=0;j<limit;j+=12) p.rect(start+j,y,Math.min(10,limit-j),2,j===0 ? tone : j%24 ? '#86a4e5' : '#f4e0ff');
    if (i===10 && busy) p.rect(start+limit+2,y-1,2,4,'#ffffff');
  }
  const beat = busy ? Math.round(Math.sin(t*12)*2) : 0;
  const type = busy && !verify;
  const x = 101;
  const y = 110;
  p.glow(x,y-18,52,'#ffc66730');
  metabot(p,f,x,y,{farHand:type ? [160+Math.round(5*Math.sin(t*3)),141-beat] : [154,139]});
  const target: [number,number] = verify && busy ? [136,120+beat] : [125 + (type?Math.round(5*Math.sin(t*4)):0),148+beat];
  arm(p,[85,124],target);
  if (busy && verify) {
    p.line(137,119+beat,150,105,'#263257',5);
    p.oval(153,99,10,10,'#5fedff70');
    p.oval(153,99,10,10,'#c5f8ff',2);
    p.line(147,97,152,93,'#e6ffff',2);
  }
  if (busy) {
    p.dot(345,22+Math.floor(t*3%8)*16,'#a5ffdb',2);
    for(let i=0;i<4;i++) p.dot(272+Math.sin(t*2+i)*2,125-(t*7+i*3)%12,'#fff4ca88',2);
  }
  signal(p,137,61,f);
}
