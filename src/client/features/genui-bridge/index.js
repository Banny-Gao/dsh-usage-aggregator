// src/client/features/genui-bridge/index.js
//
// 「卡片桥接」功能在聚合插件里的入口。
//
// 做的事只有一件：以 -200 注册 `conversation.chat.node/assistant-step`，然后**转交**：
// 正文里有 schemaJson 卡片的消息交给自己注册了 -1 的 dsh-genui，其余消息原样交给
// ds-bot 的 -100。这样 Bot 的日常样子不变，只有带卡片的那些消息走 genui 那一行。
//
// 为什么要 apply 里就装、而不是等用户打开设置页：卡片要在**会话里**出现，用户不会
// 为了看卡片先来设置页。apply 时按 localStorage 里的开关装一次（默认开）。

import { h } from '../../runtime.js';
import { NS, zh, en } from './i18n.js';
import { installDelegate, uninstallDelegate } from './delegate.js';
import { installMarkdownBridge, uninstallMarkdownBridge } from './markdown-bridge.js';
import { GenuiBridgePanel, readEnabled } from './panel.js';

/**
 * 功能元信息。
 *
 * namespace 'pcGenuiBridge'；hubOrder 90（第九个页签）；hubTabKey 'tabGenui'
 * 指向聚合页字典里的标签。
 */
export const meta = { id: 'genuiBridge', namespace: NS, hubOrder: 90, hubTabKey: 'tabGenui' };

/** 完整字典。 */
export const dictionaries = { zh, en };

/**
 * 装配本功能。
 *
 * 不注册槽位：本功能接管的是别人 markdown 渲染链里的一个导出，没有自己的落点。
 *
 * @param {object} ctx 插件上下文。
 * @param {Function} t 本功能命名空间的 translator。
 * @returns {void}
 */
export function apply(ctx, t) {
  // 不读 ctx 的服务：包装 markdown 不需要任何 Cordis 服务。
  void ctx;
  void t;
  // 兜一层：装配阶段抛出会让整个插件加载失败（所有页签一起消失）。
  try {
    if (readEnabled()) {
      // 两条通路互补：槽位委托覆盖走 chat flow 的视图；markdown 桥接覆盖
      // ds-bot 自己的群聊气泡（它直接调 primitives.MarkdownText）。
      installDelegate(ctx);
      installMarkdownBridge();
    } else {
      uninstallDelegate();
      uninstallMarkdownBridge();
    }
  } catch (error) {
    console.error('[dsh-usage-aggregator/genui-bridge] apply failed', error);
  }
}

/**
 * 聚合设置页里本功能的视图。
 *
 * @param {{t: Function, ctx: object}} props 属性。
 * @returns {object} React 元素。
 */
export const HubView = (props) => h(GenuiBridgePanel, props);