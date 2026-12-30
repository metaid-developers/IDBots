import { type Frame, type Ink, type Point } from './ink';

// The three planes, hollow square eyes, ear and launch colors follow public/logo.png.
// Coordinates are relative to the chin. Arms are jointed separately so tools can
// stay planted on a key, a canvas or a mixing console as the head moves.
const outline = '#282330';
const amber = '#feb338';
const shell = '#ffdba0';
const orange = '#f46a21';
const lit = '#fff3c5';

function face(p: Ink, f: Frame) {
  const { gesture: g, time: t, busy } = f;
  const blink = busy && (t % 4.9 < .14 || (t + .28) % 12.7 < .09);
  const down = g === 'read' || g === 'verify';
  p.shape(outline, -24,-40, 9,-49, 24,-42, 24,-9, -11,1, -24,-6);
  p.shape(amber, -22,-39, 9,-47, 22,-41, -11,-32);
  p.shape(orange, -22,-38, -12,-32, -12,-2, -22,-7);
  p.shape(shell, -10,-30, 22,-39, 22,-10, -10,-2);
  p.path(outline, 2, -23,-39, 9,-48, 23,-41, 23,-9, -11,0, -23,-6, -23,-39, -11,-32, 23,-41);
  p.line(-11,-32,-11,-1,outline,2);
  p.line(-20,-39,9,-46,lit);
  p.path('#ff9550',1,-22,-37,-13,-32,-13,-11);
  p.path('#e9a969',1,-9,-3,21,-11,21,-18);
  p.path(lit,1,-8,-28,20,-36,20,-30);
  p.dot(-8,-27,lit,2);
  p.dot(-6,-29,lit,2);
  p.path(outline,2,-20,-24,-15,-21,-15,-16,-20,-18,-20,-24);
  p.rect(-19,-21,2,2,'#ffad4b');
  for (const [x, y] of [[-2,-23],[10,-26]]) {
    if (blink || g === 'idle') {
      p.line(x, y + 4, x + 6, y + 3, outline, 2);
    } else if (g === 'done') {
      p.path(outline, 2, x,y+4,x+2,y+1,x+4,y+1,x+6,y+3);
    } else {
      const dy = down ? 2 : 0;
      p.path(outline, 2, x,y+dy+7,x,y+dy,x+6,y+dy-1,x+6,y+dy+5,x,y+dy+6);
      p.line(x+1, y+dy+2, x+4, y+dy+1, lit);
    }
  }
  if (g === 'done') {
    p.path(outline, 2, 4,-12,6,-10,10,-11,12,-14);
  } else if (g === 'error') {
    p.path(outline, 2, 4,-10,6,-12,10,-13,12,-12);
  } else {
    p.path(outline, 2, 4,-9,4,-12,12,-14,12,-11,4,-9);
  }
}

export function arm(p: Ink, from: Point, to: Point, forward = true) {
  const [sx, sy] = from;
  const [tx, ty] = to;
  const x = tx - sx;
  const y = ty - sy;
  const d = Math.max(1, Math.hypot(x, y));
  // Bend the elbow under the hand; a telescoping actuator extends for long reaches.
  const bend = Math.min(15, Math.sqrt(Math.max(9, 21 * 21 - d * d / 4)));
  const ex = Math.round((sx + tx) / 2 - y / d * bend);
  const ey = Math.round((sy + ty) / 2 + Math.abs(x) / d * bend);
  p.path(outline, 10, sx,sy,ex,ey,tx,ty);
  p.path('#676176', 6, sx,sy,ex,ey,tx,ty);
  p.line(sx,sy,ex,ey,forward ? orange : '#bb5230',7);
  p.line(sx-1,sy-1,ex-1,ey-1,amber,3);
  p.oval(ex,ey,6,6,outline);
  p.oval(ex,ey,4,4,'#887d83');
  p.dot(ex-1,ey-1,amber,2);
  const x1 = ex + (tx - ex) * .36;
  const y1 = ey + (ty - ey) * .36;
  p.line(x1,y1,tx,ty,outline,12);
  p.line(x1,y1,tx,ty,forward ? amber : orange,8);
  p.line(x1,y1-3,tx,ty-3,forward ? lit : amber,2);
  p.rect(tx-5,ty-6,12,12,outline);
  p.rect(tx-3,ty-4,8,8,shell);
  p.rect(tx-3,ty+2,8,2,'#e59042');
  p.rect(tx+1,ty-3,5,2,lit);
  p.rect(tx+2,ty,5,1,outline);
}

export function metabot(p: Ink, f: Frame, x: number, y: number, options: {
  feet?: boolean;
  farHand?: Point;
  visorLight?: string;
} = {}) {
  const { gesture: g, busy, time: t } = f;
  const rise = busy ? Math.round(1.1 * Math.sin(t * 2.8)) : 0;
  const lean = busy ? Math.round(1.6 * Math.sin(t * 1.7)) : 0;
  const tilt = g === 'read' || g === 'verify' || g === 'error' ? 3 : 0;
  if (options.farHand) arm(p, [x + 16,y + 10], options.farHand, false);
  p.local(x,y,()=>{
    if (options.feet) {
      for (const [u,v] of [[-10,2],[9,-2]]) {
        p.rect(u-5,32,11,18+v,outline);
        p.rect(u-3,34,7,14+v,'#79717d');
        p.rect(u-8,43+v,17,12,outline);
        p.rect(u-6,45+v,13,8,orange);
        p.rect(u-7,50+v,24,10,outline);
        p.rect(u-5,51+v,20,6,amber);
        p.rect(u-4,51+v,18,2,lit);
      }
    }
    p.shape(outline,-22,6,9,-3,22,3,22,31,-8,40,-22,33);
    p.shape(orange,-20,8,-9,13,-9,37,-20,31);
    p.shape(amber,-20,6,9,-1,20,3,-8,11);
    p.shape(shell,-6,13,20,6,20,30,-6,37);
    p.path(outline,2,-21,6,-8,12,21,4,21,30,-8,39,-21,32,-21,6);
    p.line(-8,12,-8,38,outline,2);
    p.line(-5,14,19,7,lit);
    p.rect(0,18,12,7,outline);
    p.rect(2,20,8,3,options.visorLight ?? '#60f2e4');
    p.rect(1,28,9,1,'#ba6535');
    p.rect(1,30,9,1,'#ba6535');
    p.rect(-6,-8,17,14,outline);
    p.rect(-4,-5,13,9,'#9a7968');
    p.local(lean+tilt,1+rise+tilt,()=>face(p,f));
  });
}
