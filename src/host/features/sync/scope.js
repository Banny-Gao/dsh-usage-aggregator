// src/host/features/sync/scope.js
//
// 同步范围：挑哪些「群」与「Bot」的历史，以及只保留最近多久。
//
// 为什么单独一个模块
// ------------------
// 范围判定要同时认三种命名约定（账本文件名、记忆目录名、会话目录名），而这三处
// 的 id 是同一套（DS Bot 里群与 Bot 的 id 都长成 `session-<uuid>`）。散在导出逻辑
// 里写这三套解析，下一次改命名就会漏一处 —— 漏掉的后果是「以为排除了，其实
// 全推上去了」。所以解析与判定都收在这里，纯函数，脚本能直接测。
//
// 三条命名约定（实测自本机 $DSH_HOME）
// ------------------------------------
//   bot/ledger/group-session-<id>.jsonl        某个群的消息账本，<id> 是群的 id
//   bot/ledger/mentions-session-<id>.jsonl     某个会话里被 @ 的记录
//   bot/ledger/pair-session-<bot>-session-<s>.jsonl  某个 Bot 与某个会话的往来
//   bot/memory/groups/session-<id>/            某个群的记忆
//   bot/memory/bots/session-<id>/              某个 Bot 的记忆
//   sessions/<项目>/session-<id>/               一个会话（群会话也是会话）
//
// 白名单的语义
// ------------
//   groups / bots 都为空 → 不按范围过滤（全部同步）。
//   任一非空 → 只同步被勾选的群与 Bot 相关的东西：
//     · 账本按文件名判定（群账本看 roomId，私聊账本看 botId）；
//     · 记忆目录按目录名判定；
//     · 会话按会话 id 判定（会话 id 命中被选中的群或 Bot 才留）。
//   没勾选但属于某个群的**个人**会话会被排除 —— 那正是体积的大头。
//
// 保留期的语义
// ------------
//   账本与记忆流水是**只追加**的日志，一行一个 JSON 记录，各自带时间戳。保留期
//   对它们是「按行截尾」：丢掉早于截止时刻的行，留下其余 —— 不能整份丢掉，否则
//   群里的老消息就没了。
//   会话是整份文件（zstd 分帧），保留期按会话头的 createdAt 判定：早于截止时刻
//   的会话整份不导出。

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readSessionCreatedAt } from './session-file.js';

/** 账本文件名的三种前缀。 */
const LEDGER_GROUP = 'group-';
const LEDGER_MENTIONS = 'mentions-';
const LEDGER_PAIR = 'pair-';

/** 记忆目录的两种前缀。 */
const MEMORY_GROUP = 'bot/memory/groups/';
const MEMORY_BOT = 'bot/memory/bots/';

/**
 * 解析一个账本文件名。
 *
 * 按前缀与分隔串解析，不按「id 长什么样」解析：id 现在是 UUID，但规则里写死
 * 「只认十六进制」的话，DS Bot 哪天换了 id 形式，这里就会**静默地什么都不匹配** ——
 * 范围过滤形同虚设，而且不报任何错。
 *
 * @param {string} name 文件名（不含目录）。
 * @returns {{kind: string, roomId: string, botId: string, sessionId: string}} 解析结果；
 *   不认识时 kind 为空串。
 */
export function parseLedgerName(name) {
  const empty = { kind: '', roomId: '', botId: '', sessionId: '' };
  if (typeof name !== 'string' || !name.endsWith('.jsonl')) return empty;
  const stem = name.slice(0, -'.jsonl'.length);
  if (stem.startsWith(LEDGER_GROUP)) {
    return { kind: 'group', roomId: stem.slice(LEDGER_GROUP.length), botId: '', sessionId: '' };
  }
  if (stem.startsWith(LEDGER_MENTIONS)) {
    return { kind: 'mentions', roomId: '', botId: '', sessionId: stem.slice(LEDGER_MENTIONS.length) };
  }
  if (stem.startsWith(LEDGER_PAIR)) {
    // 形如 pair-session-<bot>-session-<会话>：从**最后**一处 '-session-' 切开。
    // 切点落在中间的连字符上，所以左半段是完整的 bot id（含 'session-' 前缀），
    // 右半段从 'session-' 开始 —— 两段都和 state.json 里的 id 对得上。
    const rest = stem.slice(LEDGER_PAIR.length);
    const cut = rest.lastIndexOf('-session-');
    if (cut <= 0) return empty;
    return {
      kind: 'pair',
      roomId: '',
      botId: rest.slice(0, cut),
      sessionId: rest.slice(cut + 1),
    };
  }
  return empty;
}

