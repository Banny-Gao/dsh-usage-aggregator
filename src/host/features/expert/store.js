// src/host/features/expert/store.js
//
// 「持久专家」的落盘：专家配置 + 每个专家的记忆。
//
// 落在 $DSH_HOME/dsh-usage-aggregator/expert.json（目录 0700 / 文件 0600）。
//
// 为什么不进 profile 的 config：专家是**运行时**建的（用户在面板里新建、改名、
// 换模型、解雇），config 是启动期只读的。
//
// 为什么配置和记忆放同一个文件：两者都按专家 id 归属，分两个文件就要处理
// 「删专家时只删掉一半」的中间态。一个文件一次原子写，状态天然一致。
//
// ⚠️ 读取用**同步** fs：专家的人设要进系统提示词的装配路径，那条路上没有
//   await 的位置。文件很小（每个专家几百字节），启动时同步读一次不算负担。

import { readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** 落盘文件名。 */
export const STORE_FILE = 'expert.json';

/** 落盘格式版本。 */
export const STATE_VERSION = 1;

/** 一个专家的记忆默认上限（ADR 0006：超过按「最久未用 → 最早写入」淘汰）。 */
export const DEFAULT_MEMORY_MAX = 200;

/** 允许的身体类型。ADR 0006 定稿：专家必须有身体，只有独立会话一种。 */
export const BODIES = ['chat'];

/** 允许的触发方式。 */
export const TRIGGERS = ['manual', 'mention', 'idle', 'whitelist'];

/** 允许的结论落点。 */
export const CONCLUSIONS = ['memory', 'reply', 'ledger'];

/** 允许的专家间关系。 */
export const RELATIONS = ['consult', 'handoff', 'supervise'];

/** 允许的把关模式。 */
export const REVIEW_MODES = ['async', 'gate'];

/** 标识格式：小写字母开头，2–24 位，只允许字母数字与连字符。 */
const ID_PATTERN = /^[a-z][a-z0-9-]{1,23}$/;

/**
 * 解析 $DSH_HOME：与 dsh 自身一致，env 优先，其次 ~/.dsh。
 *
 * @param {object} [env] 环境变量。
 * @returns {string} $DSH_HOME 路径。
 */
export function resolveDshHome(env = process.env) {
  const explicit = env.DSH_HOME;
  if (typeof explicit === 'string' && explicit.trim() !== '') return explicit.trim();
  return join(homedir(), '.dsh');
}

/**
 * 插件自己的数据目录。
 *
 * @param {object} [env] 环境变量。
 * @returns {string} 目录路径。
 */
export function dataDir(env = process.env) {
  return join(resolveDshHome(env), 'dsh-usage-aggregator');
}

/**
 * 空状态。
 *
 * @returns {object} 空状态。
 */
export function emptyState() {
  return { version: STATE_VERSION, experts: [] };
}

/**
 * 标识是否合法。
 *
 * @param {unknown} value 候选标识。
 * @returns {boolean} 是否合法。
 */
export function isValidId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

/**
 * 从名称派生一个候选标识。
 *
 * 中文名派生不出可用标识（会得到空串），此时由调用方补一个 `expert-<时间戳>`。
 *
 * @param {string} name 展示名。
 * @returns {string} 候选标识（可能为空串）。
 */
export function deriveId(name) {
  if (typeof name !== 'string') return '';
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return ID_PATTERN.test(ascii) ? ascii : '';
}

/**
 * 归一化一个模型选择。
 *
 * @param {unknown} raw 原始值。
 * @returns {{provider: string, model: string}|null} 归一化结果；无效时 null（= 跟随调用方）。
 */
export function normalizeModel(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : '';
  const model = typeof raw.model === 'string' ? raw.model.trim() : '';
  if (provider === '' || model === '') return null;
  const out = { provider: provider, model: model };
  if (typeof raw.reasoningEffort === 'string' && raw.reasoningEffort !== '') out.reasoningEffort = raw.reasoningEffort;
  const maxTokens = Number(raw.maxOutputTokens);
  if (Number.isSafeInteger(maxTokens) && maxTokens > 0) out.maxOutputTokens = maxTokens;
  return out;
}

/**
 * 把任意值收成一个字符串数组，只保留白名单里的项并去重。
 *
 * @param {unknown} raw 原始值。
 * @param {string[]} allowed 白名单。
 * @param {string[]} fallback 空结果时的兜底。
 * @returns {string[]} 归一化结果。
 */
export function pickList(raw, allowed, fallback) {
  const list = Array.isArray(raw) ? raw : [];
  const seen = new Set();
  const out = [];
  for (const entry of list) {
    if (typeof entry !== 'string') continue;
    if (!allowed.includes(entry)) continue;
    if (seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
  }
  return out.length === 0 ? fallback.slice() : out;
}

/**
 * 归一化一条记忆。
 *
 * @param {unknown} raw 原始记忆。
 * @returns {{at: number, kind: string, text: string, sourceSessionId: string, uses: number}|null} 归一化结果。
 */
export function normalizeMemoryEntry(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = typeof raw.text === 'string' ? raw.text.trim() : '';
  if (text === '') return null;
  const at = Number.isFinite(Number(raw.at)) ? Number(raw.at) : 0;
  const uses = Number.isFinite(Number(raw.uses)) ? Math.max(0, Math.trunc(Number(raw.uses))) : 0;
  return {
    at: at,
    kind: raw.kind === 'verdict' ? 'verdict' : raw.kind === 'error' ? 'error' : 'lesson',
    text: text,
    sourceSessionId: typeof raw.sourceSessionId === 'string' ? raw.sourceSessionId : '',
    uses: uses,
  };
}

/**
 * 按上限淘汰记忆：先丢「最久未用」，同分时丢「最早写入」。
 *
 * @param {Array<object>} entries 记忆列表。
 * @param {number} max 上限。
 * @returns {Array<object>} 淘汰后的列表。
 */
export function trimMemory(entries, max) {
  const limit = Number.isSafeInteger(max) && max > 0 ? max : DEFAULT_MEMORY_MAX;
  if (entries.length <= limit) return entries;
  const ranked = entries
    .map((entry, index) => ({ entry: entry, index: index }))
    .sort((a, b) => (a.entry.uses - b.entry.uses) || (a.entry.at - b.entry.at) || (a.index - b.index));
  const dropped = new Set();
  for (let i = 0; i < ranked.length - limit; i += 1) dropped.add(ranked[i].index);
  return entries.filter((_, index) => !dropped.has(index));
}

/**
 * 归一化一个专家。
 *
 * 坏字段一律回落到默认值而不是抛错：一个坏记录不该让整份配置读不出来。
 *
 * @param {unknown} raw 原始记录。
 * @returns {object|null} 归一化结果；没有可用标识时 null。
 */
export function normalizeExpert(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!isValidId(id)) return null;
  const name = typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name.trim().slice(0, 24) : id;
  const duty = typeof raw.duty === 'string' ? raw.duty.trim() : '';
  const persona = typeof raw.persona === 'string' ? raw.persona.trim() : '';
  const memoryMax = Number(raw.memoryMax);
  const memory = Array.isArray(raw.memory)
    ? raw.memory.map(normalizeMemoryEntry).filter((entry) => entry !== null)
    : [];
  const watch = raw.watch !== null && typeof raw.watch === 'object' && !Array.isArray(raw.watch) ? raw.watch : {};
  // 判据：创建时由 LLM 从用户原文分析出来的「可判定条目」。
  // 用户手输的原始职责另存 rawDuty，便于回溯分析是否走偏。
  const criteria = Array.isArray(raw.criteria)
    ? raw.criteria
      .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
      .filter((entry) => entry !== '')
      .slice(0, 60)
    : [];
  return {
    id: id,
    name: name,
    duty: duty,
    rawDuty: typeof raw.rawDuty === 'string' ? raw.rawDuty : '',
    criteria: criteria,
    persona: persona,
    enabled: raw.enabled !== false,
    model: normalizeModel(raw.model),
    preset: typeof raw.preset === 'string' && raw.preset !== '' ? raw.preset : 'cordis',
    workdir: typeof raw.workdir === 'string' ? raw.workdir : '',
    allowWrite: raw.allowWrite === true,
    reviewMode: REVIEW_MODES.includes(raw.reviewMode) ? raw.reviewMode : 'gate',
    throttleSeconds: Number.isFinite(Number(raw.throttleSeconds))
      ? Math.max(0, Math.trunc(Number(raw.throttleSeconds)))
      : 600,
    trigger: pickList(raw.trigger, TRIGGERS, ['manual']),
    watchSessionIds: Array.isArray(watch.sessionIds)
      ? watch.sessionIds.filter((entry) => typeof entry === 'string' && entry !== '')
      : [],
    conclusion: pickList(raw.conclusion, CONCLUSIONS, ['memory', 'reply']),
    // 显式传空数组 = 关掉所有专家间关系；只有完全没给才用默认 consult。
    relate: Array.isArray(raw.relate) ? pickList(raw.relate, RELATIONS, []) : ['consult'],
    chainDepth: Number.isSafeInteger(Number(raw.chainDepth)) ? Math.max(1, Math.min(3, Number(raw.chainDepth))) : 1,
    memoryAuto: raw.memoryAuto !== false,
    memoryMax: Number.isSafeInteger(memoryMax) && memoryMax > 0 ? memoryMax : DEFAULT_MEMORY_MAX,
    memory: trimMemory(memory, Number.isSafeInteger(memoryMax) && memoryMax > 0 ? memoryMax : DEFAULT_MEMORY_MAX),
    // 载体：ADR 0006 定稿只有独立会话一种；会话 id 由创建时写入。
    sessionId: typeof raw.sessionId === 'string' && raw.sessionId !== '' ? raw.sessionId : '',
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : 0,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0,
  };
}

/**
 * 归一化整份落盘内容。
 *
 * @param {unknown} raw 读到的原始内容。
 * @returns {{version: number, experts: Array<object>}} 归一化后的状态。
 */
export function normalizeState(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) return emptyState();
  const list = Array.isArray(raw.experts) ? raw.experts : [];
  const seen = new Set();
  const experts = [];
  for (const entry of list) {
    const expert = normalizeExpert(entry);
    if (expert === null) continue;
    if (seen.has(expert.id)) continue;
    seen.add(expert.id);
    experts.push(expert);
  }
  return { version: STATE_VERSION, experts: experts };
}

