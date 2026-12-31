// Only compare plain tables with the immediately following note. Neither
// side is authoritative. Give the Twin the numeric counterexample, never
// text from an untrusted cell as a new instruction.
export type ReportRow = { label: string; cells: string[]; span?: number };
export type ReportTable = { title: string; rows: ReportRow[]; invalid?: boolean };

const compact = (s: string) => s.replace(/\s+/g, '');
const count = (s: string, unit: string | undefined) => {
  const m = /^(\d{1,7})([人份件包封])?(?:[（(](?:预计|预估|计划)[）)])?$/.exec(compact(s));
  return m && (!m[2] || !unit || m[2] === unit) ? Number(m[1]) : NaN;
};

function referenceIssue(headings: string[], note: string, index: number) {
  const pointer = /第(\d{1,2})列(?:的)?([\p{Script=Han}]{2,12})(?=$|[，,、。)）])/u.exec(note);
  if (!pointer) return;
  const column = Number(pointer[1]);
  if (column < 1 || column > headings.length) return;
  const requested = pointer[2].replace(/(?:窗口|一栏)$/, '');
  if (requested.length < 2) return;
  const candidates = headings.flatMap((h,i) => h.includes(requested) ? [i + 1] : []);
  if (candidates.length !== 1 || candidates[0] === column) return;
  return 'CHECK_TABLE_REFERENCE: The note after table ' + index + ' points to column ' + column
    + ', but the named heading matches only column ' + candidates[0] + '. Check the reference or use the heading directly.';
}

function rangeIssue(headings: string[], rows: ReportRow[], note: string, index: number) {
  const subject = headings[0].replace(/(?:人数|数量|人次|[A-Z])$/, '');
  if (!/^[\p{Script=Han}]{2,12}$/u.test(subject)) return;
  const parts = note.split(subject);
  if (parts.length !== 2) return;
  // A second limit may precede the subject. Ignore a heading before a colon.
  const lead = parts[0].split(/[：:]/).pop() ?? '';
  if (/[\d，,、]/.test(lead)) return;
  const afterSubject = parts[1];
  const scope = /^(?:达|为)?(\d{1,7})([人份件包封])?(?:及)?以上[，,：:]/.exec(afterSubject);
  if (!scope || /举例|为例|例如|至少|至多|最多|最少|分别|不超过|约|其中|仅|上限|下限|每人|各自|区间/.test(note)) return;
  const tail = afterSubject.slice(scope[0].length);
  // A bare numeric claim about one explicit field. Ranges and qualified
  // examples have a different meaning and stay with the human/AI reviewer.
  // Never skip an intervening condition to reach the final number. Only
  // unwrap an explicit numeric breakdown, e.g. "open 4 (54 items, spare 5)".
  const breakdown = /^[^，,、：:（()）]+[（(](?:\d{1,7}[人份件包封]?[，,、])+([^（()）]+)[）)]$/.exec(tail);
  const claim = /^([\p{Script=Han}]{1,10}?)(?:为|是|=)?(\d{1,7})([人份件包封])?$/u.exec(breakdown?.[1] ?? tail);
  if (!claim) return;
  const field = claim[1];
  const matches = headings.flatMap((h,i) => i > 0 && (h === field || h === field + '量') ? [i] : []);
  if (matches.length !== 1) return;
  const column = matches[0];
  const start = Number(scope[1]), expected = Number(claim[2]);
  // A plateau can hide a later counterexample. Compare only observed inputs
  // and report the smallest contradiction regardless of display order.
  const seen = new Set<number>();
  let conflict: { input: number; value: number } | undefined;
  for (const row of rows) {
    const input = count(row.label, scope[2]);
    if (!Number.isFinite(input) || seen.has(input)) return;
    seen.add(input);
    if (input < start || (conflict && input > conflict.input)) continue;
    const value = count(row.cells[column - 1], claim[3]);
    if (Number.isFinite(value) && value !== expected) conflict = { input, value };
  }
  if (!conflict) return;
  return 'CHECK_TABLE_RANGE: The note after table ' + index + ' claims column ' + (column + 1)
    + ' for inputs ≥ ' + start + ' is ' + expected + ', but ' + conflict.input + ' → ' + conflict.value
    + '. Check the entire range. Scope the example or give each applicable value.';
}

export function checkTableNote(table: ReportTable, note: string, index: number) {
  const [header, ...rows] = table.rows;
  if (table.invalid || !header || !rows.length || header.span
    || rows.some(row => row.span || row.cells.length !== header.cells.length)) return;
  const headings = [header.label, ...header.cells].map(compact);
  if (headings.some(h => !h || h.length > 80) || /[「」“”"《》]|不是|并非|原文|误写|错误|不要|勿|不应|旧版|不再|曾经/.test(note)) return;
  return referenceIssue(headings, compact(note), index) ?? rangeIssue(headings, rows, compact(note), index);
}
