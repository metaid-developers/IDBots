import React, { useState, useRef, useEffect } from 'react';
import { useSelector } from 'react-redux';
import { RootState } from '../../store';
import { scheduledTaskService } from '../../services/scheduledTask';
import { i18nService } from '../../services/i18n';
import type { ScheduledTask, ScheduledTaskInput, ScheduledTaskMemoryAccess, NotifyPlatform } from '../../types/scheduledTask';
import {
  buildScheduleFromFormState,
  type IntervalUnit,
  parseScheduleToFormState,
  type ScheduleMode,
} from './taskFormSchedule';
import MetaBotSelector, { type MetaBotForSelector } from '../cowork/MetaBotSelector';

interface TaskFormProps {
  mode: 'create' | 'edit';
  task?: ScheduledTask;
  onCancel: () => void;
  onSaved: () => void;
}

// Which conversation the task runs in. 'series' (default): a recurring task
// continues one standing conversation "[定时] <name>". The other three bind a
// session via targetSessionId; 'new' additionally sets sessionMode 'fresh'
// (the pre-series behavior: a new session every run).
type SessionMode = 'series' | 'new' | 'current' | 'custom';

const NOTIFY_PLATFORMS: NotifyPlatform[] = ['dingtalk', 'feishu', 'telegram', 'discord'];
const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6] as const; // 0=Sunday

const MEMORY_ACCESS_OPTIONS: ScheduledTaskMemoryAccess[] = ['none', 'read-only', 'read-write'];

