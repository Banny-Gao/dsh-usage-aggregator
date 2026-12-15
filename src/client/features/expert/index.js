// src/client/features/expert/index.js
//
// 「持久专家」在聚合插件里的入口。
//
// 这里是**功能契约**的实现（见 ARCHITECTURE.md §5.1）：
//   meta         { id, namespace, hubOrder, hubTabKey }
//   dictionaries { zh, en }
//   apply(ctx, t)
//   HubView(props)
//
// 落点只有一个：**聚合设置页的一个页签**。专家的创建与管理是低频操作，
// 不放输入框旁（那里已经有补全与档位），也不另开一个设置入口
// （那会破坏 ADR 0004「设置面板只占一个入口」）。
//
// apply 是空实现：本功能没有会话级槽位，也没有定时器 —— 数据只在页签打开时拉。
//
// ⚠️ 模块顶层不要调用 h(...)：共享 runtime 的 React 要等聚合入口的 factory 里
//   installRuntime(require) 之后才就绪。顶层只声明函数与常量。

import { h } from '../../runtime.js';
import { NS, zh, en } from './i18n.js';
import { ExpertSettings } from './settings.js';
import { createMentionSource, invalidateMentionCache } from './mention.js';

/**
 * 功能元信息。
 *
 * namespace 'pcExpert' —— 新功能，取一个不会与别的包撞的名字。
 * hubOrder 80 —— 聚合页里排第八（主题 10 / 用量 20 / 插件更新 30 / 加速 40 /
 * AI 补全 50 / 钉钉 60 / 推理档位 70）。
 * hubTabKey 'tabExpert' —— 页签标签在聚合页自己的字典里。
 */
export const meta = { id: 'expert', namespace: NS, hubOrder: 80, hubTabKey: 'tabExpert' };

/** 完整字典。聚合入口拿它注册 locale 命名空间。 */
export const dictionaries = { zh, en };

/**
 * 装配本功能。
 *
 * 只做一件事：把专家注册进 `@` 菜单。没有会话级槽位，也不起定时器。
 *
 * ⚠️ `inputTriggers` 走 `ctx.inject` 的可选注入：没有这条管线的宿主里，
 *   本功能只是不出现 `@` 分组，插件照常加载。
 *
 * @param {object} ctx 插件上下文。
 * @param {Function} t 本功能命名空间的 translator。
 */
export function apply(ctx, t) {
  const translator = typeof t === 'function' ? t : (key) => key;
  ctx.inject(['inputTriggers'], (scope) => {
    const service = scope.inputTriggers;
    if (service === null || service === undefined || typeof service.registerSource !== 'function') {
      return () => {};
    }
    const source = createMentionSource(translator);
    return ctx.effect(() => service.registerSource(source), 'dsh-usage-aggregator: expert @ source');
  });
}

/**
 * 聚合设置页里本功能的视图。
 *
 * @param {{t: Function, ctx: object}} props 属性。
 * @returns {object} React 元素。
 */
export const HubView = (props) => h(ExpertSettings, props);

/**
 * 离线渲染自检用（scripts/ui-check-expert.mjs）：把组件暴露出来，好在没有
 * 浏览器的环境里用 react-dom/server 真渲染一遍，抓「组件一渲染就崩」这类只在
 * 页面上才暴露的问题。运行时不受影响。
 */
export const __ui = {
  ExpertSettings: ExpertSettings,
  createMentionSource: createMentionSource,
  invalidateMentionCache: invalidateMentionCache,
  zh: zh,
  en: en,
};
