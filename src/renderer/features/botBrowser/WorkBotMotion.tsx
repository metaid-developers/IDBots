import React, { useEffect, useRef, useState } from 'react';
import { PauseIcon, PlayIcon } from '@heroicons/react/24/solid';
import { directCanvas } from './workBotWorld/player';
import { HEIGHT, WIDTH, resting, type Gesture, type Worksite } from './workBotWorld/scenery';

export type WorkBotScene = Gesture;

interface WorkBotMotionProps {
  site: Worksite;
  scene: WorkBotScene;
  active: boolean;
  zh: boolean;
}

// The transcript may stream hundreds of updates during a single operation.
// Preserve the physical clock, the set and the user's pause through all of them.
export default React.memo(function WorkBotMotion({ site, scene, active, zh }: WorkBotMotionProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const player = useRef<ReturnType<typeof directCanvas>>(null);
  const [paused, setPaused] = useState(false);
  const playing = active && !resting(scene);
  const running = playing && !paused;
  const initial = useRef({site, gesture: scene, active: running});
  useEffect(() => {
    if (!canvas.current) return;
    const view = directCanvas(canvas.current, initial.current);
    player.current = view;
    return () => { view?.dispose(); player.current = null; };
  }, []);
  useEffect(() => { player.current?.update({site, gesture: scene, active: running}); }, [site, scene, running]);

  const label = paused ? (zh ? '继续播放动画' : 'Resume animation')
    : (zh ? '仅暂停动画' : 'Pause animation only');
  const Icon = paused ? PlayIcon : PauseIcon;
  return (
    <div className="workbot-motion" data-site={site} data-scene={scene} data-running={running}>
      <canvas ref={canvas} width={WIDTH} height={HEIGHT} aria-hidden="true" />
      {playing && (
        <button type="button" className="workbot-motion-control" aria-label={label} title={label}
          onClick={() => setPaused(value => !value)}>
          <Icon className="h-4 w-4" aria-hidden="true" />
        </button>
      )}
    </div>
  );
});
