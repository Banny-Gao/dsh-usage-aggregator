// src/host/features/sync/store.js
//
// 同步设置的落盘与读回。
//
// 落在 $DSH_HOME/dsh-usage-aggregator/sync.json（目录 0700 / 文件 0600）。
//
// 为什么不写进 profile 的 config（cordis.patch.yml）：仓库地址、控制点、路径映射
// 是**本机**的事实（换台机器就该重填），而且用户要在设置面板里改 —— config 是
// 启动期只读的，写了也不会被读到。
// 为什么不写进 localStorage：这些值要能被 Agent 工具与另一个入口读到，
// 只活在浏览器里就做不到；另外浏览器本地存的东西没有备份。

import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** 落盘文件名。 */
export const STORE_FILE = 'sync.json';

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
 * 本插件默认的仓库控制点（用户没配 localPath 时用）。
 *
 * @param {object} [env] 环境变量。
 * @returns {string} 目录路径。
 */
export function defaultRepoPath(env = process.env) {
  return join(dataDir(env), 'sync', 'repo');
}

/**
 * 读取落盘的设置。
 *
 * 文件缺失 / 损坏都退回空对象：宁可回到默认值，也不要让整个插件加载失败。
 *
 * @param {object} [env] 环境变量。
 * @returns {Promise<object>} 原始设置（未归一化）。
 */
export async function readOverrides(env = process.env) {
  const file = join(dataDir(env), STORE_FILE);
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    throw new Error(`sync.json 解析失败（${file}）：${error.message}`);
  }
}

/**
 * 原子写：先写临时文件再 rename，避免半截文件。
 *
 * @param {object} overrides 设置。
 * @param {object} [env] 环境变量。
 * @returns {Promise<string>} 落盘路径。
 */
export async function writeOverrides(overrides, env = process.env) {
  const dir = dataDir(env);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, STORE_FILE);
  const tmp = join(dir, `.sync.${process.pid}.${Date.now()}.json`);
  const payload = JSON.stringify(overrides ?? {}, null, 2);
  await writeFile(tmp, `${payload}\n`, { mode: 0o600 });
  await rename(tmp, file);
  try {
    await chmod(file, 0o600);
  } catch {
    // 某些文件系统不支持 chmod（例如挂载卷、Windows）；写失败不该拖垮保存。
  }
  return file;
}