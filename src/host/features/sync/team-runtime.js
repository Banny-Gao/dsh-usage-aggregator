// src/host/features/sync/team-runtime.js
//
// 团队配置的读写与时机：把 team.js 的纯合并接到文件上。
//
// 三个落点
// --------
//   $DSH_HOME/bot/state.json                     DS Bot 的活状态（只增改，从不删条目）
//   <仓库>/home/bot/team.json                    共享的团队定义（并集，删除不回写）
//   $DSH_HOME/dsh-usage-aggregator/sync/team-base.json   本机基线（三方合并的祖先）
//
// 什么时候能写 state.json
// ----------------------
// DS Bot 把团队放在内存里、每次保存整份重写（见 ds-bot 的 src/host/home-lock.js），
// 所以运行中写下去会被下一次保存盖掉。判断依据就是它自己的锁：bot/state.lock
// 由持有者每 15 秒刷新一次，120 秒没动就认为那台 Host 已经退出。
//   · 冷（没有锁 / 锁已过期）→ 合并结果直接写进 state.json
//   · 热（锁新鲜）           → 写进 team-pending.json，由下次启动时（在 DS Bot 之前）
//                              应用，见 applyPendingTeam

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { mapPath } from './paths.js';
import { applyTeamToState, extractTeam, mergeTeam } from './team.js';
import { SNAPSHOT_DIR } from './snapshot.js';

/** 锁多久没刷新算 Host 已退出（与 ds-bot 的 staleMs 同量级）。 */
const LOCK_STALE_MS = 120_000;

/** 团队在仓库快照里的相对路径。 */
export const TEAM_PATH = 'bot/team.json';

/**
 * 本机那几个文件的位置。
 *
 * @param {string} home $DSH_HOME。
 * @returns {{state: string, base: string, pending: string}} 路径。
 */
export function teamPaths(home) {
  const dir = join(home, 'dsh-usage-aggregator', 'sync');
  return {
    state: join(home, 'bot', 'state.json'),
    base: join(dir, 'team-base.json'),
    pending: join(dir, 'team-pending.json'),
  };
}

/**
 * 读一份 JSON，不存在就当没有。
 *
 * @param {string} file 路径。
 * @returns {object|null} 解析结果或 null。
 */
function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 原子写一份 JSON。
 *
 * @param {string} file 路径。
 * @param {object} value 内容。
 * @returns {void}
 */