/**
 * 一个相对路径属于哪个群 / 哪个 Bot。
 *
 * @param {string} rel 相对 $DSH_HOME 的路径（用 / 分隔）。
 * @returns {{kind: string, roomId: string, botId: string, sessionId: string}} 归属。
 */
export function ownerOf(rel) {
  const empty = { kind: '', roomId: '', botId: '', sessionId: '' };
  if (typeof rel !== 'string' || rel === '') return empty;
  if (rel.startsWith('bot/ledger/')) {
    return parseLedgerName(rel.slice('bot/ledger/'.length));
  }
  if (rel.startsWith(MEMORY_GROUP)) {
    const id = segmentAfter(rel, MEMORY_GROUP);
    return id === '' ? empty : { kind: 'group', roomId: id, botId: '', sessionId: '' };
  }
  if (rel.startsWith(MEMORY_BOT)) {
    const id = segmentAfter(rel, MEMORY_BOT);
    return id === '' ? empty : { kind: 'bot', roomId: '', botId: id, sessionId: '' };
  }
  if (rel.startsWith('sessions/')) {
    // sessions/<项目>/<会话 id>/...
    const parts = rel.split('/');
    if (parts.length < 3 || parts[2] === '') return empty;
    return { kind: 'session', roomId: '', botId: '', sessionId: parts[2] };
  }
  return empty;
}

/**
 * 取前缀之后的那一段目录名。
 *
 * @param {string} rel 相对路径。
 * @param {string} prefix 前缀。
 * @returns {string} 目录名；没有时返回空串。
 */
function segmentAfter(rel, prefix) {
  const rest = rel.slice(prefix.length);
  const cut = rest.indexOf('/');
  const id = cut === -1 ? rest : rest.slice(0, cut);
  return id === '' ? '' : id;
}

/**
 * 由设置生成一个范围过滤器。
 *
 * @param {{groups?: string[], bots?: string[]}} settings 设置。
 * @returns {{active: boolean, groups: Set<string>, bots: Set<string>}} 过滤器。
 */
export function buildFilter(settings) {
  const source = settings !== null && typeof settings === 'object' ? settings : {};
  const groups = new Set(Array.isArray(source.groups) ? source.groups.filter((id) => typeof id === 'string' && id !== '') : []);
  const bots = new Set(Array.isArray(source.bots) ? source.bots.filter((id) => typeof id === 'string' && id !== '') : []);
  return { active: groups.size > 0 || bots.size > 0, groups: groups, bots: bots };
}

/**
 * 这个 id（群或 Bot）是否被选中。
 *
 * @param {object} filter 过滤器。
 * @param {string} id id。
 * @returns {boolean} 是否被选中。
 */
export function picked(filter, id) {
  if (filter.active !== true) return true;
  return filter.groups.has(id) || filter.bots.has(id);
}

/**
 * 某个相对路径是否在同步范围内。
 *
 * 判不出来归属的路径（团队记忆、提示词库、附件等）一律放行 —— 范围是给「群与
 * Bot 的历史」用的，不该顺手把其它东西也拦掉。
 *
 * @param {object} filter 过滤器。
 * @param {string} rel 相对路径。
 * @returns {boolean} 是否在范围内。
 */
export function inScope(filter, rel) {
  if (filter.active !== true) return true;
  const owner = ownerOf(rel);
  if (owner.kind === 'group') return filter.groups.has(owner.roomId);
  if (owner.kind === 'bot') return filter.bots.has(owner.botId);
  if (owner.kind === 'pair') return filter.bots.has(owner.botId);
  if (owner.kind === 'mentions') return picked(filter, owner.sessionId);
  if (owner.kind === 'session') return picked(filter, owner.sessionId);
  return true;
}

/**
 * 读取一行记录的时刻。
 *
 * 群聊账本用 epoch 毫秒（number），记忆流水用 ISO 字符串 —— 两种都要认。
 *
 * @param {object} record 记录。
 * @returns {number} 毫秒；认不出来时返回 NaN。
 */
