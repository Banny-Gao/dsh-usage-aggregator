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
  // 卡片必须「让位」给外层气泡。
  //
  // 实测 DOM 结构（DevTools）：
  //     .bt-msg > .bt-msg-line > .bt-bubble > dsh-genui-card.dgb-card
  // 也就是说 ds-bot **已经**把我们的内容包进了它自己的气泡里 ——
  // 底色、12px 圆角、7px 12px 内边距都由 `.bt-bubble` 提供。
  //
  // 早先我在子元素上又铺了一套（底色 + 圆角 + 内边距），于是双层叠加：
  // 白底套白底、内边距 7px 套 7px、圆角套圆角 —— 就是看到的「丑陋背景」。
  //
  // 所以这里把 genui 自己的气泡外壳参数全部归零，只让外层 `.bt-bubble` 画：
  //   --tr-bubble-content-bg / -border-radius / -padding / -border / -box-shadow
  // 文字颜色与字号仍对齐气泡，保证排版一致。
  // ds-bot 会把我们的内容包进 `.bt-bubble`（DevTools：.bt-bubble > slot > 我们的容器）。
  // 那个气泡自带 background 与 padding:7px 12px —— 对「一句话气泡」合适，对卡片就是
  // 多出来一圈底和内缩。这里只在**气泡里装着卡片**时把它让掉，普通消息不受影响。
  // 直接落 .bt-bubble（`:has()` 那版实测没匹配上 —— 内容经 <slot> 投影进来，
  // 选择器套不进去）。按用户要求：气泡这一侧不再画底、不再留内边距，
  // 让卡片自己成为唯一的表面。ds-bot 的规则在样式表里，我们这条带 important，压得住。
  '.bt-bubble{background:transparent!important;padding:0!important;border:0!important;box-shadow:none!important;}',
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