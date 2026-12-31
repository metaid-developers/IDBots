import { type Frame, type Ink } from './ink';
import { arm, metabot } from './metabot';
import { plant, signal, skyline, stars, twinkle } from './horizon';

const navy = '#101d3e';
const mint = '#79f7ec';

// A rooftop usability lab. The two devices display a synthetic responsive
// layout. The painter has no access to the actual page, clicks, text or URL.
export function background(p: Ink) {
  p.gradient(0, 0, 360, 141, '#171745', '#644681', '#f37a78', '#ffc889');
  stars(p, 191, 72, 92);
  p.glow(80, 66, 62, '#ffb77695');
  p.oval(80, 65, 29, 29, '#ffdf9a');
  for (let row = 0; row < 5; row++) p.rect(49, 67 + row * 6, 62, 1 + row, '#ee8c78');
  p.shape('#a4557b', 0, 84, 30, 59, 51, 81, 68, 77, 106, 99, 146, 65, 197, 98, 360, 63, 360, 135, 0, 135);
  skyline(p, 187, 123, 37, ['#5f426d', '#975479', '#f0968d', '#fac185']);
  skyline(p, 61, 142, 41, ['#322d57', '#533467', '#8c6b9d', '#fdaf92']);
  for (const x of [8, 122, 259, 348]) {
    p.rect(x, 0, 5, 132, '#191936');
    p.rect(x + 5, 0, 1, 131, '#cc82af');
  }
  p.rect(0, 122, 360, 7, '#231e41');
  p.rect(0, 122, 360, 2, '#c3739e');
  p.path('#111631', 15, 0, 86, 15, 42, 45, 17, 107, 3, 254, 3, 316, 17, 346, 42, 360, 86);
  p.path('#554879', 2, 0, 86, 15, 42, 45, 17, 107, 3, 254, 3, 316, 17, 346, 42, 360, 86);
  p.line(49, 22, 92, 12, '#ffbb9c', 2);
  p.line(269, 12, 311, 22, '#ffbb9c', 2);
  p.gradient(0, 130, 360, 78, '#1b1b3e', '#0e132b');
  // Bevelled glass desk, projection wells and cable trays.
  p.shape('#3e416b', 40, 130, 321, 130, 360, 176, 0, 176);
  p.shape('#252c53', 41, 132, 320, 132, 350, 171, 7, 171);
  for (let i = 0; i < 6; i++) p.line(51 + i * 52, 132, 22 + i * 63, 171, '#3e4063');
  p.rect(0, 176, 360, 3, '#0e142d');
  p.rect(0, 179, 360, 2, '#637399');
  p.rect(14, 179, 122, 2, '#8fe8eb');
  p.path('#394165', 3, 23, 184, 34, 198, 177, 198, 191, 184, 334, 184);
  for (let i = 0; i < 15; i++) p.rect(43 + i * 6, 186, 3, 6, '#333759');
  for (const x of [138, 146, 154, 162]) p.rect(x, 188, 5, 2, '#f59386');
  p.oval(211, 141, 65, 10, navy);
  p.oval(211, 140, 54, 7, '#5daaca', 1);
  p.oval(211, 140, 47, 5, '#2c5078');
  p.oval(211, 140, 39, 2, mint);
  p.oval(300, 150, 31, 7, navy);
  p.oval(300, 148, 23, 4, mint, 1);
  p.oval(300, 148, 17, 2, '#83c7f8');
  p.glow(218, 120, 75, '#53eeff45');
  p.glow(303, 131, 39, '#a989ff48');
  plant(p, 18, 152, .96, true);
  p.oval(85, 152, 39, 7, '#171737');
}

// The desktop and phone show the same graphic, reflowed by the viewport.
function sample(p: Ink, x: number, y: number, scale: number) {
  p.local(x, y, () => {
    p.gradient(0, 0, 51, 45, '#5c47bd', '#ff86a0', '#ffc289');
    p.oval(32, 16, 9, 9, '#ffedae');
    p.spark(11, 7, '#ffe2f3', 2);
    p.shape('#6347ab', 0, 28, 13, 13, 30, 28, 42, 20, 51, 29, 51, 45, 0, 45);
    p.shape('#342f78', 0, 33, 10, 24, 23, 32, 41, 25, 51, 34, 51, 45, 0, 45);
    p.rect(0, 35, 51, 10, '#4568ae');
    p.rect(11, 38, 23, 1, '#95bffc');
    p.rect(20, 41, 21, 1, '#eaa7ce');
  }, scale);
}

