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

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { includesFor, isExcluded } from './manifest.js';
import { redactStateText } from './redact.js';
import { isTextFile, scanText } from './scan.js';
import { compareAppendLog, isAppendLog, mergeAppendLog } from './append-log.js';
import { compareSessionLogs, decodeText } from './session-file.js';
import { ensureDir, walk, writeIfChanged } from './walk.js';
import { buildTeamSnapshot, rememberTeamBase } from './team-runtime.js';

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
 * 扫一遍仓库里已有的会话，收集「会话 id → 它出现在哪些项目目录名里」。
 *
 * 用来挡住一件事：本机把另一台机器的历史还原过来之后，会话会在本机换成本机的项目
 * 目录名；若原样再导出，远端就会同时存在两套目录名、同一个会话 id 两份，对方 apply
 * 时必然撞 id。所以「同一个 id 在仓库里已经有别的布局」时，本机这份不再重复导出 ——
 * 仓库保留原布局那一份。
 *
 * @param {string} sessionsRoot 仓库快照里的 sessions 目录。
 * @returns {Map<string, Set<string>>} id → 目录名集合。
 */
function collectRepoSessions(sessionsRoot) {
  const found = new Map();
  let projects;
  try {
    projects = readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const project of projects) {
    if (project.isDirectory() !== true) continue;
    let ids;
    try {
      ids = readdirSync(join(sessionsRoot, project.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of ids) {
      if (entry.isDirectory() !== true) continue;
      const set = found.get(entry.name) ?? new Set();
      set.add(project.name);
      found.set(entry.name, set);
    }
  }
  return found;
}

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
 * @param {boolean} [options.restorableOnly] 只导出能在运行中的 Host 上还原的条目。
 * @param {function} [options.onProgress] 进度回调（done, total）。
 * @returns {{files: number, bytes: number, redactions: string[], hits: Array<object>, unreadable: number, foreignSessions: number, skippedRemoteNewer: number, busySessions: number, conflictedSessions: string[], damagedSessions: string[], aborted: boolean}} 结果。
 */
export async function exportSnapshot(options) {
  const home = options.home;
  const repoDir = options.repoDir;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};

  const candidates = expandIncludes(home, includesFor(options.history, options.profile, { restorableOnly: options.restorableOnly === true }));
  const repoSessions = collectRepoSessions(join(repoDir, SNAPSHOT_DIR, 'sessions'));
  let foreignSessions = 0;
  let skippedRemoteNewer = 0;
  let busySessions = 0;
  const conflictedSessions = [];
  const damagedSessions = [];
  const appendConflicts = [];
  let skippedAppendNewer = 0;
  let mergedAppend = 0;
  let latestWins = 0;
  const redactions = [];
  const hits = [];
  const staged = [];
  let bytes = 0;
  let unreadable = 0;
  let index = 0;

  for (const item of candidates) {
    index += 1;
    if (isExcluded(item.rel)) continue;

    // 同一会话 id 已经在仓库里以别的项目目录名存在（说明这份是从对方还原来的），
    // 不再导出第二份；仓库里那份保持原布局。
    if (item.rel.startsWith('sessions/')) {
      const segments = item.rel.split('/');
      if (segments.length >= 3) {
        const holders = repoSessions.get(segments[2]);
        if (holders !== undefined && holders.has(segments[1]) !== true) {
          foreignSessions += 1;
          continue;
        }
      }
    }
    let buf;
    try {
      buf = readFileSync(item.abs);
    } catch {
      unreadable += 1;
      continue;
    }

    // 会话是追加写的，本机与仓库谁更长谁才是新的一方。仓库已经更长的，
    // 不要拿本机的短副本去盖它 —— 反过来也一样（见 restore.js 的同一条判定）。
    if (item.rel.startsWith('sessions/')) {
      const repoTarget = join(repoDir, SNAPSHOT_DIR, item.rel);
      if (existsSync(repoTarget)) {
        let repoBuf;
        try {
          repoBuf = readFileSync(repoTarget);
        } catch {
          damagedSessions.push(item.rel);
          continue;
        }
        const comparison = compareSessionLogs(buf, item.rel, repoBuf, item.rel);
        if (comparison.kind === 'same') continue;
        if (comparison.kind === 'remote-newer') {
          skippedRemoteNewer += 1;
          continue;
        }
        if (comparison.kind === 'diverged') {
          // 分不出谁最后发言（时间、条数都一样）：不动仓库那份，报出来。
          conflictedSessions.push(item.rel);
          continue;
        }
        // 两边都续写过、本机最后发言更晚：本机这份成为仓库的主线（下一段照常写入）。
        if (comparison.reason === 'last-speaker') latestWins += 1;
        if (comparison.kind === 'local-damaged' || comparison.kind === 'remote-damaged' || comparison.kind === 'both-damaged') {
          damagedSessions.push(item.rel);
          continue;
        }
        if (comparison.kind === 'local-busy' || comparison.kind === 'remote-busy' || comparison.kind === 'both-busy') {
          busySessions += 1;
          continue;
        }
      }
    }

    // 群聊账本（bot/ledger）与记忆流水（bot/memory）同样是「只追加」的：
    // 本机少跑了几轮时，本机那份是仓库那份的严格前缀，原样导出就会把对方较新的
    // 记录从仓库里抹掉（真机上丢过 389 条群聊记录）。判定同会话：谁长谁新；
    // 两边各自追加过就按时间并成一份，谁都不丢。
    if (isAppendLog(item.rel)) {
      const repoTarget = join(repoDir, SNAPSHOT_DIR, item.rel);
      if (existsSync(repoTarget)) {
        let repoBuf;
        try {
          repoBuf = readFileSync(repoTarget);
        } catch {
          appendConflicts.push(item.rel);
          continue;
        }
        const comparison = compareAppendLog(buf, repoBuf);
        if (comparison.kind === 'same') continue;
        if (comparison.kind === 'remote-newer') {
          skippedAppendNewer += 1;
          continue;
        }
        if (comparison.kind === 'diverged') {
          const merged = mergeAppendLog(buf, repoBuf);
          if (merged === null) {
            appendConflicts.push(item.rel);
            continue;
          }
          buf = merged.buf;
          mergedAppend += 1;
        } else if (comparison.kind !== 'local-newer') {
          // 损坏 / 末行还没写完：不拿它去盖对方那份。
          appendConflicts.push(item.rel);
          continue;
        }
      }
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

  // 团队定义：派生自 state.json 的可合并子集（bots / rooms / sections）。整份
  // state.json 里有运行时状态与游标，直接搬会互相覆盖；这份只有定义，并且按三方
  // 合并生成并集，删除不会回写（见 team.js）。
  const team = buildTeamSnapshot({ home: home, repoDir: repoDir });
  if (team !== null) {
    scanBuffer('bot/team.json', team.buf, hits);
    staged.push({ rel: 'bot/team.json', buf: team.buf });
    bytes += team.buf.length;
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
      foreignSessions: 0,
      skippedRemoteNewer: 0,
      busySessions: 0,
      conflictedSessions: [],
      damagedSessions: [],
      skippedAppendNewer: 0,
      mergedAppend: 0,
      appendConflicts: [],
      latestWins: 0,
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
  // 基线只在导出成功（没有命中凭证）之后才记：否则一次被拒的导出会让下一次同步
  // 以为「这些条目已经对齐过」。
  if (team !== null) rememberTeamBase(home, team.base);

  return {
    files: files,
    bytes: bytes,
    redactions: [...new Set(redactions)],
    hits: [],
    unreadable: unreadable,
    foreignSessions: foreignSessions,
    skippedRemoteNewer: skippedRemoteNewer,
    busySessions: busySessions,
    conflictedSessions: conflictedSessions.slice(0, 20),
    damagedSessions: damagedSessions.slice(0, 20),
    skippedAppendNewer: skippedAppendNewer,
    mergedAppend: mergedAppend,
    appendConflicts: appendConflicts.slice(0, 20),
    latestWins: latestWins,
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