export function timeOf(record) {
  const value = record === null || record === undefined ? undefined : record.time;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Number.NaN;
}

/**
 * 一行记录属于哪个群 / 哪个 Bot。
 *
 * 只看 `scope`：记忆流水里它是 `group:<群id>` / `bot:<botid>` / `team`，三种。
 * `actor` 是「谁写的」—— 群里的一条消息常常由某个 Bot 发出，用 actor 判归属会
 * 把「群选中了、但发言的 Bot 没选中」的消息误删，所以不用它。
 *
 * 群聊账本的行根本没有 scope（只有 who / botId / eventSession），归属由**文件名**
 * 决定，账本文件不进这个函数。
 *
 * @param {object} record 记录。
 * @returns {{roomId: string, botId: string}} 归属。
 */
export function recordOwner(record) {
  const empty = { roomId: '', botId: '' };
  if (record === null || typeof record !== 'object') return empty;
  const scope = typeof record.scope === 'string' ? record.scope : '';
  if (scope.startsWith('group:')) {
    const id = scope.slice('group:'.length);
    return id === '' ? empty : { roomId: id, botId: '' };
  }
  if (scope.startsWith('bot:')) {
    const id = scope.slice('bot:'.length);
    return id === '' ? empty : { roomId: '', botId: id };
  }
  return empty;
}

/**
 * 对一份只追加的日志做「按范围过滤 + 按时间截尾」。
 *
 * 两步的顺序有讲究：**先合并再过滤**。合并（本机与远端各自追加过的那段）必须
 * 在未过滤的内容上做，否则对方那份没过筛的记录会在合并时又被并回来，白名单就
 * 形同虚设。
 *
 * 过滤与截尾都不会破坏「只追加」的性质：留下的行仍是原序列的一个子序列，末尾
 * 仍然完整。
 *
 * @param {Buffer|string} buf 原始内容。
 * @param {object} filter 范围过滤器。
 * @param {number} cutoffMs 截止时刻（毫秒）；NaN 或非正数表示不截尾。
 * @returns {{buf: Buffer, dropped: number, kept: number}} 处理结果。
 */
export function pruneAppendLog(buf, filter, cutoffMs) {
  const text = typeof buf === 'string' ? buf : buf.toString('utf8');
  if (text === '') return { buf: Buffer.alloc(0), dropped: 0, kept: 0 };
  const parts = text.split('\n');
  const endClean = parts[parts.length - 1] === '';
  parts.pop();
  const kept = [];
  let dropped = 0;
  for (const row of parts) {
    const line = row.endsWith('\r') ? row.slice(0, -1) : row;
    let record = null;
    try {
      record = JSON.parse(line);
    } catch {
      // 不是合法记录的行原样留着：判断不了就删，那会让「文件坏了」变成「记录没了」。
      kept.push(line);
      continue;
    }
    if (filter !== null && filter !== undefined && filter.active === true) {
      const owner = recordOwner(record);
      if (owner.roomId !== '' && !filter.groups.has(owner.roomId)) {
        dropped += 1;
        continue;
      }
      if (owner.botId !== '' && !filter.bots.has(owner.botId)) {
        dropped += 1;
        continue;
      }
    }
    if (typeof cutoffMs === 'number' && Number.isFinite(cutoffMs) && cutoffMs > 0) {
      const time = timeOf(record);
      if (Number.isFinite(time) && time < cutoffMs) {
        dropped += 1;
        continue;
      }
    }
    kept.push(line);
  }
  const body = kept.length === 0 ? '' : kept.join('\n') + '\n';
  return { buf: Buffer.from(body, 'utf8'), dropped: dropped, kept: kept.length };
}

/**
 * 读一个会话文件的创建时刻。
 *
 * 只读第一帧（会话头）—— 一次同步要过几百个会话文件，把每个都整份解压出来看
 * 最后一条消息时间，代价太大。头里的 createdAt 足够判「这个会话是不是太久以前
 * 的了」。
 *
 * @param {Buffer} buf 会话文件内容。
 * @param {string} file 文件名（决定是不是按 zstd 解）。
 * @returns {number} 毫秒；读不出来时返回 NaN。
 */
export function sessionCreatedAt(buf, file) {
  const created = readSessionCreatedAt(buf, file);
  return typeof created === 'number' && Number.isFinite(created) ? created : Number.NaN;
}

