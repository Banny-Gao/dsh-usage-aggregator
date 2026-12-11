// src/host/features/sync/ops.js
//
// 门面：设置读写 + 一次同步的全部动作。
//
// 动作分三种粒度，面板与 Agent 工具共用同一套实现：
//   status   —— 只看不动
//   pull / export / push / apply —— 单步，出问题好定位
//   run      —— 一键同步：拉取 → 导出 → 推送 → 还原
//
// 为什么 run 的先后顺序是这个
// --------------------------
//   1. 先拉：远端可能已经有另一台机器推上去的历史，先拿下来才能看出差异；
//   2. 再导出：把本机现状写成仓库里的文件（只覆盖**本机确实有内容**的那些路径）。
//      一键同步这一路**只导历史**：配置类（bot/state.json、storages/workspace.json、
//      profiles/<profile> 的清单与 cordis 配置）推上去也还原不回来，唯一作用就是在远端
//      把另一台机器的版本覆盖掉。它们只在显式 export / push 时才进仓库。
//   3. 再推送：这一步之后另一台机器才看得到本机的历史；
//   4. 最后还原：把仓库里（含刚拉下来的远端内容）的历史写回本机。
// 反过来（先推后拉）会把远端的新历史当成冲突，或者更糟 —— 用本机版本盖掉它。
//
// 一条铁律：**任一阶段失败就停**。不同步一半还继续往下走，会得到一台
// 「配置是新的、历史是旧的」的机器，比彻底没同步更难排查。

import { existsSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import * as git from './git.js';
import { collectSourceCwds, derivePathMap, mergePathMap } from './analyze.js';
import { expandHome } from './paths.js';
import { SNAPSHOT_DIR, cleanedCopy, exportSnapshot, listManagedFiles, pruneToScope, scanRepoHistory } from './snapshot.js';
import { restoreSnapshot } from './restore.js';
import { mergeTeamFromRepo } from './team-runtime.js';
import { normalizeSettings } from './settings.js';
import { buildFilter, collectScopeOptions, readBotState } from './scope.js';
import { defaultRepoPath, dataDir, readBaseline, readOverrides, resolveDshHome, writeBaseline, writeOverrides } from './store.js';

/** 一次任务最多保留多少个阶段记录。 */
const MAX_STAGES = 8;

/** 一天的毫秒数。 */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 造门面。
 *
 * @param {{env?: object, defaults: object, now?: function, hostName?: function}} deps 依赖。
 * @returns {object} 门面。
 */
export function createOps(deps) {
  const env = deps.env ?? process.env;
  const defaults = normalizeSettings(deps.defaults ?? {});
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const hostName = typeof deps.hostName === 'function' ? deps.hostName : () => hostname();

  /** 当前正在跑的任务（同一时间只允许一个）。 */
  let job = null;

  /**
   * 读当前生效的设置：插件配置打底，落盘的用户覆盖压在上面。
   *
   * @returns {Promise<{settings: object, overrides: object}>} 设置与原始覆盖。
   */
  async function readSettings() {
    const overrides = await readOverrides(env);
    return { settings: normalizeSettings(overrides, defaults), overrides: overrides };
  }

  /**
   * 保存设置（只覆盖传进来的字段）。
   *
   * @param {object} patch 要改的字段。
   * @returns {Promise<object>} 保存后的设置。
   */
  async function saveSettings(patch) {
    const current = await readOverrides(env);
    const merged = { ...current };
    for (const key of ['enabled', 'repo', 'localPath', 'branch', 'remote', 'machine', 'pushTimeout']) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) merged[key] = patch[key];
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'history')) {
      merged.history = { ...(current.history ?? {}), ...(patch.history ?? {}) };
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'retentionDays')) {
      merged.retentionDays = patch.retentionDays;
    }
    if (Array.isArray(patch.groups)) merged.groups = patch.groups;
    if (Array.isArray(patch.bots)) merged.bots = patch.bots;
    if (Array.isArray(patch.pathMap)) merged.pathMap = patch.pathMap;
    merged.updatedAt = new Date(now()).toISOString();
    await writeOverrides(merged, env);
    return normalizeSettings(merged, defaults);
  }

  /**
   * 本机的仓库工作副本位置。
   *
   * @param {object} settings 设置。
   * @returns {string} 绝对路径。
   */
  function repoPathOf(settings) {
    const configured = expandHome(settings.localPath);
    if (configured !== '') return configured;
    return defaultRepoPath(env);
  }

  /**
   * 读一次概览：仓库在哪、跟远端差多少、上次同步是什么时候。
   *
   * 全部是只读操作；仓库不存在也不报错，只是把 exists 置 false。
   *
   * @returns {Promise<object>} 概览。
   */
  async function status() {
    const { settings, overrides } = await readSettings();
    const repoPath = repoPathOf(settings);
    const present = await git.isRepo(repoPath);
    const result = {
      enabled: settings.enabled,
      settings: settings,
      repoPath: repoPath,
      exists: present,
      branch: '',
      remoteUrl: '',
      changes: [],
      ahead: 0,
      behind: 0,
      head: { sha: '', subject: '' },
      lastRun: overrides.lastRun ?? null,
      job: job === null ? null : snapshotJob(),
      dataDir: dataDir(env),
      dshHome: resolveDshHome(env),
    };
    if (!present) return result;

    result.branch = await git.currentBranch(repoPath);
    result.remoteUrl = await git.remoteUrl(repoPath, settings.remote);
    const statusResult = await git.status(repoPath);
    result.changes = statusResult.files.slice(0, 50);
    result.changeCount = statusResult.files.length;
    // 仓库体积：面板上要能一眼看出「历史攒得太大，该重建了」。
    result.repoSize = await git.repoSize(repoPath);
    if (result.branch !== '') {
      const divergence = await git.divergence(repoPath, `${settings.remote}/${result.branch}`);
      result.ahead = divergence.ahead;
      result.behind = divergence.behind;
    }
    result.head = await git.head(repoPath);
    return result;
  }

  /**
   * 确保本机有一份可用的工作副本：没有就克隆，有就校验远端。
   *
   * @param {object} settings 设置。
   * @param {string} repoPath 工作副本位置。
   * @returns {Promise<{ok: boolean, cloned: boolean, error: string}>} 结果。
   */
  async function ensureRepo(settings, repoPath) {
    if (await git.isRepo(repoPath)) return { ok: true, cloned: false, error: '' };
    if (settings.repo === '') {
      return { ok: false, cloned: false, error: '还没有配置仓库地址：请在同步设置里填远端仓库（例如 git@github.com:you/ds-bot-history.git）' };
    }
    const cloned = await git.clone(settings.repo, repoPath, settings.branch);
    return { ok: cloned.ok, cloned: cloned.ok, error: cloned.error };
  }

  /**
   * 拉取：fetch + merge。冲突时中止合并并把清单交回上层。
   *
   * @param {object} settings 设置。
   * @param {string} repoPath 工作副本。
   * @returns {Promise<object>} 阶段结果。
   */
  async function pull(settings, repoPath) {
    const fetched = await git.fetch(repoPath, settings.remote, settings.branch);
    if (!fetched.ok) return { ok: false, stage: 'pull', error: fetched.error };
    const merged = await git.merge(repoPath, `${settings.remote}/${settings.branch}`);
    if (merged.ok) return { ok: true, stage: 'pull', detail: '已是最新或已合并' };
    if (merged.conflicts.length > 0) await git.abortMerge(repoPath);
    return {
      ok: false,
      stage: 'pull',
      error: merged.conflicts.length > 0
        ? '远端与本地有冲突，已中止合并（未改动任何文件）。冲突：' + merged.conflicts.slice(0, 10).join('、')
        : merged.error,
      conflicts: merged.conflicts,
    };
  }

  /**
   * 导出：本机 → 仓库快照。命中凭证就停。
   *
   * @param {object} settings 设置。
   * @param {string} repoPath 工作副本。
   * @param {function} [onProgress] 进度。
   * @param {boolean} [restorableOnly] 只导可还原的条目（一键同步走这条）。
   * @returns {Promise<object>} 阶段结果。
   */
  async function exportToRepo(settings, repoPath, onProgress, restorableOnly) {
    const home = resolveDshHome(env);
    const retentionDays = typeof settings.retentionDays === 'number' ? settings.retentionDays : 0;
    const cutoffMs = retentionDays > 0 ? now() - retentionDays * DAY_MS : Number.NaN;
    const previousFiles = await readBaseline(repoPath, env);
    const result = await exportSnapshot({
      home: home,
      repoDir: repoPath,
      profile: typeof env.DSH_PROFILE === 'string' && env.DSH_PROFILE !== '' ? env.DSH_PROFILE : 'web',
      history: settings.history,
      scope: buildFilter(settings),
      cutoffMs: cutoffMs,
      previousFiles: previousFiles,
      restorableOnly: restorableOnly === true,
      onProgress: onProgress,
    });
    if (result.hits.length > 0) {
      return {
        ok: false,
        stage: 'export',
        error: `导出内容里有 ${result.hits.length} 处疑似凭证，已中止（没有提交、没有推送）：`
          + result.hits.slice(0, 5).map((hit) => `${hit.file}（${hit.label}）`).join('、'),
        hits: result.hits,
      };
    }
    // 基线只在导出成功后写：一次被拒的导出不该让下一次以为「已经对齐过」。
    if (Array.isArray(result.managedFiles)) {
      await writeBaseline(repoPath, result.managedFiles, env);
    }
    const notes = [];
    if (restorableOnly === true) notes.push('仅历史');
    if (retentionDays > 0) notes.push(`只保留最近 ${retentionDays} 天`);
    if (result.skippedScope > 0) notes.push(`${result.skippedScope} 个文件不在所选群/Bot 范围内`);
    if (result.expired > 0) notes.push(`${result.expired} 个会话早于保留期，未导出`);
    if (result.prunedRows > 0) notes.push(`${result.prunedRows} 条旧记录按保留期/范围裁掉`);
    if (result.removedFiles > 0) notes.push(`从仓库删掉 ${result.removedFiles} 个不再同步的文件`);
    if (result.foreignSessions > 0) notes.push(`跳过 ${result.foreignSessions} 份来自另一台机器的会话副本`);
    if (result.skippedRemoteNewer > 0) notes.push(`${result.skippedRemoteNewer} 个仓库会话比本机新，未覆盖`);
    if (result.latestWins > 0) notes.push(`${result.latestWins} 个会话两边各自续写过，按最后发言的那台覆盖`);
    if (result.conflictedSessions.length > 0) notes.push(`${result.conflictedSessions.length} 个会话两边各自续写过且分不出先后，未覆盖`);
    if (result.damagedSessions.length > 0) notes.push(`${result.damagedSessions.length} 个会话日志损坏，未导出`);
    if (result.busySessions > 0) notes.push(`${result.busySessions} 个会话正在写入，下次再导出`);
    if (result.skippedAppendNewer > 0) notes.push(`${result.skippedAppendNewer} 份群聊账本/记忆流水仓库那边更新，未覆盖`);
    if (result.mergedAppend > 0) notes.push(`${result.mergedAppend} 份群聊账本/记忆流水两边都有新记录，已按时间并成一份`);
    if (result.appendConflicts.length > 0) notes.push(`${result.appendConflicts.length} 份群聊账本/记忆流水两边互不相容（损坏或正在写），两边都留着`);
    const scope = notes.length > 0 ? `；${notes.join('；')}` : '';
    return { ok: true, stage: 'export', detail: `导出 ${result.files} 个文件（${formatBytes(result.bytes)}${scope}）`, result: result };
  }

  /**
   * 把工作区里该进这次提交的东西都暂存好。
   *
   * 两步：先 `git add -A`，再把本次导出里**清洗过**的文件用干净的字节盖回去。
   * 顺序不能反 —— add -A 会把磁盘上那份（未清洗的）重新 stage 进来。
   *
   * @param {string} repoPath 工作副本。
   * @returns {Promise<{ok: boolean, error: string, files: string[]}>} 结果。
   */
  async function stageSnapshot(repoPath) {
    const statusResult = await git.status(repoPath);
    if (!statusResult.ok) return { ok: false, error: statusResult.error, files: [] };
    if (statusResult.files.length === 0) return { ok: true, error: '', files: [] };
    const staged = await git.addAll(repoPath);
    if (!staged.ok) return { ok: false, error: staged.error, files: [] };
    for (const rel of statusResult.files) {
      if (!rel.startsWith(SNAPSHOT_DIR + '/')) continue;
      const clean = cleanedCopy(rel.slice(SNAPSHOT_DIR.length + 1));
      if (clean === undefined) continue;
      const written = await git.hashObjectWrite(repoPath, clean);
      if (!written.ok) continue;
      const mode = await git.fileMode(repoPath, rel);
      await git.updateIndex(repoPath, mode, written.sha, rel);
    }
    return { ok: true, error: '', files: statusResult.files };
  }

  /**
   * 推送：有变更才 commit，然后 push。
   *
   * 超时按「待推体积」给：以前一刀 120 秒，仓库一大就必然传不完，面板只显示
   * 「git push 失败」（超时时 stderr 是空的，什么都看不出来）。
   *
   * @param {object} settings 设置。
   * @param {string} repoPath 工作副本。
   * @param {number} [pendingBytes] 待推体积（字节），用来选超时档位。
   * @returns {Promise<object>} 阶段结果。
   */
  async function pushRepo(settings, repoPath, pendingBytes) {
    const stagedFiles = await stageSnapshot(repoPath);
    if (!stagedFiles.ok) return { ok: false, stage: 'push', error: stagedFiles.error };
    if (stagedFiles.files.length === 0) return { ok: true, stage: 'push', detail: '没有变更，跳过提交', committed: false };

    const machine = settings.machine !== '' ? settings.machine : hostName();
    // 提交信息是给人看的：用**本机时间**并带上偏移。用 toISOString 会写成 UTC，
    // 和旁边 git 自己记的 +0800 作者时间对不上 —— 一眼看去像差了 8 小时。
    const message = `sync: ${machine} · ${localStamp(now())}`;
    const committed = await git.commit(repoPath, message);
    if (!committed.ok) return { ok: false, stage: 'push', error: committed.error };

    const bytes = Number.isFinite(pendingBytes) && pendingBytes > 0 ? pendingBytes : 0;
    const timeoutMs = git.pushTimeoutMs(bytes, settings.pushTimeout);
    const pushed = await git.push(repoPath, settings.remote, settings.branch, { timeoutMs: timeoutMs });
    if (!pushed.ok) {
      const hint = pushed.timedOut === true ? `（待推约 ${formatBytes(bytes)}，超时上限 ${Math.round(timeoutMs / 1000)} 秒）` : '';
      return { ok: false, stage: 'push', error: pushed.error + hint };
    }

    // 仓库攒到几十 MB 松散对象时，每次推送都要重新打包一遍 —— 压一次能省下
    // 每次同步的十几秒 CPU。压不动也不影响结果，所以失败不报错。
    const sizes = await git.repoSize(repoPath);
    let compacted = false;
    if (sizes.loose > 50 * 1024 * 1024) {
      const result = await git.gc(repoPath);
      compacted = result.ok;
    }

    // 推完再查一遍历史：清洗只能让「下去以后」干净，已经推上去的提交还在那里。
    const history = await scanRepoHistory(repoPath, git.git);
    const dirty = history.hits.length > 0
      ? `历史里还有 ${history.hits.length} 处早先提交过的凭证（文件：${history.hits.slice(0, 3).map((hit) => hit.file).join('、')}）：工作区已清理并推送，但旧提交仍在远端历史里`
      : '';
    return {
      ok: true,
      stage: 'push',
      detail: `已提交并推送 ${stagedFiles.files.length} 项变更`
        + (compacted === true ? '；仓库已压缩' : '')
        + (dirty === '' ? '' : `；${dirty}`),
      committed: true,
      files: stagedFiles.files.length,
      historyDirty: history.hits,
    };
  }

  /**
   * 重建仓库：把整段历史压成**一次**提交，再强制推上去。
   *
   * 为什么需要：会话是追加写的，每同步一次就产生一份全新 blob，于是仓库里躺着
   * N 份全量快照（实测 17 次提交攒到 267 MB），而且 git 历史里的旧 blob 删不掉
   * —— 只有重建才能真正瘦身。
   *
   * 做法是 commit-tree + update-ref：**不动工作区、不切分支、不 reset**。把当前
   * 索引写成树、造一个没有父提交的新提交、把分支指过去，最后强推。
   *
   * 强推会改写远端历史，所以推之前先在远端留一个备份分支 —— 旧历史还在，只是不再
   * 是主分支。实在不想要备份，用户可以在面板上关掉这个选项。
   *
   * @param {object} settings 设置。
   * @param {string} repoPath 工作副本。
   * @param {boolean} backup 是否在远端留备份分支。
   * @returns {Promise<object>} 阶段结果。
   */
  async function rebuildRepo(settings, repoPath, backup) {
    // 先按**当前范围**把工作副本里不该有的内容清掉：重建出来的提交就是
    // 「当前范围的快照」，不先清一遍，范围变小后旧内容会原样进到新提交里，
    // 体积一点没降下来。
    const retentionDays = typeof settings.retentionDays === 'number' ? settings.retentionDays : 0;
    const snapshotRoot = join(repoPath, SNAPSHOT_DIR);
    const pruned = pruneToScope({
      home: resolveDshHome(env),
      snapshotRoot: snapshotRoot,
      history: settings.history,
      scope: buildFilter(settings),
      cutoffMs: retentionDays > 0 ? now() - retentionDays * DAY_MS : Number.NaN,
      files: listManagedFiles(snapshotRoot),
    });

    const stagedFiles = await stageSnapshot(repoPath);
    if (!stagedFiles.ok) return { ok: false, stage: 'rebuild', error: stagedFiles.error };

    const branch = settings.branch !== '' ? settings.branch : 'main';
    const remote = settings.remote !== '' ? settings.remote : 'origin';
    const before = await git.repoSize(repoPath);
    const oldHead = await git.head(repoPath);

    if (backup === true) {
      const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
      const backupRef = `refs/heads/archive/pre-rebuild-${stamp}`;
      const pushed = await git.pushRef(repoPath, remote, `${oldHead.sha}:${backupRef}`, false, git.pushTimeoutMs(0, 'adaptive'));
      if (!pushed.ok) {
        return { ok: false, stage: 'rebuild', error: `备份旧历史失败，已中止重建：${pushed.error}` };
      }
    }

    const machine = settings.machine !== '' ? settings.machine : hostName();
    const message = `rebuild: ${machine} · ${localStamp(now())}`;
    const created = await git.commitTree(repoPath, message);
    if (!created.ok) return { ok: false, stage: 'rebuild', error: created.error };

    const moved = await git.updateRef(repoPath, `refs/heads/${branch}`, created.sha);
    if (!moved.ok) return { ok: false, stage: 'rebuild', error: moved.error };

    const pushed = await git.pushRef(repoPath, remote, `refs/heads/${branch}:refs/heads/${branch}`, true, git.pushTimeoutMs(before.bytes, settings.pushTimeout));
    if (!pushed.ok) {
      return { ok: false, stage: 'rebuild', error: `强推失败（本地已重建，远端还没变）：${pushed.error}` };
    }

    // 旧对象现在没人引用了，本地剪掉。
    const compacted = await git.gc(repoPath);
    const after = await git.repoSize(repoPath);
    return {
      ok: true,
      stage: 'rebuild',
      detail: `历史已压成 1 次提交并强推（${formatBytes(before.bytes)} → ${formatBytes(after.bytes)}）`
        + (pruned.length > 0 ? `；按当前范围清掉了 ${pruned.length} 个文件` : '')
        + (backup === true ? '；旧历史已留在远端 archive/ 分支' : '')
        + (compacted.ok === true ? '' : '；本地压缩未完成'),
      sha: created.sha,
      bytesBefore: before.bytes,
      bytesAfter: after.bytes,
      pruned: pruned.length,
    };
  }

  /**
   * 还原：仓库快照 → 本机历史。
   *
   * @param {object} settings 设置。
   * @param {string} repoPath 工作副本。
   * @param {function} [onProgress] 进度。
   * @param {string} [currentSessionId] 当前正在用的会话 id。
   * @returns {Promise<object>} 阶段结果。
   */
  async function applyFromRepo(settings, repoPath, onProgress, currentSessionId) {
    const result = await restoreSnapshot({
      home: resolveDshHome(env),
      repoDir: repoPath,
      pathMap: settings.pathMap,
      trash: join(dataDir(env), 'sync', 'trash'),
      currentSessionId: typeof currentSessionId === 'string' ? currentSessionId : '',
      onProgress: onProgress,
    });
    const parts = [`还原 ${result.written} 个文件（其中会话 ${result.sessions} 个）`];
    if (result.unmatched.length > 0) {
      parts.push(`${result.unmatched.length} 个工作目录本机不存在且没命中映射，已按原路径写入（需要时补一条映射）`);
    }
    if (result.evicted > 0) {
      parts.push(`${result.evicted} 份旧位置的同一会话已搬进 ${result.trash}（不是删除，需要时可搬回）`);
    }
    if (result.stuck.length > 0) {
      parts.push(`${result.stuck.length} 个会话文件没能备份、写入或搬迁（多半被占用），已跳过：${result.stuck.slice(0, 3).join('、')}`);
    }
    if (result.pending.length > 0) {
      parts.push(`${result.pending.length} 个配置类文件按设计只导出不还原`);
    }
    if (result.skippedNewer.length > 0) {
      parts.push(`${result.skippedNewer.length} 个本机会话比仓库新，未覆盖`);
    }
    if (result.skippedCurrent.length > 0) {
      parts.push(`${result.skippedCurrent.length} 个正在使用的会话跳过还原`);
    }
    if (result.skippedBusy.length > 0) {
      parts.push(`${result.skippedBusy.length} 个会话正在写入，未覆盖`);
    }
    if (result.latestWins.length > 0) {
      parts.push(`${result.latestWins.length} 个会话两边各自续写过，已保留最后发言的那份`);
    }
    if (result.conflicts.length > 0) {
      parts.push(`${result.conflicts.length} 个会话两边各自续写过且分不出先后，未覆盖`);
    }
    if (result.damaged.length > 0) {
      parts.push(`${result.damaged.length} 个本机会话日志损坏，未覆盖`);
    }
    if (result.snapshotDamaged.length > 0) {
      parts.push(`${result.snapshotDamaged.length} 份仓库会话日志损坏，跳过`);
    }
    if (result.backedUp > 0) {
      parts.push(`覆盖前已备份 ${result.backedUp} 份到 ${result.trash}`);
    }
    if (result.appendLocalNewer.length > 0) {
      parts.push(`${result.appendLocalNewer.length} 份群聊账本/记忆流水本机那边更新，未覆盖`);
    }
    if (result.appendMerged > 0) {
      parts.push(`${result.appendMerged} 份群聊账本/记忆流水两边都有新记录，已按时间并成一份`);
    }
    if (result.appendConflicts.length > 0) {
      parts.push(`${result.appendConflicts.length} 份群聊账本/记忆流水互不相容（损坏或正在写），两边都留着`);
    }
    if (result.appendWritten > 0) {
      parts.push('群聊账本/记忆已写入磁盘，DS Bot 要重启后才会读到新记录');
    }
    const team = mergeTeamFromRepo({ home: resolveDshHome(env), repoDir: repoPath });
    if (team.detail !== '') parts.push(team.detail);
    if (team.stats !== null && team.stats.skippedDeleted > 0) {
      parts.push(`${team.stats.skippedDeleted} 项远端独有、本机删过的团队配置保持删除`);
    }
    return { ok: true, stage: 'apply', detail: parts.join('；'), result: { ...result, team: team.stats } };
  }

  /**
   * 起一次同步任务（不等待完成，进度靠 job() 轮询）。
   *
   * @param {string} action 动作：run / pull / export / push / apply / status。
   * @param {{currentSessionId?: string}} [options] 执行上下文。
   * @returns {Promise<object>} 立即返回的任务快照。
   */
  async function start(action, options) {
    if (job !== null && job.running === true) {
      return { ok: false, error: '已经有一次同步在进行中，等它结束再试' };
    }
    const { settings } = await readSettings();
    if (settings.enabled !== true) return { ok: false, error: '同步已关闭：先在设置里打开总开关' };
    const context = options !== null && typeof options === 'object' ? options : {};

    job = {
      id: `${now()}-${Math.random().toString(36).slice(2, 8)}`,
      action: action,
      currentSessionId: typeof context.currentSessionId === 'string' ? context.currentSessionId : '',
      // 重建时是否在远端留一个备份分支（默认留：强推会改写远端历史）。
      backupRemote: context.backupRemote !== false,
      running: true,
      stage: 'starting',
      startedAt: now(),
      finishedAt: 0,
      stages: [],
      error: '',
      result: null,
      progress: null,
    };
    const current = job;
    runJob(current, settings).catch((failure) => {
      current.error = String(failure !== null && failure !== undefined && failure.message ? failure.message : failure);
    }).finally(() => {
      current.running = false;
      current.stage = current.error === '' ? 'done' : 'failed';
      current.finishedAt = now();
      if (current.error === '') {
        void persistLastRun(current);
      }
    });
    return { ok: true, job: snapshotJob() };
  }

  /**
   * 跑任务。
   *
   * @param {object} current 任务对象。
   * @param {object} settings 设置。
   * @returns {Promise<void>} 完成。
   */
  async function runJob(current, settings) {
    const repoPath = repoPathOf(settings);
    current.stage = 'repo';
    const ready = await ensureRepo(settings, repoPath);
    if (!ready.ok) {
      current.error = ready.error;
      return;
    }
    if (ready.cloned === true) current.stages.push({ stage: 'repo', ok: true, detail: '首次克隆完成' });

    const steps = stepsOf(current.action);
    for (const step of steps) {
      current.stage = step;
      const outcome = await runStep(step, settings, repoPath, current);
      current.stages.push({
        stage: step,
        ok: outcome.ok,
        detail: outcome.ok ? (outcome.detail ?? '') : (outcome.error ?? ''),
      });
      if (outcome.ok !== true) {
        current.error = outcome.error ?? `${step} 失败`;
        if (Array.isArray(outcome.conflicts)) current.result = { conflicts: outcome.conflicts };
        return;
      }
      if (outcome.result !== undefined) current.result = outcome.result;
    }
  }

  /**
   * 一个动作要跑哪些阶段。
   *
   * @param {string} action 动作。
   * @returns {string[]} 阶段清单。
   */
  function stepsOf(action) {
    if (action === 'pull') return ['pull'];
    if (action === 'export') return ['export'];
    if (action === 'push') return ['export', 'push'];
    if (action === 'apply') return ['apply'];
    // 重建：先拉（把远端已有的内容并进来，别在重建时把对方的历史冲掉），
    // 再导出本机现状，最后压成一次提交强推。
    if (action === 'rebuild') return ['pull', 'export', 'rebuild'];
    return ['pull', 'export', 'push', 'apply'];
  }

  /**
   * 跑一个阶段。
   *
   * @param {string} step 阶段名。
   * @param {object} settings 设置。
   * @param {string} repoPath 工作副本。
   * @param {object} current 任务对象。
   * @returns {Promise<object>} 阶段结果。
   */
  async function runStep(step, settings, repoPath, current) {
    const onProgress = (done, total) => {
      current.progress = { done: done, total: total };
    };
    if (step === 'pull') return pull(settings, repoPath);
    // 一键同步只推历史：配置类在远端把对方覆盖掉的代价，远大于同步过来的收益（见文件头）。
    if (step === 'export') return exportToRepo(settings, repoPath, onProgress, current.action === 'run');
    if (step === 'push') {
      // 待推体积用刚才导出的字节数估：它就是这次要进 pack 的内容规模。
      const exported = current.result !== null && typeof current.result === 'object' ? current.result : null;
      return pushRepo(settings, repoPath, exported !== null ? exported.bytes : 0);
    }
    if (step === 'rebuild') return rebuildRepo(settings, repoPath, current.backupRemote !== false);
    return applyFromRepo(settings, repoPath, onProgress, current.currentSessionId);
  }

  /**
   * 把这次结果记进 store（面板上「上次同步」用）。
   *
   * @param {object} current 任务对象。
   * @returns {Promise<void>} 完成。
   */
  async function persistLastRun(current) {
    try {
      const overrides = await readOverrides(env);
      overrides.lastRun = {
        at: new Date(current.finishedAt).toISOString(),
        action: current.action,
        stages: current.stages.map((item) => ({ stage: item.stage, ok: item.ok, detail: item.detail })),
      };
      await writeOverrides(overrides, env);
    } catch {
      // 记录失败不影响这次同步的结果 —— 不要把成功变成失败。
    }
  }

  /**
   * 任务快照（深拷贝，避免外部改到正在跑的对象）。
   *
   * @returns {object} 快照。
   */
  function snapshotJob() {
    if (job === null) return null;
    return {
      id: job.id,
      action: job.action,
      running: job.running,
      stage: job.stage,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      error: job.error,
      stages: job.stages.map((item) => ({ ...item })).slice(-MAX_STAGES),
      result: job.result,
      progress: job.progress,
    };
  }

  /**
   * 分析路径映射：读仓库里的会话头，对照本机目录推规则。
   *
   * 只读：不写设置，把待应用的合并结果一起返回，由调用方决定要不要落盘。
   *
   * @returns {Promise<object>} 分析结果。
   */
  async function analyzePaths() {
    const { settings } = await readSettings();
    const repoPath = repoPathOf(settings);
    if (!(await git.isRepo(repoPath))) {
      return { ok: false, error: '还没有工作副本：先同步一次（会克隆仓库），再分析路径' };
    }
    const sources = collectSourceCwds(repoPath);
    const derived = derivePathMap({ sources: sources, localHome: homedir(), exists: existsSync });
    const merged = mergePathMap(settings.pathMap, derived.rules);
    return {
      ok: true,
      sourceCount: sources.length,
      rules: derived.rules,
      local: derived.local,
      unmatched: derived.unmatched,
      current: settings.pathMap,
      merged: merged.pathMap,
      added: merged.added,
      replaced: merged.replaced,
    };
  }

  /**
   * 写入路径映射。
   *
   * @param {Array<object>} [rules] 要写入的映射；省略时现场分析并合并。
   * @returns {Promise<object>} 保存后的设置。
   */
  async function applyPathMap(rules) {
    let pathMap = rules;
    if (!Array.isArray(pathMap)) {
      const analysis = await analyzePaths();
      if (analysis.ok !== true) throw new Error(analysis.error);
      pathMap = analysis.merged;
    }
    const cleaned = [];
    for (const rule of pathMap) {
      if (rule === null || typeof rule !== 'object') continue;
      const from = typeof rule.from === 'string' ? rule.from.trim() : '';
      const to = typeof rule.to === 'string' ? rule.to.trim() : '';
      if (from === '' || to === '') continue;
      cleaned.push({ from: from, to: to });
    }
    const overrides = await readOverrides(env);
    overrides.pathMap = cleaned;
    overrides.updatedAt = new Date(now()).toISOString();
    await writeOverrides(overrides, env);
    return normalizeSettings(overrides, defaults);
  }

  /**
   * 可选的群与 Bot 清单（给面板列勾选项）。
   *
   * 只读：从本机的账本文件名、记忆目录名与 state.json 的团队定义拼出来。名字只有
   * state.json 里有（账本与记忆目录只有 id），所以两处合并。
   *
   * @returns {Promise<object>} 清单。
   */
  async function scopeOptions() {
    const home = resolveDshHome(env);
    const state = readBotState(home);
    const options = collectScopeOptions(home, state);
    const { settings } = await readSettings();
    return {
      ok: true,
      rooms: options.rooms,
      bots: options.bots,
      selectedGroups: settings.groups,
      selectedBots: settings.bots,
      retentionDays: settings.retentionDays,
    };
  }

  return {
    settings: readSettings,
    saveSettings: saveSettings,
    status: status,
    scopeOptions: scopeOptions,
    analyzePaths: analyzePaths,
    applyPathMap: applyPathMap,
    start: start,
    job: snapshotJob,
  };
}

/**
 * 本机时间戳（带 UTC 偏移），给人看的提交信息用。
 *
 * 为什么不用 toISOString：那是 UTC，会和 git 记的本地作者时间差一个时区，
 * 读日志时像时钟坏了。这里显式把偏移写出来，跨时区两台机器 commit 也读得懂。
 *
 * @param {number} ms 毫秒时刻。
 * @returns {string} 例如 2026-12-07 17:50:37 +08:00。
 */
export function localStamp(ms) {
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, '0');
  const minutes = -date.getTimezoneOffset();
  const sign = minutes >= 0 ? '+' : '-';
  const abs = Math.abs(minutes);
  const zone = `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${zone}`;
}

/**
 * 把字节数说成人话。
 *
 * @param {number} bytes 字节数。
 * @returns {string} 例如「40.1 MiB」。
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}