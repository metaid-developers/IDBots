import { type Frame, type Ink, sequence, TAU } from './ink';
import { arm, metabot } from './metabot';
import { cloud, signal, stars } from './horizon';

const edge = '#101e35';
const light = '#bffde7';
const mint = '#59f7cd';
const red = '#dc5e39';

function lighthouse(p: Ink) {
  p.shape(edge,264,97,281,90,291,86,314,86,319,91,352,98);
  p.shape('#ffe8b0',292,87,296,48,305,48,309,87);
  p.shape('#bb8081',300,87,301,48,306,48,310,87);
  p.shape(red,293,76,294,68,307,68,308,76);
  p.shape(red,295,59,296,52,305,52,306,59);
  p.rect(298,81,4,6,edge);
  p.rect(299,61,2,4,edge);
  p.rect(291,47,19,3,edge);
  p.rect(294,36,13,12,edge);
  p.rect(296,38,9,8,'#fff5ad');
  p.shape(red,291,36,300,29,310,36);
  p.rect(300,23,1,9,edge);
  p.glow(300,42,16,'#ffffa99c');
}

export function background(p: Ink) {
  p.gradient(0,0,360,99,'#252654','#786199','#ff9b76','#fff6c2');
  stars(p,266,43,59);
  p.oval(206,78,26,26,'#ffefb9');
  p.glow(206,78,58,'#ffdb816b');
  for (const [x,y,s] of [[54,51,1.4],[141,76,.69],[266,54,.71],[344,81,1.27]]) {
    cloud(p,x,y,s,'#ffe3b4','#f29582');
  }
  p.gradient(0,98,360,50,'#f59772','#906182','#2a6186','#123351');
  const r = sequence(824);
  for(let i=0;i<190;i++) {
    const y=98+r(47);
    const x=r(360);
    p.rect(x,y,3+r(16),1,Math.abs(x-205)<(y-94)*1.1 ? '#ffe59c' : '#ffe5ce4a');
  }
  lighthouse(p);
  p.shape(edge,0,148,56,116,72,119,123,147,302,148,334,118,360,116,360,208,0,208);
  for(let x=6;x<360;x+=44) p.rect(x,125,3,26,edge);
  p.rect(0,125,360,3,edge);
  p.rect(0,125,360,1,'#ffe3af');
  p.rect(0,134,360,2,edge);
  p.rect(0,145,360,63,edge);
  p.gradient(0,146,360,40,'#814f59','#ab6961','#934551');
  for(let y=153;y<185;y+=9) p.rect(0,y,360,1,'#583447');
  p.rect(0,186,360,3,'#faa761');
  for(let i=0;i<7;i++) p.rect(i*54,192,40,3,'#634259');
  p.oval(115,165,79,11,'#482942');
  p.shape(edge,54,168,73,116,150,116,171,168);
  p.shape('#40536a',61,164,76,121,145,121,163,164);
  for (const [r,c] of [[65,edge],[61,'#b3746c'],[58,'#34394f'],[55,'#102740'],[51,'#105056']] as const) {
    p.oval(111,89,r,r,c);
  }
  for(const radius of [17,34,50]) p.oval(111,89,radius,radius,'#459c8e',1);
  for(let i=0;i<36;i++) {
    const angle=i*TAU/36;
    const x=Math.cos(angle), y=Math.sin(angle);
    p.line(111+x*49,89+y*49,111+x*(i%3 ? 48:45),89+y*(i%3 ? 48:45),light);
    if(i%9===0) p.line(111,89,111+x*48,89+y*48,'#73d6a6');
  }
  p.oval(223,155,44,8,'#3b293f');
  p.rect(173,151,112,21,edge);
  p.rect(176,154,106,14,'#506078');
  for(let i=0;i<10;i++) p.rect(181+i*10,157,6,6,i%3 ? '#27354f' : '#ff9a5f');
  p.rect(11,150,30,27,edge);
  p.rect(13,152,26,23,'#405672');
  for(let i=0;i<3;i++) p.rect(17,157+i*5,18,2,'#162439');
  p.line(19,150,14,83,edge,3);
  p.dot(13,82,red,4);
  p.path(edge,4,16,173,16,180,64,180,71,169);
}

// The radar is an illustration, never a substitute for the native quote card.
// It consumes only the stage clock and gesture. No quotes or balances enter it.
export function foreground(p: Ink,f: Frame) {
  const t=f.time;
  p.shape('#ffffbf47',300,39,170,19+15*Math.sin(t),170,46+13*Math.sin(t),300,44);
  for(let i=0;i<5;i++) {
    const x=180+(i*37+t*4)%98, y=31+12*Math.sin(i*4+t*.7);
    p.path('#48364f',1,x-4,y,x,y+Math.sin(t*4+i)*2,x+4,y);
  }
  for(let i=0;i<12;i++) p.rect(188+(i*17+t*8)%143,101+i*2,i%3?3:9,1,'#fff8bd95');
  if(f.busy) {
    const angle = t*1.64;
    for(let j=0;j<10;j++) {
      const a=angle-j*.09;
      p.shape(j<4 ? '#63ffc552' : '#6dfcde28',111,89,111+50*Math.cos(a),89+50*Math.sin(a),111+50*Math.cos(a-.09),89+50*Math.sin(a-.09));
    }
    p.line(111,89,111+50*Math.cos(angle),89+50*Math.sin(angle),light,2);
    for(const [x,y] of [[85,67],[141,80],[122,112],[97,104],[114,50]]) {
      const phase=((angle-Math.atan2(y-89,x-111))%TAU+TAU)%TAU;
      p.glow(x,y,phase<1 ? 11:5,'#a8ffdb9c');
      p.oval(x,y,phase<1 ? 3:1.7,phase<1 ? 3:1.7,light);
    }
    p.glow(300,42,21,'#fff99069');
  }
  p.oval(111,89,4,4,mint);
  p.oval(111,89,2,2,light);
  const wave=f.busy ? Math.sin(t*2.1):0;
  p.local(231,110,()=>{
    metabot(p,f,0,0,{farHand:[55,10+wave*7]});
    arm(p,[-16,13],[10+wave*5,39]);
  },1,true);
  p.oval(222,152,12,3,edge);
  p.line(222,152,222+wave*5,145,edge,3);
  p.oval(222+wave*5,145,5,5,red);
  p.dot(220+wave*5,142,'#ffe8b1',2);
  signal(p,268,63,f);
}
