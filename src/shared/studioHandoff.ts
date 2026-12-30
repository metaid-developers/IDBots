// Display-only. The attempt that woke a Twin is not necessarily a delivery.
export type StudioReviewStage = 'resuming' | 'investigating' | 'consolidating';

export function studioReviewCopy(stage: StudioReviewStage, zh: boolean, twin: string) {
  switch (stage) {
    case 'resuming':
      return zh
        ? { label: '恢复中', headline: twin + ' 正在恢复协作', caption: '重启中断了执行，正在核对已完成的工作和剩余分工。' }
        : { label: 'Resuming', headline: twin + ' is resuming the work', caption: 'Checking what finished before the restart and what still needs doing.' };
    case 'investigating':
      return zh
        ? { label: '排查中', headline: twin + ' 正在排查执行问题', caption: '这次执行没有正常结束，正在检查原因和后续安排。' }
        : { label: 'Checking', headline: twin + ' is checking an interrupted run', caption: 'Checking what went wrong and how to continue.' };
    case 'consolidating':
      return zh
        ? { label: '汇总中', headline: twin + ' 正在汇总终稿', caption: '分工成果已通过核验，终稿将在验收后交付。' }
        : { label: 'Consolidating', headline: twin + ' is preparing the final report', caption: 'The inputs passed review. The final report still needs verification.' };
  }
}

// Count assignments, not unique actors: a Bot may own several open steps.
export function queuedAssignmentLabel(total: number, queued: number, zh: boolean): string | undefined {
  if (queued < 1 || queued > total) return;
  if (queued === total) return zh ? `${queued} 项分工排队中` : `${queued} assignment${queued === 1 ? '' : 's'} queued`;
  return zh ? `${total - queued} 项执行中，${queued} 项排队中` : `${total - queued} running, ${queued} queued`;
}

export function studioReviewingLabel(worker: string | undefined, zh: boolean, twin: string) {
  const name = worker?.trim();
  if (!name) return zh ? twin + ' 正在核验协作成果' : twin + ' is reviewing the results';
  return zh ? twin + ' 正在核验 ' + name + ' 的交付' : twin + ' reviewing: ' + name;
}

export function studioProgressLabel(note: string, zh: boolean): string {
  return note.startsWith('submitted for review:')
    ? (zh ? '原件已提交，等待复验' : 'Submitted · awaiting verification')
    : note;
}

export function withoutAssigneePrefix(title: string, name?: string | null): string {
  const value = title.trim();
  const assignee = name?.trim();
  if (!assignee || !value.startsWith(assignee)) return value;
  const tail = value.slice(assignee.length);
  return /^\s*[:：·]/.test(tail) ? tail.replace(/^\s*[:：·]\s*/, '') || value : value;
}
