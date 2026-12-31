import type { AgentNotificationChangedEvent } from '../types/notification';

export type NotificationCue = 'reminder' | 'decision';
const preference = 'idbots.notification.foregroundSounds.v1';

export function soundsEnabled(): boolean {
  try { return localStorage.getItem(preference) === 'on'; }
  catch { return false; }
}

export function saveSounds(enabled: boolean): boolean {
  try {
    localStorage.setItem(preference, enabled ? 'on' : 'off');
    return true;
  } catch { return false; }
}

let current: HTMLAudioElement | undefined;

export async function playCue(cue: NotificationCue): Promise<boolean> {
  try {
    current?.pause();
    const sound = new Audio('./notification-sounds/' + cue + '.wav');
    current = sound;
    sound.volume = 0.65;
    await sound.play();
    return true;
  } catch {
    // Muted devices and autoplay restrictions never block the visible alert.
    return false;
  }
}

// One listener per desktop. Keep the burst window across view changes. The
// database already rejects repeated event IDs before emitting insertedType.
export function createCueGate() {
  let last = -Infinity;
  return (event: AgentNotificationChangedEvent, active: boolean, now: number): NotificationCue | null => {
    if (!active || now - last < 4000) return null;
    const type = event.insertedType;
    const cue = type === 'scheduled.reminder' ? 'reminder'
      : type === 'decision.enqueued' || type === 'longterm.waiting_owner' ? 'decision' : null;
    if (cue) last = now;
    return cue;
  };
}

/** Subscribe once for the lifetime of the main desktop workspace. */
export function listenForNotificationSounds() {
  const cueFor = createCueGate();
  return window.electron.notification.onChanged(event => {
    const active = !document.hidden && document.hasFocus()
      && document.body.dataset.notificationCenterOpen !== 'true' && soundsEnabled();
    const cue = cueFor(event, active, performance.now());
    if (cue) void playCue(cue);
  });
}
