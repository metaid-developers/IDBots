import { parse, type DefaultTreeAdapterTypes } from 'parse5';

import { checkTableNote, type ReportTable as Table } from './studioReportTableChecks';
type Probe = { table: number; row: number; baseline: string; firstLater: string; latest: string; beyond: string };

const latestStart = /最[晚迟](?:可)?(?:开工|开始|启动|出发|动工)|\blatest (?:allowed |possible )?(?:start|departure)\b/i;
const baselineHeading = /^(?:不调整|原方案|原计划|不变|照常|无调整|baseline|unchanged|no (?:change|adjustment)s?|as planned|original plan)$/i;
const clock = (minutes: number) => [Math.floor(minutes / 60), minutes % 60].map(n => String(n).padStart(2, '0')).join(':');
function minute(cell: string) {
  const parts = /^([01]?\d|2[0-3]):([0-5]\d)(?:\s*[（(][^0-9()（）]{1,18}[）)])?$/.exec(cell);
  return parts ? 60 * Number(parts[1]) + Number(parts[2]) : NaN;
}

type Comparison = { label: string; columns: string[]; cells: string[]; row: number };
const planHeading = /^(?:方案|选项|调整方案|plan|option|alternative)$/i;

// A comparison may run across a row or down a group of rows. Only the
// case label may span multiple rows. Never fill an option or a time from
// an adjacent cell. Keep original coordinates for the reviewer.
function comparisons(table: Table): Comparison[] {
  const [header, ...rows] = table.rows;
  if (table.invalid || !header || header.span || header.cells.length < 2 || header.cells.length > 8) return [];
  const width = header.cells.length;
  // A table may name the time in each heading, with a quantity band
  // and a free-text instruction to either side. Compare only clock columns.
  const timed = header.cells.flatMap((cell, i) => {
    const plan = /^(.+?)\s*最[晚迟](?:可)?(?:开工|开始|启动|出发|动工)(?:时刻|时间)?$/.exec(cell)?.[1].trim();
    return plan ? [{plan, i}] : [];
  });
  if (timed.length > 1 && timed.some(c => baselineHeading.test(c.plan))) {
    if (rows.some(r => r.span) || new Set(timed.map(t => t.plan)).size !== timed.length) return [];
    return rows.flatMap((r, index) => r.cells.length === width
      ? [{label:r.label, row:index + 2, columns:timed.map(t => t.plan), cells:timed.map(t => r.cells[t.i])}] : []);
  }
  if (header.cells.some(c => baselineHeading.test(c))) {
    if (!latestStart.test(table.title + ' ' + header.label) || rows.some(r => r.span)) return [];
    return rows.flatMap((r, index) => r.cells.length === width
      ? [{ label: r.label, row: index + 2, columns: header.cells, cells: r.cells }] : []);
  }
  if (header.cells.filter(c => latestStart.test(c)).length !== 1
      || header.cells.filter(c => planHeading.test(c)).length !== 1) return [];
  const option = header.cells.findIndex(c => planHeading.test(c));
  const limit = header.cells.findIndex(c => latestStart.test(c));
  const groups = new Map<string, Comparison>();
  let remaining = 0;
  let group: Comparison | undefined;
  for (const [index, raw] of rows.entries()) {
    let cells = raw.cells;
    if (remaining) {
      if (raw.span || cells.length !== width - 1) return [];
      cells = [raw.label, ...cells];
      remaining--;
    } else {
      if (!raw.label || cells.length !== width) return [];
      if (!group || group.label !== raw.label) {
        if (groups.has(raw.label)) return [];
        group = { label: raw.label, row: index + 2, columns: [], cells: [] };
        groups.set(raw.label, group);
      }
      remaining = (raw.span ?? 1) - 1;
    }
    if (!group || !cells[option] || group.columns.length >= 8 || group.columns.includes(cells[option])) return [];
    group.columns.push(cells[option]);
    group.cells.push(cells[limit]);
    if (baselineHeading.test(cells[option])) group.row = index + 2;
  }
  return remaining ? [] : Array.from(groups.values());
}

