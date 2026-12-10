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

import { readFileSync, existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { includesFor, isExcluded } from './manifest.js';
import { redactStateText } from './redact.js';
import { isTextFile, redactText, scanText } from './scan.js';
import { compareAppendLog, isAppendLog, mergeAppendLog } from './append-log.js';
import { compareSessionLogs, decodeFrameParts, decodeText, encodeFrameParts } from './session-file.js';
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

    // 仓库里已经有了这一份：先把里面「已经推上去过」的凭证洗掉，再走后面的比较。
    // 顺序不能反 —— 「两边一样」也是最常见的状态（上次同步刚推过），
    // 若放到比较之后再洗，已推上去的凭证就永远洗不掉。
    const cleaned = redactAlreadyPushed(item.rel, buf, repoSessions, join(repoDir, SNAPSHOT_DIR), redactions);
    if (cleaned !== null) {
      scanBuffer(item.rel, cleaned, hits);
      staged.push({ rel: item.rel, buf: cleaned, cleaned: true });
      bytes += cleaned.length;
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
    // 只有**真的被清洗过**的文件才写回本机，而且绝不碰配置类（bot/state.json 由 Host
    // 在内存里持有，写回一份脱敏版等于把用户的 IM 配对清空 —— 实测踩过）。
    // 写回的目的是让下一次同步的源也是干净的，同时让推上去的内容跟着干净。
    if (item.cleaned === true && isRestorableHistory(item.rel) && replaceLocalCopy(home, item.rel, item.buf)) {
      rememberClean(item.rel, item.buf);
    }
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
 * 内存里「已经洗干净」的副本：rel → 清洗后的内容。
 *
 * 为什么要有：清洗发生在写回磁盘之前，而本次同步紧接着就要推送，读到的还是磁盘上
 * 那份未清洗的文件。这张表让推送用上清洗后的内容。只放进程内存，不落盘副本 ——
 * 下次同步时磁盘上已经是干净的了，表也自然用不上。
 *
 * @type {Map<string, Buffer>}
 */
const cleanCopies = new Map();

/**
 * 交给推送的那一刻：取清洗后的内容（没有就用磁盘上的）。
 *
 * @param {string | null | undefined} rel 相对 $DSH_HOME 的路径。
 * @return {Buffer | undefined} 清洗后的内容；没清洗过时 undefined。
 */
export function cleanedCopy(rel) {
  return typeof rel === 'string' ? cleanCopies.get(rel) : undefined;
}

/**
 * 本次同步结束：清空内存副本。
 *
 * @return {void}
 */
export function forgetCleanCopies() {
  cleanCopies.clear();
}

/**
 * 仓库里还有没有**已经推上去**的凭证：把每次提交的版本都扫一遍。
 *
 * 为什么要整段历史：清洗只能保证「下去以后」干净，已经推上去的提交还在那里。
 * HEAD 那份干净不代表历史干净，而远端拿到的是整段历史。
 *
 * @param {string} repoDir 仓库工作副本。
 * @param {Function} gitRun git 执行器（git.js 的 git）。
 * @return {Promise<{clean: boolean, hits: Array<object>}>} 历史里是否还有凭证。
 */
export async function scanRepoHistory(repoDir, gitRun) {
  const hits = [];
  const revs = await gitRun(['rev-list', '--all'], { cwd: repoDir });
  if (!revs.ok) return { clean: true, hits: [] };
  for (const rev of revs.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '')) {
    const files = await gitRun(['ls-tree', '-r', '--name-only', rev], { cwd: repoDir });
    if (!files.ok) continue;
    for (const rel of files.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '')) {
      // 只扫值得扫的：文本与 zstd 会话；其余（图片、sqlite）本来就不会命中。
      if (!rel.endsWith('.zstd') && !isTextFile(rel)) continue;
      const show = await gitRun(['show', rev + ':' + rel], { cwd: repoDir });
      if (!show.ok) continue;
      scanBuffer(rel, Buffer.from(show.stdout, 'utf8'), hits);
      if (hits.length >= MAX_HISTORY_HITS) return { clean: false, hits: hits };
    }
  }
  return { clean: hits.length === 0, hits: hits };
}

/** 历史扫描最多报多少条（防止一份大仓库把结果撑爆）。 */
const MAX_HISTORY_HITS = 20;

