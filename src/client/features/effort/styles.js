// src/client/features/effort/styles.js
//
// 「推理档位」的样式。
//
// 只用 --dsw-alias-* 主题 token —— 浅色/深色两边都跟着宿主走，不写死颜色。
//
// ⚠️ 样式随组件渲染（每个挂了样式的组件自带一份 <Styles/>），不往 document.head 里塞。
//
// 面板的落点说明：徽标在输入框右侧的槽位（conversation.input.right），面板在
// 输入框上方的槽位（conversation.input.dock）。分开是因为输入框卡片是
// **docked** 的（贴底），卡片里的固定定位浮层会相对卡片而不是相对视口 —
// 面板放卡片外、走正常文档流，位置由布局本身决定，不用量坐标。

import { h } from '../../runtime.js';

const CSS = [
  // ── 徽标（输入框右侧工具行里的一枚小按钮）────────────────────────────
  '.dsh-ef-badge{display:inline-flex;align-items:center;gap:4px;flex:none;box-sizing:border-box;height:24px;padding:0 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;line-height:1;cursor:pointer;white-space:nowrap;}',
  '.dsh-ef-badge:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}',
  '.dsh-ef-badge.is-on{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);}',
  '.dsh-ef-badge-dot{flex:none;width:5px;height:5px;border-radius:50%;background:currentColor;opacity:.75;}',
  // ── 面板（输入框上方的整行区里，右对齐到徽标下方）────────────────────
  '.dsh-ef-wrap{position:relative;width:100%;max-width:var(--dsh-composer-card-max-width);margin:0 auto;}',
  '.dsh-ef-panel{position:absolute;right:0;bottom:calc(100% + 6px);box-sizing:border-box;width:264px;max-width:min(264px,calc(100vw - 32px));display:flex;flex-direction:column;gap:8px;padding:10px;border-radius:10px;background:var(--dsw-alias-bg-overlay);border:1px solid var(--dsw-alias-border-l2);box-shadow:0 8px 24px rgba(0,0,0,.18);z-index:20;}',
  '.dsh-ef-head{display:flex;align-items:center;gap:8px;}',
  '.dsh-ef-title{flex:1 1 auto;min-width:0;font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary);}',
  '.dsh-ef-close{flex:0 0 auto;width:18px;height:18px;padding:0;border:none;border-radius:50%;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:14px;line-height:1;cursor:pointer;}',
  '.dsh-ef-close:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}',
  '.dsh-ef-section{display:flex;flex-direction:column;gap:4px;}',
  '.dsh-ef-label{font-size:10px;font-weight:600;color:var(--dsw-alias-label-tertiary);}',
  // ── 档位列表 ─────────────────────────────────────────────────────────
  '.dsh-ef-list{display:flex;flex-direction:column;gap:2px;max-height:min(220px,40vh);overflow-y:auto;}',
  '.dsh-ef-row{display:flex;align-items:center;gap:8px;width:100%;text-align:left;padding:5px 8px;border-radius:8px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:1.4;cursor:pointer;}',
  '.dsh-ef-row:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);}',
  '.dsh-ef-row.is-on{background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-brand-primary);}',
  '.dsh-ef-row:disabled{opacity:.5;cursor:default;}',
  '.dsh-ef-row-name{flex:0 0 auto;font-weight:600;}',
  '.dsh-ef-row-desc{flex:1 1 auto;min-width:0;color:var(--dsw-alias-label-tertiary);font-size:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
  // ── 深度模式开关 ─────────────────────────────────────────────────────
  '.dsh-ef-deep{display:flex;align-items:flex-start;gap:8px;padding:8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);}',
  '.dsh-ef-deep.is-off{opacity:.6;}',
  '.dsh-ef-switch{flex:none;width:30px;height:17px;padding:0;border:none;border-radius:999px;background:var(--dsw-alias-border-l3);cursor:pointer;position:relative;transition:background .16s ease;}',
  '.dsh-ef-switch.is-on{background:var(--dsw-alias-brand-primary);}',
  '.dsh-ef-switch:disabled{cursor:default;opacity:.6;}',
  '.dsh-ef-knob{position:absolute;top:2px;left:2px;width:13px;height:13px;border-radius:50%;background:#fff;transition:transform .16s ease;}',
  '.dsh-ef-switch.is-on .dsh-ef-knob{transform:translateX(13px);}',
  '.dsh-ef-deep-text{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:2px;}',
  '.dsh-ef-deep-name{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary);}',
  '.dsh-ef-deep-hint{font-size:10px;line-height:1.5;color:var(--dsw-alias-label-tertiary);}',
  '.dsh-ef-error{font-size:11px;line-height:1.5;color:var(--dsw-alias-state-error-primary);}',
  '.dsh-ef-hint{font-size:11px;line-height:1.6;color:var(--dsw-alias-label-tertiary);}',
  // ── 设置页 ───────────────────────────────────────────────────────────
  '.dsh-ef-page{display:flex;flex-direction:column;gap:14px;font-size:13px;line-height:1.6;color:var(--dsw-alias-label-primary);}',
  '.dsh-ef-page h3{margin:0;font-size:14px;font-weight:600;}',
  '.dsh-ef-page p{margin:0;color:var(--dsw-alias-label-secondary);}',
  '.dsh-ef-field{display:flex;flex-direction:column;gap:4px;}',
  '.dsh-ef-field-label{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary);}',
  '.dsh-ef-field-hint{font-size:11px;line-height:1.6;color:var(--dsw-alias-label-tertiary);}',
  '.dsh-ef-actions{display:flex;align-items:center;gap:8px;}',
  '.dsh-ef-status{font-size:11px;color:var(--dsw-alias-label-secondary);}',
  '.dsh-ef-status.is-error{color:var(--dsw-alias-state-error-primary);}',
  '.dsh-ef-textarea{box-sizing:border-box;width:100%;padding:8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:1.6;resize:vertical;}',
  '.dsh-ef-textarea:focus{outline:none;border-color:var(--dsw-alias-brand-primary);}',
  '.dsh-ef-button{height:26px;padding:0 12px;border-radius:8px;border:1px solid var(--dsw-alias-brand-primary);background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-foreground);font:inherit;font-size:12px;cursor:pointer;}',
  '.dsh-ef-button:disabled{opacity:.6;cursor:default;}',
];

/**
 * 样式组件。
 *
 * @returns {object} React 元素。
 */
export function Styles() {
  return h('style', { dangerouslySetInnerHTML: { __html: CSS.join('\n') } });
}
