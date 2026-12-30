import type { Schedule, ScheduledTask } from '../../types/scheduledTask';

export type ScheduleMode = 'once' | 'interval' | 'daily' | 'weekly' | 'monthly' | 'cron';
export type IntervalUnit = 'minutes' | 'hours' | 'days';

export interface ScheduleFormState {
  mode: ScheduleMode;
  date: string;
  time: string;
  weekday: number;
  monthDay: number;
  intervalValue: number;
  intervalUnit: IntervalUnit;
  cronExpression: string;
}

const UNIT_TO_MS: Record<IntervalUnit, number> = {
  minutes: 60 * 1000,
  hours: 60 * 60 * 1000,
  days: 24 * 60 * 60 * 1000,
};

const DEFAULT_FORM_STATE: ScheduleFormState = {
  mode: 'once',
  date: '',
  time: '09:00',
  weekday: 1,
  monthDay: 1,
  intervalValue: 5,
  intervalUnit: 'minutes',
  cronExpression: '',
};

function parsePositiveInteger(value: string | number | undefined | null): number | null {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return null;
  }
  return parsed;
}

function singleCronValue(field: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(field)) return null;
  const value = Number(field);
  return value >= min && value <= max ? value : null;
}

function parseCronInterval(expression: string): Pick<ScheduleFormState, 'intervalUnit' | 'intervalValue'> | null {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) {
    return null;
  }

  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts;
  if (hour === '*' && dayOfMonth === '*' && month === '*' && dayOfWeek === '*') {
    const minuteMatch = minute.match(/^\*\/(\d+)$/);
    const intervalValue = parsePositiveInteger(minuteMatch?.[1]);
    if (intervalValue != null) {
      return { intervalUnit: 'minutes', intervalValue };
    }
  }

  if (minute === '0' && dayOfMonth === '*' && month === '*' && dayOfWeek === '*') {
    const hourMatch = hour.match(/^\*\/(\d+)$/);
    const intervalValue = parsePositiveInteger(hourMatch?.[1]);
    if (intervalValue != null) {
      return { intervalUnit: 'hours', intervalValue };
    }
  }

  return null;
}

export function manualRunAction(task: ScheduledTask, now = Date.now()) {
  if (task.schedule.type === 'at' && task.schedule.reminder) {
    return { label: 'scheduledTasksPreviewReminder', hint: 'scheduledTasksPreviewReminderHint' } as const;
  }
  const early = task.schedule.type === 'at' && task.enabled && (task.state.nextRunAtMs ?? 0) > now;
  return { label: 'scheduledTasksRun', hint: early ? 'scheduledTasksRunExtraHint' : 'scheduledTasksRun' } as const;
}

export function parseScheduleToFormState(schedule: Schedule): ScheduleFormState {
  const defaults = { ...DEFAULT_FORM_STATE };

  if (schedule.type === 'at') {
    const dt = schedule.datetime ?? '';
    if (dt.includes('T')) {
      const at = new Date(dt);
      if (Number.isFinite(at.getTime())) {
        const local = new Date(at.getTime() - at.getTimezoneOffset() * 60000).toISOString();
        return { ...defaults, mode: 'once', date: local.slice(0, 10), time: local.slice(11, 16) };
      }
    }
    return { ...defaults, mode: 'once', date: dt.slice(0, 10) };
  }

  if (schedule.type === 'interval') {
    return {
      ...defaults,
      mode: 'interval',
      intervalUnit: schedule.unit ?? 'minutes',
      intervalValue: parsePositiveInteger(schedule.value) ?? 5,
    };
  }

  if (schedule.type === 'cron' && schedule.expression) {
    const expression = schedule.expression.trim();
    const interval = parseCronInterval(expression);
    if (interval) {
      return { ...defaults, mode: 'interval', cronExpression: expression, ...interval };
    }

    const parts = expression.split(/\s+/);
    if (parts.length === 5) {
      const [minute, hour, dayOfMonth, month, dayOfWeek] = parts;
      const minuteValue = singleCronValue(minute, 0, 59);
      const hourValue = singleCronValue(hour, 0, 23);
      // A preset must account for every field. Falling back to Sunday or
      // the first of the month silently reschedules a task on a title edit.
      if (minuteValue != null && hourValue != null && month === '*') {
        const time = String(hourValue).padStart(2, '0') + ':' + String(minuteValue).padStart(2, '0');
        const base = { ...defaults, time, cronExpression: expression };
        if (dayOfMonth === '*' && dayOfWeek === '*') return { ...base, mode: 'daily' };
        const weekday = singleCronValue(dayOfWeek, 0, 6);
        if (dayOfMonth === '*' && weekday != null) return { ...base, mode: 'weekly', weekday };
        const monthDay = singleCronValue(dayOfMonth, 1, 31);
        if (monthDay != null && dayOfWeek === '*') return { ...base, mode: 'monthly', monthDay };
      }
    }

    return { ...defaults, mode: 'cron', cronExpression: expression };
  }

  return defaults;
}

export function buildScheduleFromFormState(state: ScheduleFormState, original?: Schedule): Schedule {
  const [hour, minute] = state.time.split(':').map(Number);

  switch (state.mode) {
    case 'once': {
      // The picker only shows minutes. A title edit must not drop seconds
      // from a short reminder or reinterpret a UTC timestamp as local time.
      if (original?.type === 'at') {
        const previous = parseScheduleToFormState(original);
        if (state.date === previous.date && state.time === previous.time) return original;
      }
      return { type: 'at', datetime: `${state.date}T${state.time}` };
    }
    case 'interval': {
      const intervalValue = parsePositiveInteger(state.intervalValue) ?? 1;
      const intervalUnit = state.intervalUnit;
      // Cron steps reset at clock boundaries, unlike elapsed intervals.
      if (original?.type === 'cron') {
        const step = parseCronInterval(original.expression);
        if (step?.intervalUnit === intervalUnit && step.intervalValue === intervalValue) return original;
      }
      return {
        type: 'interval',
        intervalMs: intervalValue * UNIT_TO_MS[intervalUnit],
        unit: intervalUnit,
        value: intervalValue,
      };
    }
    case 'daily':
      return { type: 'cron', expression: `${minute} ${hour} * * *` };
    case 'weekly':
      return { type: 'cron', expression: `${minute} ${hour} * * ${state.weekday}` };
    case 'monthly':
      return { type: 'cron', expression: `${minute} ${hour} ${state.monthDay} * *` };
    case 'cron':
      return { type: 'cron', expression: state.cronExpression.trim() };
  }
}
