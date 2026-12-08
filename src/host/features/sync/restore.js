// src/host/features/sync/restore.js
//
// 还原：仓库 home/ → 本机 $DSH_HOME。
//
// 只还原**历史**，不还原配置 —— 见 manifest.js 顶部的说明（Host 运行期间
// state.json 是内存副本，写下去会被覆盖）。跳过的项要计数并报给上层，
// 让用户知道「配置这次没有跟着回来」，而不是以为同步成功了却什么都没变。
//
// 会话要过一道 cwd 改写：仓库里的目录名是**源机器**的 cwd 编码出来的，
// 直接拷过来 Host 会找不到（详见 session-file.js）。改写之后同一个会话 id 只允许
// 落在**一个**项目目录里 —— 否则 Host 会报 duplicate session id（见 evictStray）。

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { compareAppendLog, isAppendLog, mergeAppendLog } from './append-log.js';
import { isExcluded, isRestorable } from './manifest.js';
import { mapPath } from './paths.js';
import { compareSessionLogs, patchSessionCwd, projectSlug, readSessionCwd } from './session-file.js';
import { SNAPSHOT_DIR } from './snapshot.js';
import { isFile, walk, writeIfChanged } from './walk.js';

/** 会话目录名在相对路径里的下标。 */
const SESSIONS = 'sessions';

/**
 * 本批次 trash 的子目录名。
 *
 * 用绝对时刻（UTC）而不是本地钟面：同一条日志在不同时区的机器上读出来的批次名
 * 才是一致的，回滚时也好对照。
 *
 * @returns {string} 例如 2026-12-07T16-26-38-123Z。
 */
function batchStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/**
 * 两个路径是不是同一个目录。
 *
 * win32 上比较必须忽略大小写：`Desktop\Yu` 与 `Desktop\yu` 是同一个目录，
 * 按字符串比会把它当成「另一份副本」搬进 trash —— 等于把刚写好的会话搬走。
 *
 * @param {string} left 路径。
 * @param {string} right 路径。
 * @param {string} platform 平台。
 * @returns {boolean} 是否同一个目录。
 */
