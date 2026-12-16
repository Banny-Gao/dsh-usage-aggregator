// src/client/features/expert/api.js
//
// 与 Host 半边的八条路由一一对应。
//
// 路径前缀走共享常量（/dsh-usage-aggregator/expert）—— 客户端 bundle 在浏览器里
// 独立加载，读不到 Host 的 config，前缀只能两边各写一份。

import { callApi } from '../../shared/api.js';
import { EXPERT_ENDPOINT } from '../../shared/constants.js';

export const api = {
  /** 读全部专家。 */
  list: function () { return callApi('GET', EXPERT_ENDPOINT + '/list'); },
  /** 读单个专家（含记忆）。 */
  one: function (expert) { return callApi('GET', EXPERT_ENDPOINT + '/one?expert=' + encodeURIComponent(expert)); },
  /** 可选模型（provider → models），来自 Host 的 llm 服务。 */
  models: function () { return callApi('GET', EXPERT_ENDPOINT + '/models'); },
  /** 某个模型可选的推理档位。 */
  efforts: function (provider, model) {
    return callApi('GET', EXPERT_ENDPOINT + '/efforts?provider=' + encodeURIComponent(provider) + '&model=' + encodeURIComponent(model));
  },
  /** 导出专家的预设片段（YAML 文本）。 */
  exportPreset: function (expert) { return callApi('GET', EXPERT_ENDPOINT + '/export-preset?expert=' + encodeURIComponent(expert)); },
  /** 可选 Agent 预设。 */
  presets: function () { return callApi('GET', EXPERT_ENDPOINT + '/presets'); },
  /** 新建专家（Host 侧会生成人设并建会话）。 */
  create: function (input) { return callApi('POST', EXPERT_ENDPOINT + '/create', input); },
  /** 改专家（标识与会话不可改）。 */
  update: function (expert, patch) { return callApi('POST', EXPERT_ENDPOINT + '/update', { expert: expert, patch: patch }); },
  /** 解雇专家。 */
  remove: function (expert) { return callApi('POST', EXPERT_ENDPOINT + '/remove', { expert: expert }); },
  /** 读记忆。 */
  memory: function (expert) { return callApi('GET', EXPERT_ENDPOINT + '/memory?expert=' + encodeURIComponent(expert)); },
  /** 记一条。 */
  remember: function (expert, text, kind) { return callApi('POST', EXPERT_ENDPOINT + '/memory/add', { expert: expert, text: text, kind: kind }); },
  /** 审阅台：跨专家的复审结论汇总。 */
  ledger: function (limit) {
    return callApi('GET', EXPERT_ENDPOINT + '/ledger' + (limit ? '?limit=' + encodeURIComponent(limit) : ''));
  },
  /** 忘掉一条。 */
  forget: function (expert, index, text) { return callApi('POST', EXPERT_ENDPOINT + '/memory/forget', { expert: expert, index: index, text: text }); },
};
