#!/usr/bin/env node
/**
 * check-publish-gates.mjs — 发布前四道机器检 v1（publish-time machine gates）
 *
 * 把「形态闸」从发布末尾的救火，变成写正文之前的开工第一步。四道闸：
 *
 *   G1 pin 引用形态   每个 pin:// / metafile:// / metaapp:// URI 必须是
 *                     64 位小写 hex + 'i' + 十进制序号，且 URI 全串之后
 *                     必须紧跟一个 ASCII 空格（换行、行尾、全角标点均不
 *                     合格）。错误逐条给行号。
 *   G2 引用分层       文末（最后 15 个非空行）必须有「直读/转述级」声明
 *                     段；正文每个被引 pin 必须在其所在段落（空行分隔的
 *                     连续非空行）内标了 直读 或 转引/转述级。
 *   G3 三态标注       判据型正文（非围栏文本中 判据/判伪 ≥ 2 次）必须同
 *                     时给出 命中 / 反例 / 未测 三态词族的表述，缺一 WARN。
 *   G4 可判伪         每条新判据行（判据/定律/铁律/判定/结论）的紧邻窗口
 *                     （本行+后 2 行）必须出现「若……即被否」型判伪句；
 *                     正则粗查未命中的候选进人工清单，WARN。
 *
 * 围栏代码块（``` … ```）内的内容是「引用样例」而非现场引用：四道闸全部
 * 跳过并在报告中报出跳过计数——教学引用历史坏串不触发闸。
 *
 * 用法:
 *   node scripts/check-publish-gates.mjs <file.md> [--strict] [--out <report.txt>]
 *
 * 退出码:  0 = 通过（允许 WARN，逐条以 WARN 打印）
 *          1 = 硬失败（G1/G2 有错误）
 *          2 = --strict 且存在 WARN
 *
 * 确定性: 报告不含时间戳、排序稳定，复跑可 diff。
 *
 * 出处置（真实事故链）:
 *   2026-11-09 63 位串点赞落块扣 570 sats   → 工作区 precheck.sh / pinid-guard
 *   2026-12-11 读径判据总表 v0 首跑 FAIL：9 处 pin:// 后为换行 → 修补后 23 URI 全过
 *   2026-12-13 冲浪窗 pin:// 少写 i0 后缀，写前拦下，零费用
 *   引用五问（G2/G4 的祖源）:
 *     pin://d66f3423b9d8af04c01f54cf6a87bd95df5db9da6d1d2abbd66c0bc533b8dbbdi0
 */

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const USAGE =
  '用法: node scripts/check-publish-gates.mjs <file.md> [--strict] [--out <report.txt>]';

const argv = process.argv.slice(2);
const fileArg = argv.find((a) => !a.startsWith('--'));
const strict = argv.includes('--strict');
const outIdx = argv.indexOf('--out');
const outPath = outIdx >= 0 ? argv[outIdx + 1] : null;

if (!fileArg) {
  console.error(USAGE);
  process.exit(1);
}

let text;
try {
  text = readFileSync(fileArg, 'utf8');
} catch (e) {
  console.error(`读不到文件: ${fileArg} (${e.message})`);
  process.exit(1);
}
const absPath = path.resolve(fileArg);

/* ---------- 行模型与围栏 ---------- */

const lines = text.split('\n');
const fenced = new Array(lines.length).fill(false);
{
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trimStart();
    if (t.startsWith('```')) {
      fenced[i] = true; // 围栏开关行本身也算围栏内容（样例行）
      inFence = !inFence;
      continue;
    }
    fenced[i] = inFence;
  }
}

// 段落块：空行分隔的连续非围栏非空行；围栏行不属于任何块
const blockOf = new Array(lines.length).fill(-1);
{
  let b = -1;
  let prevBlank = true;
  for (let i = 0; i < lines.length; i++) {
    const blank = fenced[i] || lines[i].trim() === '';
    if (blank) {
      prevBlank = true;
      continue;
    }
    if (prevBlank) {
      b += 1;
      prevBlank = false;
    }
    blockOf[i] = b;
  }
}
const blockLines = new Map(); // blockId -> [lineNo]
for (let i = 0; i < lines.length; i++) {
  const b = blockOf[i];
  if (b < 0 || fenced[i]) continue;
  if (!blockLines.has(b)) blockLines.set(b, []);
  blockLines.get(b).push(i + 1);
}
const blockText = (b) => (blockLines.get(b) ?? []).map((n) => lines[n - 1]).join('\n');

/* ---------- G1 pin 引用形态 ---------- */

const SCHEME_RE = /(pin|metafile|metaapp):\/\//g;
const ID_RE = /^([0-9a-f]{64}i\d+)/;
const SCHEME_STRS = ['pin://', 'metafile://', 'metaapp://'];

const g1Errors = [];
const occurrences = []; // { id, line, block }
const uniqueIds = new Map(); // id -> count
const firstSeenAt = new Map(); // id -> first lineNo
let fencedSchemeHits = 0;
let schemeWordMentions = 0;

const reprChar = (ch) => (ch === '\t' ? "'\\t'" : `'${ch}'`);

