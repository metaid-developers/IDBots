import React from 'react';
import { CheckIcon, QuestionMarkCircleIcon } from '@heroicons/react/24/outline';
import type { ThemeType } from '../../services/theme';

export function PreferenceSwitch({ title, description, checked, disabled, help, onToggle }: {
  title: string;
  description: string;
  checked: boolean;
  disabled: boolean;
  help?: string;
  onToggle: () => void;
}) {
  const id = React.useId();
  return (
    <div className="settings-rule settings-line">
      <div className="min-w-0">
        <label className="settings-label" htmlFor={id}>{title}</label>
        <p className="settings-note" id={id + '-note'}>{description}</p>
        {help && (
          <details className="settings-help">
            <summary aria-label={title + ' · ' + description}>
              <QuestionMarkCircleIcon className="h-4 w-4" aria-hidden="true" />
            </summary>
            <p className="settings-note">{help}</p>
          </details>
        )}
      </div>
      <button id={id} type="button" role="switch" aria-checked={checked} aria-describedby={id + '-note'}
        disabled={disabled} onClick={onToggle} className="settings-switch">
        <span aria-hidden="true" />
      </button>
    </div>
  );
}

// A miniature of the rail, conversation and workspace. No session imagery.
function ThemeSample({ theme }: { theme: ThemeType }) {
  const sample = (dark: boolean) => (
    <g>
      <rect width="60" height="36" fill={dark ? '#101a29' : '#eef2f6'} />
      <rect width="7" height="36" fill={dark ? '#071221' : '#dce4ed'} />
      <rect x="10" y="4" width="19" height="4" rx="1.5" fill="#fed955" />
      <rect x="10" y="12" width="17" height="6" rx="2" fill={dark ? '#415268' : '#bbc9d8'} />
      <rect x="13" y="20" width="16" height="4" rx="2" fill={dark ? '#35465f' : '#cfd9e4'} />
      <rect x="10" y="29" width="19" height="3" rx="1" fill={dark ? '#4d6176' : '#bac7d3'} />
      <rect x="32" y="4" width="25" height="28" rx="2.5" fill={dark ? '#213248' : '#fff'} />
      <circle cx="44.5" cy="18" r="7" fill={dark ? '#405370' : '#d3dfec'} />
      <circle cx="44.5" cy="18" r="3.5" fill={dark ? '#9eaec8' : '#8296ad'} />
    </g>
  );
  return (
    <svg viewBox="0 0 60 36" aria-hidden="true" className="settings-sample">
      {sample(theme === 'dark')}
      {theme === 'system' && <svg x="30" width="30" height="36" viewBox="30 0 30 36">{sample(true)}</svg>}
    </svg>
  );
}

export function ThemeChoices({ value, options, onSelect, label }: {
  value: ThemeType;
  label: string;
  options: { value: ThemeType; label: string }[];
  onSelect: (value: ThemeType) => void;
}) {
  return (
    <div role="group" aria-label={label} className="settings-themes">
      {options.map(option => (
        <button key={option.value} type="button" aria-pressed={value === option.value}
          onClick={() => onSelect(option.value)}>
          <ThemeSample theme={option.value} />
          <span>{option.label}</span>
          {value === option.value && <CheckIcon aria-hidden="true" className="settings-check" />}
        </button>
      ))}
    </div>
  );
}
