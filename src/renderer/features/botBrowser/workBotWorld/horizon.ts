import { type Ink, sequence, type Frame } from './ink';

export function stars(p: Ink, seed: number, height: number, count = 95) {
  const r = sequence(seed);
  for (let i = 0; i < count; i++) {
    const x = r(360);
    const y = r(height);
    p.dot(x,y,['#ffecbd','#eeecffbe','#abd5ff91','#ffffff68'][r(4)]);
    if (i % 19 === 0) {
      p.glow(x,y,7,'#aadfff60');
      p.spark(x,y,'#ffffeee0',1 + r(2));
    }
  }
}

export function twinkle(p: Ink, t: number, positions: number[]) {
  for (let i = 0; i < positions.length; i += 2) {
    const s = Math.sin(t * 1.85 + i * .4);
    if (s > 0) p.spark(positions[i],positions[i+1],'#fff9d6',Math.round(2 * s));
  }
}

export function planet(p: Ink, x: number, y: number, r: number, colors: string[], angle = -.28) {
  p.glow(x,y,r*1.65,colors[0]+'50');
  p.oval(x,y,r*1.83,r*.32,colors[1]+'9a',2,angle);
  p.oval(x,y,r*2.03,r*.38,colors[0]+'ab',.75,angle);
  const c = p.ctx;
  c.save();
  c.beginPath();
  c.arc(x,y,r,0,Math.PI * 2);
  c.clip();
  p.gradient(x-r,y-r,r*2,r*2,...colors);
  p.local(x,y,()=>{
    c.rotate(angle);
    for (const h of [-.58,-.5,-.18,.45,.57,.61]) p.rect(-r,h*r,r*2,h === -.18 ? 3 : 1,'#ffddf13b');
  });
  p.oval(x+r*.4,y+r*.21,r*.96,r*.98,'#34216c48');
  c.restore();
  p.oval(x,y,r,r,colors[0]+'aa',1);
  c.beginPath();
  c.ellipse(x,y,r*1.83,r*.32,angle,0,Math.PI);
  c.lineWidth = 2.3;
  c.strokeStyle = colors[0];
  c.stroke();
}

export function skyline(p: Ink, seed: number, ground: number, high: number, colors: string[]) {
  const r = sequence(seed);
  for (let x = -8; x < 360;) {
    const w = 6 + r(19);
    const y = ground - 8 - r(high);
    const flank = Math.floor(w/3);
    p.rect(x,y,w,ground-y,colors[0]);
    p.rect(x,y,flank,ground-y,colors[1]);
    p.rect(x,y,w,1,colors[2]+'99');
    if (r(2)) {
      p.rect(x+2,y-4,flank,4,colors[0]);
      p.rect(x+3,y-10,1,8,colors[1]);
      p.dot(x+3,y-10,colors[3]);
    }
    for (let yy = y+3; yy < ground-2; yy += 4) {
      if (r(9) === 0) p.rect(x,yy,w,1,colors[2]+'70');
      else for (let xx = x+flank+1; xx < x+w-1; xx += 3) {
        if (!r(3)) p.rect(xx,yy,2,1,colors[2+r(2)]);
      }
    }
    x += w-1+r(4);
  }
}

export function cloud(p: Ink, x: number, y: number, size: number, light: string, shade: string) {
  p.local(x,y,()=>{
    for (const [cx,cy,r] of [[-26,-3,6],[-19,-5,10],[-6,-10,17],[7,-7,14],[18,-4,9],[28,-2,5]]) {
      p.oval(cx,cy,r,r*.83,light);
      p.oval(cx+1,cy+3,r,r*.78,shade);
    }
    p.rect(-39,0,76,3,shade);
    p.rect(-35,3,54,2,shade);
    p.rect(5,6,35,1,shade);
    p.rect(-44,-1,21,1,light);
    p.rect(-18,-5,8,1,light);
  },size);
}

export function gantry(p: Ink, edge: string, shade: string, light: string) {
  p.shape(edge,0,0,360,0,360,12,320,12,310,6,52,6,40,12,0,12);
  for (const right of [false,true]) {
    p.local(right?360:0,0,()=>{
      p.shape(edge,0,0,58,0,10,51,10,208,0,208);
      p.path(shade,3,3,208,3,40,39,4,110,4);
      p.path(light,1,12,71,12,50,28,33);
      p.line(25,23,44,4,shade,5);
      p.rect(64,5,34,2,light);
      p.rect(102,5,6,2,light);
    },1,right);
  }
}

export function plant(p: Ink, x: number, y: number, scale = 1, dark = false) {
  p.local(x,y,()=>{
    const shades = dark ? ['#102137','#21536a','#3e8481'] : ['#174357','#238573','#78d795'];
    for (const [u,v] of [[-14,-29],[13,-35],[1,-42],[-19,-23],[19,-20],[-5,-30],[8,-23]]) {
      p.shape(shades[0],0,-8,u-4,v+8,u,v,u+5,v+5);
      p.shape(shades[1],0,-9,u,v,u+5,v+5);
      p.line(u,v,Math.floor(u*.48),v+8,shades[2]);
    }
    p.shape('#1d1f36',-12,-15,12,-15,8,0,-8,0);
    p.shape('#b95942',-10,-14,10,-14,7,-2,-7,-2);
    p.rect(-11,-14,22,3,'#ffb974');
    p.rect(-6,-10,4,8,'#e77d48');
  },scale);
}

/** Tiny status reflection. It never substitutes for the actual status text. */
export function signal(p: Ink, x: number, y: number, f: Frame) {
  const g = f.gesture;
  if (f.busy || g === 'idle') return;
  const tone = g === 'done' ? '#60f2bb' : g === 'waiting' ? '#ffd475' : '#ff8177';
  p.glow(x,y,18,tone+'4a');
  p.rect(x-8,y-7,17,15,'#121d32');
  p.rect(x-7,y-8,15,17,'#121d32');
  p.rect(x-7,y-6,15,13,tone);
  p.rect(x-6,y-7,13,15,tone);
  p.shape(tone,x-5,y+6,x-5,y+11,x,y+6);
  if (g === 'done') p.path('#112639',2,x-4,y,x-1,y+3,x+4,y-3);
  else if (g === 'waiting') {
    p.path('#162133',2,x-3,y-2,x-2,y-4,x+2,y-4,x+3,y-2,x,y,x,y+1);
    p.dot(x-1,y+3,'#162133',2);
  } else {
    p.rect(x-1,y-4,3,5,'#162133');
    p.rect(x-1,y+3,3,2,'#162133');
  }
}
