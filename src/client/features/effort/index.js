// src/client/features/effort/index.js
//
// 「推理档位」功能在聚合插件里的入口。
//
// 这里是**功能契约**的实现（见 ARCHITECTURE.md §5.1）：
//   meta         { id, namespace, hubOrder, hubTabKey }
//   dictionaries { zh, en }
//   apply(ctx, t)
//   HubView(props)
//
// 两个落点：
//   · conversation.input.right —— 输入框右侧的**档位徽标**（显示当前档位，
//                                 点一下打开面板）；
//   · conversation.input.dock  —— 输入框上方的**面板**（档位清单 + 深度模式
//                                 开关）。面板不在输入框卡片里：卡片是 docked
//                                 的（贴底），卡片里的浮层位置算不准。
//
// **不碰官方的档位选择器**：官方模型菜单里已经有「推理等级」那一行与它的
// 子面板，本功能不替换、不猴补丁（官方文档明令不许读别人的 DOM 来定位）。
// 本功能做的是官方没有的两件事：平时就能看见当前在哪一档，以及最高档时的
// 「深度模式」。
//
// ⚠️ 模块顶层不要调用 h(...)：共享 runtime 的 React 要等聚合入口的 factory 里
//   installRuntime(require) 之后才就绪。顶层只声明函数与常量。

import { h } from '../../runtime.js';
import { NS, zh, en } from './i18n.js';
import { EffortBadge } from './badge.js';
import { EffortPanel } from './panel.js';
import { EffortSettings } from './settings.js';

/**
 * 功能元信息。
 *
 * namespace 'pcEffort' —— 新功能，取一个不会与别的包撞的名字。
 * hubOrder 70 —— 聚合页里排第七（主题 10 / 用量 20 / 插件更新 30 / 加速 40 /
 * AI 补全 50 / 钉钉 60）。
 * hubTabKey 'tabEffort' —— 页签标签在聚合页自己的字典里。
 */
export const meta = { id: 'effort', namespace: NS, hubOrder: 70, hubTabKey: 'tabEffort' };

/** 完整字典。聚合入口拿它注册 locale 命名空间。 */
export const dictionaries = { zh, en };

/**
 * 装配本功能。
 *
 * @param {object} ctx 插件上下文。
 * @param {Function} t 本功能命名空间的 translator。
 */
export function apply(ctx, t) {
  const translator = typeof t === 'function' ? t : (key) => (zh[key] !== undefined ? zh[key] : key);

  // modelDirectories（模型目录服务）是**可选注入**：没有它的 profile 里没有
  // 模型选择器，也就没有档位可读，这一块整体不生效，插件照样加载。
  //
  // remote / remote.session 也要一起声明：模型目录的解析跟着**调用方 ctx**
  // 走，少声明这两个服务时，目录会在「会话作用域尚未就绪」时长期解析失败 →
  // 档位清单一直是空的 → 徽标永远显示不出来。
  ctx.inject(['sessions', 'modelDirectories', 'remote', 'remote.session'], function (scope) {
    // 输入框右侧：档位徽标。
    //
    // ⚠️ 槽位用 ctx.slots 登记（slots 是客户端的**硬** inject，本来就能直接
    //    拿），可选服务才从 scope 上取 —— 与本包其它功能同一个写法。
    const disposeBadge = ctx.slots.inject('conversation.input.right', function () {
      return ctx.slots.register(
        {
          name: 'conversation.input.right',
          id: 'axzo-effort-badge',
          order: 60,
        },
        function (slotProps) {
          const props = slotProps !== undefined && slotProps !== null ? slotProps : {};
          return h(EffortBadge, {
            t: translator,
            sessionId: typeof props.sessionId === 'string' ? props.sessionId : '',
            ctx: scope,
          });
        },
      );
    });

    // 输入框上方：档位面板。
    const disposePanel = ctx.slots.inject('conversation.input.dock', function () {
      return ctx.slots.register(
        {
          name: 'conversation.input.dock',
          id: 'axzo-effort-panel',
          order: 30,
        },
        function (slotProps) {
          const props = slotProps !== undefined && slotProps !== null ? slotProps : {};
          return h(EffortPanel, {
            t: translator,
            sessionId: typeof props.sessionId === 'string' ? props.sessionId : '',
            ctx: scope,
          });
        },
      );
    });

    return function () {
      if (typeof disposeBadge === 'function') disposeBadge();
      if (typeof disposePanel === 'function') disposePanel();
    };
  });
}

/**
 * 聚合设置页里本功能的视图。
 *
 * @param {{t: Function}} props 属性。
 * @returns {object} React 元素。
 */
export const HubView = (props) => h(EffortSettings, props);

/**
 * 离线渲染自检用（scripts/ui-check-effort.mjs）：把组件暴露出来，好在没有
 * 浏览器的环境里用 react-dom/server 真渲染一遍，抓「组件一渲染就崩」这类只在
 * 页面上才暴露的问题。运行时不受影响。
 */
export const __ui = {
  EffortBadge: EffortBadge,
  EffortPanel: EffortPanel,
  EffortSettings: EffortSettings,
  zh: zh,
  en: en,
};
