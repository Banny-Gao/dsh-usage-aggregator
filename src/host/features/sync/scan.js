// src/host/features/sync/scan.js
//
// 提交前的密钥扫描。
//
// 为什么要有
// ----------
// 快照会把整个 ~/.dsh 的历史搬进 git。历史是**用户自己聊出来的**：粘贴过 cURL、
// 贴过 API Key、贴过私钥，全都在里面。一旦推上去就是既成事实 —— 私有仓库也是
// 远端，删历史要改写过所有提交。
//
// 所以提交前扫一遍，命中就**中止整次同步**（不提交、不推送），把命中位置交回
// 面板。宁可这次没同步，也不要悄悄把凭证推出去。
//
// 只做形状匹配（长度 / 前缀），不做熵值判定：后者的误报会把正常文本当凭证，
// 让用户在「忽略」和「不同步」之间反复选择，最后一定会被忽略掉。

/**
 * 已知凭证形状。
 *
 * 每条都是「前缀 + 足够长的随机段」：短到能匹配正常文本的规则一律不加。
 */
export const PATTERNS = Object.freeze([
  { label: 'GitHub PAT', re: /ghp_[A-Za-z0-9]{36}/ },
  // fine-grained PAT 的真形状（实测一条真实 token）：github_pat_ 之后是 22 位字母
  // 数字、一个下划线，再跟 59 位密钥体。
  //
  // 为什么不能写成 [A-Za-z0-9_]{22,}：那条规则会把**自己的正则源码**判成凭证 ——
  // `/github_pat_[A-Za-z0-9_]{22,}/` 里就有一段长度够的字符，实测让整次同步中止。
  // 要求那段随机段的下划线位置固定，就挡住了这种写法本身。
  { label: 'GitHub fine-grained PAT', re: /github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{20,}/ },
  { label: 'sk- 风格 API Key', re: /\bsk-[A-Za-z0-9_-]{20,}/ },
  { label: 'AWS Access Key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  // 私钥：标记 + **后面真的跟着 base64 密钥体**。
  //
  // 为什么不只匹配标记：这个正则的源码本身会出现在会话日志里（写代码的对话、
  // 贴出来的示例、README 里的占位写法），只匹配标记等于把自己的源码判成凭证。
  // 实测踩过：导出时把正在开发的这个会话判成「含私钥」，整次同步中止。
  // 真 PEM 的第一行之后必然是 base64 内容，所以加一段长度下限即可区分。
  { label: '私钥', re: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----\s*[A-Za-z0-9+/=]{40,}/ },
  { label: 'Slack token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/ },
]);

/**
 * 结构化凭证字段（JSON 里的长字符串值）。
 *
 * 值与脱敏互为兜底：state.json 已经脱敏过，剩下的命中基本来自历史正文。
 */
const FIELD_PATTERN = /"(token|accessToken|apiKey|api_key|password|secret)"\s*:\s*"([^"]{16,})"/g;

/** 需要扫描的文本后缀。压缩过的会话另行解压后扫描。 */
const TEXT_EXT = /\.(json|jsonl|yml|yaml|md|txt|mjs|js|cjs|csv)$/i;

/** 单次扫描最多返回多少条命中（防止一份巨大的日志把结果撑爆）。 */
const MAX_HITS = 40;

/**
 * 命中的位置是不是「代码里的写法」而不是真凭证。
 *
 * 为什么需要：这些规则的正则源码会出现在会话里（这次就是），文档与示例里也会写
 * `ghp_xxx` / `github_pat_` 这类占位。形状再收紧也只是把这一类往后推，所以再补一条
 * 位置判据：命中前面紧挨着 `re: /` 或行内正则的分隔斜杠、且后面紧跟 `/`、
 * `[`、`{`、`$`、`*` 这类正则语法字符 —— 那是规则本身，不是凭证。
 *
 * 只作用于判定：redactText 照旧会把真形状的凭证洗掉。
 *
 * @param {string} text 全文。
 * @param {number} at 命中起点。
 * @param {number} end 命中终点（不含）。
 * @returns {boolean} 是否像代码写法。
 */
function looksLikeSource(text, at, end) {
  const before = text.slice(Math.max(0, at - 24), at);
  const after = text.slice(end, end + 8);
  // 行内代码/反引号里的写法（markdown 示例）一律不算凭证。
  if (/\`$/.test(before) && /^\`/.test(after)) return true;
  // 命中前面紧挨着正则字面量的开头（`re: /` 或行内 `/...`），后面紧跟正则语法字符。
  const inRegexLiteral = /re:\s*\/\s*$/.test(before) || /(^|[^A-Za-z0-9_/])\/[^/\n]*$/.test(before);
  const regexTail = /^\s*(?:\/[a-z]*|[\[{(]|\$|\*|\+)/.test(after);
  return inRegexLiteral && regexTail;
}

/**
 * 该文件是否值得扫描。
 *
 * @param {string} rel 相对路径。
 * @returns {boolean} 是否文本。
 */
export function isTextFile(rel) {
  return TEXT_EXT.test(rel);
}

/** 脱敏后写进去的占位符。 */
export const REDACTED = '[已脱敏]';

/**
 * 把已知凭证形状就地替换成占位符。
 *
 * 用在哪里：仓库里**已经提交过**的历史。那时凭证已经进去了，拒绝对推是无用的
 * —— 该做的是把工作区里的凭据洗干净，再让这次同步照常完成。
 * 新内容（还没进过仓库的）仍然走 scanText 直接中止：宁可这次不同步，也不让
 * 凭证第一次进入仓库。
 *
 * @param {string} text 文本。
 * @returns {{text: string, count: number}} 脱敏后的文本与被替换的处数。
 */
export function redactText(text) {
  let out = text;
  let count = 0;
  for (const pattern of PATTERNS) {
    out = out.replace(new RegExp(pattern.re.source, pattern.re.flags.includes('g') ? pattern.re.flags : pattern.re.flags + 'g'), () => {
      count += 1;
      return REDACTED;
    });
  }
  FIELD_PATTERN.lastIndex = 0;
  out = out.replace(FIELD_PATTERN, (whole, key) => {
    count += 1;
    return '"' + key + '":"' + REDACTED + '"';
  });
  return { text: out, count: count };
}

/**
 * 扫一段文本。
 *
 * @param {string} text 文本。
 * @param {string} rel 相对路径（写进结果，便于定位）。
 * @param {Array<object>} hits 命中累积。
 * @returns {void}
 */
export function scanText(text, rel, hits) {
  if (hits.length >= MAX_HITS) return;
  for (const pattern of PATTERNS) {
    const scanner = new RegExp(pattern.re.source, pattern.re.flags.includes('g') ? pattern.re.flags : pattern.re.flags + 'g');
    let match = scanner.exec(text);
    // 同一段文本里可能有多次命中：跳过「代码写法」的那些，继续往后找真凭证。
    while (match !== null) {
      if (!looksLikeSource(text, match.index, match.index + match[0].length)) {
        // 只报位置和种类，不回报任何片段：命中内容本身就是凭证。
        hits.push({ file: rel, label: pattern.label });
        if (hits.length >= MAX_HITS) return;
        break;
      }
      match = scanner.exec(text);
    }
  }
  FIELD_PATTERN.lastIndex = 0;
  let field;
  while ((field = FIELD_PATTERN.exec(text)) !== null) {
    hits.push({ file: rel, label: `字段 ${field[1]}（${field[2].length} 字符）` });
    if (hits.length >= MAX_HITS) return;
  }
}