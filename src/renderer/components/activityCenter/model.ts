import { decisionHeadline } from '../../../shared/decisionPresentation';
import { deliveryIssueLabel } from '../../../shared/deliveryIssue';
import { coworkSurface } from '../../../shared/coworkSurface';
export { decisionExcerpt } from '../../../shared/decisionPresentation';
import type { ActivityDecision, ActivityDigest, ActivityProcess, ActivitySnapshot, CenterMode } from '../../types/activityCenter';
import type { CoworkSessionSummary } from '../../types/cowork';
import { hasTask } from './taskLens';

export function keepInBotWorks(s: Pick<CoworkSessionSummary, 'sessionType'|'imChannel'|'autoOrigin'|'foldOverride'|'followUpSource'|'followUpState'>) {
  return s.sessionType === 'group_task' || coworkSurface(s) === 'conversation';
}

export type ActivityRow = {
  key: string;
  section: 'blocked' | 'attention' | 'active' | 'automatic' | 'history' | 'studio' | 'digest' | 'results' | 'system' | 'twinReview' | 'inactive' | 'paused' | 'waiting_external' | 'cancelled';
  at: number;
  process?: ActivityProcess;
  decision?: ActivityDecision;
  digest?: ActivityDigest;
  reminder?: NonNullable<ActivitySnapshot['reminders']>[number];
  trade?: ActivityProcess['trade'];
  /** Ephemeral review link. The permission and its answers stay in the live queue. */
  approval?: { requestId: string; expiresAt: number; title: string };
};

// Keep owner decisions and blockers together, ahead of replies already with
// Twin. A task may contain items in all three states at once.
function notificationRank(row: ActivityRow) {
  if (row.approval) return 3;
  if (row.section === 'attention' || row.section === 'blocked' || row.reminder?.unread) return 2;
  return row.section === 'twinReview' ? 1 : 0;
}

export function workerProcess(rows: ActivityRow[], sessionId: string) {
  const linked = rows.filter(r => r.process?.sessions.includes(sessionId));
  const managed = linked.filter(r => r.process?.kind === 'task');
  if (managed.length) return managed.length === 1 ? managed[0] : undefined;
  const runs = linked.filter(r => r.process?.kind === 'orchestration' || r.process?.kind === 'collaboration');
  return runs.length === 1 ? runs[0] : undefined;
}

export function briefingKey(day: string, deliveredAt: number) {
  return 'briefing:' + day + ':' + deliveredAt;
}

// One fresh result can lead an older backlog. Never duplicate a card or
// displace a newer decision, an unresolved reply or a live blocker.
export function latestDeliveryFirst(rows: ActivityRow[], now = Date.now()): ActivityRow[] {
  const i = rows.findIndex(r => r.section === 'results' && !r.trade && r.process && localDeliveryFor(r.process)?.outcome);
  if (i <= 0) return rows;
  const delivery = rows[i];
  if (delivery.at > now || now - delivery.at >= 86_400_000 || rows.slice(0,i).some(r =>
    r.approval || r.section !== 'attention' || r.decision?.replyState || r.at >= delivery.at)) return rows;
  return [delivery, ...rows.slice(0,i), ...rows.slice(i+1)];
}

