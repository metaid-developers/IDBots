import { HEIGHT, WIDTH, Ink, type Frame, type Gesture, resting } from './ink';
import * as engineering from './engineering';
import * as interaction from './interaction';
import * as exchange from './exchange';
import * as atelier from './atelier';
import * as film from './film';
import * as observatory from './observatory';
import * as archive from './archive';
import * as audio from './audio';
import * as dock from './dock';
import * as data from './data';
import * as network from './network';
import * as market from './market';
import * as post from './post';

interface Setting {
  background(p: Ink): void;
  foreground(p: Ink, frame: Frame): void;
}

export const settings = {
  engineering, interaction, exchange, atelier, film, observatory, archive, audio, dock, data, network, market, post,
} satisfies Record<string, Setting>;

export type Worksite = keyof typeof settings;
export type { Gesture };
export { HEIGHT, WIDTH, resting };

export const siteNames: Record<Worksite, [string, string]> = {
  engineering: ['Code lab', '开发机房'],
  interaction: ['Interaction lab', '交互实验室'],
  exchange: ['Holographic meeting room', '全息协作厅'],
  atelier: ['Sky atelier', '浮岛画室'],
  film: ['Editing suite', '剪辑室'],
  observatory: ['Observatory', '星图观测台'],
  archive: ['Reading room', '档案馆'],
  data: ['Data lab', '数据室'],
  audio: ['Mixing studio', '混音室'],
  dock: ['Skyport', '空港工作台'],
  post: ['Orbital post office', '星际邮局'],
  market: ['Market lookout', '行情瞭望台'],
  network: ['MetaWeb relay', 'MetaWeb 中继站'],
};

// All layers share one logical viewport. Cache scenery per mounted player. Neither
// the canvas nor the cache receives chat, file contents, identities or URLs.
export function createPainter(
  target: CanvasRenderingContext2D,
  backdrop: CanvasRenderingContext2D,
) {
  const surface = new Ink(target);
  const art = new Ink(backdrop);
  let last: Worksite | undefined;
  return (site: Worksite, gesture: Gesture, time: number) => {
    const setting: Setting = settings[site];
    if (last !== site) {
      // source-over would otherwise retain fragments of the preceding room
      // underneath transparent gaps and accumulate glow on every repaint.
      art.rect(0, 0, WIDTH, HEIGHT, '#101832');
      setting.background(art);
      last = site;
    }
    target.drawImage(backdrop.canvas, 0, 0);
    setting.foreground(surface, { time, gesture, busy: !resting(gesture) });
  };
}
