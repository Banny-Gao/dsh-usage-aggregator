// src/client/features/sync/index.js
//
// 「DS Bot 同步」功能在聚合插件里的入口。
//
// 这里是**功能契约**的实现（见 ARCHITECTURE.md §5.1）：
//   meta         { id, namespace, hubOrder, hubTabKey }
//   dictionaries { zh, en }
//   apply(ctx, t)
//   HubView(props)
//
// 本功能只占聚合设置页里的**一个页签**，不注册任何槽位 —— 同步没有「页面上
// 常驻的入口」这种形态：它是一次性动作，放进设置页比塞进输入框或悬浮栏更合适。
// apply 因此是空实现，但它必须存在：装配层按契约调用，少了这个导出会在加载时抛错。

import { h } from '../../runtime.js';
import { NS, zh, en } from './i18n.js';
import { SyncPanel } from './panel.js';

/**
 * 功能元信息。
 *
 * namespace 'pcSync' —— 新功能，取一个不会与别的包撞的名字。
 * hubOrder 80 —— 聚合页里排第八（主题 10 / 用量 20 / 插件更新 30 / 加速 40 /
 * AI 补全 50 / 钉钉 60 / 推理档位 70）。
 * hubTabKey 'tabSync' —— 页签标签在聚合页自己的字典里（src/client/hub/i18n.js）。
 */
export const meta = { id: 'sync', namespace: NS, hubOrder: 80, hubTabKey: 'tabSync' };

/** 完整字典。聚合入口拿它注册 locale 命名空间。 */
export const dictionaries = { zh, en };

/**
 * 装配本功能。
 *
 * 不注册槽位：本功能只有一个页签视图（见 HubView），没有常驻页面的入口。
 *
 * @param {object} ctx 插件上下文。
 * @param {Function} t 本功能命名空间的 translator。
 * @returns {void}
 */
export function apply(ctx, t) {
  // 有意为空。保留参数是为了与契约签名一致，注释说明原因而不是删掉参数。
  void ctx;
  void t;
}

/**
 * 聚合设置页里本功能的视图。
 *
 * @param {{t: Function, ctx: object}} props 属性。
 * @returns {object} React 元素。
 */
export const HubView = (props) => h(SyncPanel, props);