function sameDir(left, right, platform) {
  return platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/**
 * 目录空了就删掉（非空不动）。
 *
 * 搬走最后一份会话后，项目目录会剩一个空壳 —— Host 会把它当成一个已知项目列出来，
 * 而它对应的 cwd 在本机并不存在。
 *
 * @param {string} dir 目录。
 * @returns {void}
 */
function removeIfEmpty(dir) {
  try {
    if (readdirSync(dir).length === 0) rmdirSync(dir);
  } catch {
    // 删不掉（被占用 / 权限）就留着：空目录不影响正确性。
  }
}

/**
 * 覆盖前把本机会话备份到 trash。
 *
 * 还原是**破坏性**的：真机上就发生过「拿 1:36 的快照盖掉 1:46 还在写的会话」，
 * 丢了 259 个事件。备份不能阻止覆盖，但至少让覆盖可以回滚。
 *
 * @param {object} options 选项。
 * @param {string} options.dest 本机会话文件。
 * @param {string} options.trashDir 本批次 trash 根。
 * @param {string} options.slug 本机项目目录名。
 * @param {string} options.sessionId 会话 id。
 * @param {string} options.rest 会话目录内的相对路径。
 * @returns {string} 备份文件路径。
 */
function backupSession(options) {
  const dir = join(options.trashDir, 'backup', options.slug, options.sessionId);
  const dest = join(dir, options.rest);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(options.dest, dest);
  return dest;
}

/**
 * 把同一个会话 id 在**别的**项目目录里的旧副本搬进 trash。
 *
 * 为什么必须有这一步：Host 按 header 里的 cwd 定位会话文件，同一个 id 出现在两个
 * 项目目录里会直接抛 `duplicate JSONL session id`，列表和打开都失败。而还原的
 * 典型节奏正是「先没配映射跑一次，补上映射再跑一次」—— 第一次写进源机器目录、
 * 第二次写进本机目录，同一份历史就有了两份。
 *
 * 为什么搬走而不是删除：旧位置那份可能比仓库新（用户在旧位置继续聊过），删掉就真
 * 丢了。trash 里保持 `<项目目录>/<会话 id>/` 的原结构，需要时原样搬回 sessions/
 * 即可。
 *
 * @param {object} options 选项。
 * @param {string} options.home $DSH_HOME。
 * @param {string} options.sessionId 会话 id。
 * @param {string} options.targetDir 本次写入的会话目录（基准，不搬）。
 * @param {string} options.trashDir 本批次的 trash 目录。
 * @param {string} options.platform 平台。
 * @returns {number} 搬走的份数。
 */
function evictStray(options) {
  let projects;
  try {
    projects = readdirSync(join(options.home, SESSIONS), { withFileTypes: true });
  } catch {
    return 0;
  }
  let moved = 0;
  for (const entry of projects) {
    if (entry.isDirectory() !== true) continue;
    const projectDir = join(options.home, SESSIONS, entry.name);
    const strayDir = join(projectDir, options.sessionId);
    if (!existsSync(strayDir)) continue;
    if (sameDir(strayDir, options.targetDir, options.platform)) continue;
    const dest = join(options.trashDir, entry.name, options.sessionId);
    mkdirSync(dirname(dest), { recursive: true });
    renameSync(strayDir, dest);
    removeIfEmpty(projectDir);
    moved += 1;
  }
  return moved;
}

/**
 * 清掉同一个会话 id 在别的项目目录里的副本（搬迁逻辑见 evictStray）。
 *
 * @param {object} options restoreSession 的选项。
 * @param {string} slug 本机项目目录名。
 * @param {string} sessionId 会话 id。
 * @returns {void}
 */
function evictForSession(options, slug, sessionId) {
  try {
    options.stray.evicted += evictStray({
      home: options.home,
      sessionId: sessionId,
      targetDir: join(options.home, SESSIONS, slug, sessionId),
      trashDir: options.trashDir,
      platform: options.platform,
    });
  } catch {
    // 搬不动（多半被占用）不能静默：交回上层报出来。
    options.stray.stuck.push(options.rel);
  }
}

/**
 * 还原一次快照。
 *
 * @param {object} options 选项。
 * @param {string} options.home $DSH_HOME。
 * @param {string} options.repoDir 仓库工作区根目录。
 * @param {Array<{from: string, to: string}>} options.pathMap 路径映射。
 * @param {string} [options.platform] 目标平台。
 * @param {string} [options.trash] 搬走旧日期副本的目的根目录（默认 $DSH_HOME/dsh-usage-aggregator/sync/trash）。
 * @param {string} [options.currentSessionId] 当前正在使用的会话 id（永不还原覆盖）。
 * @param {function} [options.onProgress] 进度回调（done, total）。
 * @returns {{written: number, sessions: number, files: number, pending: string[], unparsable: string[], unmatched: string[], evicted: number, stuck: string[], trash: string, skippedNewer: string[], skippedBusy: string[], skippedCurrent: string[], conflicts: string[], damaged: string[], snapshotDamaged: string[], backedUp: number, latestWins: string[], appendLocalNewer: string[], appendConflicts: string[], appendMerged: number, appendWritten: number}} 结果。
 */
export async function restoreSnapshot(options) {
  const home = options.home;
  const snapshotRoot = join(options.repoDir, SNAPSHOT_DIR);
  const trashRoot = typeof options.trash === 'string' && options.trash !== ''
    ? options.trash
    : join(home, 'dsh-usage-aggregator', 'sync', 'trash');
  const trashDir = join(trashRoot, batchStamp());
  const pathMap = Array.isArray(options.pathMap) ? options.pathMap : [];
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};

  const unmatched = new Set();
  const pending = new Set();
  const unparsable = [];
  const stray = { evicted: 0, stuck: [] };
  const currentSessionId = typeof options.currentSessionId === 'string' ? options.currentSessionId : '';
  const stats = {
    skippedNewer: [],
    skippedBusy: [],
    skippedCurrent: [],
    conflicts: [],
    damaged: [],
    snapshotDamaged: [],
    backedUp: 0,
    latestWins: [],
    appendLocalNewer: [],
    appendConflicts: [],
    appendMerged: 0,
    appendWritten: 0,
  };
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
      const outcome = restoreSession({
        rel: rel,
        source: source,
        home: home,
        pathMap: pathMap,
        platform: platform,
        unmatched: unmatched,
        trashDir: trashDir,
        stray: stray,
        stats: stats,
        currentSessionId: currentSessionId,
      });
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
    // 群聊账本与记忆流水只追加：本机比仓库新的不要盖，两边各自追加过的按时间并。
    if (isAppendLog(rel)) {
      if (restoreAppendLog({ rel: rel, source: buf, home: home, trashDir: trashDir, stats: stats }) === 'written') {
        written += 1;
        stats.appendWritten += 1;
      }
      continue;
    }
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
    evicted: stray.evicted,
    stuck: stray.stuck.slice(0, 50),
    trash: stray.evicted > 0 || stats.backedUp > 0 ? trashDir : '',
    skippedNewer: stats.skippedNewer.slice(0, 20),
    skippedBusy: stats.skippedBusy.slice(0, 20),
    skippedCurrent: stats.skippedCurrent.slice(0, 20),
    conflicts: stats.conflicts.slice(0, 20),
    damaged: stats.damaged.slice(0, 20),
    snapshotDamaged: stats.snapshotDamaged.slice(0, 20),
    backedUp: stats.backedUp,
    latestWins: stats.latestWins.slice(0, 20),
    appendLocalNewer: stats.appendLocalNewer.slice(0, 20),
    appendConflicts: stats.appendConflicts.slice(0, 20),
    appendMerged: stats.appendMerged,
    appendWritten: stats.appendWritten,
  };
}

