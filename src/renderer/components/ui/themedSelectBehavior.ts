type Anchor = Pick<DOMRect, 'left' | 'top' | 'bottom' | 'width'>;

export function selectPlacement(rect: Anchor, viewportWidth: number, viewportHeight: number, count: number) {
  const width = Math.min(Math.max(140, rect.width), Math.max(0, viewportWidth - 16));
  const left = Math.max(8, Math.min(rect.left, viewportWidth - width - 8));
  const below = viewportHeight - rect.bottom - 12;
  const above = rect.top - 12;
  const up = below < Math.min(250, 10 + 28 * count) && above > below;
  const anchor = up ? { bottom: viewportHeight - rect.top + 4 } : { top: rect.bottom + 4 };
  return { ...anchor, left, width, maxHeight: Math.max(0, Math.min(240, (up ? above : below) - 10)) };
}

// Navigation is a preview. Some settings persist onChange immediately.
export function selectKey(key: string, index: number, count: number): 'close' | 'commit' | number | undefined {
  if (key === 'Escape') return 'close';
  if (!count) return;
  switch (key) {
    case 'ArrowDown': return Math.min(count - 1, index + 1);
    case 'ArrowUp': return Math.max(0, index - 1);
    case 'Home': return 0;
    case 'End': return count - 1;
    case 'Enter':
    case ' ': return 'commit';
  }
}
