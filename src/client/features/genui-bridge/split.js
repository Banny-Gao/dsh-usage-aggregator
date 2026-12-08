// src/client/features/genui-bridge/split.js
//
// 把一段助手正文切成「散文」与「卡片 schema」两半。
//
// 为什么要自己切：genui 的渲染器只在**它自己那一行**（assistant-step 槽位）里做这件事，
// 而那一行被 ds-bot 用 -100 占住了。但模型产出的格式是固定的，切法可以照抄：
//   围栏：```schemaJson 换行 { ... }  ```
//   标签：<schemaJson>{ ... }</schemaJson>   （DSH 引导上下文里的写法）
//
// ⚠️ 两条防误判的硬规则（都是线上事故换来的）
// ---------------------------------------------------
// 1. 正文里**提到** `<schemaJson>`（多半是行内代码）绝不能被当成真标签：
//    一次真实事故里，一段说明文字里的 `\`<schemaJson>\`` 被当成起始标签，后面一整段
//    markdown 全被喂给卡片渲染器，页面上出现 genui 的 `[显示异常]` 占位。
//    所以标签形式要求「**独占行首**（前面只有空白）」且不在行内代码里。
// 2. schema 正文必须以 `{` 或 `[` 开头。真 schema 是 JSON；不满足时宁可当正文，
//    也不要挂一张必然错的卡片。
//
// 流式期间结尾的围栏可能还没来：这一段标 complete=false，交给卡片组件显示「生成中」。

/** 围栏起始：三个反引号 + schemaJson，换行可选。
 *
 * 为什么换行要可选：不同模型/预设写出来的形态不一样，实测 DS Bot 那边会写成
 * ` \`\`\`schemaJson {"componentName":"Page"} ` —— 语言与 JSON 在同一行。
 * 早先要求「语言后必须换行」，于是这类消息一律判成普通正文、卡片不出来。
 * 放宽之后的安全性由后面的「正文必须以 { 或 [ 开头」兜住：只是「提到」这个词的
 * 文本不会通过 JSON 检查。
 */
const FENCE_OPEN = /```[ \t]*schemajson[ \t]*\r?\n?/i;
/** XML 起始。 */
const TAG_OPEN = /<schemaJson>/i;
/** 围栏结束。 */
const FENCE_CLOSE = /```/;
/** XML 结束。 */
const TAG_CLOSE = /<\/schemaJson>/i;

/** 单张卡片的 schema 上限（超过就当正文，避免把一整篇文档塞给渲染器）。 */
const MAX_SCHEMA = 200000;

/**
 * 在子串里找第一个正则命中（每次新建实例，避免共享 lastIndex）。
 *
 * @param {RegExp} re 正则。
 * @param {string} text 文本。
 * @param {number} from 起始下标。
 * @returns {{index: number, length: number}|null} 命中位置与整体长度。
 */
function findNext(re, text, from) {
  const scanner = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  scanner.lastIndex = from;
  const hit = scanner.exec(text);
  if (hit === null) return null;
  return { index: hit.index, length: hit[0].length };
}

/**
 * 正文是否「看起来像 JSON」。
 *
 * @param {string} body 候选正文。
 * @returns {boolean} 是否像 JSON。
 */
function looksLikeJson(body) {
  const trimmed = body.trimStart();
  if (trimmed === '' || trimmed.length > MAX_SCHEMA) return false;
  const first = trimmed[0];
  return first === '{' || first === '[';
}

/**
 * 某个位置是否落在行内代码里（同一行内它前面有奇数个反引号）。
 *
 * @param {string} text 全文。
 * @param {number} index 位置。
 * @returns {boolean} 是否在行内代码里。
 */
function inInlineCode(text, index) {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1;
  const before = text.slice(lineStart, index);
  let ticks = 0;
  for (let at = 0; at < before.length; at += 1) if (before[at] === '`') ticks += 1;
  return ticks % 2 === 1;
}

/**
 * 某个位置是否独占行首（前面只有空白）。
 *
 * @param {string} text 全文。
 * @param {number} index 位置。
 * @returns {boolean} 是否行首。
 */
function atLineStart(text, index) {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1;
  return text.slice(lineStart, index).trim() === '';
}

/**
 * 找下一个**看起来是真的**卡片起点。
 *
 * 被否掉的候选不会吞掉正文：调用方从它后面继续扫描，那段文本留在散文里。
 *
 * @param {string} text 全文。
 * @param {number} from 起始下标。
 * @returns {{index: number, length: number, kind: 'fence'|'tag'}|null} 命中。
 */
function nextOpen(text, from) {
  let cursor = from;
  for (;;) {
    const fence = findNext(FENCE_OPEN, text, cursor);
    const tag = findNext(TAG_OPEN, text, cursor);
    const open = fence === null ? tag : (tag === null ? fence : (fence.index <= tag.index ? fence : tag));
    if (open === null) return null;
    const isFence = open === fence;
    if (!isFence) {
      // 标签形式：必须行首独占且不在行内代码里，否则是「提到」而不是「就是」。
      if (inInlineCode(text, open.index) || !atLineStart(text, open.index)) {
        cursor = open.index + open.length;
        continue;
      }
    }
    return { index: open.index, length: open.length, kind: isFence ? 'fence' : 'tag' };
  }
}

/**
 * 切分正文。
 *
 * @param {string} text 助手正文。
 * @returns {{segments: Array<{kind: 'text'|'schema', text: string, complete: boolean}>, hasSchema: boolean}} 结果。
 */
export function splitSchema(text) {
  const source = typeof text === 'string' ? text : '';
  const segments = [];
  let cursor = 0;
  let scan = 0;
  let hasSchema = false;

  for (;;) {
    const open = nextOpen(source, scan);
    if (open === null) break;
    const isFence = open.kind === 'fence';
    const bodyStart = open.index + open.length;
    const close = isFence ? findNext(FENCE_CLOSE, source, bodyStart) : findNext(TAG_CLOSE, source, bodyStart);
    const bodyEnd = close === null ? source.length : close.index;
    const body = source.slice(bodyStart, bodyEnd).trim();

    if (!looksLikeJson(body)) {
      // 不是 JSON：当成普通正文，从这个起点之后继续找。
      scan = open.index + open.length;
      continue;
    }

    if (open.index > cursor) {
      segments.push({ kind: 'text', text: source.slice(cursor, open.index), complete: true });
    }
    segments.push({ kind: 'schema', text: body, complete: close !== null });
    hasSchema = true;

    if (close === null) {
      cursor = source.length;
      break;
    }
    cursor = close.index + close.length;
    scan = cursor;
  }

  if (cursor < source.length) {
    segments.push({ kind: 'text', text: source.slice(cursor), complete: true });
  }
  return { segments: segments, hasSchema: hasSchema };
}

/**
 * 文本里是否**可能**藏着卡片（便宜的前置判断，避免每个 MarkdownText 都做完整切分）。
 *
 * @param {string} text 正文。
 * @returns {boolean} 是否值得进一步切分。
 */
export function mayContainSchema(text) {
  if (typeof text !== 'string' || text === '') return false;
  return /schemajson/i.test(text);
}