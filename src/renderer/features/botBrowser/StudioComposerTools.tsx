import React, { useId } from 'react';

interface StudioComposerToolsProps {
  language: 'zh' | 'en';
  // null hides the switch when this turn isn't eligible.
  localAcceptance: boolean | null;
  onToggle: () => void;
  children: React.ReactNode;
}

export function StudioComposerTools({ language, localAcceptance, onToggle, children }: StudioComposerToolsProps) {
  const description = useId();
  const label = language === 'zh' ? '授权 Twin 验收' : 'Let Twin sign off';
  const help = language === 'zh'
    ? '仅本次新任务。Twin 代你验收本地静态 HTML 终稿，不含对外操作。'
    : 'For this new task only, Twin can review and accept the final local static HTML report on your behalf. No external actions.';

  return (
    <>
      <div className="flex flex-wrap items-center justify-end gap-1 pb-1.5">
        {localAcceptance !== null && (
          <button
            type="button"
            role="switch"
            aria-checked={localAcceptance}
            aria-describedby={description}
            title={help}
            onClick={onToggle}
            className="non-draggable mr-auto inline-flex h-[28px] shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs text-content-secondary transition-colors hover:bg-hover hover:text-content-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-content-secondary aria-checked:text-content-primary"
          >
            <span aria-hidden="true" className={`inline-flex h-[14px] w-[24px] items-center rounded-full p-[2px] transition-colors ${
              localAcceptance ? 'bg-brand' : 'bg-slate-500/90 dark:bg-slate-500'
            }`}>
              <span className={`size-[10px] rounded-full motion-safe:transition-transform ${
                localAcceptance ? 'translate-x-[10px] bg-claude-accentInk' : 'bg-white'
              }`} />
            </span>
            {label}
          </button>
        )}
        <div className="flex min-w-0 items-center gap-0.5">{children}</div>
      </div>
      {localAcceptance !== null && (
        <p id={description} role={localAcceptance ? 'status' : undefined}
          className={localAcceptance ? 'mb-2 px-2 text-pretty text-xs text-content-secondary' : 'sr-only'}>
          {help}
        </p>
      )}
    </>
  );
}
