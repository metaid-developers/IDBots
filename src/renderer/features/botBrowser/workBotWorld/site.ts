import type { StageActivity, StageKind } from '../workBotLiveStageModel';
import type { Worksite } from './scenery';

const places: Record<StageKind, Worksite> = {
  app: 'engineering', code: 'engineering', automation: 'engineering', collaboration: 'exchange',
  image: 'atelier', video: 'film', audio: 'audio', sheet: 'data', slides: 'data',
  document: 'archive', knowledge: 'archive', research: 'observatory', chain: 'network', market: 'market', general: 'dock',
};

// A request may set the scenery while tools are still silent. This small local
// hint cannot create an action, change the phase, dispatch work or produce a file.
// Never consider assistant text, tool payloads, a previous turn or the bot profile.
function initialSetting(prompt: string | undefined): Worksite | undefined {
  const line = prompt?.trim().slice(0, 280).split(/[\r\n]/, 1)[0];
  if (!line || /^(?:>|[#{]|<|~~~)/.test(line)) return;
  for (const part of line.split(/[，,。；;.!！?？]/)) {
    if (/(?:不[是用想必]|不要|禁止|不用|无需|别|避免|\b(?:no|not|never|don't|without)\b)/iu.test(part)) continue;
    // A film editor can be the reader of a written brief. Prefer an explicit
    // deliverable over a profession or the topic of the brief.
    if (/(?:整理|写|制作|校对|撰写|审阅).{0,24}(?:文章|报告|文档|简报|方案|稿件|说明文)|\b(?:write|review|summarize).{0,26}\b(?:document|report|paper|brief)\b/iu.test(part)) return 'archive';
    if (/协同|协作|分派给|委派给|交叉复核|组织.{0,10}讨论|\b(?:collaborate|delegate|coordinate)\b/iu.test(part)) return 'exchange';
    if (/(?:画|制作|生成|创建|整理|做|设计).{0,14}(?:表格|图表|幻灯片|数据看板)|统计|数据分析|\b(?:spreadsheet|excel|dashboard|slides|pptx?)\b/iu.test(part)) return 'data';
    if (/(?:制作|画|设计|生成|做).{0,16}(?:封面|海报|缩略图)/u.test(part)) return 'atelier';
    if (/剪辑(?!师)|剪成|分镜|审片|抽帧|(?:检查|核对|审阅).{0,8}(?:短片|视频)|(?:剪|做|制作|生成|处理|导出).{0,16}(?:视频|短片|影片|片子|动画)|\b(?:edit|make|generate|create).{0,26}\b(?:video|movie|animation|clip)\b/iu.test(part)) return 'film';
    if (/生图|作图|画(?:一|张|图|个)|绘制|(?:画|做|设计|生成|制作).{0,16}(?:插图|图片|张图|图标|插画|壁纸|logo)|\b(?:draw|illustrate|paint)\b|\b(?:create|generate|design).{0,26}\b(?:image|poster|logo|cover)\b/iu.test(part)) return 'atelier';
    if (/混音|降噪|录音|剪.{0,6}音频|音频转|转写音频|(?:制作|做|剪|处理).{0,10}播客|\b(?:mix|edit|transcribe).{0,22}\b(?:audio|podcast|recording)\b/iu.test(part)) return 'audio';
    if (/编程|编写代码|写.{0,8}(?:脚本|代码|程序)|(?:开发|做|生成|新建|创建|渲染|写).{0,30}(?:网页|网站|应用|组件|html)|调试|修复.{0,10}bug|\b(?:debug|refactor|implement|code)\b|\b(?:build|create|render|write).{0,24}\b(?:website|app|html|script)\b/iu.test(part)) return 'engineering';
    if (/盘口深度|代币行情|订单簿深度|\b(?:token price|market depth)\b/iu.test(part)
      || (/(?:代币|metaid|orderbook|币种|\$[a-z]{2,12})/iu.test(part) && /价格|行情|报价|比价|多少钱|涨跌|币价|\bprice\b/iu.test(part))) return 'market';
    if (/调研|查找?资料|搜索|查一下|检索|查证|\b(?:research|look up|search)\b/iu.test(part)) return 'observatory';
  }
}

// Keep the last purposeful operation through incidental reads, file discovery,
// status messages and screenshots. The next substantive job can move the same
// robot to a different room, even within one turn.
export function siteForTurn(
  activity: readonly StageActivity[], selected: StageKind | undefined, request: string | undefined,
  hasDelegation: boolean,
): Worksite {
  const fallback = selected && selected !== 'general' ? places[selected] : initialSetting(request);
  let supporting: Worksite | undefined;
  for (const { kind, action } of activity) {
    if (action === 'privateMessage') return 'post';
    if (action === 'readPreview' || action === 'clickPreview' || action === 'playbackState') return 'interaction';
    if (kind === 'general') continue;
    // Updating the source rows for a requested web page is part of that
    // build. A different media operation still wins when real work changes.
    if (kind === 'sheet' && fallback === 'engineering' && (action === 'write' || action === 'edit')) continue;
    if (action === 'capture' || action === 'command') {
      supporting ??= action === 'capture' ? 'engineering' : places[kind];
      continue;
    }
    if (action === 'read' || action === 'preview' || action === 'lookup' || action === 'browse'
      || action === 'readPage' || action === 'browserTabs' || action === 'search') {
      supporting ??= places[kind];
      continue;
    }
    return places[kind];
  }
  return hasDelegation ? 'exchange' : fallback ?? supporting ?? 'dock';
}
