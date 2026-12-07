// src/host/features/sync/paths.js
//
// 路径映射与展开。
//
// 会话头里记的是**源机器**的 cwd（/Users/x/... 或 C:\Users\y\...），还原到另一台
// 机器时必须换成这台机器的等价路径。做法是最长前缀匹配：一条 pathMap 命中的
// 前缀越长越具体，用最具体的那条。
//
// 没命中就**原样保留**并把路径交回上层 —— 静默改成一个猜出来的路径，比不改更糟：
// 用户会以为历史上写着的工作目录是对的。

import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * 统一成 / 分隔、去掉尾斜杠。
 *
 * @param {string} value 路径。
 * @returns {string} 归一化后的路径。
 */
export function normalize(value) {
  if (typeof value !== 'string') return '';
  return value.replaceAll('\\', '/').replace(/\/+$/, '');
}

/**
 * 展开开头的 `~`。
 *
 * 为什么不交给 shell：这条路径会被直接拿去读盘，不经过任何 shell。
 *
 * @param {string} value 路径。
 * @param {string} [home] 家目录（测试用）。
 * @returns {string} 展开后的路径。
 */
export function expandHome(value, home = homedir()) {
  if (typeof value !== 'string' || value === '') return '';
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(home, value.slice(2));
  return value;
}

/**
 * 按最长前缀把源路径映射成目标路径。
 *
 * @param {string} source 源路径。
 * @param {Array<{from: string, to: string}>} rules 映射表。
 * @param {string} [platform] 目标平台（'win32' 时输出反斜杠）。
 * @param {Set<string>} [unmatched] 未命中的源路径累积（调用方据此提示补配置）。
 * @returns {string} 目标路径。
 */
export function mapPath(source, rules, platform = process.platform, unmatched) {
  const text = normalize(source);
  if (text === '') return source;
  let best = null;
  for (const rule of Array.isArray(rules) ? rules : []) {
    const from = normalize(rule.from);
    if (from === '') continue;
    if (text === from || text.startsWith(`${from}/`)) {
      if (best === null || from.length > normalize(best.from).length) best = rule;
    }
  }
  if (best === null) {
    if (unmatched !== undefined) unmatched.add(source);
    return source;
  }
  const rest = text.slice(normalize(best.from).length).replace(/^\/+/, '');
  let mapped = normalize(best.to);
  if (rest !== '') mapped += `/${rest}`;
  return platform === 'win32' ? mapped.replaceAll('/', '\\') : mapped;
}