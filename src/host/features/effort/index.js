// src/host/features/effort/index.js
//
// 「推理档位」功能的 Host 半边：装配。
//
// 这里只做接线 —— 每块能力各自住在自己的模块里：
//   decide.js   纯判定：会话是谁 / 当前哪一档 / 要不要注入 / 哪个是 Auto
//   settings.js 设置的默认值与归一化
//   state.js    落盘与读回（设置 + 每个会话的深度模式开关）
//   prompt.js   提示词段与变量 + 降档自关的兜底
//   server.js   浏览器入口（同源 HTTP 路由）
//   tool.js     Agent 入口（effort_control 工具）
//   ops.js      门面：面板、工具与提示词段共用的同一份实现
//
// 两段语义刻意不可切碎：
//   · 「深度模式记的是开启时那一档」—— 档位一变就自然失效，Host 不必知道
//     哪个 id 算最高档（客户端只在最高档时才让用户开）；
//   · 提示词段的文本在**装配时同步**求值 —— 所以状态在内存里，落盘走串行的
//     写链（ops.js）。
//
// ⚠️ 别在这里读 ctx.config：cordis 的 ctx 代理只放行 inject 里声明过的属性，
// 读 ctx.config 会直接抛错。配置从 apply 的第二个参数进来。

import { createOps } from './ops.js';
import { installEffortWatch, installPrompt } from './prompt.js';
import { createRouteSpecs, ROUTE_PREFIX } from './server.js';
import { createEffortTool } from './tool.js';

/** 稳定标识。 */
export const id = 'effort';

/** 该功能路由相对公共前缀的一段（/dsh-usage-aggregator/effort）。 */
export const routePrefix = ROUTE_PREFIX;

/**
 * 装配「推理档位」功能的 Host 半边。
 *
 * @param {object} ctx 插件上下文。
 * @param {object} featureConfig config.effort 那一段（enabled / notice）。
 * @param {object} shared 共享上下文（base / allowRemote / routes() / registerRoutes()）。
 */
export function apply(ctx, featureConfig = {}, shared) {
  const config = featureConfig !== null && typeof featureConfig === 'object' ? featureConfig : {};
  const base = `${shared.base}/${routePrefix}`;

  const ops = createOps({
    config: config,
    llm: () => ctx.get('llm') ?? null,
  });

  // 提示词段与变量（systemPrompt 走可选注入：没有它的 profile 里这块不生效）。
  installPrompt(ctx, ops);

  // 降档自关的兜底（客户端切档时也会立刻关，那是用户看得见的那一步）。
  installEffortWatch(ctx, ops);

  // 浏览器入口。webServer 由 web 组合提供；没有它（例如纯 CLI 组合）时
  // 这块整体不生效 —— 档位徽标与面板都是浏览器里的能力。
  ctx.inject(['webServer'], (host) => {
    host.effect(() => {
      const routes = shared.routes(createRouteSpecs({ ops: ops, base: base }));
      return shared.registerRoutes(host, routes);
    }, 'dsh-usage-aggregator: effort http routes');
  });

  // 对话入口。面板与工具共用同一份 ops，不存在第二套逻辑。
  ctx.effect(
    () => ctx.tools.register(createEffortTool(ops)),
    'dsh-usage-aggregator: effort_control tool',
  );
}