function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 1)}\n`, 'utf8');
  writeFileSync(file, readFileSync(tmp));
  rmSync(tmp, { force: true });
}

/**
 * Host 是否已经退出（锁不存在或已过期）。
 *
 * @param {string} home $DSH_HOME。
 * @returns {boolean} 是否可安全写 state.json。
 */
export function isHostCold(home) {
  const lock = join(home, 'bot', 'state.lock');
  try {
    return Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS;
  } catch {
    return true;
  }
}

/**
 * 两个团队定义的并集（本机优先）。
 *
 * @param {object} mine 本机定义。
 * @param {object} theirs 远端定义。
 * @returns {object} 并集。
 */
export function unionTeam(mine, theirs) {
  const sections = [...(theirs.sections ?? []), ...(mine.sections ?? [])];
  const seen = new Set();
  return {
    bots: { ...(theirs.bots ?? {}), ...(mine.bots ?? {}) },
    rooms: { ...(theirs.rooms ?? {}), ...(mine.rooms ?? {}) },
    sections: sections.filter((item) => {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    }),
  };
}

/**
 * 读仓库里的团队定义。
 *
 * @param {string} repoDir 仓库工作副本。
 * @returns {object|null} 定义或 null。
 */
function readRepoTteam(repoDir) {
  const file = join(repoDir, SNAPSHOT_DIR, TEAM_PATH);
  const parsed = readJson(file);
  if (parsed !== null && typeof parsed === 'object') {
    return { bots: parsed.bots ?? {}, rooms: parsed.rooms ?? {}, sections: parsed.sections ?? [] };
  }
  // 老仓库里还没有 team.json（这版之前只有整份 state.json）。拿那份快照当基线来源，
  // 否则本机删过的 Bot / 群会因为「基线里没有」被当成远端新增，下次同步又收回来。
  const legacy = readJson(join(repoDir, SNAPSHOT_DIR, 'bot', 'state.json'));
  if (legacy !== null && typeof legacy === 'object') return extractTeam(legacy);
  return null;
}

/**
 * 导出时生成仓库里的 team.json。
 *
 * 首次同步（本机还没有基线）只**建立基线**：把「远端 ∪ 本机」记成祖先，本机的
 * state.json 不动。这样本机删掉的 Bot / 群不会被下一次同步塞回来，而远端日后
 * 新增的会被收下。
 *
 * @param {object} options 选项。
 * @param {string} options.home $DSH_HOME。
 * @param {string} options.repoDir 仓库工作副本。
 * @returns {{buf: Buffer, base: object}|null} 待落盘的内容与要记下的基线；没有
 *   state.json 时返回 null。基线由调用方在导出真正成功后才落盘 —— 导出被凭证打断时
 *   不该留下「已经同步过」的痕迹。
 */
export function buildTeamSnapshot(options) {
  const paths = teamPaths(options.home);
  const state = readJson(paths.state);
  if (state === null) return null;

  const mine = extractTeam(state);
  const theirs = readRepoTteam(options.repoDir) ?? { bots: {}, rooms: {}, sections: [] };
  const base = readJson(paths.base);

  let ancestor;
  if (base === null) {
    // 首次：基线记「远端 ∪ 本机」，本机不动 —— 本机删掉的才不会被下次同步塞回来。
    ancestor = unionTeam(mine, theirs);
  } else {
    ancestor = { bots: base.bots ?? {}, rooms: base.rooms ?? {}, sections: base.sections ?? [] };
  }

  const merged = mergeTeam({ base: ancestor, mine: mine, theirs: theirs, mode: 'export' });
  return {
    buf: Buffer.from(`${JSON.stringify({
      version: 1,
      generatedAt: new Date().toISOString(),
      bots: merged.team.bots,
      rooms: merged.team.rooms,
      sections: merged.team.sections,
    }, null, 1)}\n`, 'utf8'),
    base: merged.team,
  };
}

/**
 * 记下这次同步后的团队基线。
 *
 * @param {string} home $DSH_HOME。
 * @param {object} team 合并后的定义。
 * @returns {void}
 */
export function rememberTeamBase(home, team) {
  writeJson(teamPaths(home).base, { version: 1, syncedAt: new Date().toISOString(), ...team });
}

/**
 * 把 Bot / 群里指向源机器的 workDir 修正成本机真实目录。
 *
 * 只在「原路径在本机不存在、映射后的目录确实存在」时才改 —— 本机自己指定的目录
 * 一律不动。
 *
 * @param {object} entries 待写入的定义表。
 * @param {object} current 本机现有的同类表（取 workDir 用）。
 * @param {Array<{from: string, to: string}>} pathMap 路径映射。
 * @param {string} platform 平台。
 * @returns {number} 修正条数。
 */
function repairWorkDirs(entries, current, pathMap, platform) {
  let fixed = 0;
  for (const [id, definition] of Object.entries(entries ?? {})) {
    const dir = current !== null && current !== undefined ? current[id]?.workDir : undefined;
    if (typeof dir !== 'string' || dir === '' || existsSync(dir)) continue;
    const mapped = mapPath(dir, pathMap, platform);
    if (mapped === dir || !existsSync(mapped)) continue;
    // 换一个新对象，别原地改：entries 里的对象与「导出/基线」视图共用引用，原地改会把
    // 本机路径写进仓库的 team.json 与基线。
    entries[id] = { ...definition, workDir: mapped };
    fixed += 1;
  }
  return fixed;
}

/**
 * 还原阶段：把仓库的团队定义合进本机。
 *
 * 顺带把 Bot / 群的 `workDir` 修正成本机路径：它是「这个 Bot / 群在哪个项目里干活」。
 * 跨机之后还留着源机器路径的话，界面会一直让你选工作区 —— 而会话的 cwd 是创建时
 * 写死的，选了也应用不上。规则与会话一致：用 pathMap 映射出本机确实存在的目录。
 *
 * @param {object} options 选项。
 * @param {string} options.home $DSH_HOME。
 * @param {string} options.repoDir 仓库工作副本。
 * @param {Array<{from: string, to: string}>} [options.pathMap] 路径映射。
 * @param {string} [options.platform] 目标平台。
 * @returns {{ok: boolean, detail: string, stats: object|null}} 结果与给人看的一句话。
 */
export function mergeTeamFromRepo(options) {
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;
  const pathMap = Array.isArray(options.pathMap) ? options.pathMap : [];
  const paths = teamPaths(options.home);
  const theirs = readRepoTteam(options.repoDir);
  if (theirs === null) return { ok: true, detail: '仓库里还没有团队定义，跳过', stats: null };

  const state = readJson(paths.state);
  if (state === null) return { ok: true, detail: '本机没有 state.json，跳过团队合并', stats: null };

  const mine = extractTeam(state);
  const base = readJson(paths.base);
  if (base === null) {
    // 首次：只建基线，不动本机（见 buildTeamSnapshot 的说明）。导出一侧通常已经
    // 建过；这里兜住「只还原没导出」的情况。
    writeJson(paths.base, { version: 1, syncedAt: new Date().toISOString(), ...unionTeam(mine, theirs) });
    return { ok: true, detail: '首次同步：已记录团队基线，本机配置不动', stats: null };
  }

  const ancestor = { bots: base.bots ?? {}, rooms: base.rooms ?? {}, sections: base.sections ?? [] };
  // 两个视图：apply 决定写进 state.json 的，export 决定基线记什么。
  // 基线必须用并集（export 视图）：本机删掉的 8 项要留在基线里，否则下一次同步
  // 它们会被当成「远端新增」又收回来。
  const merged = mergeTeam({ base: ancestor, mine: mine, theirs: theirs, mode: 'apply' });
  const mergedBase = mergeTeam({ base: ancestor, mine: mine, theirs: theirs, mode: 'export' });

  // workDir 只在**应用侧**修：它不能进仓库的 team.json（那是源机器的路径），
  // 所以基线照旧用不含 workDir 的 export 视图。
  const fixedDirs = repairWorkDirs(merged.team.bots, state.bots, pathMap, platform)
    + repairWorkDirs(merged.team.rooms, state.rooms, pathMap, platform);
  const stats = merged.stats;
  const basePayload = { version: 1, syncedAt: new Date().toISOString(), ...mergedBase.team };

  // 先算一遍「要改几项」：没有改动就不留 pending，否则每次同步都白触发一次重启写入。
  const preview = applyTeamToState(state, merged.team).applied;
  const dirNote = fixedDirs > 0 ? `；${fixedDirs} 个 workDir 修正到本机路径` : '';
  if (preview === 0 && fixedDirs === 0) {
    writeJson(paths.base, basePayload);
    return { ok: true, detail: '团队配置已是最新', stats: stats };
  }
  if (preview === 0 && fixedDirs > 0) {
    // 只有 workDir 要改：走同一套「暂存 → 重启应用」，热的时候绝不写 state.json。
    if (isHostCold(options.home)) {
      const next = applyTeamToState(state, merged.team);
      const backup = `${paths.state}.before-team-merge-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      copyFileSync(paths.state, backup);
      writeJson(paths.state, next.state);
      writeJson(paths.base, basePayload);
      return { ok: true, detail: `团队配置已应用 ${next.applied} 项${dirNote}`, stats: stats };
    }
    writeJson(paths.pending, { version: 2, mergedAt: new Date().toISOString(), team: merged.team, base: mergedBase.team });
    return { ok: true, detail: `团队配置的合并结果已暂存${dirNote}，重启 DSH 时会在 DS Bot 之前应用`, stats: stats };
  }

  if (isHostCold(options.home)) {
    const next = applyTeamToState(state, merged.team);
    const backup = `${paths.state}.before-team-merge-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    copyFileSync(paths.state, backup);
    writeJson(paths.state, next.state);
    writeJson(paths.base, basePayload);
    return { ok: true, detail: `团队配置已应用 ${next.applied} 项${dirNote}（本机原本停着，直接写入）`, stats: stats };
  }

  writeJson(paths.pending, {
    version: 2,
    mergedAt: new Date().toISOString(),
    team: merged.team,
    base: mergedBase.team,
  });
  return {
    ok: true,
    detail: `团队配置的合并结果已暂存${dirNote}，重启 DSH 时会在 DS Bot 之前应用`,
    stats: stats,
  };
}

/**
 * 启动时应用暂存的团队配置。
 *
 * 只在 Host 还冷（DS Bot 尚未取得 state.lock）时写：那时它还没把 state.json 读进
 * 内存，写进去才会被读到。已经热了就留着，下次启动再试 —— 宁可不生效，也不要在
 * 别人正在写的时候插一只手。
 *
 * @param {string} home $DSH_HOME。
 * @returns {{applied: number, skipped: boolean, error: string}} 结果。
 */
export function applyPendingTeam(home) {
  const paths = teamPaths(home);
  if (!existsSync(paths.pending)) return { applied: 0, skipped: true, error: '' };
  if (!isHostCold(home)) return { applied: 0, skipped: true, error: '' };
  const pending = readJson(paths.pending);
  if (pending === null) {
    rmSync(paths.pending, { force: true });
    return { applied: 0, skipped: true, error: '暂存文件无法解析，已丢弃' };
  }
  const state = readJson(paths.state);
  if (state === null) return { applied: 0, skipped: true, error: '没有可写的 state.json' };
  try {
    // 新格式带 team（要应用的）与 base（要记的基线）；旧格式只有顶层 bots/rooms/sections。
    const team = pending.team !== undefined && pending.team !== null ? pending.team : pending;
    const base = pending.base !== undefined && pending.base !== null ? pending.base : null;
    const next = applyTeamToState(state, { bots: team.bots ?? {}, rooms: team.rooms ?? {}, sections: team.sections ?? [] });
    if (next.applied > 0) {
      const backup = `${paths.state}.before-team-merge-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      copyFileSync(paths.state, backup);
      writeJson(paths.state, next.state);
    }
    // 旧格式没有基线可记：宁可不推进基线，也不要把「本机删过的」从记忆里抹掉。
    if (base !== null) {
      writeJson(paths.base, { version: 1, syncedAt: new Date().toISOString(), bots: base.bots ?? {}, rooms: base.rooms ?? {}, sections: base.sections ?? [] });
    }
    rmSync(paths.pending, { force: true });
    return { applied: next.applied, skipped: false, error: '' };
  } catch (error) {
    return { applied: 0, skipped: false, error: String(error !== null && error !== undefined && error.message ? error.message : error) };
  }
}
