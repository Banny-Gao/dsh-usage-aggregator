// src/host/features/sync/restore.js
//
// 还原：仓库 home/ → 本机 $DSH_HOME。
//
// 只还原**历史**，不还原配置 —— 见 manifest.js 顶部的说明（Host 运行期间
// state.json 是内存副本，写下去会被覆盖）。跳过的项要计数并报给上层，
// 让用户知道「配置这次没有跟着回来」，而不是以为同步成功了却什么都没变。
//
// 会话要过一道 cwd 改写：仓库里的目录名是**源机器**的 cwd 编码出来的，
// 直接拷过来 Host 会找不到（详见 session-file.js）。

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isExcluded, isRestorable } from './manifest.js';
import { mapPath } from './paths.js';
import { patchSessionCwd, projectSlug, readSessionCwd } from './session-file.js';
import { SNAPSHOT_DIR } from './snapshot.js';
import { isFile, walk, writeIfChanged } from './walk.js';

/** 会话目录名在相对路径里的下标。 */
const SESSIONS = 'sessions';

/**
 * 还原一次快照。
 *
 * @param {object} options 选项。
 * @param {string} options.home $DSH_HOME。
 * @param {string} options.repoDir 仓库工作区根目录。
 * @param {Array<{from: string, to: string}>} options.pathMap 路径映射。
 * @param {string} [options.platform] 目标平台。
 * @param {function} [options.onProgress] 进度回调（done, total）。
 * @returns {{written: number, sessions: number, files: number, pending: string[], unparsable: string[], unmatched: string[]}} 结果。
 */
export async function restoreSnapshot(options) {
  const home = options.home;
  const snapshotRoot = join(options.repoDir, SNAPSHOT_DIR);
  const pathMap = Array.isArray(options.pathMap) ? options.pathMap : [];
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};

  const unmatched = new Set();
  const pending = new Set();
  const unparsable = [];
  let written = 0;
  let sessions = 0;
  let total = 0;
  let index = 0;

  for (const rel of walk(snapshotRoot)) {
    if (isExcluded(rel)) continue;
    total += 1;
    index += 1;
    if (index % 25 === 0) onProgress(index, total);

    const source = join(snapshotRoot, rel);
    if (!isFile(source)) continue;

    if (rel === SESSIONS || rel.startsWith(`${SESSIONS}/`)) {
      const outcome = restoreSession({ rel: rel, source: source, home: home, pathMap: pathMap, platform: platform, unmatched: unmatched });
      if (outcome === 'written') {
        written += 1;
        sessions += 1;
      } else if (outcome === 'unparsable') {
        unparsable.push(rel);
      } else if (outcome === 'pending') {
        pending.add(rel);
      }
      continue;
    }

    if (!isRestorable(rel)) {
      pending.add(rel);
      continue;
    }

    const buf = readFileSync(source);
    if (writeIfChanged(join(home, rel), buf)) written += 1;
  }

  onProgress(total, total);
  return {
    written: written,
    sessions: sessions,
    files: total,
    pending: [...pending].slice(0, 200),
    unparsable: unparsable.slice(0, 50),
    unmatched: [...unmatched],
  };
}

/**
 * 还原一个会话文件。
 *
 * @param {object} options 选项。
 * @returns {'written'|'skipped'|'unparsable'|'pending'} 结果。
 */
function restoreSession(options) {
  const segments = options.rel.split('/');
  // sessions/<项目目录>/<会话 id>/<文件名>
  if (segments.length < 4) return 'pending';
  const sessionId = segments[2];
  const rest = segments.slice(3).join('/');
  if (rest === 'session.lock') return 'skipped';

  let buf;
  try {
    buf = readFileSync(options.source);
  } catch {
    return 'unparsable';
  }

  const cwd = readSessionCwd(buf, options.rel);
  if (cwd === null) return 'unparsable';

  // 「未命中映射」不等于「有问题」：同一台机器上同步时映射表本来就是空的，
  // 而源路径就是本机路径 —— 那是恒等映射，完全正常。
  // 只有**没命中映射、并且原路径在本机不存在**才算真的落不了地，需要用户补规则。
  const probe = new Set();
  const nextCwd = mapPath(cwd, options.pathMap, options.platform, probe);
  if (probe.size > 0 && !existsSync(nextCwd)) options.unmatched.add(cwd);
  const patched = patchSessionCwd(buf, options.rel, nextCwd);
  const payload = patched === null ? buf : patched;

  const dest = join(options.home, SESSIONS, projectSlug(nextCwd), sessionId, rest);
  writeIfChanged(dest, payload);
  return 'written';
}