// Read only plain same-day comparisons with an explicit baseline. The table
// is a source of counterexamples to test, never a proof of the underlying math.
function compareStarts(tables: Table[], instructions: string[]) {
  const probes: Probe[] = [];
  let conflict: Probe | undefined;
  for (const [table, data] of tables.entries()) {
    const cases = comparisons(data);
    const labels = new Set(cases.map(c => caseKey(c.label)));
    for (const { label, columns, cells, row } of cases) {
      if (columns.filter(c => baselineHeading.test(c)).length !== 1) continue;
      const base = columns.findIndex(c => baselineHeading.test(c));
      const times = cells.map(minute);
      const start = times[base];
      const end = Math.max(...times);
      if (!Number.isFinite(end) || end <= start || end === 1439 || end - Math.min(...times) >= 720) continue;
      const probe = { table: table + 1, row, baseline: clock(start), firstLater: clock(start + 1), latest: clock(end), beyond: clock(end + 1) };
      probes.push(probe);
      if (!conflict && unscopedChoice(label, columns, times, base, instructions, labels)) conflict = probe;
      if (probes.length >= 12) return { probes, conflict };
    }
  }
  return { probes, conflict };
}

const key = (s: string) => s.replace(/\s+/g, '').replace(/档$/, '').toLowerCase();
const caseKey = (label: string) => key(label.replace(/\s*[（(][^()（）]{1,20}[）)]$/, ''));

