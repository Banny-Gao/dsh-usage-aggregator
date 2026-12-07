// src/host/features/effort/state.js
//
// 「推理档位」的落盘：设置 + 每个会话的深度模式开关。
//
// 落在 $DSH_HOME/dsh-usage-aggregator/effort.json（目录 0700 / 文件 0600）。
//
// 为什么不进 profile 的 config：开关是**运行时**的事（用户在设置页里点），
// config 是启动期只读的；为什么不进 localStorage：这是这台机器上的选择，
// 换台机器就该重来，而且浏览器本地存的东西没有备份。
//
// 一个文件装两样东西：设置是全局的、会话记录是每会话的，分两个文件只会多一
// 次原子写的竞态窗口（两个文件写在同一刻，中间崩了就是两半状态）。
//
// ⚠️ 读取用**同步** fs：提示词段的文本是在装配器里**同步**求值的，那条路上
//   没有 await 的位置。文件很小（几百字节），启动时同步读一次不算负担。

import { mkdir, writeFile, rename, chmod } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { defaultsFromConfig, normalizeSettings } from './settings.js';

/** 落盘文件名。 */
export const STORE_FILE = 'effort.json';

/** 落盘格式版本。 */
export const STATE_VERSION = 1;

/** 记住多少个会话的选择；超出就丢最旧的（长期安装不能让这个映射无限长）。 */
export const MAX_SESSIONS = 256;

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
  return { version: STATE_VERSION, settings: null, sessions: {} };
}

/**
 * 归一化落盘内容。
 *
 * @param {unknown} raw 读到的原始内容。
 * @param {object} defaults config 给的默认设置。
 * @returns {object} 归一化后的状态。
 */
export function normalizeState(raw, defaults) {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return { version: STATE_VERSION, settings: normalizeSettings({}, defaults), sessions: {} };
  }
  const sessions = {};
  const rawSessions = raw.sessions !== null && typeof raw.sessions === 'object' ? raw.sessions : {};
  for (const [id, value] of Object.entries(rawSessions)) {
    if (typeof id !== 'string' || id.length === 0) continue;
    if (value === null || typeof value !== 'object') continue;
    if (value.deep !== true) continue;
    const effort = typeof value.effort === 'string' ? value.effort : '';
    if (effort.length === 0) continue;
    sessions[id] = { deep: true, effort: effort };
  }
  return {
    version: STATE_VERSION,
    settings: normalizeSettings(raw.settings, defaults),
    sessions: sessions,
  };
}

/**
 * 读状态（同步）。
 *
 * 文件缺失 / 损坏都退回「什么都没记」：一个坏文件不该把模式打开，也不该让
 * 插件起不来。坏文件会往 stderr 留一条，便于排查。
 *
 * @param {object} defaults config 给的默认设置。
 * @param {object} [env] 环境变量。
 * @returns {object} 归一化后的状态。
 */
export function readStateSync(defaults, env = process.env) {
  const file = join(dataDir(env), STORE_FILE);
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return normalizeState(null, defaults);
    console.error(`[dsh-usage-aggregator/effort] 读取 ${file} 失败，按「没有记录」处理：${error.message}`);
    return normalizeState(null, defaults);
  }
  try {
    return normalizeState(JSON.parse(text), defaults);
  } catch (error) {
    console.error(`[dsh-usage-aggregator/effort] ${file} 解析失败，按「没有记录」处理：${error.message}`);
    return normalizeState(null, defaults);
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
  const tmp = join(dir, `.effort.${process.pid}.${Date.now()}.json`);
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
 * 取一个会话的深度模式记录。
 *
 * @param {object} state 状态。
 * @param {string} sessionId 会话 id。
 * @returns {object|null} 记录；没有时是 null。
 */
export function sessionRecord(state, sessionId) {
  if (state === null || state === undefined || typeof state !== 'object') return null;
  const sessions = state.sessions !== null && typeof state.sessions === 'object' ? state.sessions : {};
  const record = sessions[sessionId];
  if (record === null || record === undefined || typeof record !== 'object') return null;
  return record;
}

/**
 * 写一个会话的深度模式记录（纯函数）。
 *
 * record 为 null 表示「关掉这个会话的深度模式」—— 记录被**删除**，不留
 * 「关」的状态：文件里只存「开着的」，这样读出来天然就是「没记 = 关」。
 *
 * @param {object} state 当前状态。
 * @param {string} sessionId 会话 id。
 * @param {{deep: true, effort: string}|null} record 记录；关掉时传 null。
 * @returns {object} 新状态。
 */
export function withSession(state, sessionId, record) {
  const sessions = { ...(state.sessions !== null && typeof state.sessions === 'object' ? state.sessions : {}) };
  if (record === null || record === undefined) {
    delete sessions[sessionId];
  } else {
    sessions[sessionId] = { deep: true, effort: record.effort };
  }
  const keys = Object.keys(sessions);
  while (keys.length > MAX_SESSIONS) {
    const oldest = keys.shift();
    if (oldest === undefined) break;
    delete sessions[oldest];
  }
  return { version: STATE_VERSION, settings: state.settings, sessions: sessions };
}