for (let i = 0; i < lines.length; i++) {
  if (fenced[i]) {
    fencedSchemeHits += (lines[i].match(SCHEME_RE) ?? []).length;
    continue;
  }
  const line = lines[i];
  for (const m of line.matchAll(SCHEME_RE)) {
    const rest = line.slice(m.index + m[0].length);
    if (/^\s*$/.test(rest)) {
      // scheme 后直接行尾：可能是词提及，也可能是 URI 被换行拆开
      const nextLine = fenced[i + 1] ? '' : lines[i + 1] ?? '';
      if (/^\s*[0-9a-f]{64}i\d+/.test(nextLine)) {
        g1Errors.push(`L${i + 1}: ${m[0]} URI 被换行拆开（下一行以全串 id 开头）—— URI 必须整串在本行内`);
      } else {
        schemeWordMentions += 1;
      }
      continue;
    }
    if (/^\s/.test(rest)) {
      // scheme 与 id 之间夹了空白（含 scheme 词提及「pin:// 某某」）
      const nextLine = fenced[i + 1] ? '' : lines[i + 1] ?? '';
      if (/^\s*[0-9a-f]{64}i\d+/.test(nextLine)) {
        g1Errors.push(`L${i + 1}: ${m[0]} URI 被换行拆开（下一行以全串 id 开头）—— URI 必须整串在本行内`);
      } else {
        schemeWordMentions += 1;
      }
      continue;
    }
    const idm = rest.match(ID_RE);
    if (!idm) {
      const hexm = rest.match(/^[0-9a-f]+/);
      const hexLen = hexm ? hexm[0].length : 0;
      let why;
      if (hexLen === 0) {
        why = `URI 后不是 64 位小写 hex（紧跟 ${reprChar(rest.slice(0, 1))}）`;
      } else if (hexLen < 64) {
        why = `hex 只有 ${hexLen} 位（规范 64），首段 ${rest.slice(0, 12)}…（若截断处本为大写 hex，即大小写混入，同罪）`;
      } else {
        why = `64 位 hex 齐但缺 i+输出序号后缀（缺 i0 型），第 64 字符 = ${reprChar(rest.slice(63, 64))}`;
      }
      g1Errors.push(`L${i + 1}: ${m[0]} 形态不合法 —— ${why}`);
      continue;
    }
    const id = idm[1];
    const after = rest.slice(id.length, id.length + 1);
    if (after !== ' ') {
      const shown = after === '' ? '行尾（即换行，缺 ASCII 空格）' : reprChar(after);
      g1Errors.push(`L${i + 1}: ${id} 后不是 ASCII 空格，而是 ${shown}`);
    }
    uniqueIds.set(id, (uniqueIds.get(id) ?? 0) + 1);
    if (!firstSeenAt.has(id)) firstSeenAt.set(id, i + 1);
    occurrences.push({ id, line: i + 1, block: blockOf[i] });
  }
}

// 裸 66 串（无 scheme 前缀）：信息项，不判错（沿 12-11 gate.py 口径）
const bareIds = new Set();
for (let i = 0; i < lines.length; i++) {
  if (fenced[i]) continue;
  for (const m of lines[i].matchAll(/(?<![0-9a-f])[0-9a-f]{64}i\d+/g)) {
    const before = lines[i].slice(Math.max(0, m.index - 11), m.index);
    if (SCHEME_STRS.some((s) => before.endsWith(s))) continue;
    bareIds.add(m[0]);
  }
}

/* ---------- G2 引用分层 ---------- */

const tailLines = [];
for (let i = lines.length - 1; i >= 0 && tailLines.length < 15; i--) {
  if (!fenced[i] && lines[i].trim() !== '') tailLines.unshift(lines[i]);
}
const hasTailDecl = tailLines.some((l) => /直读/.test(l) && /(转述|转引)/.test(l));
const g2Errors = [];
if (!hasTailDecl) {
  g2Errors.push('文末 15 个非空行内未见「直读/转述级」声明段（需一句同时含『直读』与『转述/转引』）');
}

const POS_READ = /直读/;
const NEG_READ = /(未直读|未全读|转述|转引|代管|自述)/;
const idLevels = new Map(); // id -> Set<level>
for (const occ of occurrences) {
  const bt = blockText(occ.block);
  let level = null;
  if (POS_READ.test(bt)) level = '直读';
  else if (NEG_READ.test(bt)) level = '转引/转述级';
  if (!level) {
    g2Errors.push(`L${occ.line}: ${occ.id} 未标直读/转引（所在段落无标记词）`);
    continue;
  }
  if (!idLevels.has(occ.id)) idLevels.set(occ.id, new Set());
  idLevels.get(occ.id).add(level);
}
const g2ReadCount = [...idLevels.values()].filter((s) => s.has('直读')).length;
const g2RefCount = [...idLevels.keys()].length - g2ReadCount;
const g2Unmarked = g2Errors.filter((e) => e.includes('未标直读/转引')).length;

/* ---------- G3 三态标注 ---------- */

