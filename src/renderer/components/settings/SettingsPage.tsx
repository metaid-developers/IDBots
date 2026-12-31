import React from 'react';

export type DraftTab = 'general' | 'model' | 'shortcuts';

export function isSettingsEditor(tab: string): boolean {
  return tab === 'general' || tab === 'model' || tab === 'shortcuts' || tab === 'coworkSandbox';
}

// Management panels own their actions. They must never be descendants of
// the preferences form, even when another page has a draft. In particular,
// Enter in the archive search field must not click the default submitter.
export function SettingsPage({ tab, children, editor, pending, reviewLabel, onReview }: {
  tab: string;
  children: React.ReactNode;
  editor: (content: React.ReactNode) => React.ReactNode;
  pending: { key: DraftTab; label: string }[];
  reviewLabel: string;
  onReview: (tab: DraftTab) => void;
}) {
  if (isSettingsEditor(tab)) return <>{editor(children)}</>;
  return <>
    {children}
    {pending.length > 0 && (
      <div className="settings-footer settings-pending">
        <span className="settings-save-hint">{reviewLabel}</span>
        {pending.map(({ key, label }) => (
          <button key={key} type="button" className="settings-action" onClick={() => onReview(key)}>
            {label}
          </button>
        ))}
      </div>
    )}
  </>;
}
