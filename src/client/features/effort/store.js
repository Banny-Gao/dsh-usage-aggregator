// src/client/features/effort/store.js
//
// 每个会话一份的「推理档位」状态（徽标与面板共用）。
//
// 为什么不用组件自己的 state：徽标（conversation.input.right）与面板
// （conversation.input.dock）是**两个槽位、两个组件**，但它们要显示同一件事
// ——当前档位与深度模式开关。所以状态放在这里，按 sessionId 分开，换会话不串。
//
// 为什么按会话分：档位与深度模式都是「这个会话」的事。上一个会话的档位留在
// 屏幕上只会误导人。

import { useEffect, useState } from '../../runtime.js';
import { api } from './api.js';
import { currentEffort } from './decide.js';

/**
 * 新会话的初始状态。
 *
 * @returns {object} 状态。
 */
function createState() {
  return {
    /** 面板是否展开。 */
    open: false,
    /** 模型目录的快照（null = 还没读到）。徽标读它、面板也读它 —— 一份就够。 */
    snapshot: null,
    /** Host 给的设置（null = 还没读到）。 */
    settings: null,
    /** Host 给的深度模式状态：{ enabled, effort }。 */
    deep: { enabled: false, effort: null },
    /** 上次出错的原因（空串 = 没有错）。 */
    error: '',
    /** 正在写 Host（写的时候禁掉按钮，免得连点）。 */
    busy: false,
  };
}

/** sessionId → { state, listeners }。 */
const sessions = new Map();

/**
 * 取某个会话的状态条目（没有就建一个）。
 *
 * @param {string} sessionId 会话 id。
 * @returns {{state: object, listeners: Set<Function>}} 条目。
 */
function entryOf(sessionId) {
  const key = typeof sessionId === 'string' && sessionId !== '' ? sessionId : '__none__';
  let item = sessions.get(key);
  if (item === undefined) {
    item = { state: createState(), listeners: new Set() };
    sessions.set(key, item);
  }
  return item;
}

/**
 * 读某个会话的状态。
 *
 * @param {string} sessionId 会话 id。
 * @returns {object} 状态。
 */
export function getState(sessionId) {
  return entryOf(sessionId).state;
}

/**
 * 改某个会话的状态并通知订阅者。
 *
 * @param {string} sessionId 会话 id。
 * @param {object} patch 要改的字段。
 */
export function setState(sessionId, patch) {
  const item = entryOf(sessionId);
  item.state = { ...item.state, ...patch };
  for (const listener of Array.from(item.listeners)) {
    try {
      listener();
    } catch {
      /* 某个订阅者坏了不能连累别人 */
    }
  }
}

/**
 * 订阅某个会话的状态（组件用）。
 *
 * @param {string} sessionId 会话 id。
 * @returns {object} 当前状态。
 */
export function useEffortState(sessionId) {
  const [, bump] = useState(0);
  useEffect(function () {
    const item = entryOf(sessionId);
    const listener = function () { bump(function (n) { return n + 1; }); };
    item.listeners.add(listener);
    return function () { item.listeners.delete(listener); };
  }, [sessionId]);
  return getState(sessionId);
}

/**
 * 从 Host 读这个会话的状态（设置 + 深度模式）。
 *
 * @param {string} sessionId 会话 id。
 * @returns {Promise<void>} 读完即止。
 */
export async function refreshState(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return;
  try {
    const payload = await api.state(sessionId);
    if (payload !== null && payload !== undefined && payload.ok === true) {
      setState(sessionId, {
        settings: payload.settings ?? null,
        deep: { enabled: payload.enabled === true, effort: payload.effort ?? null },
        error: '',
      });
    }
  } catch (error) {
    setState(sessionId, { error: error?.message ?? String(error) });
  }
}

/**
 * 开/关深度模式。
 *
 * 开启时把**当前这一档**记下来：之后档位一变，这一对就不成立了，深度模式
 * 自然失效（Host 那边也是这么判的）。
 *
 * @param {string} sessionId 会话 id。
 * @param {boolean} enabled 开还是关。
 * @param {string|null} effort 开启时记下的那一档。
 * @returns {Promise<void>} 写完即止。
 */
export async function setDeepMode(sessionId, enabled, effort) {
  setState(sessionId, { busy: true, error: '' });
  try {
    const payload = await api.setDeepMode(sessionId, enabled, enabled === true ? effort : null);
    const next = payload !== null && payload !== undefined ? payload.state : null;
    setState(sessionId, {
      busy: false,
      deep: next !== null && next !== undefined
        ? { enabled: next.enabled === true, effort: next.effort ?? null }
        : { enabled: false, effort: null },
      error: '',
    });
  } catch (error) {
    setState(sessionId, { busy: false, error: error?.message ?? String(error) });
  }
}

/**
 * 档位变了就核对一次深度模式：不在开启时那一档了，就把它关掉。
 *
 * 这一步是**用户看得见**的那一次关闭 —— Host 那边还有一道兜底（没有输入框
 * 的会话、Agent 自己改的档位，客户端这一侧压根不会触发）。
 *
 * ⚠️ 目录**还没读到**的时候什么也不做：那时档位是「未知」，不是「用户切走
 *    了」。拿未知当「变了」去关，会在挂载那一刻把开着的深度模式误关掉。
 *
 * @param {string} sessionId 会话 id。
 * @param {object|null} snapshot 模型目录的快照。
 */
export function reconcileEffort(sessionId, snapshot) {
  if (snapshot === null || snapshot === undefined) return;
  const state = getState(sessionId);
  if (state.deep.enabled !== true) return;
  const effortId = currentEffort(snapshot);
  if (state.deep.effort === effortId) return;
  setState(sessionId, { deep: { enabled: false, effort: null } });
  void api.setDeepMode(sessionId, false, null).catch(() => {
    /* Host 那边会在下一次请求时兜底 */
  });
}
