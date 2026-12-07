// src/host/features/sync/snapshot.js
//
// 导出：本机 $DSH_HOME → 仓库 home/。
//
// 顺序是有讲究的：先读、再脱敏、再扫描、最后才落盘 —— 落盘的对象必须是已经
// 检查过的那一份。反过来（先写再扫）的话，扫描发现问题的瞬间仓库里已经有了
// 那份内容，只要有人在那一刻 `git add`，凭证就进去了。
//
// 落盘后不改仓库里别的东西：这个仓库可能还有用户的 README 或别的工具，
// 插件只负责 home/。

import { readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { includesFor, isExcluded } from './manifest.js';
import { redactStateText } from './redact.js';
import { isTextFile, scanText } from './scan.js';
import { decodeText } from './session-file.js';
import { ensureDir, walk, writeIfChanged } from './walk.js';

/** 仓库里快照的根目录名。 */
export const SNAPSHOT_DIR = 'home';

/** 仓库根目录该有的 .gitattributes 内容。 */
const GITATTRIBUTES = [
  '# 由 dsh-usage-aggregator 的同步功能生成：',
  '# 关闭一切行尾转换，保护 zstd 会话日志与单行 JSON 不被 CRLF 改写。',
  '* -text',
  '',
].join('\n');

/**
 * 把清单里的每一项展开成「文件相对路径 / 绝对路径」对。
 *
 * @param {string} home $DSH_HOME。
 * @param {string[]} includes 相对路径清单（目录或文件）。
 * @returns {Array<{rel: string, abs: string}>} 待处理文件。
 */
function expandIncludes(home, includes) {
  const files = [];
  for (const item of includes) {
    const abs = join(home, item);
    if (!existsSync(abs)) continue;
    let stat;
    try {
      stat = statSync(abs);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      for (const rel of walk(abs)) files.push({ rel: `${item}/${rel}`, abs: join(abs, rel) });
    } else if (stat.isFile()) {
      files.push({ rel: item, abs: abs });
    }
  }
  return files;
}

/**
 * 导出一次快照。
 *
 * 分两阶段：**先全部读进来并扫完**，再统一落盘。
 *
 * 为什么不能边扫边写：扫到凭证时，前面那些已经写进仓库工作区的文件就留在那里了 ——
 * 这次不提交，下一次「有变更就提交」会把它们一起 `git add -A` 进去。所以命中就
 * 一个字节都不写，仓库保持原样。
 *
 * 内存代价是整份快照（当前约 40 MiB），换来的是「失败的导出不留痕」。
 *
 * @param {object} options 选项。
 * @param {string} options.home $DSH_HOME。
 * @param {string} options.repoDir 仓库工作区根目录。
 * @param {string} options.profile 当前 profile 名。
 * @param {object} options.history 历史范围。
 * @param {function} [options.onProgress] 进度回调（done, total）。
 * @returns {{files: number, bytes: number, redactions: string[], hits: Array<object>, unreadable: number, aborted: boolean}} 结果。
 */
export async function exportSnapshot(options) {
  const home = options.home;
  const repoDir = options.repoDir;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};

  const candidates = expandIncludes(home, includesFor(options.history, options.profile));
  const redactions = [];
  const hits = [];
  const staged = [];
  let bytes = 0;
  let unreadable = 0;
  let index = 0;

  for (const item of candidates) {
    index += 1;
    if (isExcluded(item.rel)) continue;
    let buf;
    try {
      buf = readFileSync(item.abs);
    } catch {
      unreadable += 1;
      continue;
    }

    if (item.rel === 'bot/state.json') {
      const redacted = redactStateText(buf.toString('utf8'));
      for (const field of redacted.fields) redactions.push(field);
      buf = Buffer.from(redacted.text, 'utf8');
    }

    scanBuffer(item.rel, buf, hits);
    staged.push({ rel: item.rel, buf: buf });
    bytes += buf.length;
    if (index % 25 === 0) onProgress(index, candidates.length);
  }

  onProgress(candidates.length, candidates.length);

  // 命中凭证：一个字节都不写，把命中位置交回上层。
  if (hits.length > 0) {
    return {
      files: 0,
      bytes: 0,
      redactions: [...new Set(redactions)],
      hits: hits,
      unreadable: unreadable,
      aborted: true,
    };
  }

  const snapshotRoot = join(repoDir, SNAPSHOT_DIR);
  ensureDir(snapshotRoot);
  const attributes = join(repoDir, '.gitattributes');
  if (!existsSync(attributes)) {
    writeIfChanged(attributes, Buffer.from(GITATTRIBUTES, 'utf8'));
  }

  let files = 0;
  for (const item of staged) {
    writeIfChanged(join(snapshotRoot, item.rel), item.buf);
    files += 1;
  }

  return {
    files: files,
    bytes: bytes,
    redactions: [...new Set(redactions)],
    hits: [],
    unreadable: unreadable,
    aborted: false,
  };
}

/**
 * 扫一份待落盘的内容。
 *
 * 压缩过的会话先解压再扫：凭证最可能就藏在用户当年粘贴过的对话里。
 *
 * @param {string} rel 相对路径。
 * @param {Buffer} buf 内容。
 * @param {Array<object>} hits 命中累积。
 * @returns {void}
 */
function scanBuffer(rel, buf, hits) {
  if (rel.endsWith('.zstd')) {
    const text = decodeText(buf, rel);
    if (text !== '') scanText(text, rel, hits);
    return;
  }
  if (isTextFile(rel)) scanText(buf.toString('utf8'), rel, hits);
}