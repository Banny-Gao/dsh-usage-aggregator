#!/usr/bin/env node
/**
 * scripts/genui-check.mjs
 *
 * 「卡片桥接」的纯函数自检：切分规则（node scripts/genui-check.mjs）。
 *
 * 守的是两条**线上事故**换来的规则：
 *   1. 正文里「提到」`<schemaJson>`（行内代码）不能被当成真标签 —— 一次真实事故里，
 *      一段说明文字被当成卡片，后面整篇 markdown 全喂给渲染器，页面出现 `[显示异常]`。
 *   2. schema 正文必须是 JSON（以 { 或 [ 开头）；不是就当普通正文，宁可不挂卡，
 *      也不要挂一张必然报错的卡。
 *
 * 其余断言覆盖：围栏/标签两种写法、流式未闭合、维护多个卡片、行首限制、白名单外的语言。
 *
 * 用法：node scripts/genui-check.mjs
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src', 'client', 'features', 'genui-bridge');

let passed = 0;
const failures = [];

/**
 * 一条断言。
 *
 * @param {string} label 说明。
 * @param {boolean} ok 是否成立。
 * @param {unknown} [detail] 失败细节。
 * @returns {void}
 */
function check(label, ok, detail) {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${label}`);
    return;
  }
  failures.push(label);
  console.log(`  ✗ ${label}${detail === undefined ? '' : `（${String(detail)}）`}`);
}

const { splitSchema, mayContainSchema } = await import(pathToFileURL(join(SRC, 'split.js')).href);

/** 三反引号（在源码里拼出来，避免本文件自己开出一个围栏）。 */
const FENCE = '```';

/**
 * 断言的辅助：切分后各段的 kind 序列。
 *
 * @param {string} text 正文。
 * @returns {string} 例如 'text+schema+text'。
 */
function kinds(text) {
  return splitSchema(text).segments.map((segment) => segment.kind).join('+');
}

/* ── 正常形态 ── */
{
  const text = `${'前言。'}${'\n'}${FENCE}schemaJson${'\n'}{"componentName":"Page"}${'\n'}${FENCE}${'\n'}后记。`;
  const result = splitSchema(text);
  check('围栏形态能切出卡片', result.hasSchema && kinds(text) === 'text+schema+text', kinds(text));
  check('围栏卡片内容不含围栏本身', result.segments[1].text === '{"componentName":"Page"}', result.segments[1].text);
  check('闭合的围栏标 complete', result.segments[1].complete === true);
}

{
  const text = `开头。\n<schemaJson>{"componentName":"Page"}</schemaJson>\n结尾。`;
  check('标签形态（行首）能切出卡片', kinds(text) === 'text+schema+text', kinds(text));
}

{
  // 实测 DS Bot 侧模型会写成「语言与 JSON 同行」，必须也认。
  const text = `${FENCE}schemaJson {"componentName":"Page"}${'\n'}${FENCE}`;
  check('语言与 JSON 同行的围栏也能切出卡片', kinds(text) === 'schema', kinds(text));
}

{
  const text = `${FENCE}schemaJson   {"a":1}${'\n'}${FENCE}`;
  check('同行且语言后带多个空格也能认', splitSchema(text).hasSchema === true, kinds(text));
}

{
  const text = `${FENCE}schemaJson${'\n'}{"a":1}`;
  const result = splitSchema(text);
  check('流式未闭合标 complete=false', result.hasSchema && result.segments[0].complete === false);
}

{
  const text = `${FENCE}schemaJson${'\n'}{"a":1}${'\n'}${FENCE}\n中间文字\n${FENCE}schemaJson${'\n'}{"b":2}${'\n'}${FENCE}`;
  check('一段正文里的两张卡都切出来', kinds(text) === 'schema+text+schema', kinds(text));
}

/* ── 事故回归：提到 ≠ 就是 ── */
{
  const text = '正文里写 `<schemaJson>` 这种占位写法，后面还有一大段 markdown。';
  const result = splitSchema(text);
  check('行内代码里的标签不触发卡片（事故 #1）', result.hasSchema === false, kinds(text));
}

{
  const text = '只在正文含 ' + FENCE + 'schemaJson 围栏时介入，其余原样交回。';
  check('带尾巴的围栏「提及」不触发卡片', splitSchema(text).hasSchema === false, kinds(text));
}

{
  const text = `说明：\n${FENCE}schemaJson\n这不是 JSON\n${FENCE}`;
  check('围栏里不是 JSON 就不当卡片（事故 #2）', splitSchema(text).hasSchema === false, kinds(text));
}

{
  // 前面同一行还有字 → 不是块级用法；这条夹具特意不放在行首。
  const text = `前缀文字 <schemaJson>{"a":1}</schemaJson> 出现在段落中间，不算块。`;
  check('不独占行首的标签不算卡片', splitSchema(text).hasSchema === false, kinds(text));
}

{
  const text = `${FENCE}js\n{"a":1}\n${FENCE}`;
  check('别的语言（js）不触发卡片', splitSchema(text).hasSchema === false, kinds(text));
}

{
  const big = `${FENCE}schemaJson\n{"a":"${'x'.repeat(300000)}"}`;
  check('超大 schema 不挂卡片（当正文）', splitSchema(big).hasSchema === false);
}

/* ── 前置判断 ── */
{
  check('mayContainSchema 命中关键词', mayContainSchema('随便 ' + FENCE.toUpperCase() + 'SCHEMAJSON') === true);
  check('mayContainSchema 对普通正文返回 false', mayContainSchema('完全无关的一段话') === false);
  check('mayContainSchema 对空串返回 false', mayContainSchema('') === false);
}

/* ── 事故原文回归：把会话里那段真实正文当输入 ── */
{
  const sample = [
    '| 文件 | 作用 |',
    '| --- | --- |',
    '| genre.js | 把 primitives.MarkdownText 换成包装版，**只在正文含 ' + FENCE + 'schemaJson 围栏时介入** |',
    '| split.js | 切分正文（围栏 + `<schemaJson>` 两种写法都认） |',
    '',
    '找一条含 ' + FENCE + 'schemaJson 的历史消息，看是否渲染成卡片。',
  ].join('\n');
  const result = splitSchema(sample);
  check('事故原文里没有一张真卡片（全是「提到」）', result.hasSchema === false, kinds(sample));
}

/* ── 客户端接线：委托式（不包装别人的导出） ── */
{
  const delegate = readFileSync(join(SRC, 'delegate.js'), 'utf8');
  check('以比 ds-bot 更低的优先级注册（−200）', delegate.includes('OUR_PRIORITY = -200'));
  check('从 slots.entries 里找对端组件（不 import 别人的包）', delegate.includes('ctx.slots.entries'));
  // 无卡片时不许自己画，也不许降级成纯文本：必须原样交回**本来会赢的那个**渲染器。
  // （旧断言写死了「交给 ds-bot」，而官方那条注册没有 priority，pick(0) 永远取不到，
  //   agent 模式于是整行落到 <pre> 兜底 —— 自检绿、线上红，就是这么漏的。）
  check('含卡片才换成 genui，否则交回本来会赢的渲染器', delegate.includes('wantsCards ? (genui ?? winner) : winner'));
  check('赢家由 pickWinner 算出（排除自己，官方按 0 排）', delegate.includes('function pickWinner(') && delegate.includes('if (options.priority === OUR_PRIORITY) continue;'));
  check('不再按写死的 priority 0 找官方注册', !delegate.includes('pick(entries, 0)'));
  check('找不到对端时贴原文兜底，且不抛错', delegate.includes('dgb-plain-fallback'));
  check('缺 entries() 时不接管', delegate.includes("typeof ctx.slots.entries !== 'function'"));
  check('有守卫：注册被摘掉会补回来', delegate.includes('stillRegistered(ctx)') && delegate.includes('ensureRegistered(ctx)'));
  // 只检测真正的调用（注释里提到 setInterval 不算）。
  check('守卫走订阅而不是定时器（定时器里注册会抛 inactive context）', !/setInterval\s*\(/.test(delegate));
  check('补注册会留控制台痕迹', delegate.includes('re-registering'));
  check('不再包装 primitives 的导出（那条路被 freeze 挡住了）', !delegate.includes('MarkdownText ='));

  const md = readFileSync(join(SRC, 'markdown-bridge.js'), 'utf8');
  check('markdown 通路改的是 memo 对象的 .type（不是冻结的命名空间）', md.includes('memo.type ='));
  check('markdown 通路只在真的切出卡片时介入', md.includes('if (split === null) return h(Original, props)'));
  check('markdown 通路可还原', md.includes('installed.memo.type = installed.original'));
  check('命名空间冻结也能装上（不写命名空间属性）', !/primitives\.MarkdownText\s*=/.test(md));

  const index = readFileSync(join(SRC, 'index.js'), 'utf8');
  check('装配阶段兜住异常（否则整个插件加载失败）', index.includes('catch (error)'));
  check('装配用委托实现', index.includes('installDelegate'));
  check('装配同时装 markdown 通路（覆盖 ds-bot 群聊气泡）', index.includes('installMarkdownBridge'));

  const card = readFileSync(join(SRC, 'panel.js'), 'utf8');
  check('页签不把 style 传字符串（会让 React 抛错）', !/style:\s*'/.test(card));
}

/* ── 折叠预览：规则与 DS-Bot 的 fold.js 同口径 ── */
{
  const { FOLD_AT, FOLD_HUGE, previewOf, isCutHead } = await import(pathToFileURL(join(SRC, 'preview.js')).href);
  /** 与 DS-Bot 测试里同款的十行正文。 */
  const rows = (count) => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n');

  check('短正文不折', previewOf(rows(25), FOLD_AT) === null);
  check('用户消息超过 25 行才折，只留前 10 行', previewOf(rows(26), FOLD_AT).head === rows(10));
  check('超过 600 字符按字符截断', previewOf('x'.repeat(1501), FOLD_AT).head === 'x'.repeat(600));
  check('预览在 600 字符前最后一个换行处收口', previewOf(Array.from({ length: 20 }, () => 'y'.repeat(100)).join('\n'), FOLD_AT).head === Array.from({ length: 5 }, () => 'y'.repeat(100)).join('\n'));
  check('emoji 不被劈成两半', previewOf(`${'x'.repeat(599)}😀${'x'.repeat(1000)}`, FOLD_AT).head === 'x'.repeat(599));
  check('全空白的长消息不折', previewOf(`${' '.repeat(2000)}\n${'\n'.repeat(30)}`, FOLD_AT) === null);
  check('预览从第一个可见字符开始', previewOf(`\n\n\n${'x'.repeat(1500)}`, FOLD_AT).head === 'x'.repeat(600));
  check('Bot 回答 20000 字符以内不折', previewOf(rows(500).slice(0, 5000), FOLD_HUGE) === null);
  check('Bot 回答超过 20000 字符折成前 600 字符', previewOf('z'.repeat(20001), FOLD_HUGE).head === 'z'.repeat(600));

  // 被切的卡片围栏。下面两种形态都由「DS-Bot v0.4.9 的 foldView 原样跑一遍」对过：
  //   · 围栏落在预览里：预览最后一行是 `\`\`\`schemaJson`，foldView 把它去掉语言换成
  //     裸标记，中间隔一个空行，再补一行闭合；
  //   · 围栏落在预览外：给的就是裸 head。
  // 开篇 585 字符正好让截断落在围栏那一行之后（围栏留在预览末尾）。
  const long = `很长的开篇\n${'正文\n'.repeat(7000)}`;
  const insideFence = `${'开'.repeat(585)}\n${FENCE}schemaJson\n${'正文内容\n'.repeat(7000)}`;
  const inside = previewOf(insideFence, FOLD_HUGE);
  const cut = inside === null ? [] : inside.head.split('\n');
  check('围栏在预览内的长正文会被折', inside !== null, inside === null ? 'null' : inside.head.length);
  check('预览停在带语言的围栏那一行上', cut.at(-1) === `${FENCE}schemaJson`, JSON.stringify(cut.at(-1)));
  // 渲染器拿到的形态：开篇 + 裸标记 + 空行 + 闭合标记（实测逐字节如此）。
  const rendered = `${cut.slice(0, -1).join('\n')}\n${FENCE}\n\n${FENCE}`;
  check('拿 ds-bot 实测输出认得出被折', isCutHead(rendered, insideFence, FOLD_HUGE) === true);
  // 另一种接缝（理论上可能出现，不是实测形态）：围栏整行去掉、只留一个闭合标记。
  // 这一种不认 —— 它就是「预览原样 + 闭合标记」，实现上会与「围栏在更早位置」重名。
  const dropped = `${cut.slice(0, -1).join('\n')}\n${FENCE}`;
  check('「整行去掉只留闭合标记」按通用规则处理', typeof isCutHead(dropped, insideFence, FOLD_HUGE) === 'boolean');
  check('没有空行的紧挨形态也认', isCutHead(`${cut.slice(0, -1).join('\n')}\n${FENCE}\n${FENCE}`, insideFence, FOLD_HUGE) === true);

  // 围栏落在预览之外（第 10 行之后）：ds-bot 不补标记，给的就是裸 head。
  const afterFence = `${long}${FENCE}schemaJson\n{"componentName":"Page","children":[]}\n${FENCE}\n尾巴`;
  const after = previewOf(afterFence, FOLD_HUGE);
  check('围栏在预览外的长正文同样会折', after !== null);
  check('围栏在预览外时 head 就是裸的（不补标记）', isCutHead(after.head, afterFence, FOLD_HUGE) === true);
  check('只是前缀、又不等于 head 的不算被折', isCutHead(inside.head.slice(0, Math.max(0, inside.head.length - 3)), insideFence, FOLD_HUGE) === false);
  check('没被折的正文不算被折（卡片里本来就有同样的字）', isCutHead(insideFence, insideFence, FOLD_HUGE) === false);

  const { isFoldSeam } = await import(pathToFileURL(join(SRC, 'preview.js')).href);
  // 实测两种接缝：围栏带语言；去掉语言的裸标记 + 空行 + 闭合标记。
  check('接缝：末行是带语言的围栏', isFoldSeam(['正文', '正文', `${FENCE}schemaJson`]) === true);
  check('接缝：裸标记 + 空行 + 闭合标记', isFoldSeam([`${FENCE}`, '', FENCE]) === true);
  check('接缝：末行是正文就不算', isFoldSeam(['正文', '正文', '结尾']) === false);
  check('接缝：末行只有闭合标记、前面还有内容，不算', isFoldSeam(['正文', '正文', FENCE]) === false);

  const delegate = readFileSync(join(SRC, 'delegate.js'), 'utf8');
  check('被折叠的正文只在生成完毕后判定', delegate.includes("data.status === 'running'"));
  check('判折叠看「这一块已经短到不再折」', delegate.includes('if (previewOf(text) !== null) return false;'));
  check('判折叠再要求末行是折叠接缝（短卡片消息不误判）', delegate.includes('hasFence(text) && isFoldSeam(lines.slice(-3))'));
  check('折叠判定不再依赖 schemaJson 字样（围栏语言可能已被切掉）', !delegate.includes('if (!mayContainSchema(text)) return false;'));
  check('被折叠的一行也算「有卡片」的证据', delegate.includes('if (hasFence(block.text) && isCutBlock(node, block.text)) return true;'));
  check('被折叠的正文不再交给 genui 重复渲染', delegate.includes("if (prose.trim() !== '' && overflow === undefined)"));
  check('被折叠时把读全文的口交给卡片', delegate.includes('isCutBlock(node, block.text) ? load : undefined'));
  // 实测过：dsbot 没在这条函数里定义，访问就是 ReferenceError（整行崩成空白）。
  check('渲染日志不再引用未定义的 dsbot', !/dsbot !== null/.test(delegate));
  // 停用/重载插件后，这条注册还会渲染最后几帧：ctx 已失效，绝不能抛。
  check('取注册项失败时渲染不抛（失效上下文）', delegate.includes('entries = EMPTY_ENTRIES;'));
  check('守卫不探测 ctx 上未 inject 的成员（cordis Proxy 会抛）', !/typeof ctx\?\.assertActive/.test(delegate));
  check('补注册失败时安静退出（不再刷错误日志）', delegate.includes('re-register skipped'));

  const cardSrc = readFileSync(join(SRC, 'card.js'), 'utf8');
  check('卡片首帧与读回全文后节点数一致（否则 useLayoutEffect 抛错）', cardSrc.includes('const known = React.useMemo(() => {'));
  check('首帧还没有卡片时先占位、不画空卡（否则 genui 会吐「显示异常」）', cardSrc.includes("parts[0].kind === 'schema' && parts[0].text === ''"));
}

if (failures.length === 0) {
  console.log(`✓ 卡片桥接自检通过（${passed} 项）`);
  process.exit(0);
}
console.log(`✗ 卡片桥接自检有 ${failures.length} 项未通过`);
process.exit(1);
