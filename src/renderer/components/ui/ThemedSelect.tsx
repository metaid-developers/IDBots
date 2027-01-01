import React, { useState, useRef, useEffect } from 'react';
import { selectKey, selectPlacement } from './themedSelectBehavior';
import { ChevronDownIcon, CheckIcon } from '@heroicons/react/24/outline';

interface ThemedSelectProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
  className?: string;
  label?: string;
  compact?: boolean;
}

const ThemedSelect: React.FC<ThemedSelectProps> = ({
  id,
  value,
  onChange,
  options,
  className = '',
  label,
  compact = false,
}) => {
  const [position, setPosition] = useState<ReturnType<typeof selectPlacement> | null>(null);
  const [cursor, setCursor] = useState(0);
  const list = useRef<HTMLUListElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const listId = React.useId();
  const active = Math.min(cursor, options.length - 1);
  const selectedOption = options.find(option => option.value === value);

  const open = () => {
    const rect = trigger.current?.getBoundingClientRect();
    if (!rect || !options.length) return;
    setCursor(Math.max(0, options.findIndex(option => option.value === value)));
    setPosition(selectPlacement(rect, window.innerWidth, window.innerHeight, options.length));
  };

  useEffect(() => {
    if (!position) return;
    const close = () => setPosition(null);
    const onScroll = (event: Event) => {
      if (event.target !== list.current) close();
    };
    const onPointerDownOutside = (event: MouseEvent) => {
      if (!container.current?.contains(event.target as Node | null)) close();
    };
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', close);
    window.addEventListener('blur', close);
    document.addEventListener('mousedown', onPointerDownOutside, true);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('blur', close);
      document.removeEventListener('mousedown', onPointerDownOutside, true);
    };
  }, [position]);

  useEffect(() => {
    const node = list.current?.children[active];
    if (position && node) node.scrollIntoView({ block: 'nearest' });
  }, [position, active]);

  const choose = (next: string) => {
    setPosition(null);
    onChange(next);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
    if (!position) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        open();
      }
      return;
    }
    const action = selectKey(event.key, active, options.length);
    if (action === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    if (action === 'close') setPosition(null);
    else if (action === 'commit') choose(options[active].value);
    else setCursor(action);
  };

  return (
    <div className="relative">
      <div className="flex items-center space-x-3">
        {label && (
          <label htmlFor={id} className="text-sm font-medium dark:text-claude-darkText text-claude-text whitespace-nowrap">
            {label}
          </label>
        )}
        <div
          ref={container}
          className="flex-1"
          onBlur={(event) => {
            if (!container.current?.contains(event.relatedTarget as Node | null)) {
              setPosition(null);
            }
          }}
        >
          <button
            id={id}
            type="button"
            ref={trigger}
            role="combobox"
            onClick={() => position ? setPosition(null) : open()}
            onKeyDown={onKeyDown}
            aria-controls={position ? listId : undefined}
            aria-activedescendant={position && active >= 0 ? listId + '-' + active : undefined}
            className={`flex items-center justify-between w-full gap-1.5 rounded-[var(--shape-radius-sm)] border dark:border-claude-darkBorder border-claude-border dark:bg-claude-darkSurface bg-claude-surface dark:text-claude-darkText text-claude-text transition-colors hover:border-claude-accent/60 ${compact ? 'px-2 py-1.5 text-xs' : 'px-3 py-2 text-sm'} ${className}`}
            aria-haspopup="listbox"
            aria-expanded={!!position}
          >
            <span>{selectedOption?.label || value}</span>
            <ChevronDownIcon className="w-4 h-4 ml-2" />
          </button>

          {position && (
            <div
              tabIndex={-1}
              className="fixed z-40 rounded-xl border dark:border-claude-darkBorder border-claude-border dark:bg-claude-darkSurface bg-claude-surface shadow-2xl p-1 popover-enter outline-none"
              style={{ top: position.top, bottom: position.bottom, left: position.left, width: position.width }}
            >
              <ul ref={list} id={listId} role="listbox" aria-labelledby={id}
                className="overflow-auto overscroll-contain text-xs" style={{ maxHeight: position.maxHeight }}>
                {options.map((option, index) => {
                  const selected = option.value === value;
                  return (
                    <li
                      id={listId + '-' + index}
                      key={option.value}
                      className={`flex cursor-pointer select-none items-center justify-between gap-2 ${index === active ? 'outline outline-1 -outline-offset-1 outline-claude-accent/70' : ''} rounded-[var(--shape-radius-sm)] px-2 py-1.5 transition-colors ${
                        selected
                          ? 'bg-claude-accent/10 dark:text-claude-darkText text-claude-text'
                          : 'dark:text-claude-darkTextSecondary text-claude-textSecondary hover:bg-claude-surfaceHover dark:hover:bg-claude-darkSurfaceHover'
                      }`}
                      role="option"
                      aria-selected={selected}
                      onMouseDown={event => event.preventDefault()}
                      onClick={() => choose(option.value)}
                    >
                      <span className={`truncate ${selected ? 'font-medium' : ''}`}>{option.label}</span>
                      {selected && <CheckIcon className="h-3.5 w-3.5 text-claude-accent flex-shrink-0" />}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default ThemedSelect;
