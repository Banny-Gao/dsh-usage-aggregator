// src/host/features/expert/server.js
//
// 浏览器侧入口：持久专家的管理面（创建 / 改名 / 换模型 / 停用 / 解雇 / 翻记忆）。
//
// 七条路由（前缀 /dsh-usage-aggregator/expert）：
//   GET  .../list                 —— 全部专家
//   GET  .../one?expert=<id>      —— 单个专家（含记忆）
//   POST .../create               —— 新建
//   POST .../update               —— 改
//   POST .../remove               —— 删
//   GET  .../memory?expert=<id>   —— 读记忆
//   GET  .../ledger?limit=<n>      —— 审阅台：跨专家的复审结论汇总
//   GET  .../models                —— 可选模型（provider → models）
//   GET  .../efforts?provider=&model= —— 某模型可选的推理档位
//   GET  .../presets               —— 可选 Agent 预设
//   GET  .../export-preset?expert= —— 导出该专家的预设片段（文本）
//   POST .../memory/add           —— 写一条记忆
//   POST .../memory/forget        —— 忘掉一条
//
// ⚠️ 同一个路径不能挂两条路由：webserver 的 register() 以 (kind, path) 为键，
//   重复注册直接 throw（插件 entry 加载失败，整页 Failed to load plugins）。
//   所以读与写一律分路径（list / create、memory / memory/add）。
//
// 传输层（限流、JSON 解析、状态码语义、同源校验）走共享实现
// （src/host/shared/http.js）；这里只负责路径与操作的对应。

/** 该功能在公共前缀下的那一段（/dsh-usage-aggregator/expert）。 */
export const ROUTE_PREFIX = 'expert';

/**
 * 生成路由声明表。
 *
 * @param {{ops: object, base: string}} options 操作层与路由前缀。
 * @returns {Array<{method: 'GET'|'POST', path: string, run: Function}>} 路由声明。
 */
export function createRouteSpecs(options) {
  const ops = options.ops;
  const prefix = typeof options.base === 'string' ? options.base.replace(/\/+$/, '') : '';

  const readOne = (req) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const key = url.searchParams.get('expert') ?? '';
    const expert = ops.find(key);
    if (expert === null) return { ok: false, error: `没有这个专家：${key}` };
    return { ok: true, expert: expert };
  };

  const readMemory = (req) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const key = url.searchParams.get('expert') ?? '';
    return ops.readMemory(key);
  };

  return [
    { method: 'GET', path: `${prefix}/list`, run: () => ({ ok: true, experts: ops.list() }) },
    { method: 'GET', path: `${prefix}/one`, run: readOne },
    { method: 'GET', path: `${prefix}/models`, run: () => ops.listModels() },
    {
      method: 'GET',
      path: `${prefix}/efforts`,
      run: (req) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        return ops.listEfforts(url.searchParams.get('provider') ?? '', url.searchParams.get('model') ?? '');
      },
    },
    {
      method: 'GET',
      path: `${prefix}/export-preset`,
      run: (req) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        return ops.exportPreset(url.searchParams.get('expert') ?? '');
      },
    },
    { method: 'GET', path: `${prefix}/presets`, run: () => ops.listPresets() },
    { method: 'POST', path: `${prefix}/create`, run: (body) => ops.create(body) },
    { method: 'POST', path: `${prefix}/update`, run: (body) => ops.update(body?.expert, body?.patch) },
    { method: 'POST', path: `${prefix}/remove`, run: (body) => ops.remove(body?.expert) },
    { method: 'GET', path: `${prefix}/memory`, run: readMemory },
    {
      method: 'GET',
      path: `${prefix}/ledger`,
      run: (req) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const limit = Number(url.searchParams.get('limit'));
        return { ok: true, entries: ops.ledger(Number.isSafeInteger(limit) && limit > 0 ? { limit: limit } : {}) };
      },
    },
    {
      method: 'POST',
      path: `${prefix}/memory/add`,
      run: (body) => ops.remember(body?.expert, { text: body?.text, kind: body?.kind }),
    },
    {
      method: 'POST',
      path: `${prefix}/memory/forget`,
      run: (body) => ops.forget(body?.expert, { index: body?.index, text: body?.text }),
    },
  ];
}
