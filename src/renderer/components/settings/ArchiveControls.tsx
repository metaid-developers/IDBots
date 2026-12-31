import React from 'react';
import { ArchiveBoxIcon, MagnifyingGlassIcon } from '@heroicons/react/24/outline';
import ThemedSelect from '../ui/ThemedSelect';

export type ArchiveSection = 'chats' | 'groupTasks' | 'a2a';

export function ArchiveControls({ section, onSection, labels, bots, botId, onBot,
  filterReset, searchRef, query, onQuery, inMessages, onInMessages }: {
  section: ArchiveSection;
  onSection: (section: ArchiveSection) => void;
  filterReset: number;
  searchRef?: React.Ref<HTMLInputElement>;
  labels: Record<ArchiveSection | 'group' | 'filter' | 'all' | 'search' | 'inMessages', string>;
  bots: { id: number; name: string }[];
  botId: number | null;
  onBot: (id: number | null) => void;
  query: string;
  onQuery: (value: string) => void;
  inMessages: boolean;
  onInMessages: (value: boolean) => void;
}) {
  const filterId = React.useId();
  return <>
    <div className="archive-toolbar">
      <div role="group" aria-label={labels.group} className="archive-sections">
        {(['chats', 'groupTasks', 'a2a'] as const).map(key => (
          <button key={key} type="button" aria-pressed={section === key} onClick={() => onSection(key)}>
            {labels[key]}
          </button>
        ))}
      </div>
      {section === 'chats' && (
        <div className="settings-select" data-testid="archived-bot-filter-trigger">
          {/* The filter name stays fixed when the selection returns to "All bots". */}
          <label className="sr-only" htmlFor={filterId}>{labels.filter}</label>
          {/* Electron caches the old accessible value after an external clear.
              Refresh only this trigger on reset. Normal selection keeps focus. */}
          <ThemedSelect key={filterReset} id={filterId} value={String(botId ?? '')}
            onChange={id => onBot(id ? Number(id) : null)}
            options={[{ value: '', label: labels.all }, ...bots.map(bot => ({ value: String(bot.id), label: bot.name }))]}
          />
        </div>
      )}
    </div>
    {section === 'chats' && (
      <div className="archive-search">
        <label>
          <MagnifyingGlassIcon aria-hidden="true" />
          <input ref={searchRef} type="search" value={query} placeholder={labels.search} aria-label={labels.search}
            onChange={event => onQuery(event.currentTarget.value)}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Enter') event.preventDefault();
              if (event.key === 'Escape' && query) {
                event.stopPropagation();
                event.preventDefault();
                onQuery('');
              }
            }}
          />
        </label>
        <label>
          <input type="checkbox" checked={inMessages} onChange={event => onInMessages(event.currentTarget.checked)} />
          {labels.inMessages}
        </label>
      </div>
    )}
  </>;
}

export function ArchiveEmpty({ message, action, filtered }: {
  message: string;
  action?: { label: string; run: () => void };
  filtered?: boolean;
}) {
  const Icon = filtered ? MagnifyingGlassIcon : ArchiveBoxIcon;
  return <div className="archive-empty">
    <Icon aria-hidden="true" />
    <p role="status">{message}</p>
    {action && <button type="button" className="settings-action" onClick={action.run}>{action.label}</button>}
  </div>;
}
