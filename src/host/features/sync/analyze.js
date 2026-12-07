// src/host/features/sync/analyze.js
//
// 路径映射的**推导**：不手填，从仓库里的会话头 + 本机真实目录算出来。
//
// 为什么能算而不是必须问人
// -----------------------
// 会话头里记的是源机器的 cwd（/Users/gaozhipeng/Desktop/work、
// C:\Users\bob\Desktop\work）。跨机之后变的只有**用户根**这一段（家目录 /
// 盘符 / 用户名），后面的相对结构一般不变。所以映射的正确粒度是「用户根 → 用户根」，
// 一条规则就能覆盖几十个会话，而不是每个项目写一条。
//
// 推导有两条路，按可靠性排序：
//   1. 认出用户根（/Users/<x>、/home/<x>、C:/Users/<x>、/root）→ 换成自己的家目录。
//      这条路**不需要**目标路径存在：项目可能还没克隆到新机器上，映射照样是对的。
//   2. 认不出用户根时，退一步找「后缀在本机存在」——把公共尾巴留住，
//      用尾巴之前的那一段当 from。这条需要磁盘上真能找到，置信度低一档。
// 两条都不成的会话会被明确列进 unmatched，而不是被悄悄写成原来的路径。

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readSessionCwd } from './session-file.js';
import { SNAPSHOT_DIR } from './snapshot.js';
import { isFile, walk } from './walk.js';

/** 用户根的识别规则：这些前缀之后的那一段是用户名。 */
const USER_ROOT_PREFIXES = Object.freeze([
  ['Users'],          // macOS
  ['home'],           // Linux
  ['root'],           // Linux（root 家目录）
]);

/**
 * 把路径切成段（丢掉空段与前导斜杠）。
 *
 * @param {string} value 路径。
 * @returns {string[]} 段。
 */
function segmentsOf(value) {
  return value.replaceAll('\\', '/').split('/').filter((part) => part !== '');
}

/**
 * 把段拼回路径（保留 Windows 的盘符形态）。
 *
 * @param {string[]} segments 段。
 * @returns {string} 路径。
 */
function joinSegments(segments) {
  if (segments.length === 0) return '';
  const head = segments[0];
  const rest = segments.slice(1).join('/');
  if (/^[A-Za-z]:$/.test(head)) return rest === '' ? `${head}/` : `${head}/${rest}`;
  return `/${[head, rest].filter((part) => part !== '').join('/')}`;
}

/**
 * 认出一条 cwd 的「用户根」。
 *
 * @param {string[]} segments 路径段。
 * @returns {{userRoot: string, depth: number, reason: string}|null} 用户根与占用的段数。
 */
function detectUserRoot(segments) {
  if (segments.length >= 3 && /^[A-Za-z]:$/.test(segments[0]) && segments[1].toLowerCase() === 'users') {
    return { userRoot: `${segments[0]}/Users/${segments[2]}`, depth: 3, reason: 'windows-user-root' };
  }
  for (const prefix of USER_ROOT_PREFIXES) {
    const isRoot = prefix[0] === 'root';
    if (segments[0] !== prefix[0]) continue;
    if (isRoot) return { userRoot: '/root', depth: 1, reason: 'linux-root' };
    if (segments.length >= 2) return { userRoot: `/${prefix[0]}/${segments[1]}`, depth: 2, reason: `${prefix[0]}-user-root` };
  }
  return null;
}

/**
 * 从仓库快照里收集所有会话记录的源 cwd。
 *
 * @param {string} repoDir 仓库工作区根目录。
 * @returns {string[]} 去重后的 cwd 清单。
 */
export function collectSourceCwds(repoDir) {
  const root = join(repoDir, SNAPSHOT_DIR, 'sessions');
  const found = new Set();
  for (const rel of walk(root)) {
    if (!rel.endsWith('.jsonl') && !rel.endsWith('.jsonl.zstd')) continue;
    const abs = join(root, rel);
    if (!isFile(abs)) continue;
    let buf;
    try {
      buf = readFileSync(abs);
    } catch {
      continue;
    }
    const cwd = readSessionCwd(buf, rel);
    if (typeof cwd === 'string' && cwd !== '') found.add(cwd);
  }
  return [...found].sort();
}