export function buildRows(snapshot: ActivitySnapshot, mode: CenterMode, approvals: NonNullable<ActivityRow['approval']>[] = []): ActivityRow[] {
  const result: ActivityRow[] = [];
  if (mode === 'notification') for (const approval of approvals) {
    result.push({ key:'approval:' + approval.requestId, section:'attention', at:approval.expiresAt, approval });
  }
  const daily = new Map(snapshot.digests.map(d => [d.day,d]));
  for (const p of snapshot.processes) {
    if (mode !== 'notification') {
      if (mode === 'task' && !hasTask(p)) continue;
      const auto = ['schedule','surf','dream'].includes(p.kind);
      const active = ['running','active','scheduled','review','planning','defining','waiting_owner'].includes(p.state);
      const section = p.blocker ? 'blocked' : p.decisions.some(d => d.replyState !== 'processing') ? 'attention'
        : p.decisions.length ? 'twinReview' : p.kind === 'studio' ? 'studio'
        : p.state === 'paused' ? 'paused' : p.state === 'cancelled' ? 'cancelled'
        : p.state === 'waiting_external' || (p.state === 'active' && p.responsibility?.focus?.status === 'waiting_external'
          && !p.responsibility.active.length && !p.workers?.some(w => ['running','queued'].includes(w.runState))) ? 'waiting_external' :
        auto ? (p.kind === 'schedule' && !active ? 'inactive' : 'automatic') : p.state === 'reconciling' || (p.kind === 'orchestration' && p.origin === 'Twin' && p.state === 'review')
          ? 'twinReview' : active ? 'active' : 'history';
      result.push({ key:p.id, process:p, section, at:p.at });
    } else {
      for (const decision of p.decisions) {
        const section = decision.replyState === 'processing' ? 'twinReview' : 'attention';
        result.push({ key:decision.id, process:p, section, at:decision.at, decision });
      }
      if (p.trade) {
        result.push({ key:'trade:' + (p.trade.runId || p.id) + ':' + p.trade.at, section:'results',
          at:p.trade.at, process:p, trade:p.trade });
      }
      if (p.blocker) {
        result.push({ key:'blocked:' + p.id, section:'blocked', at:p.blocker.at, process:p });
      } else if (p.briefing) {
        const digest = daily.get(p.briefing.day);
        daily.delete(p.briefing.day);
        result.push({key:briefingKey(p.briefing.day,p.at), section:'digest', at:p.at, process:p, digest});
      } else if (p.trade && !primaryReportFor(p)) {
        // A trade result already has a notice. A real, separate delivery can still follow it.
        continue;
      } else if (p.kind === 'system' || p.kind === 'order' || (!p.decisions.length && p.state !== 'reconciling' && (
        (p.kind === 'task' ? !!primaryReportFor(p) : p.reports.length > 0) ||
        (['task','report'].includes(p.kind) && ['done','completed','resolved','failed'].includes(p.state))))) {
        result.push({ key:'result:' + p.id + ':' + p.at, process:p, section:p.kind === 'system' ? 'system' : 'results', at:p.at });
      }
    }
  }
  if (mode === 'notification' && snapshot.reminders?.length) {
    const index = new Map(snapshot.processes.map(p => [p.id,p]));
    for (const reminder of snapshot.reminders) {
      const process = index.get('schedule:' + reminder.taskId);
      result.push({key:reminder.eventId, at:reminder.at, section:'results', reminder, process});
    }
  }
  if (mode === 'notification') for (const d of daily.values()) {
    result.push({ key:'digest:' + d.day + ':' + d.at, digest:d, section:'digest', at:d.at });
  }
  // Keep the latest delivery visible even with months of daily summaries.
  if (mode === 'notification') return result.sort((a,b) =>
    notificationRank(b) - notificationRank(a) || (a.approval ? a.at - b.at : b.at - a.at));
  const order = ['attention','blocked','active','twinReview','waiting_external','automatic','paused','studio','history','inactive','cancelled'];
  return result.sort((a,b) => order.indexOf(a.section) - order.indexOf(b.section) || b.at - a.at);
}

export function stepReviewTarget(d?: ActivityDecision) {
  if (!d?.stepId || d.id !== 'task-review:' + d.stepId || d.targets?.length !== 1) return;
  const target = d.targets[0];
  return target.stepId === d.stepId ? target : undefined;
}

export function stepPreview(p: ActivityProcess, d: ActivityDecision) {
  if (!d.reviewRequested || !stepReviewTarget(d) || !d.previewOnly || d.deliveryUnavailable || p.deliveryUnavailable) return;
  return p.reports.find(file => file.path === d.previewOnly && !file.source);
}