/**
 * 还原一份追加式日志（群聊账本 / 记忆流水）。
 *
 * 判定与会话同一口径（见 append-log.js）：本机更长就不动；仓库更长就写过来；
 * 两边各自追加过就按时间并成一份 —— 任何一种都不会让某一边的记录消失。
 *
 * @param {object} options 选项。
 * @param {string} options.rel 相对路径。
 * @param {Buffer} options.source 仓库那份的内容。
 * @param {string} options.home $DSH_HOME。
 * @param {string} options.trashDir 本批次 trash 根。
 * @param {object} options.stats 统计。
 * @returns {'written'|'skipped'} 结果。
 */
function restoreAppendLog(options) {
  const dest = join(options.home, options.rel);
  if (!existsSync(dest)) {
    return writeIfChanged(dest, options.source) ? 'written' : 'skipped';
  }
  let local;
  try {
    local = readFileSync(dest);
  } catch {
    options.stats.appendConflicts.push(options.rel);
    return 'skipped';
  }
  const comparison = compareAppendLog(local, options.source);
  if (comparison.kind === 'same') return 'skipped';
  if (comparison.kind === 'local-newer') {
    options.stats.appendLocalNewer.push(options.rel);
    return 'skipped';
  }
  let payload = options.source;
  if (comparison.kind === 'diverged') {
    const merged = mergeAppendLog(local, options.source);
    if (merged === null) {
      options.stats.appendConflicts.push(options.rel);
      return 'skipped';
    }
    payload = merged.buf;
    options.stats.appendMerged += 1;
  } else if (comparison.kind !== 'remote-newer') {
    // 损坏 / 末行还没写完：不动本机那份。
    options.stats.appendConflicts.push(options.rel);
    return 'skipped';
  }
  try {
    const backup = join(options.trashDir, 'append', options.rel);
    mkdirSync(dirname(backup), { recursive: true });
    copyFileSync(dest, backup);
  } catch {
    // 备份失败就不写：宁可不还原，也不要制造一份无法回滚的覆盖。
    options.stats.appendConflicts.push(options.rel);
    return 'skipped';
  }
  return writeIfChanged(dest, payload) ? 'written' : 'skipped';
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

  // 当前正在用的会话：Host 还开着它的文件，写下去就会和内存里的 seq 打架。
  // 宁可这次少还原一个，也不要在用户正在聊天时把日志截断。
  if (options.currentSessionId !== '' && sessionId === options.currentSessionId) {
    options.stats.skippedCurrent.push(options.rel);
    return 'skipped';
  }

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

  const slug = projectSlug(nextCwd);
  const dest = join(options.home, SESSIONS, slug, sessionId, rest);

  if (existsSync(dest)) {
    let local;
    try {
      local = readFileSync(dest);
    } catch {
      options.stray.stuck.push(options.rel);
      return 'skipped';
    }
    const comparison = compareSessionLogs(local, rest, payload, options.rel);

    if (comparison.kind === 'local-newer') {
      options.stats.skippedNewer.push(options.rel);
      evictForSession(options, slug, sessionId);
      return 'skipped';
    }
    if (comparison.kind === 'diverged') {
      // 分不出谁最后发言（时间、条数都一样）：不碰本机，报出来。
      options.stats.conflicts.push(options.rel);
      evictForSession(options, slug, sessionId);
      return 'skipped';
    }
    if (comparison.kind === 'local-busy' || comparison.kind === 'remote-busy' || comparison.kind === 'both-busy') {
      options.stats.skippedBusy.push(options.rel);
      return 'skipped';
    }
    if (comparison.kind === 'local-damaged') {
      options.stats.damaged.push(options.rel);
      return 'skipped';
    }
    if (comparison.kind === 'remote-damaged' || comparison.kind === 'both-damaged') {
      options.stats.snapshotDamaged.push(options.rel);
      return 'skipped';
    }
    if (comparison.kind === 'same' && readSessionCwd(local, rest) === nextCwd) {
      evictForSession(options, slug, sessionId);
      return 'skipped';
    }
    // remote-newer，或内容相同但头里的 cwd 不对：需要写，先备份。
    // 两边都续写过、远端最后发言更晚：这条会被整份替换，记一笔好让回执说清楚。
    if (comparison.reason === 'last-speaker') options.stats.latestWins.push(options.rel);
  }

  if (existsSync(dest)) {
    try {
      backupSession({
        dest: dest,
        trashDir: options.trashDir,
        slug: slug,
        sessionId: sessionId,
        rest: rest,
      });
      options.stats.backedUp += 1;
    } catch {
      // 备份失败就不写：宁可不还原，也不要制造一份无法回滚的覆盖。
      options.stray.stuck.push(options.rel);
      return 'skipped';
    }
  }

  try {
    if (writeIfChanged(dest, payload) === false) {
      evictForSession(options, slug, sessionId);
      return 'skipped';
    }
  } catch {
    options.stray.stuck.push(options.rel);
    return 'skipped';
  }

  // 写好了才搬旧的：反过来先搬后写，中途失败就两份都没了。
  evictForSession(options, slug, sessionId);
  return 'written';
}