// Require a direct directive, or an explicit restriction of the baseline
// to another case from the very same table. Never execute quoted advice.
function unscopedChoice(label: string, columns: string[], times: number[], base: number,
  instructions: string[], labels: ReadonlySet<string>) {
  const name = caseKey(label);
  if (!/^[\p{L}\d-]{2,24}$/u.test(name)) return false;
  const options = columns.map((c,i) => times[i] > times[base]
    ? /^(?:(?:plan|option|方案)\s*)?([a-z])(?=$|\s|[（(])/i.exec(c)?.[1].toLowerCase() : undefined);
  return instructions.some(clause => {
    if (/\d[:：]\d|[<>≤≥]|[若当如]|除非|条件|限制|仅在|之后|之前|以[前后]|来不及|赶不上|延误|迟到|提前|不足|不够|情况下|时[，,]|才(?:能|应)|\b(?:if|before|after|when|unless|once|given|except|since)\b/i.test(clause)) return false;
    const exclusive = /^(?:不调整|无需调整|原方案)\s*(?:只|仅)(?:对|适用于)\s*([\p{L}\d -]{1,32}?)(?:[（(]([^()（）]{1,24})[）)])?\s*(?:成立|有效|可行)$/u.exec(clause);
    if (exclusive) {
      const only = key(exclusive[2] || exclusive[1]);
      return only !== name && labels.has(only);
    }
    const line = clause.replace(/\s*[（(][^()（）]{1,48}[）)]/g, '').trim();
    // In a contrast such as "A has no effect on X, Y must use A", the
    // second directive has its own subject. Keep time guards on either side.
    const directive = line.split(/(?:无收益|无效|不起作用|不省时|no effect|no benefit)\s*[,，]\s*/i).at(-1)!;
    const direct = /^([\p{L}\d -]{2,32}?)\s*[:：,，]?\s*(?:(?:只能|必须)(?:直接)?|应(?:该)?直接)(?:使?用|选(?:择)?|采用)\s*(?:方案\s*)?([a-z])$/iu.exec(directive)
      ?? /^(?:for )?([\p{L}\d -]{2,32}?)\s*[:,]?\s+(?:must (?:use|choose|select)|(?:use |choose |select )?only)\s+(?:(?:plan|option)\s+)?([a-z])\.?$/iu.exec(directive);
    return !!direct && key(direct[1]) === name && options.includes(direct[2].toLowerCase());
  });
}

type Node = DefaultTreeAdapterTypes.Node;
export function readReportContent(bytes: Buffer) {
  const stack: Array<Node | string | (() => void)> = [parse(bytes.toString('utf8'))];
  const parts: string[] = [];
  const tables: Table[] = [];
  const instructions: string[] = [];
  const tableIssues = new Set<string>();
  let previous: { parent: Node; table: Table; index: number } | undefined;
  let title = '';
  let table: Table | undefined;
  let row: string[] | undefined;
  let span: number | undefined;
  let quoted = 0;
  while (stack.length) {
    const node = stack.pop()!;
    if (typeof node === 'function') { node(); continue; }
    if (typeof node === 'string') { parts.push(node); continue; }
    if ('value' in node) {
      if (node.value.trim()) previous = undefined;
      parts.push(node.value.replace(/\s+/g, ' '));
      continue;
    }
    if (!('childNodes' in node)) continue;
    if ('tagName' in node) {
      const tag = node.tagName;
      const adjacent = previous?.parent === node.parentNode ? previous : undefined;
      previous = undefined;
      if (['head', 'style', 'script', 'template', 'title'].includes(tag)
          || node.attrs.some(a => a.name === 'hidden' || (a.name === 'aria-hidden' && a.value.trim() === 'true')
            || (a.name === 'style' && /display\s*:\s*none|visibility\s*:\s*hidden/i.test(a.value)))) continue;
      if (/^(?:p|div|br|tr|li|dt|dd|h[1-6]|section|footer|header|summary|figure|figcaption)$/.test(tag)) {
        parts.push('\n');
        stack.push('\n');
      } else if (tag === 'td' || tag === 'th') stack.push(' | ');
      const start = parts.length;
      const text = () => parts.slice(start).join('').trim().replace(/\s+/g,' ');
      if (tag === 'blockquote' || tag === 'q' || tag === 'pre' || tag === 'code') {
        quoted++;
        stack.push(() => { quoted--; });
      }
      if (!quoted && tag === 'table' && tables.length < 24) {
        if (table) table.invalid = true;
        table = {title,rows:[]};
        tables.push(table);
        stack.push(() => {
          if (table && node.parentNode) previous = {parent:node.parentNode, table, index:tables.length};
          table = undefined;
        });
      } else if (!quoted && !table && /^h[1-6]$/.test(tag)) {
        stack.push(() => { title = text().slice(0,160); });
      } else if (table && tag === 'caption') {
        stack.push(() => { if (table) table.title = text().slice(0,160); });
      } else if (table && tag === 'tr') {
        row = [];
        span = undefined;
        stack.push(() => {
          if (row && table) {
            if (table.rows.length >= 64 || row.length > 9) table.invalid = true;
            else table.rows.push({ label: row[0] ?? '', cells: row.slice(1), span });
          }
          row = undefined;
        });
      } else if (row && (tag === 'th' || tag === 'td')) {
        const rows = node.attrs.find(a => a.name === 'rowspan')?.value;
        if (table) {
          if (node.attrs.some(a => a.name === 'colspan')) table.invalid = true;
          if (rows !== undefined && rows !== '1') {
            if (row.length || !/^[2-8]$/.test(rows)) table.invalid = true;
            else span = Number(rows);
          }
        }
        stack.push(() => { if (row && row.length < 10) row.push(text()); });
      } else if (!quoted && !table && (tag === 'li' || tag === 'p' || tag === 'div')) {
        // Only collect leaf blocks. In particular, don't re-interpret an
        // enclosed quotation, table, or source excerpt as an instruction.
        if (!node.childNodes.some(c => 'tagName' in c && /^(?:blockquote|q|code|pre|table|li|div|p|ul|ol|section|article)$/.test(c.tagName))) {
          stack.push(() => {
            if (parts.length - start > 96 || instructions.length >= 256) return;
            // A quote alone is never a recommendation. In “no change”
            // applies ONLY to X, test the author's explicit attribution.
            const item = parts.slice(start).join('')
              .replace(/[「“"][\p{L}\d ]{0,32}(?:不用改|不调整|无需调整)[」”"](?=\s*(?:只|仅)对)/gu, '不调整')
              .replace(/[「“][^」”]*[」”]|"[^"]*"/g, '');
            for (const clause of item.split(/[。；;!！\n]/)) {
              if (instructions.length >= 256) break;
              if (adjacent && clause.length <= 200 && tableIssues.size < 4) {
                const issue = checkTableNote(adjacent.table, clause, adjacent.index);
                if (issue) tableIssues.add(issue);
              }
              if (clause.length <= 200 && /只能|必须|应(?:该)?直接|[只仅](?:对|适用于)|\bonly\b|\bmust\b/i.test(clause)) {
                instructions.push(clause.trim().replace(/^\d{1,2}[.、]\s*/, ''));
              }
            }
          });
        }
      }
    }
    for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]);
  }
  const content = parts.join('').split('\n').map(line => line.trim().replace(/ \|$/, '')).filter(Boolean).join('\n');
  return {content, tableIssues: [...tableIssues], ...compareStarts(tables,instructions)};
}

export function explainStartConflict(p: Probe) {
  return 'CHECK_ADVICE_SCOPE: An unqualified statement excludes the unchanged plan without a time condition. '
    + 'Compare table ' + p.table + ', row ' + p.row + ' at ' + p.baseline + ' (baseline), '
    + p.firstLater + ', ' + p.latest + ' and ' + p.beyond + '. '
    + 'Check the source constraints and every summary, including commentary on earlier advice. State when the unchanged option suffices, the actual switching interval and when even the fastest option misses. '
    + 'If another restriction rules out the baseline, state it in that same item. Correct the report, check the summary and preview again. Keep accepted inputs.';
}
