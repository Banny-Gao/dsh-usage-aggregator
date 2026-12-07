// src/client/features/effort/prefs.js
//
// 「推理档位」的**全局**设置（与会话无关）。
//
// 为什么单独一份而不是塞进 store.js：store.js 是**按会话**分的（档位、深度模式
// 都是这个会话的事），而设置是这台机器上的偏好 —— 所有会话共用一份。
//
// 放在模块级而不是组件的 useState：聚合设置页是根作用域的页面（不属于任何
// 会话），组件重挂载时不该把刚读到的设置丢掉。

import { useEffect, useState } from '../../runtime.js';
import { api } from './api.js';

/** 当前设置状态。 */
let state = { settings: null, error: '', status: '', busy: false };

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
      /* 一个订阅者坏了不能连累别人 */
    }
  }
}

/**
 * 读当前设置状态。
 *
 * @returns {object} 状态。
 */
export function getPrefs() {
  return state;
}

/**
 * 改设置状态并通知订阅者。
 *
 * @param {object} patch 要改的字段。
 */
export function setPrefs(patch) {
  state = { ...state, ...patch };
  notify();
}

/**
 * 订阅设置状态（组件用）。
 *
 * @returns {object} 当前状态。
 */
export function usePrefs() {
  const [, bump] = useState(0);
  useEffect(function () {
    const listener = function () { bump(function (n) { return n + 1; }); };
    listeners.add(listener);
    return function () { listeners.delete(listener); };
  }, []);
  return state;
}

/**
 * 从 Host 读设置。
 *
 * @returns {Promise<void>} 读完即止。
 */
export async function loadPrefs() {
  setPrefs({ busy: true, error: '' });
  try {
    const payload = await api.settings();
    const value = payload !== null && payload !== undefined ? payload.settings : null;
    setPrefs({ busy: false, settings: value });
  } catch (error) {
    setPrefs({ busy: false, error: error?.message ?? String(error) });
  }
}

/**
 * 存设置。
 *
 * @param {object} patch 要改的字段。
 * @returns {Promise<boolean>} 存成功时是 true。
 */
export async function savePrefs(patch) {
  setPrefs({ busy: true, error: '', status: '' });
  try {
    const payload = await api.saveSettings(patch);
    if (payload !== null && payload !== undefined && payload.ok === true) {
      setPrefs({ busy: false, settings: payload.settings, status: 'saved' });
      return true;
    }
    setPrefs({ busy: false, error: (payload && payload.error) || '' });
    return false;
  } catch (error) {
    setPrefs({ busy: false, error: error?.message ?? String(error) });
    return false;
  }
}
