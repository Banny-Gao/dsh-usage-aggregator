// src/host/features/sync/walk.js
//
// 目录遍历与「写入即比较」。
//
// 只做两件小事，但快照要处理几万个文件，这两件必须只有一处实现 —— 导出与还原
// 各写一份的话，排除规则的语义迟早会漂。

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

/**
 * 递归列出目录下的全部文件（相对路径，用 / 分隔）。
 *
 * 相对路径统一用 / 分隔：仓库里的路径是跨平台的，用 / 才能和 glob 规则对上。
 *
 * @param {string} root 根目录。
 * @param {string} [dir] 当前目录（内部递归用）。
 * @param {string[]} [out] 累积结果（内部递归用）。
 * @returns {string[]} 相对路径清单。
 */
export function walk(root, dir = root, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) walk(root, abs, out);
    else if (entry.isFile()) out.push(relative(root, abs).split(sep).join('/'));
  }
  return out;
}

/**
 * 文件是否存在且是普通文件。
 *
 * @param {string} file 路径。
 * @returns {boolean} 是否存在。
 */
export function isFile(file) {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * 只在内容真的变了才写。
 *
 * 为什么比较后写：仓库里的 home/ 是 git 工作区，无脑覆写会让 mtime 变动、
 * 让 `git status` 之外的判断（例如面板上的「上次同步」）失去意义；更重要的是
 * 40 MiB 的快照每次全写一遍是白费的 IO。
 *
 * @param {string} dest 目标路径。
 * @param {Buffer} buf 内容。
 * @returns {boolean} 是否写入。
 */
export function writeIfChanged(dest, buf) {
  if (isFile(dest)) {
    try {
      if (readFileSync(dest).equals(buf)) return false;
    } catch {
      // 读不动就当变了，直接覆写。
    }
  }
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, buf);
  return true;
}

/**
 * 建目录（幂等）。
 *
 * @param {string} dir 目录路径。
 * @returns {void}
 */
export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
}