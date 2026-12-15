// src/client/features/expert/store.js
//
// 「持久专家」在浏览器里的共享状态。
//
// 为什么放在模块级而不是组件的 useState：设置页的页签切走再切回来会整块重挂载，
// 放组件里就等于每次都重新拉一遍列表；而且新建/编辑/记忆操作分散在多个子组件，
// 只有一份模块级状态才不会互相看不见。
//
// 数据只在面板打开时拉（不发后台轮询）—— 专家的会话是惰性的，界面上也不该
// 有任何隐式开销。

import { useEffect, useState } from '../../runtime.js';
import { api } from './api.js';
import { invalidateMentionCache } from './mention.js';

/** 当前状态。 */
let state = {
  experts: [],
  loading: false,
  error: '',
  notice: '',
  selected: '',
  busy: false,
  // 审阅台：与专家列表分开拉，互不阻塞。
  ledger: [],
  ledgerLoading: false,
  ledgerError: '',
  view: 'experts',
  // 可选模型清单（provider → models），进面板时拉一次。
  providers: [],
  providersLoading: false,
  providersError: '',
  presets: [],
};

/** 订阅者。 */
const listeners = new Set();

/**
 * 通知订阅者。
 */
function notify() {
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      // 一个订阅者坏了不能连累别人
    }
  }
}

/**
 * 读当前状态。
 *
 * @returns {object} 状态。
 */
export function getState() {
  return state;
}

/**
 * 改状态并通知。
 *
 * @param {object} patch 要合并的字段。
 */
export function setState(patch) {
  state = { ...state, ...patch };
  notify();
}

/**
 * 订阅状态（组件用）。
 *
 * @returns {object} 当前状态。
 */
export function useExpertState() {
  const [, force] = useState(0);
  useEffect(function () {
    const listener = function () { force(function (n) { return n + 1; }); };
    listeners.add(listener);
    return function () { listeners.delete(listener); };
  }, []);
  return state;
}

/**
 * 拉一遍专家列表。
 *
 * @returns {Promise<void>} 完成。
 */
export async function refresh() {
  setState({ loading: true, error: '' });
  // 专家增删改之后 `@` 菜单用的那份清单必须跟着失效，否则菜单还是旧的。
  invalidateMentionCache();
  try {
    const result = await api.list();
    const experts = Array.isArray(result?.experts) ? result.experts : [];
    const selected = experts.some((expert) => expert.id === state.selected)
      ? state.selected
      : (experts.length > 0 ? experts[0].id : '');
    setState({ experts: experts, loading: false, error: '', selected: selected });
  } catch (error) {
    setState({ loading: false, error: String(error?.message ?? error) });
  }
}

/**
 * 拉一遍可选模型清单。
 *
 * @returns {Promise<void>} 完成。
 */
export async function refreshProviders() {
  setState({ providersLoading: true, providersError: '' });
  try {
    const result = await api.models();
    setState({
      providers: Array.isArray(result?.providers) ? result.providers : [],
      providersLoading: false,
      providersError: result?.ok === false ? String(result?.error ?? '') : '',
    });
  } catch (error) {
    setState({ providersLoading: false, providersError: String(error?.message ?? error) });
  }
}

/**
 * 拉一遍可选预设。
 *
 * @returns {Promise<void>} 完成。
 */
export async function refreshPresets() {
  try {
    const result = await api.presets();
    const rows = Array.isArray(result?.presets) ? result.presets : [];
    if (rows.length > 0) setState({ presets: rows });
  } catch {
    // 读不到就保持空，表单用兜底清单
  }
}

/**
 * 拉一遍审阅台。
 *
 * @returns {Promise<void>} 完成。
 */
export async function refreshLedger() {
  setState({ ledgerLoading: true, ledgerError: '' });
  try {
    const result = await api.ledger(200);
    setState({ ledger: Array.isArray(result?.entries) ? result.entries : [], ledgerLoading: false });
  } catch (error) {
    setState({ ledgerLoading: false, ledgerError: String(error?.message ?? error) });
  }
}

/**
 * 包一层「忙碌 + 报错」，让每个动作的写法一致。
 *
 * @param {Function} run 要跑的动作。
 * @returns {Promise<any>} 动作结果。
 */
export async function withBusy(run) {
  setState({ busy: true, error: '', notice: '' });
  try {
    const result = await run();
    setState({ busy: false });
    return result;
  } catch (error) {
    setState({ busy: false, error: String(error?.message ?? error) });
    return null;
  }
}

/**
 * 新建专家。
 *
 * @param {object} input 表单值。
 * @returns {Promise<boolean>} 是否成功。
 */
export async function createExpert(input) {
  const result = await withBusy(() => api.create(input));
  if (result === null) return false;
  await refresh();
  if (result?.expert?.id) setState({ selected: result.expert.id, notice: 'created' });
  return true;
}

/**
 * 改专家。
 *
 * @param {string} expert 专家标识。
 * @param {object} patch 要改的字段。
 * @returns {Promise<boolean>} 是否成功。
 */
export async function updateExpert(expert, patch) {
  const result = await withBusy(() => api.update(expert, patch));
  if (result === null) return false;
  await refresh();
  setState({ notice: 'updated' });
  return true;
}

/**
 * 解雇专家。
 *
 * @param {string} expert 专家标识。
 * @returns {Promise<boolean>} 是否成功。
 */
export async function removeExpert(expert) {
  const result = await withBusy(() => api.remove(expert));
  if (result === null) return false;
  await refresh();
  setState({ notice: 'removed' });
  return true;
}

/**
 * 记一条记忆。
 *
 * @param {string} expert 专家标识。
 * @param {string} text 内容。
 * @param {string} kind 类型。
 * @returns {Promise<boolean>} 是否成功。
 */
export async function remember(expert, text, kind) {
  const result = await withBusy(() => api.remember(expert, text, kind));
  if (result === null) return false;
  await refresh();
  return true;
}

/**
 * 忘掉一条记忆。
 *
 * @param {string} expert 专家标识。
 * @param {number} index 序号。
 * @returns {Promise<boolean>} 是否成功。
 */
export async function forget(expert, index) {
  const result = await withBusy(() => api.forget(expert, index, undefined));
  if (result === null) return false;
  await refresh();
  return true;
}
