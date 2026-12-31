/** Local calendar math shared by Studio chat history and the dream diary. */

export interface PanelHistoryCalendarCell {
  /** Real calendar day number for this grid slot (1-based). */
  day: number;
  /** The slot's full local date ( midnight of that day, local ). */
  date: Date;
  /** Whether the slot belongs to the viewed month (out-of-month slots render muted). */
  inMonth: boolean;
  /** Local day key of the slot — the grid's stable identity. */
  key: string;
}

export interface PanelHistoryMonthView {
  year: number;
  /** 0-based month (Date.getMonth convention). */
  month: number;
}

/** Local `YYYY-MM-DD` key of a millisecond timestamp. */
export const localDayKey = (timestamp: number): string => {
  const date = new Date(timestamp);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

/**
 * The Monday-first calendar grid for a viewed month (owner reference form:
 * 一~周日历网格). Six fixed weeks (42 slots) so the grid never reflows and
 * out-of-month days stay muted instead of shifting rows.
 */
export const calendarCells = (year: number, month: number): PanelHistoryCalendarCell[] => {
  const firstOfMonth = new Date(year, month, 1);
  // Monday = 0 … Sunday = 6 (getDay(): Sunday = 0).
  const lead = (firstOfMonth.getDay() + 6) % 7;
  const cells: PanelHistoryCalendarCell[] = [];
  for (let slot = 0; slot < 42; slot += 1) {
    const date = new Date(year, month, 1 - lead + slot);
    cells.push({
      day: date.getDate(),
      date,
      inMonth: date.getMonth() === month,
      key: localDayKey(date.getTime()),
    });
  }
  return cells;
};

/** Weekday header labels, Monday-first: existing scheduled-task vocabulary. */
export const weekdayHeaderKeys = [
  'scheduledTasksFormWeekMon',
  'scheduledTasksFormWeekTue',
  'scheduledTasksFormWeekWed',
  'scheduledTasksFormWeekThu',
  'scheduledTasksFormWeekFri',
  'scheduledTasksFormWeekSat',
  'scheduledTasksFormWeekSun',
] as const;

/** Month option label: `11月` (zh) / `November` (en), matching the reference form. */
export const monthOptionLabel = (month: number, language: string): string => {
  if (language === 'zh') return `${month + 1}月`;
  return new Intl.DateTimeFormat('en-US', { month: 'long', timeZone: 'UTC' })
    .format(new Date(Date.UTC(2000, month, 15)));
};

const isValidActivityTimestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

/** The month view the panel opens on: the newest scoped session's month; today when empty. */
export const initialMonthView = (
  sessions: ReadonlyArray<{ updatedAt: number }>,
  nowMs: number = Date.now(),
): PanelHistoryMonthView => {
  let newest = -Infinity;
  for (const { updatedAt } of sessions) {
    if (isValidActivityTimestamp(updatedAt) && updatedAt > newest) newest = updatedAt;
  }
  const date = new Date(newest === -Infinity ? nowMs : newest);
  return { year: date.getFullYear(), month: date.getMonth() };
};

/**
 * Year dropdown options: every year the scoped sessions touch, plus the
 * viewed year and today's year (so the view is never a dead end), newest
 * first — the same newest-first reading the list itself uses.
 */
export const yearOptions = (
  sessions: ReadonlyArray<{ updatedAt: number }>,
  view: PanelHistoryMonthView,
  nowMs: number = Date.now(),
): number[] => {
  const years = new Set<number>([view.year, new Date(nowMs).getFullYear()]);
  for (const session of sessions) {
    if (!isValidActivityTimestamp(session.updatedAt)) continue;
    const year = new Date(session.updatedAt).getFullYear();
    if (Number.isFinite(year)) years.add(year);
  }
  return [...years].sort((a, b) => b - a);
};
