type IconProps = { className?: string };

const outline = {
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.6,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': true,
  focusable: 'false',
} as const;

// Match the two Studio tool pairs without changing the rail's icon scale.
export const studioChatActionClass = (active = false) =>
  `non-draggable flex h-[28px] w-[28px] shrink-0 items-center justify-center rounded-lg transition-colors [&>svg]:size-[20px] disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-content-secondary ${
    active
      ? 'bg-hover text-content-primary'
      : 'text-content-secondary enabled:hover:bg-hover enabled:hover:text-content-primary'
  }`;

export function StudioSweepIcon({ className }: IconProps) {
  return (
    <svg {...outline} className={className}>
      <path d="M19.5 8.5a8.5 8.5 0 1 0-9.25 11.7M19.5 3.25V8.5h-5.25" />
      <path d="M17 12.25c.65 3.15 1.35 3.85 4.5 4.5-3.15.65-3.85 1.35-4.5 4.5-.65-3.15-1.35-3.85-4.5-4.5 3.15-.65 3.85-1.35 4.5-4.5Z" />
    </svg>
  );
}

export function StudioHistoryIcon({ className }: IconProps) {
  return (
    <svg {...outline} className={className}>
      <path d="M20.5 9V7a4 4 0 0 0-4-4h-10a4 4 0 0 0-4 4v6a4 4 0 0 0 3.5 4v3.5l4.5-3.5h.5" />
      <path d="M6.5 7.75H15M6.5 11.5H11" />
      <circle cx="17" cy="15.5" r="3.5" />
      <path d="m19.5 18 3 3" />
    </svg>
  );
}

// Two lobes with a single seam stay readable at the compact toolbar size.
const hemisphere = `M12 5.75a3.15 3.15 0 0 0-6.3-.1C3.7 6.2 2.8 8.2 3.5 10a4 4 0 0 0 .8 6.6A3.9 3.9 0 0 0 12 17.5
  M5.7 5.65q-.1 2 1.6 2.85M12 11.5q-3.6 0-4 3.25`;

export function StudioModelIcon({ className }: IconProps) {
  return (
    <svg {...outline} className={className}>
      <path d={hemisphere} />
      <path d={hemisphere} transform="translate(24 0) scale(-1 1)" />
      <path d="M12 6V18" />
    </svg>
  );
}

export function StudioFolderIcon({ className }: IconProps) {
  return (
    <svg {...outline} className={className}>
      <path d="M2.5 16.5V6.25A2.75 2.75 0 0 1 5.25 3.5H8.5a2 2 0 0 1 1.5.65L12 6.5h6.75a2.75 2.75 0 0 1 2.75 2.75v7.25a3 3 0 0 1-3 3h-13a3 3 0 0 1-3-3Z" />
      <path d="M2.5 10h19" />
    </svg>
  );
}

export function StudioNotificationIcon({ className }: IconProps) {
  return (
    <svg {...outline} className={className}>
      <path d="M12 2.25V4" />
      <path d="M5.5 10.5a6.5 6.5 0 0 1 13 0c0 2.1.35 3.6 1.65 5.1a1.2 1.2 0 0 1-.9 2H4.75a1.2 1.2 0 0 1-.9-2c1.3-1.5 1.65-3 1.65-5.1Z" />
      <path d="M9.5 20.25a3 3 0 0 0 5 0" />
    </svg>
  );
}

export function StudioTaskIcon({ className }: IconProps) {
  return (
    <svg {...outline} className={className}>
      <path d="M8.5 4.5H7a3 3 0 0 0-3 3v11a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-11a3 3 0 0 0-3-3h-1.5" />
      <rect x="8.5" y="2.5" width="7" height="4" rx="1.5" />
      <path d="m7.25 11.75 1.5 1.5 3-3.25M14 11.75h2.75M7.5 17h9" />
    </svg>
  );
}

export function StudioProcessIcon({ className }: IconProps) {
  return (
    <svg {...outline} className={className}>
      <rect x="2.25" y="3.75" width="19.5" height="16.5" rx="3.5" />
      <path d="m6.5 8.5 3.75 3.5-3.75 3.5M12.75 15.5h4.75" />
    </svg>
  );
}

export function StudioSettingsIcon({ className }: IconProps) {
  return (
    <svg {...outline} className={className}>
      <path d="M10.5 2.25h3L14 4.5a7.75 7.75 0 0 1 1.8.75L17.9 4 20 6.1l-1.25 2.1A7.75 7.75 0 0 1 19.5 10
        l2.25.5v3l-2.25.5a7.75 7.75 0 0 1-.75 1.8L20 17.9 17.9 20l-2.1-1.25A7.75 7.75 0 0 1 14 19.5
        l-.5 2.25h-3L10 19.5a7.75 7.75 0 0 1-1.8-.75L6.1 20 4 17.9l1.25-2.1A7.75 7.75 0 0 1 4.5 14
        l-2.25-.5v-3l2.25-.5a7.75 7.75 0 0 1 .75-1.8L4 6.1 6.1 4l2.1 1.25A7.75 7.75 0 0 1 10 4.5Z" />
      <circle cx="12" cy="12" r="3.5" />
    </svg>
  );
}