/**
 * 扫出本机可选的群与 Bot（给面板列勾选项）。
 *
 * 名单来自三处：账本文件名、记忆目录名、state.json 里的团队定义。名字只有
 * state.json 里有（账本与记忆目录只有 id），所以两处合并。
 *
 * @param {string} home $DSH_HOME。
 * @param {object} state DS Bot 的 state.json（可为 null）。
 * @returns {{rooms: Array<object>, bots: Array<object>}} 清单。
 */
export function collectScopeOptions(home, state) {
  const rooms = new Map();
  const bots = new Map();

  /**
   * 记一个条目。
   *
   * @param {Map<string, object>} target 目标表。
   * @param {string} id id。
   * @param {string} kind 类别。
   * @returns {object} 条目。
   */
  function touch(target, id, kind) {
    let entry = target.get(id);
    if (entry === undefined) {
      entry = { id: id, name: '', kind: kind, files: 0, bytes: 0 };
      target.set(id, entry);
    }
    return entry;
  }

  const ledgerDir = join(home, 'bot', 'ledger');
  for (const name of safeReaddir(ledgerDir)) {
    const parsed = parseLedgerName(name);
    const abs = join(ledgerDir, name);
    const size = safeSize(abs);
    if (parsed.kind === 'group') {
      const entry = touch(rooms, parsed.roomId, 'group');
      entry.files += 1;
      entry.bytes += size;
    } else if (parsed.kind === 'pair') {
      const entry = touch(bots, parsed.botId, 'bot');
      entry.files += 1;
      entry.bytes += size;
    }
  }

  const memoryGroups = join(home, 'bot', 'memory', 'groups');
  for (const name of safeReaddir(memoryGroups)) {
    const entry = touch(rooms, name, 'group');
    entry.files += 1;
    entry.bytes += dirSize(join(memoryGroups, name));
  }
  const memoryBots = join(home, 'bot', 'memory', 'bots');
  for (const name of safeReaddir(memoryBots)) {
    const entry = touch(bots, name, 'bot');
    entry.files += 1;
    entry.bytes += dirSize(join(memoryBots, name));
  }

  const teamBots = state !== null && typeof state === 'object' && state.bots !== null && typeof state.bots === 'object'
    ? state.bots : {};
  for (const [id, bot] of Object.entries(teamBots)) {
    const entry = touch(bots, id, 'bot');
    if (entry.name === '' && bot !== null && typeof bot === 'object' && typeof bot.name === 'string') {
      entry.name = bot.name;
    }
  }
  const teamRooms = state !== null && typeof state === 'object' && state.rooms !== null && typeof state.rooms === 'object'
    ? state.rooms : {};
  for (const [id, room] of Object.entries(teamRooms)) {
    const entry = touch(rooms, id, 'group');
    if (entry.name === '' && room !== null && typeof room === 'object' && typeof room.name === 'string') {
      entry.name = room.name;
    }
  }

  const list = (map) => Array.from(map.values()).map((entry) => ({
    id: entry.id,
    name: entry.name === '' ? entry.id : entry.name,
    kind: entry.kind,
    files: entry.files,
    bytes: entry.bytes,
  })).sort((left, right) => right.bytes - left.bytes);

  return { rooms: list(rooms), bots: list(bots) };
}

/**
 * 读一个目录下的名字（不存在或读不了就当空目录）。
 *
 * @param {string} dir 目录。
 * @returns {string[]} 名字。
 */
function safeReaddir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * 一个文件的大小（读不了就当 0）。
 *
 * @param {string} path 路径。
 * @returns {number} 字节。
 */
function safeSize(path) {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * 一个目录的总大小。
 *
 * @param {string} dir 目录。
 * @returns {number} 字节。
 */
function dirSize(dir) {
  let total = 0;
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(abs);
    else if (entry.isFile()) total += safeSize(abs);
  }
  return total;
}

/**
 * 读本机 state.json（读不了就当没有团队定义）。
 *
 * @param {string} home $DSH_HOME。
 * @returns {object|null} state.json 解析结果。
 */
export function readBotState(home) {
  try {
    return JSON.parse(readFileSync(join(home, 'bot', 'state.json'), 'utf8'));
  } catch {
    return null;
  }
}
