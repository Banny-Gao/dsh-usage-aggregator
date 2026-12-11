// src/host/features/sync/server.js
//
// 浏览器侧入口：同步的 HTTP 路由。
//
// 四条路由：
//   GET  <base>/status         —— 概览（仓库位置、领先落后、仓库体积、上次同步、当前任务）
//   GET  <base>/scope          —— 可选的群与 Bot 清单（面板勾选用）
//   GET  <base>/settings       —— 读设置（面板初始化）
//   POST <base>/settings/save  —— 存设置
//   POST <base>/run            —— 起一次同步（body.action）
//   POST <base>/paths/analyze  —— 分析路径映射（只读，返回待应用的规则）
//   POST <base>/paths/apply    —— 写入路径映射（body.pathMap 省略则现场分析）
//
// ⚠️ 同一个路径不能挂两条路由：webserver 的 register() 以路径为键，重复注册
// 直接 throw。所以读写设置分成 settings 与 settings/save 两条。
//
// run 是**起任务**而不是等任务：一次一键同步要跑 git 网络操作 + 40 MiB 的
// 文件比对，几秒钟到几十秒都有可能。HTTP 请求等在那里，浏览器那边就是一个
// 转圈到超时的空白页。所以这里立刻返回任务快照，进度由面板轮询 status 拿。

/** 该功能在公共前缀下的那一段（/dsh-usage-aggregator/sync）。 */
export const ROUTE_PREFIX = 'sync';

/** 允许的动作。 */
const ACTIONS = ['run', 'pull', 'push', 'export', 'apply', 'rebuild'];

/**
 * 允许从面板写进来的映射键。
 *
 * 只认 from / to：别的字段一律丢掉，免得一份手改的 JSON 把设置里塞满垃圾。
 *
 * @param {unknown} body 请求体。
 * @returns {Array<{from: string, to: string}>|undefined} 清洗后的映射；没传就是 undefined。
 */
function pathMapOf(body) {
  if (body === null || typeof body !== 'object') return undefined;
  if (!Array.isArray(body.pathMap)) return undefined;
  return body.pathMap;
}

/**
 * 生成路由声明表。
 *
 * @param {{ops: object, base: string}} options 门面与本功能的路由前缀。
 * @returns {Array<{method: 'GET'|'POST', path: string, run: Function}>} 路由声明。
 */
export function createRouteSpecs(options) {
  const ops = options.ops;
  const prefix = typeof options.base === 'string' ? options.base.replace(/\/+$/, '') : '';

  const saveSettings = async (body) => {
    const patch = body !== null && typeof body === 'object' ? body : {};
    const settings = await ops.saveSettings(patch);
    return { ok: true, settings: settings };
  };

  const start = async (body) => {
    const input = body !== null && typeof body === 'object' ? body : {};
    const action = typeof input.action === 'string' ? input.action : 'run';
    if (!ACTIONS.includes(action)) return { ok: false, error: `不支持的动作：${action}` };
    const started = await ops.start(action, {
      // 重建时是否在远端留备份分支。默认留 —— 强推会改写远端历史。
      backupRemote: input.backupRemote !== false,
    });
    if (started.ok !== true) return { ok: false, error: started.error };
    return { ok: true, job: started.job };
  };

  const analyzePaths = async () => {
    const analysis = await ops.analyzePaths();
    if (analysis.ok !== true) return { ok: false, error: analysis.error };
    return { ok: true, ...analysis };
  };

  const applyPaths = async (body) => {
    const settings = await ops.applyPathMap(pathMapOf(body));
    return { ok: true, settings: settings };
  };

  return [
    { method: 'GET', path: `${prefix}/status`, run: () => ops.status() },
    { method: 'GET', path: `${prefix}/scope`, run: async () => ops.scopeOptions() },
    { method: 'POST', path: `${prefix}/paths/analyze`, run: analyzePaths },
    { method: 'POST', path: `${prefix}/paths/apply`, run: applyPaths },
    { method: 'GET', path: `${prefix}/settings`, run: async () => ({ ok: true, ...(await ops.settings()) }) },
    { method: 'POST', path: `${prefix}/settings/save`, run: saveSettings },
    { method: 'POST', path: `${prefix}/run`, run: start },
  ];
}