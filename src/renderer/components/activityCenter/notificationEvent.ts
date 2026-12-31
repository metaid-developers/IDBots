import { decisionHeadline } from '../../../shared/decisionPresentation';
import { deliveryIssueLabel, deliveryReviewHint } from '../../../shared/deliveryIssue';
import { workerCheckLabel } from '../../../main/shared/studioLocalAcceptance';
import { briefingUpdate, decisionContext, decisionExcerpt, digestSummary, localDeliveryFor, primaryReportFor, stepPreview, type ActivityRow } from './model';

function preview(text: string, zh: boolean, compact = false) {
  const limit = compact ? (zh ? 44 : 94) : (zh ? 84 : 150);
  const chars = Array.from(text.replace(/\s+/g,' ').trim());
  return chars.length > limit ? chars.slice(0,limit-1).join('') + '…' : chars.join('');
}

// A notification answers "what changed for me?". No raw tool output, worker
// logs, draft names or old rulings belong in the collapsed message.
export function notificationEvent(row: ActivityRow, zh: boolean) {
  const { process: p, decision: d, digest } = row;
  const t = (en: string, cn: string) => zh ? cn : en;
  if (row.approval || row.trade) {
    const { approval, trade } = row;
    const title = approval?.title || trade?.headline || t('Orderbook update','交易动态');
    return {
      kind: approval ? 'tradeReview' as const : 'trade' as const,
      source: approval ? t('Review trade','待确认交易') : t('Trade result','交易结果'),
      title, subject: p?.kind === 'task' && p.title !== title ? p.title : '',
      message: approval ? t('No action on timeout.', '超时不执行。') : trade?.detail || '',
      details:[], briefingBody:'', urgent:!!approval, unavailable:false, report:undefined, file:undefined,
    };
  }
  if (row.reminder) {
    const source = row.reminder.preview ? t('Reminder preview','提醒预览') : t('Reminder','到点提醒');
    return {
      kind:'reminder' as const, source, title:row.reminder.text, subject:'', message:'', details:[],
      briefingBody:'', urgent:false, unavailable:false, report:undefined, file:undefined,
    };
  }
  const delivery = p && !d ? localDeliveryFor(p) : undefined;
  const report = p && (delivery?.report || primaryReportFor(p,d) || (d && stepPreview(p,d)) || (d?.previewOnly && !d.deliveryUnavailable
    ? p.reports.find(f => f.source === 'decision' && f.path === d.previewOnly) : undefined) || (!d && !p.blocker && p.kind==='report'
    ? p.reports.find(file => !file.source) : undefined));
  const result = report?.path.split(/[\\/]/).pop();
  const unverified = !!report && !d && p?.unverifiedReport === report.path;
  const unavailable = !!(d?.deliveryUnavailable || p?.deliveryUnavailable);
  const urgent = !!(d || p?.blocker);
  const complete = p?.state === 'done' || p?.state === 'completed';
  const partial = !delivery && p?.kind === 'task'
    && p.workers?.some(w => w.submission === 'missing' || w.submission === 'late');
  const kind = d ? 'decision' : p?.blocker || unavailable || p?.state === 'failed' ? 'blocked'
    : row.section === 'digest' ? 'digest' : p?.kind === 'order' ? 'order'
    : p?.kind === 'system' ? 'system' : partial || unverified ? 'incomplete' : 'delivery';
  let source = {
    decision: d?.replyState === 'processing' ? t('Reply received','已收到回复')
      : d?.replyState === 'unresolved' ? t('Check your reply','需要核对回复') : t('Your decision','需要你决定'),
    blocked: t('Needs attention','需要关注'),
    digest: t('Daily briefing','每日简报'), order: t('Order update','订单动态'),
    system: t('System','系统通知'),
    incomplete: unverified ? t('Review unverified','验收凭据不足') : t('Incomplete record','交付记录不完整'),
    delivery: delivery ? t('Accepted by Twin','Twin 自主验收')
      : report ? t('Delivered','已交付') : complete ? t('Completed','已完成') : t('Update','进展'),
  }[kind];
  const question = d?.reviewRequested ? d.question?.replace(/^(?:待你验收|Review submission) · /,'') : d?.question;
  const title = (d && decisionHeadline(question || '', d.title || '', zh)) || p?.title || (digest?.day || '') + t(' · Daily briefing',' · 自主活动简报');
  const schedule = p?.kind === 'schedule';
  const context = d && d.replyState !== 'processing' ? decisionContext(d,zh,schedule) : [];
  const subject = d && p ? [schedule && p.origin,p.title !== title && !title.endsWith(' · ' + p.title) && p.title].filter(Boolean).join(' · ') : '';
  let message = '';
  let briefingBody = p?.briefing?.markdown.trim() ?? '';
  if (d?.replyState === 'processing') message = t('Twin is processing your reply. The decision is still pending.','Twin 正在处理，决定尚未确认。');
  else if (d?.reviewRequested) {
    source = t('Review requested','待验收');
    message = report
      ? t('Check the file before accepting or requesting changes.', '请核对原件，再验收或提出修改意见。')
      : t('Check the evidence before accepting or requesting changes.', '请核对提交说明，再验收或提出修改意见。');
  }
  else if (d && schedule) {
    const why = context.find(line => line.value === d.progress) ?? context[0];
    message = preview(why?.value ?? '',zh);
    if (why && why.value !== d.progress && why.value !== d.background) message = why.label + ' · ' + message;
  }
  else if (d) {
    const structured = decisionExcerpt(d.question || '');
    const localBlock = structured && !d.delivery && !d.choices?.length &&
      /(?:自主|自动)验收[^。！？\n]{0,16}(?:拒绝|受阻|未通过|失败)/u.test(d.question);
    const summary = localBlock ? t('Twin could not complete automatic acceptance. Check the report and the reason in Studio.', 'Twin 未能完成自主验收。请到 Studio 核对终稿和原因。')
      : /LOCAL_REVIEW_BLOCKED/.test(d.progress || '')
      ? t('Automatic acceptance was blocked. Check the original and review details.', '自动验收未通过，请查看原件和核验说明。')
      : d.recommendation || decisionExcerpt(d.progress || '') || (structured ? d.progress : d.next) || '';
    if (summary.trim() !== title.trim()) message = preview(summary,zh,!!d.recommendation);
  }
  else if (p?.blocker) message = [p.blocker.reason,p.blocker.next].filter(Boolean).join(' ');
  else if (unavailable) message = deliveryIssueLabel(p?.deliveryIssue, zh)
    + (zh ? '。' : '. ') + deliveryReviewHint(p?.deliveryIssue, zh);
  else if (unverified) message = t('File available. No verifiable Twin acceptance receipt.', '原件可查看，未找到可核验的 Twin 自主验收凭据。');
  else if (p?.briefing || digest) {
    // Only preview the headline. Earlier fallback bodies may contain raw
    // task envelopes or identifiers further down in a Bot's activity list.
    const [lead] = briefingBody.split(/\r?\n/,1);
    const headline = lead.replace(/\[([^\]]+)\]\([^)]+\)/g,'$1').replace(/[#*_>]/g,'').trim();
    // Preserve linked or truncated lines in the full reader.
    if (headline && headline.length <= 160 && !lead.includes('](')) {
      briefingBody = briefingBody.slice(lead.length).trim();
    }
    message = [headline.length > 160 ? headline.slice(0,159) + '…' : headline,
      digest && (briefingUpdate(digest,zh) || digestSummary(digest,zh))].filter(Boolean).join('\n');
  }
  else if (p?.kind === 'order' || p?.kind === 'system') message = p.reason;
  else if (p?.state === 'failed') message = t('This run failed. Check the task for details.','执行失败，可在任务记录中查看原因。');
  else if (partial) {
    message = result
      ? t('The final file is available, but some submissions could not be matched.', '终稿可查看，部分提交未能单独核对。')
      : t('Some submissions could not be matched. Check the task before relying on the result.',
        '有交付记录未能核对，使用结果前请任务概览。');
  }
  else if (delivery) {
    source += ' · ' + workerCheckLabel(delivery.receipt.verifiedCriteria, zh);
    message = delivery.outcome ?? t('The local HTML file matches the accepted version. Open it for the result.',
      '本地 HTML 文件与验收版本一致，结论见原件。');
  }
  else if (result) message = result;
  else if (complete) message = p.steps?.skipped
    ? t(`${p.steps.accepted} steps accepted, ${p.steps.skipped} skipped.`, `已验收 ${p.steps.accepted} 步，跳过 ${p.steps.skipped} 步。`)
    : t('See the task for the record.','详情保留在任务记录中。');
  // A scheduled run's disclosure must keep the whole evidence sequence.
  // Only omit an ordinary recommendation already shown in full above.
  const details = schedule ? context : context.filter(({value}) => value !== d?.recommendation || message !== value.trim());
  return {
    kind, source, title, subject, message, details, briefingBody, urgent, unavailable, report: unavailable ? undefined : report,
    file: (kind === 'delivery' || unverified) && !unavailable ? result : undefined,
  };
}

export function notificationDay(row: ActivityRow, zh: boolean, now: Date) {
  if (row.decision?.replyState === 'processing') return zh ? 'Twin 处理中' : 'With Twin';
  if (row.approval || row.decision || (row.process?.blocker && !row.trade)) return zh ? '待你处理' : 'For you';
  const date = new Date(row.at);
  if (date.toDateString() === now.toDateString()) return zh ? '今天' : 'Today';
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate()-1);
  if (date.toDateString() === yesterday.toDateString()) return zh ? '昨天' : 'Yesterday';
  return date.toLocaleDateString(zh ? 'zh-CN':'en-GB',{
    month:'long',day:'numeric',weekday:'short',year: date.getFullYear() !== now.getFullYear() ? 'numeric' : undefined,
  });
}
