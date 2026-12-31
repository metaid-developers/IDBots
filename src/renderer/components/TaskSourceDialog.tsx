import React, { useEffect, useRef } from 'react';
import { tabBoundary } from './activityCenter/centerWindow';

/** Keep a nested confirmation's focus and Escape within its own controls. */
const TaskSourceDialog: React.FC<React.PropsWithChildren<{
  label: string;
  className: string;
  onDismiss?: () => void;
}>> = ({ label, className, children, onDismiss }) => {
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement;
    if (!dialog.current?.contains(previous)) dialog.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const panel = dialog.current;
      if (!panel || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      if (event.key === 'Escape') {
        event.stopPropagation();
        event.preventDefault();
        onDismiss?.();
      }
      if (event.key === 'Tab') {
        const controls = Array.from(panel.querySelectorAll<HTMLElement>(
          'button:enabled, input:enabled, select:enabled, textarea:enabled, a[href], [tabindex="0"]',
        )).filter(node => node.tabIndex >= 0 && node.getClientRects().length > 0);
        const active = document.activeElement;
        const next = tabBoundary<HTMLElement>(active instanceof HTMLElement && panel.contains(active) ? active : panel,
          panel, controls, event.shiftKey);
        if (next) {
          event.stopPropagation();
          event.preventDefault();
          next.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onDismiss]);

  return (
    <div className={className} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} ref={dialog}
      onClick={event => {
        event.stopPropagation();
        onDismiss?.();
      }}>
      {children}
    </div>
  );
};

export default TaskSourceDialog;