const TaskForm: React.FC<TaskFormProps> = ({ mode, task, onCancel, onSaved }) => {
  const editor = useRef<HTMLDivElement>(null);
  const coworkConfig = useSelector((state: RootState) => state.cowork.config);
  const currentSessionMetabotId = useSelector((state: RootState) => state.cowork.currentSession?.metabotId ?? null);
  const preferredMetabotId = useSelector((state: RootState) => state.cowork.preferredMetabotId);
  const currentSessionId = useSelector((state: RootState) => state.cowork.currentSessionId);
  const currentSession = useSelector((state: RootState) => state.cowork.currentSession);
  const defaultWorkingDirectory = coworkConfig?.workingDirectory ?? '';
  const defaultMetabotId = task?.metabotId ?? currentSessionMetabotId ?? preferredMetabotId ?? null;

  // Parse existing schedule for edit mode
  const parsed = task ? parseScheduleToFormState(task.schedule) : null;

  // Seed the session choice from the edited task. New tasks use the standing
  // conversation; an existing task without a binding keeps its stored mode
  // ('series' default, 'fresh' shows as 'new'); a bound task shows as
  // current/custom.
  const boundSessionId = task?.targetSessionId ?? null;
  const initialSessionMode: SessionMode = boundSessionId != null
    ? boundSessionId === currentSessionId
      ? 'current'
      : 'custom'
    : task?.sessionMode === 'fresh'
      ? 'new'
      : 'series';

  // Form state
  const [name, setName] = useState(task?.name ?? '');
  const [scheduleMode, setScheduleMode] = useState<ScheduleMode>(parsed?.mode ?? 'once');
  const [scheduleDate, setScheduleDate] = useState(parsed?.date ?? '');
  const [scheduleTime, setScheduleTime] = useState(parsed?.time ?? '09:00');
  const [weekday, setWeekday] = useState(parsed?.weekday ?? 1);
  const [monthDay, setMonthDay] = useState(parsed?.monthDay ?? 1);
  const [intervalValue, setIntervalValue] = useState(parsed?.intervalValue ?? 5);
  const [intervalUnit, setIntervalUnit] = useState<IntervalUnit>(parsed?.intervalUnit ?? 'minutes');
  const [cronExpression, setCronExpression] = useState(parsed?.cronExpression ?? '');
  const [prompt, setPrompt] = useState(task?.prompt ?? '');
  const [workingDirectory, setWorkingDirectory] = useState(task?.workingDirectory ?? '');
  const [expiresAt, setExpiresAt] = useState(task?.expiresAt ?? '');
  const [exitCondition, setExitCondition] = useState(task?.exitCondition ?? '');
  const [maxFires, setMaxFires] = useState(
    task?.maxFires != null ? String(task.maxFires) : ''
  );
  const [metabots, setMetabots] = useState<MetaBotForSelector[]>([]);
  const [selectedMetabotId, setSelectedMetabotId] = useState<number | null>(defaultMetabotId);
  const [sessionMode, setSessionMode] = useState<SessionMode>(initialSessionMode);
  const [customSessionId, setCustomSessionId] = useState(
    initialSessionMode === 'custom' ? boundSessionId ?? '' : ''
  );
  // Memory-surface opt-in; defaults to the legacy blackout for new tasks and
  // shows the stored value when editing.
  const [memoryAccess, setMemoryAccess] = useState<ScheduledTaskMemoryAccess>(task?.memoryAccess ?? 'none');
  const [notifyPlatforms, setNotifyPlatforms] = useState<NotifyPlatform[]>(task?.notifyPlatforms ?? []);
  const [notifyDropdownOpen, setNotifyDropdownOpen] = useState(false);
  const notifyDropdownRef = useRef<HTMLDivElement>(null);
  const [submitting, setSubmitting] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  // Close dropdown when clicking outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (notifyDropdownRef.current && !notifyDropdownRef.current.contains(e.target as Node)) {
        setNotifyDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const loadMetabots = async () => {
      try {
        const result = await window.electron?.idbots?.getMetaBots?.();
        if (cancelled || !result?.success || !result.list) return;
        setMetabots(result.list);
        setSelectedMetabotId((current) => {
          if (current != null && result.list.some((metabot) => metabot.id === current)) {
            return current;
          }
          if (defaultMetabotId != null && result.list.some((metabot) => metabot.id === defaultMetabotId)) {
            return defaultMetabotId;
          }
          // Twin is already first in sorted list
          return result.list[0]?.id ?? null;
        });
      } catch {
        // Keep the existing default if the list cannot be loaded.
      }
    };
    void loadMetabots();
    return () => { cancelled = true; };
  }, [defaultMetabotId]);

  const buildSchedule = () => buildScheduleFromFormState({
    mode: scheduleMode,
    date: scheduleDate,
    time: scheduleTime,
    weekday,
    monthDay,
    intervalValue,
    intervalUnit,
    cronExpression,
  }, task?.schedule);

  const validate = (): boolean => {
    const newErrors: Record<string, string> = {};
    if (!name.trim()) newErrors.name = i18nService.t('scheduledTasksFormValidationNameRequired');
    if (!prompt.trim()) newErrors.prompt = i18nService.t('scheduledTasksFormValidationPromptRequired');
    if (!(workingDirectory.trim() || defaultWorkingDirectory.trim())) {
      newErrors.workingDirectory = i18nService.t('scheduledTasksFormValidationWorkingDirectoryRequired');
    }
    if (metabots.length > 0 && selectedMetabotId == null) {
      newErrors.metabot = i18nService.t('scheduledTasksFormValidationMetabotRequired');
    }
    if (scheduleMode === 'once') {
      const schedule = buildSchedule();
      if (!scheduleDate || !scheduleTime || schedule.type !== 'at' || !(Date.parse(schedule.datetime) > Date.now())) {
        newErrors.schedule = i18nService.t('scheduledTasksFormValidationDatetimeFuture');
      }
    }
    if (scheduleMode === 'interval' && (!Number.isInteger(intervalValue) || intervalValue <= 0)) {
      newErrors.schedule = i18nService.t('scheduledTasksFormValidationIntervalPositive');
    }
    if (scheduleMode === 'cron') {
      const cronParts = cronExpression.trim().split(/\s+/).filter(Boolean);
      if (cronParts.length !== 5) {
        newErrors.schedule = i18nService.t('scheduledTasksFormValidationCronRequired');
      }
    }
    if (['once', 'daily', 'weekly', 'monthly'].includes(scheduleMode) && !scheduleTime) {
      newErrors.schedule = i18nService.t('scheduledTasksFormValidationTimeRequired');
    }
    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const resolveTargetSessionId = (): string | null => {
    if (sessionMode === 'current') return currentSessionId ?? null;
    if (sessionMode === 'custom') return customSessionId.trim() || null;
    return null;
  };

  const resolveSessionMode = (): 'series' | 'fresh' => (sessionMode === 'new' ? 'fresh' : 'series');

  const handleSubmit = async () => {
    if (!validate()) return;
    setSubmitting(true);
    try {
      const schedule = buildSchedule();
      const isRecurring = schedule.type !== 'at';
      const parsedMaxFires = Number(maxFires);
      const input: ScheduledTaskInput = {
        name: name.trim(),
        // Preserve the Bot's original rationale when editing a schedule.
        description: mode === 'edit' ? task?.description ?? '' : '',
        schedule,
        prompt: prompt.trim(),
        workingDirectory: workingDirectory.trim() || defaultWorkingDirectory,
        systemPrompt: '',
        executionMode: 'local',
        metabotId: selectedMetabotId,
        targetSessionId: resolveTargetSessionId(),
        sessionMode: resolveSessionMode(),
        memoryAccess,
        expiresAt: expiresAt || null,
        notifyPlatforms,
        enabled: task?.enabled ?? true,
        // Death clause: optional for humans, only meaningful for recurring
        // schedules (one-shot tasks retire themselves after execution).
        exitCondition: isRecurring && exitCondition.trim() ? exitCondition.trim() : null,
        maxFires: isRecurring && maxFires.trim() && Number.isInteger(parsedMaxFires) && parsedMaxFires > 0
          ? parsedMaxFires
          : null,
      };
      if (mode === 'create') {
        await scheduledTaskService.createTask(input);
      } else if (task) {
        await scheduledTaskService.updateTaskById(task.id, input);
      }
      // Closing the manager while saving must not navigate a new instance.
      if (editor.current) onSaved();
    } catch {
      // Error handled by service
    } finally {
      setSubmitting(false);
    }
  };

  const handleBrowseDirectory = async () => {
    try {
      const result = await window.electron?.dialog?.selectDirectory();
      if (result?.success && result.path) {
        setWorkingDirectory(result.path);
      }
    } catch {
      // ignore
    }
  };

  const weekdayKeys: Record<number, string> = {
    0: 'scheduledTasksFormWeekSun',
    1: 'scheduledTasksFormWeekMon',
    2: 'scheduledTasksFormWeekTue',
    3: 'scheduledTasksFormWeekWed',
    4: 'scheduledTasksFormWeekThu',
    5: 'scheduledTasksFormWeekFri',
    6: 'scheduledTasksFormWeekSat',
  };

  const memoryAccessOptionKeys: Record<ScheduledTaskMemoryAccess, string> = {
    'none': 'scheduledTasksFormMemoryAccessNone',
    'read-only': 'scheduledTasksFormMemoryAccessReadOnly',
    'read-write': 'scheduledTasksFormMemoryAccessReadWrite',
  };

  const inputClass = 'w-full rounded-lg border dark:border-claude-darkBorder border-claude-border dark:bg-claude-darkSurface bg-white px-3 py-2 text-sm dark:text-claude-darkText text-claude-text focus:outline-none focus:ring-2 focus:ring-claude-accent/50';
  const labelClass = 'block text-sm font-medium dark:text-claude-darkText text-claude-text mb-1';
  const errorClass = 'text-xs text-red-500 mt-1';

  const scheduleModes: ScheduleMode[] = ['once', 'interval', 'daily', 'weekly', 'monthly', 'cron'];
  const intervalUnits: IntervalUnit[] = ['minutes', 'hours', 'days'];

  return (
    <div ref={editor} className="p-4 space-y-4 max-w-2xl mx-auto">
      <h2 className="text-lg font-semibold dark:text-claude-darkText text-claude-text">
        {mode === 'create' ? i18nService.t('scheduledTasksFormCreate') : i18nService.t('scheduledTasksFormUpdate')}
      </h2>

      {/* Name */}
      <div>
        <label className={labelClass}>{i18nService.t('scheduledTasksFormName')}</label>
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          className={inputClass}
          placeholder={i18nService.t('scheduledTasksFormNamePlaceholder')}
        />
        {errors.name && <p className={errorClass}>{errors.name}</p>}
      </div>

      {/* Prompt */}
      <div>
        <label className={labelClass}>{i18nService.t('scheduledTasksPrompt')}</label>
        <textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          className={inputClass + ' h-28 resize-none'}
          placeholder={i18nService.t('scheduledTasksFormPromptPlaceholder')}
        />
        {errors.prompt && <p className={errorClass}>{errors.prompt}</p>}
        {task?.schedule.type === 'at' && task.schedule.reminder && (
          <p className="mt-1 text-xs dark:text-claude-darkTextSecondary text-claude-textSecondary">
            {scheduleMode !== 'once' || prompt.trim() !== task.prompt.trim()
              || selectedMetabotId !== task.metabotId || resolveTargetSessionId() !== task.targetSessionId
              || notifyPlatforms.length > 0
              ? i18nService.t('scheduledTasksReminderConvert')
              : <>{i18nService.t('scheduledTasksReminderText')} · {task.schedule.reminder.text}</>}
          </p>
        )}
      </div>

      {/* MetaBot */}
      <div>
        <label className={labelClass}>{i18nService.t('scheduledTasksFormMetabot')}</label>
        <MetaBotSelector
          label={i18nService.t('scheduledTasksFormMetabot')}
          metabots={metabots}
          selectedId={selectedMetabotId}
          onSelect={setSelectedMetabotId}
          placeholder={metabots.length === 0 ? i18nService.t('metabotCreateFirstPrompt') : i18nService.t('scheduledTasksFormMetabot')}
          compact={false}
        />
        {errors.metabot && <p className={errorClass}>{errors.metabot}</p>}
      </div>

      {/* Run in session */}
      <div>
        <label className={labelClass}>{i18nService.t('scheduledTasksFormSession')}</label>
        <select
          value={sessionMode}
          onChange={(e) => setSessionMode(e.target.value as SessionMode)}
          className={inputClass}
        >
          <option value="series">{i18nService.t('scheduledTasksFormSessionSeries')}</option>
          <option value="new">{i18nService.t('scheduledTasksFormSessionNew')}</option>
          <option value="current" disabled={currentSessionId == null}>
            {currentSession?.title
              ? `${i18nService.t('scheduledTasksFormSessionCurrent')} (${currentSession.title})`
              : i18nService.t('scheduledTasksFormSessionCurrent')}
          </option>
          <option value="custom">{i18nService.t('scheduledTasksFormSessionCustom')}</option>
        </select>
        {sessionMode === 'series' && (
          <p className="text-xs dark:text-claude-darkTextSecondary text-claude-textSecondary mt-1">
            {i18nService.t('scheduledTasksFormSessionSeriesHint')}
          </p>
        )}
        {sessionMode === 'new' && (
          <p className="text-xs dark:text-claude-darkTextSecondary text-claude-textSecondary mt-1">
            {i18nService.t('scheduledTasksFormSessionNewHint')}
          </p>
        )}
        {sessionMode === 'custom' && (
          <>
            <input
              type="text"
              value={customSessionId}
              onChange={(e) => setCustomSessionId(e.target.value)}
              className={inputClass + ' mt-2'}
              placeholder={i18nService.t('scheduledTasksFormSessionIdPlaceholder')}
            />
            <p className="text-xs dark:text-claude-darkTextSecondary text-claude-textSecondary mt-1">
              {i18nService.t('scheduledTasksFormSessionFallbackHint')}
            </p>
          </>
        )}
      </div>

      {/* Memory access */}
      <div>
        <label className={labelClass}>{i18nService.t('scheduledTasksFormMemoryAccess')}</label>
        <select
          value={memoryAccess}
          onChange={(e) => setMemoryAccess(e.target.value as ScheduledTaskMemoryAccess)}
          className={inputClass}
        >
          {MEMORY_ACCESS_OPTIONS.map((option) => (
            <option key={option} value={option}>
              {i18nService.t(memoryAccessOptionKeys[option])}
            </option>
          ))}
        </select>
        <p className="text-xs dark:text-claude-darkTextSecondary text-claude-textSecondary mt-1">
          {i18nService.t('scheduledTasksFormMemoryAccessHint')}
        </p>
      </div>

      {/* Schedule */}
      <div>
        <label className={labelClass}>{i18nService.t('scheduledTasksFormScheduleType')}</label>
        <div className="grid grid-cols-3 gap-2">
          {/* Schedule Mode Dropdown */}
          <select
            value={scheduleMode}
            onChange={(e) => setScheduleMode(e.target.value as ScheduleMode)}
            className={inputClass}
          >
            {scheduleModes.map((m) => (
              <option key={m} value={m}>
                {i18nService.t(`scheduledTasksFormScheduleMode${m.charAt(0).toUpperCase() + m.slice(1)}`)}
              </option>
            ))}
          </select>

          {/* Second column: date/interval/weekday/monthday/time/cron */}
          {scheduleMode === 'once' ? (
            <input
              type="date"
              value={scheduleDate}
              onChange={(e) => setScheduleDate(e.target.value)}
              className={inputClass}
              min={new Date().toISOString().slice(0, 10)}
            />
          ) : scheduleMode === 'interval' ? (
            <input
              type="number"
              value={intervalValue}
              onChange={(e) => setIntervalValue(Number(e.target.value))}
              className={inputClass}
              min={1}
              step={1}
            />
          ) : scheduleMode === 'weekly' ? (
            <select
              value={weekday}
              onChange={(e) => setWeekday(parseInt(e.target.value))}
              className={inputClass}
            >
              {WEEKDAYS.map((d) => (
                <option key={d} value={d}>
                  {i18nService.t(weekdayKeys[d])}
                </option>
              ))}
            </select>
          ) : scheduleMode === 'monthly' ? (
            <select
              value={monthDay}
              onChange={(e) => setMonthDay(parseInt(e.target.value))}
              className={inputClass}
            >
              {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
                <option key={d} value={d}>
                  {d}{i18nService.t('scheduledTasksFormMonthDaySuffix')}
                </option>
              ))}
            </select>
          ) : scheduleMode === 'cron' ? (
            <input
              type="text"
              value={cronExpression}
              onChange={(e) => setCronExpression(e.target.value)}
              className={inputClass + ' col-span-2'}
              placeholder={i18nService.t('scheduledTasksFormCronPlaceholder')}
            />
          ) : (
            <input
              type="time"
              value={scheduleTime}
              onChange={(e) => setScheduleTime(e.target.value)}
              className={inputClass}
            />
          )}

          {/* Third column: interval unit, time picker, or empty for daily */}
          {scheduleMode === 'interval' ? (
            <select
              value={intervalUnit}
              onChange={(e) => setIntervalUnit(e.target.value as IntervalUnit)}
              className={inputClass}
            >
              {intervalUnits.map((unit) => (
                <option key={unit} value={unit}>
                  {i18nService.t(`scheduledTasksFormInterval${unit.charAt(0).toUpperCase() + unit.slice(1)}`)}
                </option>
              ))}
            </select>
          ) : scheduleMode === 'daily' ? (
            <div />
          ) : scheduleMode !== 'cron' ? (
            <input
              type="time"
              value={scheduleTime}
              onChange={(e) => setScheduleTime(e.target.value)}
              className={inputClass}
            />
          ) : null}
        </div>
        {errors.schedule && <p className={errorClass}>{errors.schedule}</p>}
      </div>

      {/* Working Directory */}
      <div>
        <label className={labelClass}>{i18nService.t('scheduledTasksFormWorkingDirectory')}</label>
        <div className="flex items-center gap-2">
          <input
            type="text"
            value={workingDirectory}
            onChange={(e) => setWorkingDirectory(e.target.value)}
            className={inputClass + ' flex-1'}
            placeholder={defaultWorkingDirectory || i18nService.t('scheduledTasksFormWorkingDirectoryPlaceholder')}
          />
          <button
            type="button"
            onClick={handleBrowseDirectory}
            className="px-3 py-2 text-sm rounded-[8px] border dark:border-claude-darkBorder border-claude-border dark:text-claude-darkTextSecondary text-claude-textSecondary hover:bg-claude-surfaceHover dark:hover:bg-claude-darkSurfaceHover transition-colors"
          >
            {i18nService.t('browse')}
          </button>
        </div>
      </div>
      {errors.workingDirectory && <p className={errorClass}>{errors.workingDirectory}</p>}

      {/* Expires At */}
      <div>
        <label className={labelClass}>
          {i18nService.t('scheduledTasksFormExpiresAt')}
          <span className="text-xs font-normal dark:text-claude-darkTextSecondary text-claude-textSecondary ml-1">
            {i18nService.t('scheduledTasksFormOptional')}
          </span>
        </label>
        <div className="flex items-center gap-2">
          <input
            type="date"
            value={expiresAt}
            onChange={(e) => setExpiresAt(e.target.value)}
            className={inputClass + ' flex-1'}
            min={new Date().toISOString().slice(0, 10)}
          />
          {expiresAt && (
            <button
              type="button"
              onClick={() => setExpiresAt('')}
              className="px-3 py-2 text-sm rounded-lg border dark:border-claude-darkBorder border-claude-border dark:text-claude-darkTextSecondary text-claude-textSecondary hover:bg-claude-surfaceHover dark:hover:bg-claude-darkSurfaceHover transition-colors"
            >
              {i18nService.t('scheduledTasksFormExpiresAtClear')}
            </button>
          )}
        </div>
      </div>

      {/* Lifecycle: exit condition + fire budget (recurring schedules only) */}
      {buildSchedule()?.type !== 'at' && (
        <>
          <div>
            <label className={labelClass}>
              {i18nService.t('scheduledTasksFormExitCondition')}
              <span className="text-xs font-normal dark:text-claude-darkTextSecondary text-claude-textSecondary ml-1">
                {i18nService.t('scheduledTasksFormOptional')}
              </span>
            </label>
            <textarea
              value={exitCondition}
              onChange={(e) => setExitCondition(e.target.value)}
              className={inputClass + ' h-20 resize-none'}
              placeholder={i18nService.t('scheduledTasksFormExitConditionPlaceholder')}
            />
            <p className="text-xs dark:text-claude-darkTextSecondary text-claude-textSecondary mt-1">
              {i18nService.t('scheduledTasksFormExitConditionHint')}
            </p>
          </div>
          <div>
            <label className={labelClass}>
              {i18nService.t('scheduledTasksFormMaxFires')}
              <span className="text-xs font-normal dark:text-claude-darkTextSecondary text-claude-textSecondary ml-1">
                {i18nService.t('scheduledTasksFormOptional')}
              </span>
            </label>
            <input
              type="number"
              value={maxFires}
              onChange={(e) => setMaxFires(e.target.value)}
              className={inputClass}
              min={1}
              step={1}
              placeholder={i18nService.t('scheduledTasksDetailFireUnlimited')}
            />
            <p className="text-xs dark:text-claude-darkTextSecondary text-claude-textSecondary mt-1">
              {i18nService.t('scheduledTasksFormMaxFiresHint')}
            </p>
          </div>
        </>
      )}

      {/* Notification */}
      <div>
        <label className={labelClass}>
          {i18nService.t('scheduledTasksFormNotify')}
          <span className="text-xs font-normal dark:text-claude-darkTextSecondary text-claude-textSecondary ml-1">
            {i18nService.t('scheduledTasksFormOptional')}
          </span>
        </label>
        <div className="relative" ref={notifyDropdownRef}>
          <button
            type="button"
            onClick={() => setNotifyDropdownOpen(!notifyDropdownOpen)}
            className={inputClass + ' flex items-center justify-between cursor-pointer text-left'}
          >
            <span className={notifyPlatforms.length === 0 ? 'dark:text-claude-darkTextSecondary text-claude-textSecondary' : ''}>
              {notifyPlatforms.length === 0
                ? i18nService.t('scheduledTasksFormNotifyNone')
                : notifyPlatforms.map((p) =>
                    i18nService.t(`scheduledTasksFormNotify${p.charAt(0).toUpperCase() + p.slice(1)}`)
                  ).join(', ')}
            </span>
            <svg className={`w-4 h-4 ml-2 transition-transform ${notifyDropdownOpen ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
            </svg>
          </button>
          {notifyDropdownOpen && (
            <div className="absolute z-10 mt-1 w-full rounded-lg border dark:border-claude-darkBorder border-claude-border dark:bg-claude-darkSurface bg-white shadow-lg py-1">
              {NOTIFY_PLATFORMS.map((platform) => {
                const checked = notifyPlatforms.includes(platform);
                return (
                  <label
                    key={platform}
                    className="flex items-center gap-2 px-3 py-2 cursor-pointer hover:bg-claude-surfaceHover dark:hover:bg-claude-darkSurfaceHover transition-colors"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => {
                        setNotifyPlatforms(
                          checked
                            ? notifyPlatforms.filter((p) => p !== platform)
                            : [...notifyPlatforms, platform]
                        );
                      }}
                      className="text-claude-accent focus:ring-claude-accent rounded"
                    />
                    <span className="text-sm dark:text-claude-darkText text-claude-text">
                      {i18nService.t(`scheduledTasksFormNotify${platform.charAt(0).toUpperCase() + platform.slice(1)}`)}
                    </span>
                  </label>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Actions */}
      <div className="flex items-center justify-end gap-3 pt-2">
        <button
          type="button"
          onClick={onCancel}
          className="px-4 py-2 text-sm rounded-[8px] border dark:border-claude-darkBorder border-claude-border dark:text-claude-darkTextSecondary text-claude-textSecondary hover:bg-claude-surfaceHover dark:hover:bg-claude-darkSurfaceHover transition-colors"
        >
          {i18nService.t('cancel')}
        </button>
        <button
          type="button"
          onClick={handleSubmit}
          disabled={submitting}
          className="border border-[var(--btn-primary-edge)] bg-claude-accent text-claude-accentInk hover:brightness-[0.96] active:brightness-[0.9] transition-[filter] rounded-[8px] px-4 py-2 text-sm font-medium disabled:opacity-50"
        >
          {submitting
            ? i18nService.t('saving')
            : mode === 'create'
              ? i18nService.t('scheduledTasksFormCreate')
              : i18nService.t('scheduledTasksFormUpdate')}
        </button>
      </div>
    </div>
  );
};

export default TaskForm;
