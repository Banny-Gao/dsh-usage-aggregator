// src/host/features/sync/team.js
//
// 团队配置（Bot 与群）的三方合并。
//
// 为什么不能像历史那样整份拷贝
// --------------------------
// state.json 是 DS Bot 的**活状态**：里面既有要共享的定义（Bot 人设、模型、
// 群成员与群规），也有只属于某台机器的运行时（works、exchanges、requests、
// 各种游标）。整份推上去就会用本机的运行态覆盖对方的，整份拉下来又会把本机
// 删掉的东西塞回来 —— 「一键同步把 18 个 Bot 覆盖成 1 个」就是这么发生的。
//
// 所以这里只搬**定义子集**，并且按三方合并：
//   base   —— 上次同步收敛后的定义快照（只存本机，不进仓库）
//   mine   —— 本机当前的定义
//   theirs —— 仓库里的 team.json
//
// 合并规则（对每个 id 独立判）：
//   · 只有本机有            → 保留（这是本机的独立差异）
//   · 只有远端有、base 没有  → 对方新增 → 收下
//   · 只有远端有、base 有    → 本机删过 → **不补回来**，计入「本地删除」
//   · 两边都有、内容相同      → 原样
//   · 两边都有、只有一方改过  → 取改过的那一方的定义
//   · 两边都改过且不同        → 冲突：保留本机，交回上层报出来
//
// 导出时用 mode='export'：本机删过的也保留在仓库里（远端是共享仓储，不是本机的
// 镜像；从仓库里删条目等于替对方决定）。删除只在各自的机器上生效。

import { createHash } from 'node:crypto';

/** Bot 定义字段：只搬这些，运行时字段（segments / failures / sessionId 游标）不碰。 */
const BOT_FIELDS = Object.freeze([
  'id', 'name', 'role', 'color', 'avatar', 'instructions', 'createdAt', 'createdBy',
  'capabilities', 'packs', 'model', 'appliedModel', 'mentionNames', 'effort',
  'appliedEffort', 'agentPreset',
]);

/** 群定义字段：日志、已读游标、任务、分段都是运行时，不搬。 */
const ROOM_FIELDS = Object.freeze([
  'id', 'name', 'named', 'sectionId', 'members', 'admin', 'mode', 'notice',
  'createdAt', 'createdBy',
]);

/**
 * 取对象里白名单字段（缺失的键不写，避免把 undefined 落盘）。
 *
 * @param {object} source 原始对象。
 * @param {string[]} fields 字段名。
 * @returns {object} 裁剪后的对象。
 */
function pickFields(source, fields) {
  const out = {};
  for (const key of fields) {
    if (source !== null && typeof source === 'object' && Object.prototype.hasOwnProperty.call(source, key)) {
      out[key] = source[key];
    }
  }
  return out;
}

/**
 * 键序无关的序列化：同样内容必须得到同一个摘要。
 *
 * @param {unknown} value 任意值。
 * @returns {string} 稳定序列化结果。
 */
export function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
}

/**
 * 一条定义的摘要。
 *
 * @param {object} entry 定义。
 * @returns {string} 摘要（sha256 前 16 位十六进制）。
 */
export function digest(entry) {
  return createHash('sha256').update(stableJson(entry)).digest('hex').slice(0, 16);
}

/**
 * 从 state.json 里抽出团队定义。
 *
 * @param {object} state DS Bot 的 state.json 解析结果。
 * @returns {{bots: object, rooms: object, sections: Array<object>}} 定义子集。
 */
export function extractTeam(state) {
  const source = state !== null && typeof state === 'object' ? state : {};
  const bots = {};
  for (const [id, bot] of Object.entries(source.bots ?? {})) {
    if (bot === null || typeof bot !== 'object') continue;
    bots[id] = { ...pickFields(bot, BOT_FIELDS), id: typeof bot.id === 'string' ? bot.id : id };
  }
  const rooms = {};
  for (const [id, room] of Object.entries(source.rooms ?? {})) {
    if (room === null || typeof room !== 'object') continue;
    rooms[id] = { ...pickFields(room, ROOM_FIELDS), id: typeof room.id === 'string' ? room.id : id };
  }
  const sections = [];
  for (const section of Array.isArray(source.sections) ? source.sections : []) {
    if (section === null || typeof section !== 'object') continue;
    if (typeof section.id !== 'string') continue;
    sections.push({ id: section.id, name: section.name ?? section.id });
  }
  return { bots, rooms, sections };
}

/**
 * 把逐项合并的结果累计起来。
 *
 * @returns {object} 统计对象。
 */
function emptyStats() {
  return { added: 0, updated: 0, keptLocal: 0, keptTheirDeleted: 0, skippedDeleted: 0, conflicts: [] };
}

/**
 * 逐项合并一类实体（bots / rooms）。
 *
 * @param {object} options 选项。
 * @param {object} options.base 基线。
 * @param {object} options.mine 本机。
 * @param {object} options.theirs 远端。
 * @param {'apply'|'export'} options.mode 合并方向。
 * @param {string} options.kind 实体类名（报冲突用）。
 * @param {object} options.stats 累加统计。
 * @returns {object} 合并后的条目表。
 */