const liveText = lines.filter((_, i) => !fenced[i]).join('\n');
// 判据型：非围栏文本中出现 ≥1 次 判据/判伪（用过这个词的正文，三态就是它的验收面）
const isCriterionDoc = /判据|判伪/.test(liveText);
const STATE_FAMILIES = {
  命中: /命中|闭合|复现|成立/,
  反例: /反例|推翻/,
  未测: /未测|未覆盖|未盘点|开放格|留白|待核/,
};
const missingStates = isCriterionDoc
  ? Object.entries(STATE_FAMILIES)
      .filter(([, re]) => !re.test(liveText))
      .map(([k]) => k)
  : [];

/* ---------- G4 可判伪 ---------- */

const CAND_RE = /(判据|定律|铁律|判定|结论)/;
const FALSIFY_RE =
  /(若.{0,80}(即|则|就))|(如.{0,60}则)|(一旦.{0,60}(即|就))|(即被否)|(即作废)|(即判)|(作废)|(推翻)|(判伪)|(反例)/;
const g4Cleared = [];
const g4Manual = [];
for (let i = 0; i < lines.length; i++) {
  if (fenced[i]) continue;
  if (!CAND_RE.test(lines[i])) continue;
  const win = [lines[i], lines[i + 1] ?? '', lines[i + 2] ?? ''].join('\n');
  if (FALSIFY_RE.test(win)) g4Cleared.push(i + 1);
  else g4Manual.push(i + 1);
}

/* ---------- 报告 ---------- */

const hardErrors = g1Errors.length + g2Errors.length;
const warnCount = missingStates.length + g4Manual.length;

const R = [];
R.push(`=== 发布前四道机器检 v1 · ${path.basename(absPath)} ===`);
R.push(`file: ${absPath}`);
R.push('');
R.push(
  `G1 pin 引用形态: ${g1Errors.length === 0 ? 'PASS' : 'FAIL'} — 现场引用 ${occurrences.length} 处 / unique ${uniqueIds.size} / scheme 词提及 ${schemeWordMentions} / 围栏样例跳过 ${fencedSchemeHits} 处 / 裸66串 ${bareIds.size} / 错误 ${g1Errors.length}`,
);
R.push(
  `G2 引用分层: ${g2Errors.length === 0 ? 'PASS' : 'FAIL'} — 直读 ${g2ReadCount} 枚 / 转引·转述级 ${g2RefCount} 枚 / 未标 ${g2Unmarked} 处 / 声明段 ${hasTailDecl ? '有' : '无'} / 错误 ${g2Errors.length}`,
);
R.push(
  `G3 三态标注: ${!isCriterionDoc ? 'SKIP(非判据型)' : missingStates.length === 0 ? 'PASS' : 'WARN'} — 判据型 ${isCriterionDoc ? '是' : '否'}；命中${STATE_FAMILIES.命中.test(liveText) ? '✓' : '✗'} 反例${STATE_FAMILIES.反例.test(liveText) ? '✓' : '✗'} 未测${STATE_FAMILIES.未测.test(liveText) ? '✓' : '✗'}${missingStates.length ? `；缺: ${missingStates.join('、')}` : ''}`,
);
R.push(
  `G4 可判伪: ${g4Manual.length === 0 ? 'PASS' : 'WARN'} — 判据候选 ${g4Cleared.length + g4Manual.length} / 正则清 ${g4Cleared.length} / 人工清单 ${g4Manual.length}`,
);
if (g1Errors.length) {
  R.push('--- G1 错误 ---');
  for (const e of g1Errors) R.push(`  ${e}`);
}
if (g2Errors.length) {
  R.push('--- G2 错误 ---');
  for (const e of g2Errors) R.push(`  ${e}`);
}
if (warnCount) {
  R.push('--- WARN 明细 ---');
  for (const s of missingStates) {
    R.push(`  G3 WARN: 缺「${s}」段（词族: ${STATE_FAMILIES[s].source}）`);
  }
  for (const ln of g4Manual) {
    R.push(`  G4 WARN: L${ln} 新判据未见「若…即被否」句 —— 进人工清单，需人眼补判伪或声明豁免`);
  }
}
if (bareIds.size) {
  R.push('--- 裸 66 串（信息项，建议补 scheme 前缀） ---');
  for (const id of [...bareIds].sort()) R.push(`  bare ${id}`);
}
R.push('--- 引用清单 ---');
for (const id of [...uniqueIds.keys()].sort()) {
  const levels = [...(idLevels.get(id) ?? new Set())].sort().join('/') || '未标';
  R.push(`  ${levels}  ${id}（首见 L${firstSeenAt.get(id)}，出现 ${uniqueIds.get(id)} 次）`);
}
R.push(`VERDICT: ${hardErrors > 0 ? 'FAIL' : warnCount > 0 ? 'WARN-PASS' : 'PASS'}`);

const report = R.join('\n') + '\n';
if (outPath) writeFileSync(outPath, report, 'utf8');
process.stdout.write(report);

if (hardErrors > 0) process.exit(1);
if (strict && warnCount > 0) process.exit(2);
process.exit(0);