export function taskDecisionHint(p: ActivityProcess, d: ActivityDecision, zh: boolean) {
  const question = decisionHeadline(d.question || '', d.title || p.title, zh);
  if (!d.reviewRequested || !stepReviewTarget(d)) return question;
  const step = question.replace(/^(?:待你验收|Review submission) · /, '');
  if (step && step !== p.title) return question;
  const file = stepPreview(p,d)?.path.split(/[\\/]/).pop();
  return [zh ? '待你验收' : 'Review submission', file].filter(Boolean).join(' · ');
}

export function primaryReportFor(p: ActivityProcess, d?: ActivityDecision) {
  if (d) return p.reports.find(f => !!d.delivery && f.path === d.delivery)
    ?? p.reports.find(f => !!d.report && f.path === d.report);
  if (p.blocker || p.deliveryUnavailable || p.decisions.length || p.state === 'reconciling' || (p.kind === 'task' && p.state !== 'done')) return;
  if (p.state === 'done' && p.twinAcceptance) {
    if (p.family?.length || p.localGrant === 'revoked' || p.unverifiedReport === p.twinAcceptance.path) return;
    return p.reports.find(f => f.source === 'accepted' && f.path === p.twinAcceptance?.path);
  }
  return p.reports.find(f => f.source === 'accepted') ?? p.reports.find(f => f.source === 'restored')
    ?? p.reports.find(f => f.source === 'reviewed');
}

// Keep the author's whole conclusion bound to the same current file in
// notifications, the task overview and the evidence view.
export function localDeliveryFor(p: ActivityProcess) {
  const receipt = p.twinAcceptance;
  if (!receipt || p.kind !== 'task') return;
  const report = primaryReportFor(p);
  if (report?.source !== 'accepted' || report.path !== receipt.path) return;
  const text = receipt.outcome?.trim();
  const name = report.path.split(/[\\/]/).pop();
  const outcome = text && text !== p.title.trim() && text !== name ? text : undefined;
  return { report, receipt, outcome };
}

export function collaborationStats(p: ActivityProcess) {
  const work = p.workers ?? [];
  return {
    total: work.length,
    finished: work.filter(w => w.runState === 'completed').length,
    active: work.filter(w => w.runState === 'running' || w.runState === 'queued'),
    submitted: work.filter(w => w.submission === 'submitted' || w.submission === 'verified').length,
    verified: work.filter(w => w.submission === 'verified').length,
    unmatched: work.filter(w => w.submission === 'missing' || w.submission === 'late'),
    tracked: work.some(w => w.submission !== undefined),
  };
}

export function taskRecap(p: ActivityProcess, zh: boolean) {
  const stats = collaborationStats(p);
  const steps = p.steps;
  const decisions = p.rulings?.length ?? 0;
  return [
    p.localGrant === 'active' && !p.decisions.length &&
      (zh ? '已授权 Twin 自主验收本次本地静态 HTML' : 'Twin may accept this local static HTML report'),
    p.localGrant === 'revoked' && (zh ? 'Twin 自主验收授权已撤销' : 'Twin acceptance authorization revoked'),
    steps && steps.total > 0 && (zh ? steps.accepted + '/' + steps.total + ' 步已验收' : steps.accepted + '/' + steps.total + ' steps accepted'),
    steps?.skipped && (zh ? steps.skipped + ' 步跳过' : steps.skipped + ' skipped'),
    stats.verified && (zh ? stats.verified + ' 份提交通过复验' : stats.verified + ' submissions verified'),
    decisions && (zh ? decisions + ' 次决定已处理' : decisions + ' decisions resolved'),
  ].filter(Boolean).join(' · ');
}