/**
 * 推导映射规则（纯函数，磁盘访问通过 exists 注入，便于自检）。
 *
 * @param {object} options 输入。
 * @param {string[]} options.sources 源 cwd 清单。
 * @param {string} options.localHome 本机家目录。
 * @param {function} [options.exists] 存在性判定。
 * @returns {{rules: Array<object>, local: string[], unmatched: string[]}} 推导结果。
 */
export function derivePathMap(options) {
  const sources = Array.isArray(options.sources) ? options.sources : [];
  const localHome = typeof options.localHome === 'string' ? options.localHome : homedir();
  const exists = typeof options.exists === 'function' ? options.exists : existsSync;

  /** from → {to, reason, affected[]}，同一用户根只留一条规则。 */
  const rules = new Map();
  const local = [];
  const unmatched = [];

  for (const source of sources) {
    const text = typeof source === 'string' ? source.replaceAll('\\', '/') : '';
    if (text === '') continue;
    if (exists(source)) {
      local.push(source);
      continue;
    }

    const segments = segmentsOf(text);
    const root = detectUserRoot(segments);
    if (root !== null) {
      const tail = segments.slice(root.depth).join('/');
      const target = tail === '' ? localHome : join(localHome, tail);
      pushRule(rules, root.userRoot, localHome, root.reason, source, exists(target) ? 'exists' : 'derived');
      continue;
    }

    // 退路：找最长的「本机确实存在」的尾巴，把它之前的部分当 from。
    let matched = false;
    for (let take = segments.length - 1; take >= 1; take -= 1) {
      const tail = segments.slice(segments.length - take).join('/');
      if (!exists(join(localHome, tail))) continue;
      const head = joinSegments(segments.slice(0, segments.length - take));
      pushRule(rules, head, localHome, 'suffix-match', source, 'derived');
      matched = true;
      break;
    }
    if (!matched) unmatched.push(source);
  }

  return {
    rules: [...rules.values()],
    local: local,
    unmatched: unmatched,
  };
}

/**
 * 累加一条规则（同一个 from 合并影响面）。
 *
 * @param {Map<string, object>} rules 规则表。
 * @param {string} from 源前缀。
 * @param {string} to 目标前缀。
 * @param {string} reason 推导依据。
 * @param {string} source 命中的源路径。
 * @param {'derived'|'exists'} confidence 置信度。
 * @returns {void}
 */
function pushRule(rules, from, to, reason, source, confidence) {
  if (typeof from !== 'string' || from === '') return;
  const key = from.replaceAll('\\', '/').replace(/\/+$/, '');
  const existing = rules.get(key);
  if (existing !== undefined) {
    existing.affected.push(source);
    if (confidence === 'exists') existing.confidence = 'exists';
    return;
  }
  rules.set(key, {
    from: key,
    to: to.replaceAll('\\', '/').replace(/\/+$/, ''),
    reason: reason,
    confidence: confidence,
    affected: [source],
  });
}

/**
 * 合并新推导的规则与已有映射。
 *
 * 同一个 from 以新推导为准（它来自真实会话），其余已有规则原样保留 —— 用户手工
 * 补的那几条往往正是推导不出来的（挂载盘、符号链接），不能被分析结果冲掉。
 *
 * @param {Array<object>} current 已有映射。
 * @param {Array<object>} derived 推导出的映射。
 * @returns {{pathMap: Array<object>, added: number, replaced: number}} 合并结果。
 */
export function mergePathMap(current, derived) {
  const list = Array.isArray(current) ? current.map((rule) => ({ from: rule.from, to: rule.to })) : [];
  const index = new Map();
  for (let at = 0; at < list.length; at += 1) {
    index.set(list[at].from.replaceAll('\\', '/').replace(/\/+$/, ''), at);
  }
  let added = 0;
  let replaced = 0;
  for (const rule of Array.isArray(derived) ? derived : []) {
    const key = rule.from;
    if (key === '' || typeof rule.to !== 'string' || rule.to === '') continue;
    const at = index.get(key);
    if (at === undefined) {
      index.set(key, list.length);
      list.push({ from: key, to: rule.to });
      added += 1;
    } else if (list[at].to !== rule.to) {
      list[at] = { from: key, to: rule.to };
      replaced += 1;
    }
  }
  return { pathMap: list, added: added, replaced: replaced };
}