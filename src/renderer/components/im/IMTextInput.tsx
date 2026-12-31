import React from 'react';

export function commitIMText(value: string, draft: string | null, commit: (next: string) => void) {
  // Empty string is a deliberate clear. Null means the field was not edited.
  if (draft !== null && draft !== value) commit(draft);
}

// Keep typing local while the previous field's save reloads the store.
// A blur without an edit must never send a stale renderer snapshot.
export function IMTextInput({ value, commit, ...props }: {
  value: string;
  type: 'text' | 'password';
  className: string;
  placeholder: string;
  commit: (next: string) => void;
}) {
  const [draft, setDraft] = React.useState<string | null>(null);
  return <input {...props} value={draft ?? value}
    onChange={event => setDraft(event.currentTarget.value)}
    onKeyDown={event => {
      if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
        event.preventDefault();
        event.currentTarget.blur();
      }
    }}
    onBlur={() => {
      setDraft(null);
      commitIMText(value, draft, commit);
    }}
  />;
}
