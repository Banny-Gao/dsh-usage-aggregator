// src/host/index.js
//
// Host 半边：装配。
//
// 这里只做接线 —— 每块能力各自住在自己的模块里：
//   features/usage/*      用量查询：重放请求 / 调模型生成展示模板 / 落盘 /
//                         自动查询 / 自动续期 / HTTP 路由 / usage_query 工具
//   features/expander/*   插件更新：查版本 / 判状态 / 装更新 / HTTP 路由 /
//                         plugin_update 工具
//   features/theme/*      品牌主题：Host 侧是空座位（全部视觉在客户端）
//
// inject 里只写**必然存在**的服务：多写一个不存在的服务会让 entry 永远
// pending（整页 Failed to load plugins）。webServer / llm / attachments /
// pluginManager / profileContext 都走可选注入或在调用时按需解析。

import { createShared } from './shared/context.js';
import { features } from './features/index.js';

/** 插件名。必须与 package.json 的 name 一致。 */
export const name = 'dsh-usage-aggregator';

/**
 * 工具注册需要 tools；systemPrompt 是卡片提示词注入的落点。
 *
 * ⚠️ systemPrompt 必须写在这里，不能走 `ctx.inject(['systemPrompt'], scope => …)`
 * 改在功能内部按需注入：那样注册的提示词段落进的是**子作用域层**，普通 Agent /
 * Bot 会话的全局 assemble 看不到它（实测：离线探针用根 ctx 调用是绿的，
 * 装到真机上却不生效）。dsh-genui 与 ds-bot 都是在入口声明依赖、直接
 * 用 ctx.systemPrompt.section(...)，这里保持同构。
 *
 * 写进来之前确认过它确实存在：@deepseek-ai/dsh-system-prompt 在当前 profile 里
 * 是活的（dsh-genui 与 ds-bot 都在用），check-host.mjs 也会校验提供方。
 */
export const inject = ['tools', 'systemPrompt'];

/**
 * 装配 Host 半边。
 *
 * @param {object} ctx 插件上下文。
 * @param {object} config 本行在 cordis.patch.yml 里的配置。
 */
export function apply(ctx, config = {}) {
  const shared = createShared(config);
  for (const feature of features) {
    // 一个功能炸了不能把整个插件带走：加载器眼里「apply 抛错」= 这个插件加载失败，
    // 界面上的表现是**整个聚合页与所有工具一起消失**（实测踩过：卡片提示词那段在
    // systemPrompt 未就绪时抛错，用户只看到插件不见了）。这里逐个兜住，坏的那块
    // 自己报错，其余照常装配。
    try {
      feature.apply(ctx, shared.configOf(feature.id), shared);
    } catch (error) {
      const message = '[dsh-usage-aggregator] 功能 ' + feature.id + ' 装配失败，其余照常：' + (error?.message ?? error);
      try {
        ctx.logger('dsh-usage-aggregator').warn('%s', message);
      } catch {
        // 连 logger 都没有（最小 ctx / 测试）：退回控制台，绝不再抛。
        console.warn(message);
      }
    }
  }
}