function mergeEntries(options) {
  const base = options.base ?? {};
  const mine = options.mine ?? {};
  const theirs = options.theirs ?? {};
  const ids = new Set([...Object.keys(mine), ...Object.keys(theirs), ...Object.keys(base)]);
  const out = {};
  for (const id of ids) {
    const own = mine[id];
    const other = theirs[id];
    const ancestor = base[id];
    const ownDigest = own === undefined ? '' : digest(own);
    const otherDigest = other === undefined ? '' : digest(other);
    const baseDigest = ancestor === undefined ? '' : digest(ancestor);

    if (own === undefined && other === undefined) continue;

    // 只有本机有：本机的独立差异，永远保留。
    if (other === undefined) {
      out[id] = own;
      options.stats.keptLocal += 1;
      continue;
    }

    // 只有远端有。
    if (own === undefined) {
      if (ancestor === undefined) {
        // 对方新增：收下。
        out[id] = other;
        options.stats.added += 1;
        continue;
      }
      // 基线里有、本机现在没有 —— 本机删过。
      if (options.mode === 'export') {
        // 导出时保留在仓库里：远端是共享仓储，不替对方删。
        out[id] = other;
        options.stats.keptTheirDeleted += 1;
      } else {
        options.stats.skippedDeleted += 1;
      }
      continue;
    }

    // 两边都有。
    if (ownDigest === otherDigest) {
      out[id] = own;
      continue;
    }
    const ownChanged = ownDigest !== baseDigest;
    const otherChanged = otherDigest !== baseDigest;
    if (ownChanged !== true && otherChanged === true) {
      out[id] = other;
      options.stats.updated += 1;
      continue;
    }
    if (ownChanged === true && otherChanged !== true) {
      out[id] = own;
      options.stats.updated += 1;
      continue;
    }
    // 都改过（或首次合并就不同）：保留本机，报冲突。
    out[id] = own;
    options.stats.conflicts.push(`${options.kind}:${id}`);
  }
  return out;
}

/**
 * 合并 sections（只有 id 与名字，规则同上，直接按 id 走）。
 *
 * @param {object} options 选项。
 * @returns {Array<object>} 合并结果。
 */
function mergeSections(options) {
  const toMap = (list, stats) => {
    const map = {};
    for (const item of Array.isArray(list) ? list : []) {
      if (item === null || typeof item !== 'object' || typeof item.id !== 'string') continue;
      map[item.id] = { id: item.id, name: item.name ?? item.id };
    }
    return map;
  };
  const merged = mergeEntries({
    base: toMap(options.base),
    mine: toMap(options.mine),
    theirs: toMap(options.theirs),
    mode: options.mode,
    kind: 'section',
    stats: options.stats,
  });
  return Object.values(merged);
}

/**
 * 三方合并团队定义。
 *
 * @param {object} options 选项。
 * @param {object} [options.base] 基线定义（没同步过就是空）。
 * @param {object} options.mine 本机定义。
 * @param {object} options.theirs 远端定义。
 * @param {'apply'|'export'} [options.mode] 合并方向，默认 apply。
 * @returns {{team: {bots: object, rooms: object, sections: Array<object>}, stats: object}} 合并结果。
 */
export function mergeTeam(options) {
  const stats = emptyStats();
  const mode = options.mode === 'export' ? 'export' : 'apply';
  const base = options.base ?? { bots: {}, rooms: {}, sections: [] };
  const mine = options.mine ?? { bots: {}, rooms: {}, sections: [] };
  const theirs = options.theirs ?? { bots: {}, rooms: {}, sections: [] };
  return {
    team: {
      bots: mergeEntries({ base: base.bots, mine: mine.bots, theirs: theirs.bots, mode: mode, kind: 'bot', stats: stats }),
      rooms: mergeEntries({ base: base.rooms, mine: mine.rooms, theirs: theirs.rooms, mode: mode, kind: 'room', stats: stats }),
      sections: mergeSections({ base: base.sections, mine: mine.sections, theirs: theirs.sections, mode: mode, stats: stats }),
    },
    stats: stats,
  };
}

/**
 * 把合并结果套回 state.json（只增改，从不删除本机条目）。
 *
 * @param {object} state 本机 state.json 解析结果。
 * @param {{bots: object, rooms: object, sections: Array<object>}} team 合并后的定义。
 * @returns {{state: object, applied: number}} 新 state 与改动条数。
 */
export function applyTeamToState(state, team) {
  const next = state !== null && typeof state === 'object' ? { ...state } : {};
  next.bots = { ...(next.bots ?? {}) };
  next.rooms = { ...(next.rooms ?? {}) };
  let applied = 0;

  for (const [id, definition] of Object.entries(team.bots ?? {})) {
    const current = next.bots[id];
    // 比「合并后的完整对象」而不是只比定义字段：workDir 这类补丁也在 definition 里，
    // 只比定义字段会把它判成「没变化」而跳过。
    const mergedEntry = current === undefined ? definition : { ...current, ...definition };
    if (current !== undefined && stableJson(current) === stableJson(mergedEntry)) continue;
    next.bots[id] = mergedEntry;
    applied += 1;
  }
  for (const [id, definition] of Object.entries(team.rooms ?? {})) {
    const current = next.rooms[id];
    const mergedEntry = current === undefined ? definition : { ...current, ...definition };
    if (current !== undefined && stableJson(current) === stableJson(mergedEntry)) continue;
    next.rooms[id] = mergedEntry;
    applied += 1;
  }

  const sections = Array.isArray(next.sections) ? [...next.sections] : [];
  const byId = new Map(sections.filter((item) => item && typeof item === 'object').map((item) => [item.id, item]));
  for (const section of team.sections ?? []) {
    if (byId.has(section.id) !== true) {
      sections.push(section);
      applied += 1;
    }
  }
  next.sections = sections;
  return { state: next, applied: applied };
}