/**
 * 记下清洗后的内容。
 *
 * @param {string} rel 相对路径。
 * @param {Buffer} buf 内容。
 * @return {void}
 */
function rememberClean(rel, buf) {
  // 只在写回成功之后调用。这里不碰磁盘，只记内存。
  cleanCopies.set(rel, buf);
}

/**
 * 这个路径属于「只被读取/追加写」的历史数据吗。
 *
 * 只有它们可以安全地被写回本机：会话日志、群聊账本、记忆流水、分区笔记、附件、
 * 提示词库。配置类（bot/state.json、profiles 清单、storages）一律不写回 ——
 * 那些是 Host 运行时的内存副本，改它等于替用户改配置。
 *
 * @param {string} rel 相对 $DSH_HOME 的路径。
 * @return {boolean} 是否可以写回。
 */
function isRestorableHistory(rel) {
  return rel.startsWith('sessions/') || rel.startsWith('bot/ledger/') || rel.startsWith('bot/memory/')
    || rel.startsWith('bot/segment-notes/') || rel.startsWith('attachments/') || rel.startsWith('prompt-library/');
}

/**
 * 把清洗后的内容写回本机那份文件。
 *
 * 为什么写回：只改仓库那一份的话，下一次同步又会从本机读到未清洗的原文，再把
 * 它推回去。写回之后源就干净了。返回 false 表示写不了（文件已不在、被独占），
 * 那时只靠本次的内存副本推进，磁盘上的原文留到下次。
 *
 * @param {string} home $DSH_HOME。
 * @param {string} rel 相对路径。
 * @param {Buffer} buf 清洗后的内容。
 * @return {boolean} 是否写成功。
 */
function replaceLocalCopy(home, rel, buf) {
  try {
    writeFileSync(join(home, rel), buf);
    return true;
  } catch {
    return false;
  }
}

/**
 * 仓库里是否已经有这份文件的旧版本（判断「凭证已经推上去过」）。
 *
 * @param {string} rel 相对路径。
 * @param {Map<string, Set<string>>} repoSessions 仓库里的会话索引。
 * @param {string} snapshotRoot 仓库的 home/ 目录。
 * @return {boolean} 是否已在仓库里。
 */
function alreadyInRepo(rel, repoSessions, snapshotRoot) {
  if (rel.startsWith('sessions/')) {
    const segments = rel.split('/');
    if (segments.length >= 3) return repoSessions.get(segments[2])?.has(segments[1]) === true;
  }
  return existsSync(join(snapshotRoot, rel));
}

/**
 * 仓库里已经有的文件：把已知凭证形状洗成占位符。
 *
 * 为什么与 scanText 分开：新内容命中就中止（凭证还没进过仓库，没必要让它进来）；
 * 已经推上去过的内容再中止也救不回来 —— 那只会让人永远无法同步。这里改洗：
 * 写回工作区一份干净的、并让本次推送带上它，远端才会跟着干净。
 *
 * @param {string} rel 相对路径。
 * @param {Buffer} buf 本机内容。
 * @param {Map<string, Set<string>>} repoSessions 仓库里的会话索引。
 * @param {string} snapshotRoot 仓库的 home/ 目录。
 * @param {string[]} redactions 已脱敏的字段（累积，面板要显示数量）。
 * @return {Buffer | null} 洗过的内容；不需要洗（或洗不出来）时 null。
 */
function redactAlreadyPushed(rel, buf, repoSessions, snapshotRoot, redactions) {
  if (!alreadyInRepo(rel, repoSessions, snapshotRoot)) return null;
  if (rel === 'bot/state.json') return null; // 那份走 redactStateText，已经有专门的处理
  if (rel.endsWith('.zstd')) {
    let frames;
    try {
      frames = decodeFrameParts(buf);
    } catch {
      return null;
    }
    if (frames.parts.length === 0) return null;
    let total = 0;
    const parts = frames.parts.map((part) => {
      const text = part.toString('utf8');
      const result = redactText(text);
      total += result.count;
      return Buffer.from(result.text, 'utf8');
    });
    if (total === 0) return null;
    redactions.push(rel + '（' + total + ' 处）');
    return encodeFrameParts(parts);
  }
  if (!isTextFile(rel)) return null;
  const result = redactText(buf.toString('utf8'));
  if (result.count === 0) return null;
  redactions.push(rel + '（' + result.count + ' 处）');
  return Buffer.from(result.text, 'utf8');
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