function devices(p: Ink, f: Frame) {
  const { time: t, busy, gesture } = f;
  const checking = busy && gesture === 'read';
  const press = busy && gesture === 'verify';
  const lift = busy ? Math.round(Math.sin(t * 1.8) * 2) : 0;
  p.shape('#6edfea28', 154, 114, 268, 114, 231, 141, 186, 141);
  p.shape('#bc93ff28', 277, 129, 321, 129, 313, 148, 286, 148);
  p.local(150, 33 + lift, () => {
    for (const offset of [11, 6]) {
      p.rect(offset, -offset, 120, 85, '#224b7980');
      p.path('#7ef2e994', 1, offset, 0, offset, -offset, 120 + offset, -offset, 120 + offset, 85 - offset, 120, 85 - offset);
    }
    p.rect(-2, -2, 124, 89, navy);
    p.rect(0, 0, 120, 85, mint);
    p.rect(1, 1, 118, 83, '#113560');
    p.rect(1, 1, 118, 12, '#20628a');
    for (const [i, color] of ['#ff8d93', '#ffdd8f', mint].entries()) p.dot(6 + i * 5, 6, color, 3);
    p.rect(25, 5, 69, 4, '#89c8d7');
    p.rect(8, 20, 104, 57, '#15224b');
    sample(p, 13, 26, 1);
    p.rect(72, 28, 29, 4, '#ade9ff');
    for (const [i, w] of [34, 29, 19].entries()) p.rect(72, 39 + i * 4, w, 2, '#588aba');
    p.rect(72, 56, 31, 12, press ? '#ffcb7d' : mint);
    p.path(navy, 2, 84, 62, 91, 62, 88, 59);
    p.line(91, 62, 88, 65, navy, 2);
    if (checking) {
      const y = 21 + Math.round((t * 30) % 54);
      p.rect(7, y - 5, 106, 6, '#61e3fe39');
      p.rect(7, y, 106, 1, '#b5fdff');
    }
    const x = press ? 95 : 88 + (busy ? Math.round(11 * Math.cos(t * 1.5)) : 0);
    const y = press ? 63 : 61 + (busy ? Math.round(Math.sin(t * 2) * 9) : 0);
    if (press) {
      const radius = 4 + t * 14 % 13;
      p.oval(x, y, radius, radius, '#ffda87', 1);
    }
    p.shape(navy, x - 2, y - 3, x + 14, y + 9, x + 8, y + 10, x + 11, y + 16, x + 6, y + 18, x + 3, y + 12, x - 2, y + 16);
    p.shape('#fff6d8', x, y, x + 10, y + 8, x + 6, y + 8, x + 9, y + 15, x + 7, y + 16, x + 4, y + 10, x, y + 13);
  });
  p.local(279, 57 - lift, () => {
    p.rect(-2, -2, 44, 81, navy);
    p.rect(0, 0, 40, 77, '#dbaaff');
    p.rect(2, 2, 36, 73, '#1c2856');
    p.rect(16, 5, 8, 2, '#9479ca');
    sample(p, 5, 10, .59);
    p.rect(6, 41, 19, 3, '#c5dcff');
    for (const [i, w] of [27, 24].entries()) p.rect(6, 48 + 4 * i, w, 2, '#7886bc');
    p.rect(6, 59, 28, 8, press ? '#ffcb7d' : '#cfa1ff');
    p.rect(14, 71, 12, 1, '#f0baff');
  });
}

export function foreground(p: Ink, f: Frame) {
  const { time: t, busy, gesture } = f;
  twinkle(p, t, [38, 38, 110, 24, 304, 33, 133, 63]);
  if (busy) {
    const echo = (t * .58) % 1;
    const light = Math.round(170 * Math.sin(echo * Math.PI)).toString(16).padStart(2, '0');
    p.oval(211, 140, 14 + echo * 36, 2 + echo * 5, '#a5fffa' + light, 1);
  }
  devices(p, f);
  const tapping = busy && gesture === 'verify';
  const reach = busy ? Math.round(Math.sin(1.8 * t) * 6) : 0;
  p.glow(84, 106, 57, '#ffd48247');
  metabot(p, f, 85, 111, { farHand: [132 + reach, tapping ? 114 : 129], visorLight: mint });
  // The near hand follows a finger-operated projection pad on the desk.
  p.shape(navy, 84, 143, 143, 139, 169, 161, 102, 167);
  p.path('#68d6e7', 1, 84, 143, 143, 139, 169, 161, 102, 167, 84, 143);
  const dx = 131 + reach;
  p.oval(dx, 154, 16, 5, '#3e8eae', 1);
  p.oval(dx, 154, 9, 3, mint, 1);
  const dy = busy ? Math.round(Math.sin(t * 2) * 2) : 0;
  arm(p, [69, 124], [111 + reach, 140 + dy]);
  p.line(114 + reach, 133 + dy, dx, 153, '#151531', 5);
  p.line(114 + reach, 133 + dy, dx, 153, '#c3e9ff', 2);
  p.glow(dx, 153, 11, '#45efff79');
  p.dot(dx, 152, '#eaffff', 3);
  signal(p, 119, 63, f);
}
