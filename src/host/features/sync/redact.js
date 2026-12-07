// src/host/features/sync/redact.js
//
// 出仓库前的脱敏：把 bot/state.json 里的凭证值清空。
//
// 为什么必须做
// ------------
// state.json 是团队配置的整份快照，里面**混着** IM 配对的 token
// （im.connections.<id>.secrets.token）。整份入库等于把 token 推到 GitHub。
// 只把 token 清空、结构原样保留 —— 新机器拉下来只需要重新配对一次 IM。
//
// 为什么不整份排除：团队配置（Bot 人设、群、分区、偏好）正是要同步的东西。
//
// 只清空「secrets 容器里的字符串值」：
//   · state.json 里还有大量 `tokens` 字段，那是**用量计数**（数字），不是凭证；
//   · 顶层之外的开关、模型名、人设文本一律不动。

/**
 * 把 secrets 容器里的值清空。
 *
 * 判据：键名恰好是 `secrets` 的对象 —— 它的每个字符串值都视为凭证。
 * 就地修改传入对象，同时把被清空的字段路径收集起来（面板要显示「脱敏了几项」，
 * 但**永远不显示值**）。
 *
 * @param {object} node 当前节点。
 * @param {string[]} fields 被清空的字段路径（累积）。
 * @param {string} [trail] 当前路径前缀（内部递归用）。
 * @returns {void}
 */
export function redactSecrets(node, fields = [], trail = '') {
  if (node === null || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node)) {
    const here = trail === '' ? key : `${trail}.${key}`;
    if (key === 'secrets' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      for (const field of Object.keys(value)) {
        if (typeof value[field] === 'string' && value[field] !== '') {
          fields.push(`${here}.${field}`);
          value[field] = '';
        }
      }
      continue;
    }
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) redactSecrets(value, fields, here);
  }
}

/**
 * 脱敏整份 state.json 文本。
 *
 * @param {string} text state.json 原文。
 * @returns {{text: string, fields: string[]}} 脱敏后的文本与字段清单；解析失败时原样返回。
 */
export function redactStateText(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { text: text, fields: [] };
  }
  const fields = [];
  redactSecrets(parsed, fields);
  return { text: JSON.stringify(parsed), fields: fields };
}