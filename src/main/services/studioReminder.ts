import type { Schedule, ScheduledTask } from '../scheduledTaskStore';
import type { NativeScheduledTaskCreateParams } from '../libs/scheduledTaskAgentTools';

type OwnerMessage = { id: string; content: string; timestamp: number };

// Only upgrade an unambiguous, single owner request. Never infer a direct
// reminder from a bot's title or from words embedded in its executable prompt.
function durationMs(value: string): number | undefined {
  const match = value.match(/^(\d{1,6}|[一二两三四五六七八九十半])\s*(秒钟?|分钟|小时|seconds?|minutes?|hours?)$/i);
  if (!match) return;
  const n = match[1] === '半' ? 0.5 : Number(match[1]) || '〇一二三四五六七八九十'.indexOf(match[1].replace('两','二'));
  if (n > 0) return n * (/^(?:秒|second)/i.test(match[2]) ? 1000 : /^(?:小时|hour)/i.test(match[2]) ? 3600000 : 60000);
}

function localTime(ms: number): string {
  const date = new Date(ms);
  return new Date(ms - date.getTimezoneOffset() * 60000).toISOString().slice(0,19);
}

export function studioReminderSchedule(
  input: NativeScheduledTaskCreateParams, owner: OwnerMessage | null, now = Date.now(),
): Schedule {
  const schedule = input.schedule;
  if (schedule.type !== 'at' || input.targetSessionId || !owner?.id || !owner.timestamp ||
      owner.timestamp > now || now - owner.timestamp > 10 * 60000) return schedule;
  const request = owner.content.trim().replace(/^(?:那这样|好的?|那就|麻烦你|请你?|帮我)[，,、\s]*/u,'');
  const zh = request.match(/^([^，。！？?!\n]{0,32}?)(?:提醒我|叫我|通知我)(.{1,180})$/u);
  const en = request.match(/^(?:please\s+)?remind me (?:to )?(.{1,180}?) in ([\d]+ (?:seconds?|minutes?|hours?))[.!]?$/i);
  const action = (zh?.[2] ?? en?.[1] ?? '').trim();
  const prefix = zh?.[1] ?? '';
  // Ambiguous or multi-step work must keep its real executor.
  if (/如果|检查|查询|监控|监测|完成后|帮我|然后|顺便|再帮|并且|[？?]|\b(?:if|when|check|monitor|then|also)\b/i.test(request)) return schedule;
  const interval = durationMs(en?.[2] ?? prefix.replace(/(?:以|之)?后$/,'').trim());
  const explicit = input.reminderText?.trim();
  if (!action && !(explicit && /提醒我|叫我|通知我|\bremind me\b/i.test(request))) return schedule;
  if (!explicit && !interval && !/^(?:今天|明天|后天|早上|上午|下午|晚上|明早|今晚|\d{1,2}[:点])/.test(prefix)) return schedule;
  const text = explicit || action;
  if (!text || text.length > 200 || /[\r\n<>]|\[FOLLOW_UP/i.test(text)) return schedule;
  // A relative deadline starts at the owner's message, not the tool call.
  // If parsing took the whole interval, schedule the next available second.
  const datetime = interval ? localTime(Math.max(now + 1500, Math.ceil((owner.timestamp + interval) / 1000) * 1000)) : schedule.datetime;
  return { ...schedule, datetime, reminder: { text, messageId: owner.id } };
}

export function directReminder(task: ScheduledTask): string | undefined {
  const r = task.schedule.reminder;
  if (task.schedule.type !== 'at' || task.originContext !== 'studio' || !task.originSessionId ||
      task.targetSessionId || !r?.messageId || typeof r.text !== 'string' ||
      task.notifyPlatforms?.length || r.text.length > 200) return;
  return r.text.trim() || undefined;
}