/**
 * 同步读状态（装配路径要用）。
 *
 * 文件缺失 / 损坏都退回「一个专家都没有」：坏文件不该让插件起不来。
 *
 * @param {object} [env] 环境变量。
 * @returns {{version: number, experts: Array<object>}} 归一化后的状态。
 */
export function readStateSync(env = process.env) {
  const file = join(dataDir(env), STORE_FILE);
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error(`[dsh-usage-aggregator/expert] 读取 ${file} 失败，按「没有专家」处理：${error.message}`);
    }
    return emptyState();
  }
  try {
    return normalizeState(JSON.parse(text));
  } catch (error) {
    console.error(`[dsh-usage-aggregator/expert] ${file} 解析失败，按「没有专家」处理：${error.message}`);
    return emptyState();
  }
}

/**
 * 原子写状态。
 *
 * 先写临时文件再 rename：崩在中间也不会留下半截文件。
 *
 * @param {object} state 要落盘的状态。
 * @param {object} [env] 环境变量。
 * @returns {Promise<string>} 落盘路径。
 */
export async function writeState(state, env = process.env) {
  const dir = dataDir(env);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, STORE_FILE);
  const tmp = join(dir, `.expert.${process.pid}.${Date.now()}.json`);
  await writeFile(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, file);
  try {
    await chmod(file, 0o600);
  } catch {
    // 某些文件系统不支持 chmod（例如挂载卷）；写失败不该拖垮保存。
  }
  return file;
}

/**
 * 读一份原始文件内容（异步，给需要区分「文件坏了」的管理路由用）。
 *
 * @param {object} [env] 环境变量。
 * @returns {Promise<string|null>} 文件正文；不存在时 null。
 */
export async function readRaw(env = process.env) {
  try {
    return await readFile(join(dataDir(env), STORE_FILE), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** 供装配层建目录用（保持与其它功能一致的 0700）。 */
export async function ensureDataDir(env = process.env) {
  await mkdir(dataDir(env), { recursive: true, mode: 0o700 });
  return dataDir(env);
}
