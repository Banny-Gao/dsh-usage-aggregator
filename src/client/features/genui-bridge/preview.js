// src/client/features/genui-bridge/preview.js
//
// ds-bot 的折叠预览，移植成纯函数。
//
// 为什么需要它：ds-bot 把超过 20000 字符的 Bot 回答折叠后，只把**前 10 行 / 600 字符**
// 交给气泡（src/client/fold.js 的 foldView）。卡片桥接拿到的就是这段被切过的正文，
// 于是围栏在中间断开，只渲染出半张卡（卡片超过 mask 高度还会被裁掉一截）。
//
// 这里的规则必须与 ds-bot 逐字一致，同一段正文才会在与渲染器时算出同一份预览 ——
// 否则重切的卡片内容会与「ds-bot 还给我们的前缀」对不上（见 delegate.js 的 isCutHead）。
// 规则来源：DS-Bot v0.4.9 src/client/fold.js（FOLD_AT / PREVIEW_LINES / PREVIEW_CHARS）。
//
// ⚠️ 升级 DS-Bot 时如果 fold.js 的这几个常量或截断规则变了，这里要跟着改；
//    genui-check 里有一组与 DS-Bot 测试同口径的断言守着。

/** ds-bot 对**用户消息**的折叠阈值（Bot 回答用的是 20000，见 previewOf）。 */
export const FOLD_AT = { chars: 1500, lines: 25 };

/** ds-bot 对 **Bot 回答**的折叠阈值：超过它就只剩前 10 行 / 600 字符。 */
export const FOLD_HUGE = { chars: 20000, lines: Infinity };

/** 预览保留的行数。 */
const PREVIEW_LINES = 10;

/** 预览保留的字符数。 */
const PREVIEW_CHARS = 600;

/** 围栏起始（与 ds-bot 同一条正则）。 */
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** 围栏结束：只有标记本身（可以带尾随空白）。 */
const CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/;

/**
 * 在 `end` 处截断；末尾是高位代理时回退一位，避免把 emoji 劈成两半。
 *
 * @param {string} text 文本。
 * @param {number} end 截断位置。
 * @returns {string} 截断结果。
 */
function cutAt(text, end) {
  const code = text.charCodeAt(end - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? end - 1 : end);
}

/**
 * 行数是否超过 `max`（数到够为止）。
 *
 * @param {string} text 文本。
 * @param {number} max 上限。
 * @returns {boolean} 是否超。
 */
function moreLines(text, max) {
  let lines = 1;
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) {
    if (++lines > max) return true;
  }
  return false;
}

/**
 * ds-bot 会把这段正文折成什么样；不折返回 null。
 *
 * `limit` 取 ds-bot 同一场景下的阈值：Bot 回答传 {@link FOLD_HUGE}，
 * 用户消息传 {@link FOLD_AT}。这里只算后半段截断结果，围栏闭合等 markdown 处理
 * 不在内（我们只需要知道前缀到哪为止）。
 *
 * @param {string} text 完整正文。
 * @param {{chars: number, lines: number}} [limit] 阈值。
 * @returns {{head: string, start: number}|null} 预览与它在原文里的起点；不折为 null。
 */
export function previewOf(text, limit = FOLD_HUGE) {
  if (typeof text !== 'string') return null;
  if (text.length <= limit.chars && !moreLines(text, limit.lines)) return null;
  // 与 ds-bot 一样：预览从第一个可见字符开始，全空白的消息不折。
  const body = text.replace(/^(\s*\n)+/, '');
  if (body.trim() === '') return null;
  let head = body.split('\n', PREVIEW_LINES).join('\n');
  if (head.length > PREVIEW_CHARS) {
    const cut = head.lastIndexOf('\n', PREVIEW_CHARS);
    head = cutAt(head, cut > 0 ? cut : PREVIEW_CHARS);
  }
  if (head.trim() === '') head = cutAt(body, PREVIEW_CHARS);
  return { head, start: text.length - body.length, marker: openFence(head.split('\n')) };
}

