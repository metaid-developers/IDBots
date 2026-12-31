import React from 'react';
import { SpeakerWaveIcon, PlayIcon } from '@heroicons/react/24/outline';
import {
  buildMetaBotToggleViewModel, METABOT_ROW_ICON_CLASS, METABOT_ROW_TITLE_CLASS, METABOT_ROW_HINT_CLASS,
} from '../metabots/metaBotCardPresentation.js';
import { soundsEnabled, saveSounds, playCue, type NotificationCue } from '../../services/notificationSounds';

export function NotificationSoundSettings({ zh }: { zh: boolean }) {
  const [enabled, setEnabled] = React.useState(soundsEnabled);
  const [error, setError] = React.useState('');
  const toggle = buildMetaBotToggleViewModel({enabled, disabled: false});
  const label = zh ? '前台提示音' : 'In-app sounds';
  const preview = async (cue: NotificationCue) => {
    const ok = await playCue(cue);
    setError(ok ? '' : zh ? '暂时无法播放提示音' : 'Could not play this sound.');
  };
  return <div data-settings-notification-sounds>
    <div className="flex items-center gap-2">
      <SpeakerWaveIcon className={METABOT_ROW_ICON_CLASS} aria-hidden />
      <span className={METABOT_ROW_TITLE_CLASS}>{label}</span>
      <button type="button" role="switch" aria-checked={enabled} aria-label={label}
        className={toggle.trackClass + ' ml-auto'} onClick={() => {
          if (!saveSounds(!enabled)) return setError(zh ? '未能保存设置' : 'Could not save this setting.');
          setEnabled(!enabled);
          setError('');
        }}>
        <span className={toggle.knobClass}/>
      </button>
    </div>
    <p className={METABOT_ROW_HINT_CLASS}>{zh
      ? '仅在使用本窗口时播放。后台通知由系统控制。'
      : 'Only in the active window. System settings control background alerts.'}</p>
    <div className="mt-2 flex flex-wrap items-center gap-2">
      {(['reminder','decision'] as const).map(cue =>
        <button type="button" key={cue}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs text-content-primary hover:bg-hover"
          onClick={() => void preview(cue)}>
          <PlayIcon className="h-3.5 w-3.5" aria-hidden />
          {cue === 'reminder' ? (zh ? '试听到点提醒' : 'Preview reminder') : (zh ? '试听待拍板' : 'Preview decision')}
        </button>)}
    </div>
    {error && <small role="status">{error}</small>}
  </div>;
}
