import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import WorkBotMotion, {type WorkBotScene} from '../src/renderer/features/botBrowser/WorkBotMotion';

import { createPainter, settings, type Worksite } from '../src/renderer/features/botBrowser/workBotWorld/scenery';
import { directCanvas } from '../src/renderer/features/botBrowser/workBotWorld/player';

// Exercise the real scene code without an Electron window or a native canvas dependency.
function traceCanvas() {
  const trace: string[] = [];
  let depth = 0;
  const context = new Proxy({} as CanvasRenderingContext2D, {
    get(_target, method) {
      if (method === 'canvas') return {};
      return (...args: unknown[]) => {
        if (method === 'save') depth++;
        if (method === 'restore') depth--;
        assert.ok(depth >= 0);
        assert.ok(!args.some(n => typeof n === 'number' && !Number.isFinite(n)));
        trace.push([String(method), ...args].join(' '));
        return { addColorStop() {} };
      };
    },
  });
  return { context, trace, depth: () => depth };
}

test('different work uses different sets and actions, with a cached backdrop and balanced drawing state', () => {
  const art = traceCanvas();
  const scene = traceCanvas();
  const paint = createPainter(art.context, scene.context);
  const sets = new Set<string>();
  const scenes = new Set<string>();
  for (const site of Object.keys(settings) as Worksite[]) {
    art.trace.length = scene.trace.length = 0;
    paint(site, 'working', 1.2);
    assert.equal(scene.trace[0], 'fillRect 0 0 360 208', 'a new set must cover the previous scene before compositing: ' + site);
    sets.add(scene.trace.join('|'));
    const first = art.trace.join('|');
    scenes.add(first);
    art.trace.length = scene.trace.length = 0;
    paint(site, 'working', 2.3);
    assert.notEqual(art.trace.join('|'), first, site);
    assert.equal(scene.trace.length, 0, site);
    for (const gesture of ['idle','waiting','error','done'] as const) paint(site, gesture, 2.3);
    assert.equal(art.depth(), 0);
    assert.equal(scene.depth(), 0);
    assert.equal(scene.trace.length, 0, 'ending a job must not replace its setting');
  }
  assert.equal(sets.size, Object.keys(settings).length);
  assert.equal(scenes.size, Object.keys(settings).length);
});

test('the animation clock suspends offscreen, on pause, for reduced motion, at rest and after unmount', () => {
  const art = traceCanvas();
  const plate = traceCanvas();
  const changes = new Map<string, () => void>();
  const listeners = {
    addEventListener: (event: string, fn: () => void) => changes.set(event, fn),
    removeEventListener: (event: string) => changes.delete(event),
  };
  const doc = { ...listeners, hidden:false, createElement: () => ({getContext: () => plate.context}) };
  const motion = { ...listeners, matches:false };
  const raf = new Map<number, FrameRequestCallback>();
  let counter = 0;
  let visibility: (rows: { isIntersecting: boolean }[]) => void;
  let disconnected = false;
  const globals = {
    window: {matchMedia: () => motion}, document: doc,
    requestAnimationFrame: (f: FrameRequestCallback) => { raf.set(++counter,f); return counter; },
    cancelAnimationFrame: (id: number) => raf.delete(id),
    IntersectionObserver: class {
      constructor(fn: typeof visibility) { visibility=fn; }
      observe() {}
      disconnect() { disconnected=true; }
    },
  };
  const saved = Object.keys(globals).map(k => [k, Object.getOwnPropertyDescriptor(globalThis,k)] as const);
  try {
    Object.assign(globalThis,globals);
    const live = { site:'film', gesture:'working', active:true } as const;
    const canvas = {getContext: () => art.context} as unknown as HTMLCanvasElement;
    const clock = directCanvas(canvas,live)!;
    assert.equal(raf.size,0);
    visibility!([{isIntersecting:true}]);
    art.trace.length=0;
    for(const time of [0,17,33,50,67,84]) {
      assert.equal(raf.size,1);
      const [id,cb]=[...raf][0];
      raf.delete(id);
      cb(time);
    }
    assert.equal(art.trace.filter(line => line.startsWith('drawImage ')).length,1);
    clock.update({...live,active:false});
    assert.equal(raf.size,0);
    clock.update(live);
    doc.hidden=true;
    changes.get('visibilitychange')!();
    assert.equal(raf.size,0);
    doc.hidden=false;
    changes.get('visibilitychange')!();
    assert.equal(raf.size,1);
    motion.matches=true;
    changes.get('change')!();
    assert.equal(raf.size,0);
    motion.matches=false;
    changes.get('change')!();
    assert.equal(raf.size,1);
    visibility!([{isIntersecting:false}]);
    assert.equal(raf.size,0);
    visibility!([{isIntersecting:true}]);
    for(const gesture of ['idle','done','waiting','error'] as const) {
      clock.update({...live,gesture});
      assert.equal(raf.size,0);
      clock.update(live);
      assert.equal(raf.size,1);
    }
    clock.dispose();
    assert.equal(raf.size,0);
    assert.equal(changes.size,0);
    assert.equal(disconnected,true);
  } finally {
    for(const [key,desc] of saved) {
      if(desc) Object.defineProperty(globalThis,key,desc);
      else Reflect.deleteProperty(globalThis,key);
    }
  }
});

test('workbench scene artwork never loops in terminal and waiting states', () => {
  const scenes: WorkBotScene[] = ['idle','read','verify','research','run','make','working','error','waiting','done'];

  for (const scene of scenes) {
    const expected = !['idle','done','waiting','error'].includes(scene);
    const render = (active:boolean)=>renderToStaticMarkup(createElement(WorkBotMotion,{scene,active,site:'engineering',zh:false}));
    const html = render(true);
    assert.ok(html.includes('data-running="' + expected + '"'));
    assert.ok(render(false).includes('data-running="false"'));
    assert.ok(html.includes('aria-hidden="true"'));
    assert.ok(html.includes('data-scene="' + scene + '"'));
    assert.ok(html.includes('data-site="engineering"'));
    assert.equal(html.includes('Pause animation only'), expected);
  }
});