export function taskSummary(p: ActivityProcess, zh: boolean): string {
  if (p.kind !== 'task' || p.blocker) return '';
  if (p.decisions.length) return taskDecisionHint(p, p.decisions[0], zh);
  const t = (en: string, cn: string) => zh ? cn : en;
  const stats = collaborationStats(p);
  if (p.state === 'done') {
    if (p.deliveryUnavailable) return deliveryIssueLabel(p.deliveryIssue, zh);
    const result = primaryReportFor(p);
    const title = result?.path.split(/[\\/]/).pop();
    if (title && localDeliveryFor(p)) return t('Accepted by Twin · ', 'Twin 自主验收 · ') + title;
    if (stats.unmatched.length) {
      const checks = zh ? stats.verified + ' 份提交通过复验' : stats.verified + ' submissions verified';
      const gaps = zh ? stats.unmatched.length + ' 次执行未匹配到独立提交'
        : stats.unmatched.length + ' runs without matching submissions';
      return [stats.verified && checks, gaps].filter(Boolean).join(' · ');
    }
    return title ? t('Delivered · ', '已交付 · ') + title : t('Completed', '已完成');
  }
  if (p.state === 'reconciling') return t('Twin is following up on related work', '关联工作待 Twin 收尾');
  if (p.state !== 'active') return '';
  if (stats.active.length) {
    const names = [...new Set(stats.active.map(w => w.name))].slice(0,3).join(zh ? '、' : ', ');
    return names + t(' · in progress', ' 正在执行');
  }
  if (stats.finished && stats.finished === stats.total) {
    return t('Workers finished. Twin still needs to close the task.', '分工执行已结束，待 Twin 收尾。');
  }
  return p.rulings?.length ? t('Decision recorded. Twin will continue.', '决定已记录，后续由 Twin 推进。') : '';
}

// A Bot may deliberately put "Rule 2" first. Preserve the supplied names
// and order, and never assign positional aliases in the card or Studio.
export function decisionChoices(d: ActivityDecision): NonNullable<ActivityDecision['choiceDetails']> {
  if (!d.choiceDetails?.length) return (d.choices ?? []).map(label => ({label}));
  return d.choiceDetails.map(option => {
    if (!option.recommended) return option;
    // DC-54 also included the recommendation in the label. Display a single
    // badge without renaming unmarked options or mutating the queue.
    const label = option.label.replace(/\s*[（(]\s*(?:Twin\s*)?(?:推荐|recommended)\s*[）)]\s*$/iu, '').trim();
    return label ? {...option, label} : option;
  });
}

function choiceReference(d: ActivityDecision, zh: boolean) {
  const options = decisionChoices(d);
  if (!options.length) return '';
  const header = zh ? '备选方案（仅供参考，以机主明确回复的方案名称为准，不按排列顺序推断）'
    : 'Options for reference only. Use the owner’s explicit choice by name, never the list position.';
  return [header, ...options.map(({label,description,recommended}) =>
    [label, recommended && (zh ? 'Twin 推荐' : 'Twin recommends'), description && description !== label && description]
      .filter(Boolean).join(' · '))].join('\n');
}

// The schedule may already have run again. Bind both the card and Studio
// draft to the decision's own evidence, never the latest session reply.
export function decisionContext(d: ActivityDecision, zh: boolean, schedule: boolean) {
  const raw = d.question?.trim() || d.title?.trim();
  const shortened = !!raw && decisionHeadline(raw, d.title || '', zh) !== raw;
  const seen = new Set(shortened ? [] : [raw]);
  return [
    ...(shortened ? [{label:zh ? 'Twin 原始说明' : 'Full request from Twin', value:raw}] : []),
    {label:schedule ? (zh ? '来源与目的' : 'Origin and purpose') : (zh ? '起因' : 'Background'), value:d.background},
    {label:schedule ? (zh ? '该次结果' : 'Run result') : (zh ? '经过' : 'Progress'), value:d.progress},
    {label:'Twin', value:d.recommendation},
    {label:zh ? '下一步' : 'Next step', value:d.next},
  ].filter(({value}) => {
    const text = value?.trim();
    if (!text || seen.has(text)) return false;
    seen.add(text);
    return true;
  });
}