/**
 * 被切开的围栏会在预览里留下一个**裸标记**（ds-bot 去掉了语言）。
 *
 * 判断「渲染器给的这段是不是折叠预览」时不能只看有没有卡片围栏 —— 预览里围栏的
 * 语言很可能已经被切掉，schemaJson 这几个字根本不在里面。
 *
 * @param {string} text 一段正文。
 * @returns {boolean} 是否含围栏标记。
 */
export function hasFence(text) {
  return typeof text === 'string' && text.split('\n').some((line) => FENCE.test(line));
}

/**
 * 正文末尾是不是 ds-bot 的折叠接缝。
 *
 * 折过之后末行一定带着围栏，而且是这两种之一（v0.4.9 实测）：
 *   · 还带着语言的围栏：`...\n\`\`\`schemaJson`；
 *   · 去掉语言的裸标记 + 空行 + 闭合标记：`...\n\`\`\`\n\n\`\`\``。
 * 完整的卡片消息末行是正文（或整段就以围栏收尾，那条围栏前面还有内容），不会命中。
 *
 * @param {string[]} tail 正文的最后几行（最多三行）。
 * @returns {boolean} 是否是折叠接缝。
 */
export function isFoldSeam(tail) {
  if (!Array.isArray(tail) || tail.length === 0) return false;
  const last = tail[tail.length - 1];
  if (typeof last !== 'string' || !FENCE.test(last)) return false;
  if (last !== last.trim()) return true;
  if (last.replace(/^\s*/, '').length > 3) return true;
  const prev = tail.length >= 3 ? tail[tail.length - 2] : '';
  return prev.trim() === '';
}

/**
 * 预览里还没闭合的那条围栏标记（与 ds-bot 的 openedFence 同口径）。
 *
 * @param {string[]} lines 预览的各行。
 * @returns {string|null} 围栏标记；没有未闭合的围栏为 null。
 */
function openFence(lines) {
  let open = null;
  for (const line of lines) {
    const marker = FENCE.exec(line)?.[1];
    if (marker === undefined) continue;
    if (open === null) open = marker;
    else if (CLOSE.test(line)) open = null;
  }
  return open;
}

/**
 * 某段正文是不是拿整段正文的折叠预览。
 *
 * 为什么用「相等」而不是「是前缀」：ds-bot 真正交给渲染器的是 `foldView().head`，
 * 而 `foldView` 还会把被切开的围栏补成闭合标记（`\n`+marker），所以渲染器看到的
 * 是「head + 闭合标记」而不是 head 本身。这里两种形态都认，但要求**整段相等** ——
 * 卡片的 JSON 里本来就有同样的字符，只按前缀判断会把没被折的正文误判成被折。
 *
 * ⚠️ `full` 必须是**折叠前**的整段正文。拿已经折过的正文当 `full` 传进来永远
 * 返回 false（它已经短到不折了），`full === head` 这种调用一律没有意义。
 *
 * @param {string} head 渲染器收到的正文（一个文本块）。
 * @param {string} full 未被截断的正文。
 * @param {{chars: number, lines: number}} [limit] 阈值。
 * @returns {boolean} 是否是折叠预览。
 */
export function isCutHead(head, full, limit) {
  const preview = previewOf(full, limit);
  if (preview === null) return false;
  const source = typeof head === 'string' ? head : '';
  if (source === '') return false;
  if (preview.marker === null) return source === preview.head;
  // 被切开的围栏会被 ds-bot 补成闭合：**这一行若只是一条不带内容的围栏，它就换成
  // 裸标记，中间隔一个空行，再补闭合**（v0.4.9 实测逐字节如此）。
  // 注意：生产路径的折叠判定走的是 delegate.isCutBlock（只看「这块已经短到不折」），
  // 这里的分支只给离线自检与将来可能的前缀比对用。
  const lines = preview.head.split('\n');
  const last = lines.length - 1;
  if (last >= 0 && FENCE.test(lines[last])) {
    const before = lines.slice(0, last).join('\n');
    if (source === `${before}\n${preview.marker}\n\n${preview.marker}`) return true;
    if (source === `${before}\n${preview.marker}\n${preview.marker}`) return true;
  }
  // 其余情况：预览原样 + 末尾补一个闭合标记（围栏行带语言、或围栏在更早的位置）。
  return source === `${preview.head}\n${preview.marker}`;
}
