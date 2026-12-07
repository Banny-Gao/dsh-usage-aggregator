// src/host/features/effort/server.js
//
// 浏览器侧入口：同源 HTTP 路由的声明层。
//
// 四条路由：
//   GET  <base>/settings      —— 读设置（面板初始化）
//   POST <base>/settings/save —— 保存设置
//   GET  <base>/state         —— 读这个会话的深度模式开关
//   POST <base>/state/save    —— 开/关这个会话的深度模式
//
// ⚠️ 同一个路径不能挂两条路由：webserver 的 register() 以 (kind, path) 为键，
//   重复注册直接 throw（那会让插件 entry 加载失败，整页 Failed to load
//   plugins）。读与写因此分成两条路径（state / state/save）—— 同一个路径上
//   再用 GET / POST 区分是**不行**的，register 不看方法。
//
// 传输层（限流、JSON 解析、状态码语义、同源校验）走共享实现
// （src/host/shared/http.js）；这里只负责**这一段路径**与**这一组操作**的对应。

/** 该功能在公共前缀下的那一段（/dsh-usage-aggregator/effort）。 */
export const ROUTE_PREFIX = 'effort';

/**
 * 生成路由声明表。
 *
 * @param {{ops: object, base: string}} options 操作层与本功能的路由前缀。
 * @returns {Array<{method: 'GET'|'POST', path: string, run: Function}>} 路由声明。
 */
export function createRouteSpecs(options) {
  const ops = options.ops;
  const prefix = typeof options.base === 'string' ? options.base.replace(/\/+$/, '') : '';

  const readState = (req) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const sessionId = url.searchParams.get('sessionId') ?? '';
    return ops.sessionState(sessionId);
  };

  const writeState = (body) => ops.setDeepMode(
    typeof body.sessionId === 'string' ? body.sessionId : '',
    body.enabled === true,
    typeof body.effort === 'string' ? body.effort : null,
  );

  return [
    { method: 'GET', path: `${prefix}/settings`, run: () => ({ ok: true, settings: ops.settings() }) },
    { method: 'POST', path: `${prefix}/settings/save`, run: (body) => ops.saveSettings(body) },
    { method: 'GET', path: `${prefix}/state`, run: readState },
    { method: 'POST', path: `${prefix}/state/save`, run: writeState },
  ];
}