export function quoteForStudio(p: ActivityProcess, decision?: ActivityDecision, file?: string, zh = true, digest?: ActivityDigest) {
  if (p.trade && !decision && !file) {
    return [p.title, '[' + p.id + ']', p.trade.headline, p.trade.detail,
      zh ? '请只核对已有订单和钱包记录。不要重新提交交易或发起新交易。'
        : 'Review existing orders and wallet records only. Do not resubmit or initiate any transaction.'].join('\n');
  }
  if (p.blocker && !file && !decision) {
    if (p.blocker.kind === 'owner_review_gap') {
      return [p.title, '[' + p.id + ']', p.blocker.step, '[' + p.blocker.stepId + ']',
        zh ? '请核对原任务的最新状态。保留已验收的步骤，不重新派工。如果这一步的复验仍有效且没有待处理的验收卡，请只为这一步提请验收。这条消息不代表批准，请等我明确验收后再继续汇总。'
          : 'Check the current task. Keep accepted steps intact and do not reassign work. If this step is still verified and has no open review, request acceptance for this step alone. This message grants no approval. Wait for my explicit acceptance before consolidating.'].join('\n');
    }
    return [p.title, '[' + p.id + ']', p.blocker.step, '[' + p.blocker.stepId + ']', p.blocker.reason,
      zh ? '请继续原任务，先核对已交付的文件和仍在运行的分工，只补做未完成的工作，不要重新立项。'
        : 'Resume the existing task. Check saved work and running assignments first. Only retry unfinished work.'].join('\n');
  }
  // An older delivery can be discussed without implying a ruling on a newer one.
  const active = file && file !== decision?.report && file !== decision?.delivery ? undefined : decision;
  const report = file || active?.delivery || active?.report || (!active && !p.deliveryUnavailable && !p.decisions.length
    && p.state !== 'reconciling' ? primaryReportFor(p)?.path || p.reports.find(f => !f.source)?.path : '');
  const standalone = file && !active && !p.briefing && (p.decisions.length > 0 || file !== primaryReportFor(p)?.path);
  const lastDecision = !active && !standalone && p.rulings?.[0]?.note;
  if (!active && !file && p.schedule?.historicalRequest && !p.decisions.length) {
    return [p.title,'[' + p.id + ']',p.origin,p.schedule.purpose,p.schedule.result,
      (zh ? '当时的请求 · ' : 'Earlier request · ') + p.schedule.historicalRequest,
      zh ? '请先核实这条请求是否仍有效，说明依据和建议。暂不执行，也不授权。'
        : 'Check whether this request still applies. Explain the evidence and recommendation. Do not act. No approval is granted.',
    ].filter(Boolean).join('\n');
  }
  const review = p.reviews?.[0];
  if (review && !active && !file && !p.decisions.length && review.conclusion
      && ['guidance','archive'].includes(review.disposition)) {
    return [p.title,'[' + p.id + ']', review.title,
      (zh ? '研判人 · ' : 'Reviewed by ') + review.reviewer, review.reason,review.conclusion,
      review.risk !== 'hint' && (zh ? '提案未执行。' : 'The proposal was not run.'),
      zh ? '请解释这项判断的依据和影响。仅讨论，不授权任何操作。'
        : 'Explain the evidence and impact of this assessment. Discuss only. No action is authorized.',
    ].filter(Boolean).join('\n');
  }
  const context = active ? decisionContext(active,zh,p.kind === 'schedule').map(({label,value}) => label+' · '+value).join('\n')
    : standalone ? ''
    : p.briefing?.markdown.replace(/\[([^\]\n]+)\]\(idbots:\/\/process\/[^)\n]+\)/g,'$1') || taskSummary(p,zh) || p.reason;
  const historical = file && p.reports.find(f => f.path === file)?.source === 'pastDecision';
  // Both the composer and the sent excerpt display the first line. Keep the
  // routing markers on their own lines and the full request in decisionContext.
  const heading = active ? decisionHeadline(active.question || '', active.title || p.title, zh) : p.title;
  return [heading, '[' + p.id + ']', active && '[' + active.id + ']',
    active && p.title !== heading && p.title,
    active?.targets?.map(x => '[task:' + x.taskId + '] [' + x.stepId + ']').join(' '),
    active && choiceReference(active,zh),
    report, historical && (zh ? '历史材料，相关决定已处理' : 'Historical material, decision already handled'),
    lastDecision && (zh ? '上次决定 · ' : 'Last decision · ') + lastDecision,
    context,
    digest && digest.day === p.briefing?.day && ((zh ? '当日自主活动 · ' : 'Daily background activity · ') + digestSummary(digest,zh)),
    digest && digest.day === p.briefing?.day && briefingUpdate(digest,zh),
    !active && !file && p.followUps?.[0]?.summary].filter(Boolean).join('\n');
}

