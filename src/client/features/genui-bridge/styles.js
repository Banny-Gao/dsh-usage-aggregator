// src/client/features/genui-bridge/styles.js
//
// 卡片桥接的样式：只用 --dsw-alias-* 主题 token，浅色/深色跟随宿主。

import { h } from '../../runtime.js';

const STYLE_ID = 'dsh-usage-aggregator-genui-bridge-style';

const CSS = [
  '.dgb-root{display:flex;flex-direction:column;gap:14px;font-size:13px;line-height:1.6;color:var(--dsw-alias-label-primary);}',
  '.dgb-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px 16px;flex-wrap:wrap;}',
  '.dgb-headtext{flex:1 1 auto;min-width:0;}',
  '.dgb-title{margin:0;font-size:16px;font-weight:600;}',
  '.dgb-sub{margin:4px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary);max-width:78ch;}',
  '.dgb-card-box{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:12px 14px;display:flex;flex-direction:column;gap:8px;}',
  '.dgb-card-title{margin:0;font-size:13px;font-weight:600;}',
  '.dgb-kv{display:flex;flex-wrap:wrap;gap:6px 16px;font-size:12px;color:var(--dsw-alias-label-secondary);}',
  '.dgb-kv b{color:var(--dsw-alias-label-primary);font-weight:600;}',
  '.dgb-badge{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;font-size:11px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);}',
  '.dgb-badge.is-ok{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 16%,transparent);color:var(--dsw-alias-state-success-primary);}',
  '.dgb-badge.is-warn{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 18%,transparent);color:var(--dsw-alias-state-warn-primary);}',
  '.dgb-badge.is-err{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 14%,transparent);color:var(--dsw-alias-state-error-primary);}',
  '.dgb-check{display:inline-flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;}',
  '.dgb-check input{accent-color:var(--dsw-alias-brand-primary);}',
  '.dgb-btn{display:inline-flex;align-items:center;gap:6px;padding:5px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer;}',
  '.dgb-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);}',
  '.dgb-btn:disabled{opacity:.5;cursor:not-allowed;}',
  '.dgb-row{display:flex;align-items:center;gap:8px;}',
  '.dgb-row-wrap{flex-wrap:wrap;}',
  '.dgb-banner{padding:10px 12px;border-radius:10px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);font-size:12px;}',
  '.dgb-banner.is-err{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,var(--dsw-alias-bg-layer-1));border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 35%,transparent);}',
  '.dgb-notes{margin:0;padding-left:18px;font-size:12px;color:var(--dsw-alias-label-secondary);display:flex;flex-direction:column;gap:4px;}',
  // 会话里卡片的兜底样式（运行时载入失败 / 生成中）
  '.dgb-card-fallback{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:10px;border:1px dashed var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);font-size:12px;}',
  '.dgb-card-fallback-text{color:var(--dsw-alias-label-secondary);}',
  '.dgb-card-code{margin:0;max-height:240px;overflow:auto;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;white-space:pre-wrap;overflow-wrap:anywhere;}',
  // 卡片外面那层气泡「让位」。
  //
  // 实测 DOM 结构（DevTools）：
  //     .bt-msg > .bt-msg-line > .bt-bubble > dsh-genui-card.dgb-card
  // 走 markdown 桥接时，ds-bot 已经把卡片包进了它自己的气泡：底色、12px 圆角、
  // 7px 12px 内边距都由 `.bt-bubble` 提供。卡片自己也要画一套，就叠成双层。
  //
  // 所以气泡里**装着卡片**时让外层气泡把表面让掉，只由卡片自己画。
  // 关键约束：`.bt-bubble` 是 ds-bot **所有**消息共用的类（client.js 里每条
  // assistant 消息都是 .bt-msg > .bt-msg-line > .bt-bubble），所以这条规则必须
  // 挂在一个只由卡片自己加上的类 `.dgb-flat` 上（由 card.js 在挂载时加到最近的
  // 气泡、卸载时摘掉）。直接写裸 `.bt-bubble` 会连普通消息的底色与内边距一起
  // 清零 —— 整个内容区都会跟着变样。
  '.bt-bubble.dgb-flat{background:transparent!important;padding:0!important;border:0!important;box-shadow:none!important;}',
  '[data-dsh-genui-bridge="cards"]{display:flex;flex-direction:column;gap:8px;background:transparent;}',
  '[data-dsh-genui-bridge="cards"] dsh-genui-card{display:block;margin:0;background:transparent;'
    + '--tr-bubble-content-bg:transparent;'
    + '--tr-container-bg-default:transparent;'
    + '--tr-bubble-content-border:0;'
    + '--tr-bubble-content-border-radius:0;'
    + '--tr-bubble-content-box-shadow:none;'
    + '--tr-bubble-content-padding:0;'
    + '--tr-bubble-content-items-gap:10px;'
    + '--tr-bubble-text-color:var(--bt-ink, var(--dsw-alias-label-primary));'
    + '--tr-bubble-text-font-size:var(--bt-content-fs, 14px);'
    + '--tr-bubble-text-line-height:var(--bt-line-height, calc(var(--bt-content-fs, 14px) + 10px));'
    + '--tr-bubble-max-width:100%;'
    + '--tr-bubble-gap:8px;'
    + '--tr-bubble-list-gap:8px;}',
  '.dgb-plain-fallback{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;}',
  // 被折叠的正文补出来的那几段（在卡片之后，见 card.js 的 CardSequence）。
  '.dgb-card-text{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;font-size:inherit;line-height:inherit;color:inherit;}',
  '.dgb-trace{font-size:11px;line-height:1.4;color:var(--dsw-alias-state-warn-primary);opacity:.75;margin-bottom:2px;}',
].join('\n');

/**
 * 样式组件。
 *
 * @returns {object} React 元素。
 */
export function Styles() {
  return h('style', { 'data-dsh-usage-aggregator': STYLE_ID, dangerouslySetInnerHTML: { __html: CSS } });
}