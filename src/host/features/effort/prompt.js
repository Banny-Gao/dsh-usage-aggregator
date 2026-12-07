// src/host/features/effort/prompt.js
//
// 「推理档位」的提示词贡献：深度模式开启时，往系统提示词里加一段话。
//
// 三个登记：
//   · 一个 section —— 正常人格下它就多出一段；关掉时文本是空串，装配器会
//     把它丢掉，所以「关着」在提示词里一个字都不占；
//   · 一个 variable —— 给 complete 型人格用（那种人格会丢弃所有非 complete
//     的段落，只有把 {{effort_notice}} 写进人格文本才留得下来）；
//   · 一个 agent/request 监听 —— 降档自关的兜底（见 installEffortWatch）。
//
// ⚠️ 段的位置用宿主的**具名排序**换算，不硬编码：官方给了
//   `getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX')`，我们跟在人格后缀之后。
//   硬编码 10250 在官方调整过那张表的时候就会插错地方。

import { VARIABLE_NAME } from './settings.js';

/** 段的名字。加 external: 前缀，免得跟官方的段重名。 */
export const SECTION_NAME = 'external:dsh-usage-aggregator-effort';

/** 段落在人格后缀之后留出的间隔。 */
const ORDER_GAP = 50;

/**
 * 算这个段该排在第几。
 *
 * @param {object} systemPrompt 宿主的 systemPrompt 服务。
 * @returns {number} 排序值。
 */
export function sectionOrder(systemPrompt) {
  try {
    const base = systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX');
    if (Number.isFinite(base)) return base + ORDER_GAP;
  } catch {
    /* 这个宿主没有具名排序，退回硬编码值 */
  }
  return 10200 + ORDER_GAP;
}

/**
 * 这一段该显示什么。
 *
 * 全程包在 try 里：提示词装配器里抛错会把整个会话带下去，而这里的每一个
 * 输入都可能缺失（诊断用的装配没有 agent，没有 agent 就没有会话）。
 *
 * @param {object} context 装配上下文。
 * @param {object} ops 操作层。
 * @returns {string} 要注入的文本；不该注入时是空串。
 */
export function injectText(context, ops) {
  try {
    const agent = context !== null && context !== undefined ? context.agent : undefined;
    if (agent === undefined || agent === null) return '';
    if (!ops.shouldInject(agent)) return '';
    const notice = ops.settings().notice;
    return typeof notice === 'string' ? notice : '';
  } catch {
    return '';
  }
}

/**
 * 登记提示词段与提示词变量。
 *
 * systemPrompt 走**可选注入**：没有这个服务的 profile（例如纯工具组合）里
 * 这一块整体不生效，插件照样加载。
 *
 * @param {object} ctx 插件上下文。
 * @param {object} ops 操作层。
 */
export function installPrompt(ctx, ops) {
  ctx.inject(['systemPrompt'], (scope) => {
    const registry = scope.systemPrompt;
    if (registry === null || registry === undefined || typeof registry.section !== 'function') {
      // 服务在但形状不对 —— 记一条，别让整个插件 entry 失败（那会让整页
      // "Failed to load plugins"，牵连别的功能）。
      console.error('[dsh-usage-aggregator/effort] systemPrompt 服务不可用，深度模式的提示词不会注入');
      return;
    }
    const order = sectionOrder(registry);
    scope.effect(
      () => {
        try {
          return registry.section({
            name: SECTION_NAME,
            order: order,
            text: (context) => injectText(context, ops),
            interpolate: false,
          });
        } catch (error) {
          console.error(`[dsh-usage-aggregator/effort] 注册提示词段失败：${error?.message ?? String(error)}`);
          return () => {};
        }
      },
      'dsh-usage-aggregator: effort prompt section',
    );
    if (typeof registry.variable !== 'function') return;
    scope.effect(
      () => {
        try {
          return registry.variable(VARIABLE_NAME, (context) => {
            const text = injectText(context, ops);
            return text === '' ? undefined : text;
          });
        } catch (error) {
          console.error(`[dsh-usage-aggregator/effort] 注册提示词变量失败：${error?.message ?? String(error)}`);
          return () => {};
        }
      },
      'dsh-usage-aggregator: effort prompt variable',
    );
  });
}

/**
 * 降档自关的兜底。
 *
 * 客户端在切档位时会立刻把开关关掉 —— 那是**用户看得见**的那一步。这条是
 * 兜底：Agent 自己改了档位、或者会话没有打开输入框时，客户端那一侧压根不会
 * 触发，这里保证「记着开启、实际已经不在那一档」的状态不会一直挂着。
 *
 * 用请求真正生效的档位（agent/request 拿到的 LlmCallConfig）来判，而不是
 * 会话里记着的那一档：前者是**这一次请求**用的档位。
 *
 * @param {object} ctx 插件上下文。
 * @param {object} ops 操作层。
 */
export function installEffortWatch(ctx, ops) {
  ctx.on('agent/request', async (request, next) => {
    const config = await next();
    try {
      const agent = request !== null && request !== undefined ? request.agent : undefined;
      const effort = config !== null && config !== undefined ? config.reasoningEffort : undefined;
      await ops.syncEffort(agent, typeof effort === 'string' ? effort : null);
    } catch (error) {
      // 记账失败绝不能影响这一次请求。
      console.error(`[dsh-usage-aggregator/effort] 降档自关失败：${error?.message ?? String(error)}`);
    }
    return config;
  });
}