export function briefingUpdate(digest: ActivityDigest, zh: boolean) {
  const n = digest.groups.reduce((total, g) => total + (g.afterBriefing ?? 0), 0);
  if (!n) return '';
  const time = new Date(digest.at).toLocaleTimeString(zh ? 'zh-CN' : 'en-GB', {
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  return zh ? `简报后新增 ${n} 次运行 · 更新至 ${time}`
    : `${n} new ${n === 1 ? 'run' : 'runs'} since the briefing · Updated ${time}`;
}

export function groupSummary(g: ActivityDigest['groups'][number], zh: boolean) {
  const lastFailed = ['error','failed','timed_out','crashed','timeout'].includes(g.latest);
  return [
    zh ? `运行 ${g.runs} 次` : `${g.runs} ${g.runs===1?'run':'runs'}`,
    g.afterBriefing && (g.afterBriefing === g.runs
      ? (zh ? '简报后新增' : 'Since briefing')
      : (zh ? `简报后新增 ${g.afterBriefing} 次` : `${g.afterBriefing} since briefing`)),
    g.reviewed && (zh ? `Twin 已研判 ${g.reviewed} 项` : `${g.reviewed} reviewed by Twin`),
    g.followUps && (zh ? `${g.followUps} 条跟进提示` : `${g.followUps} follow-up hints`),
    lastFailed ? (zh ? '最近一次失败' : 'Latest run failed')
      : g.failures && ['success','completed','done'].includes(g.latest) && (zh ? '已自行恢复' : 'Recovered'),
  ].filter(Boolean).join(' · ');
}

export function digestSummary(digest: ActivityDigest, zh: boolean) {
  const recovered = digest.groups.filter(g => g.failures > 0 && ['success','completed','done'].includes(g.latest)).length;
  const failed = digest.groups.filter(g => ['error','failed','timed_out','crashed','timeout'].includes(g.latest)).length;
  const runs = digest.groups.reduce((n,g) => n + g.runs,0);
  const requests = digest.groups.filter(g => g.historicalRequest).length;
  const hints = digest.groups.reduce((n,g) => n + (g.followUps || 0),0);
  const reviewed = digest.groups.reduce((n,g) => n + (g.reviewed || 0),0);
  return [
    zh ? digest.groups.length + ' 项活动，共运行 ' + runs + ' 次' : runs + ' runs across ' + digest.groups.length + ' activities',
    reviewed && (zh ? 'Twin 已研判 ' + reviewed + ' 项' : reviewed + ' reviewed by Twin'),
    requests ? (zh ? requests + ' 条历史请求待核实' : requests + ' earlier requests to verify')
      : hints && (zh ? hints + ' 条自动跟进提示' : hints + ' automatic follow-up hints'),
    recovered && (zh ? recovered + ' 项已自行恢复' : recovered + ' recovered'),
    failed && (zh ? failed + ' 项最近一次失败' : failed + ' failed on the latest run'),
  ].filter(Boolean).join(zh ? '，' : ' · ');
}
