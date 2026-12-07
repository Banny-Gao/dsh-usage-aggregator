// src/host/features/sync/settings.js
//
// 「DS Bot 同步」的设置：默认值 + 归一化。
//
// 设置有三层来源（cordis.patch.yml 的 config.sync → 落盘的用户偏好 → 运行时请求），
// 每一层都按同一套边界夹一次。规则写在这里，纯函数、可单测，别处只调用它。
//
// 为什么不把仓库地址写死在代码里：同一份插件会装在 mac 和 Windows 两台机器上，
// 仓库地址与控制点（localPath）各不相同，只有用户知道。

/** 同步的历史范围默认值。 */
export const DEFAULT_HISTORY = Object.freeze({
  // 会话历史（sessions/<项目>/<会话>/session.v4.jsonl.zstd）。
  sessions: true,
  // 群聊账本（bot/ledger）。
  ledger: true,
  // Bot 记忆（bot/memory、bot/segment-notes）。
  memory: true,
  // 历史里引用的附件（attachments）。
  attachments: true,
  // 提示词库（prompt-library）。
  promptLibrary: true,
  // 插件清单与 cordis 配置（profiles/<profile>）：**只导出，不还原**。
  profileConfig: true,
});

/** 设置的默认值。 */
export const DEFAULT_SETTINGS = Object.freeze({
  // 总开关。关掉后工具与按钮都拒绝执行。
  enabled: true,
  // 远端仓库地址（git@... 或 https://...）。空 = 未配置，界面提示去填。
  repo: '',
  // 本机控制点（克隆出来的工作副本）。空 = 落到插件数据目录下的 sync/repo。
  localPath: '',
  // 分支与远端名。
  branch: 'main',
  remote: 'origin',
  // 提交署名里的机器标识。空 = 用主机名。
  machine: '',
  // 历史范围。
  history: { ...DEFAULT_HISTORY },
  // 源机器路径 → 本机路径。还原会话时按最长前缀匹配改写会话头里的 cwd。
  pathMap: [],
});

/**
 * 把值夹成布尔。
 *
 * @param {unknown} value 原始值。
 * @param {boolean} fallback 兜底值。
 * @returns {boolean} 布尔。
 */
function pickBool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * 把值夹成去空白的非空字符串。
 *
 * @param {unknown} value 原始值。
 * @param {string} fallback 兜底值。
 * @returns {string} 字符串。
 */
function pickText(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const text = value.trim();
  return text === '' ? fallback : text;
}

/**
 * 归一化一条路径映射。
 *
 * 只接受 from / to 都非空的项；多余的字段丢掉 —— 写错的映射宁可少一条，
 * 也不要在还原时把会话换到奇怪的位置。
 *
 * @param {unknown} raw 原始值。
 * @returns {{from: string, to: string}|null} 映射项或 null。
 */
function normalizeRule(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const from = typeof raw.from === 'string' ? raw.from.trim() : '';
  const to = typeof raw.to === 'string' ? raw.to.trim() : '';
  if (from === '' || to === '') return null;
  return { from: from, to: to };
}

/**
 * 归一化历史范围。
 *
 * @param {unknown} raw 原始值。
 * @param {object} fallback 兜底值。
 * @returns {object} 合法范围。
 */
export function normalizeHistory(raw, fallback = DEFAULT_HISTORY) {
  const base = fallback !== null && typeof fallback === 'object' ? fallback : DEFAULT_HISTORY;
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const history = {};
  for (const key of Object.keys(DEFAULT_HISTORY)) {
    history[key] = pickBool(source[key], base[key] !== false);
  }
  return history;
}

/**
 * 归一化整份设置。
 *
 * @param {unknown} raw 原始设置。
 * @param {object} defaults 兜底默认值。
 * @returns {object} 合法设置。
 */
export function normalizeSettings(raw, defaults = DEFAULT_SETTINGS) {
  const base = defaults !== null && typeof defaults === 'object' ? defaults : DEFAULT_SETTINGS;
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rules = Array.isArray(source.pathMap) ? source.pathMap : (Array.isArray(base.pathMap) ? base.pathMap : []);
  const pathMap = [];
  for (const item of rules) {
    const rule = normalizeRule(item);
    if (rule !== null) pathMap.push(rule);
  }
  return {
    enabled: pickBool(source.enabled, base.enabled !== false),
    repo: pickText(source.repo, typeof base.repo === 'string' ? base.repo : ''),
    localPath: pickText(source.localPath, typeof base.localPath === 'string' ? base.localPath : ''),
    branch: pickText(source.branch, typeof base.branch === 'string' ? base.branch : 'main'),
    remote: pickText(source.remote, typeof base.remote === 'string' ? base.remote : 'origin'),
    machine: pickText(source.machine, typeof base.machine === 'string' ? base.machine : ''),
    history: normalizeHistory(source.history, base.history),
    pathMap: pathMap,
  };
}

/**
 * 从插件配置里取默认值。
 *
 * @param {object} config cordis.patch.yml 里 config.sync 那一段。
 * @returns {object} 默认设置。
 */
export function defaultsFromConfig(config) {
  return normalizeSettings(config !== null && typeof config === 'object' ? config : {}, DEFAULT_SETTINGS);
}