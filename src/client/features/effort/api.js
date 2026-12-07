// src/client/features/effort/api.js
//
// 与 Host 半边的四条路由一一对应。
//
// 路径前缀走共享常量（/dsh-usage-aggregator/effort）—— 客户端 bundle 在
// 浏览器里独立加载，读不到 Host 的 config，前缀只能两边各写一份。

import { callApi } from '../../shared/api.js';
import { EFFORT_ENDPOINT } from '../../shared/constants.js';

export const api = {
  /** 读设置。 */
  settings: function () { return callApi('GET', EFFORT_ENDPOINT + '/settings'); },
  /** 保存设置（只传要改的字段）。 */
  saveSettings: function (patch) { return callApi('POST', EFFORT_ENDPOINT + '/settings/save', patch); },
  /**
   * 读这个会话的深度模式开关。
   *
   * @param {string} sessionId 会话 id。
   * @returns {Promise<object>} { ok, enabled, effort, settings }。
   */
  state: function (sessionId) {
    return callApi('GET', EFFORT_ENDPOINT + '/state?sessionId=' + encodeURIComponent(sessionId));
  },
  /**
   * 开/关这个会话的深度模式。
   *
   * @param {string} sessionId 会话 id。
   * @param {boolean} enabled 开还是关。
   * @param {string|null} effort 开启时记下的那一档。
   * @returns {Promise<object>} { ok, state }。
   */
  setDeepMode: function (sessionId, enabled, effort) {
    return callApi('POST', EFFORT_ENDPOINT + '/state/save', { sessionId: sessionId, enabled: enabled, effort: effort });
  },
};
