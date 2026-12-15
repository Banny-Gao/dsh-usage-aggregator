// src/client/features/expert/styles.js
//
// 「持久专家」的样式。
//
// 只用 --dsw-alias-* 主题 token —— 浅色/深色两边都跟着宿主走，不写死颜色。
// ⚠️ 样式随组件渲染（每个挂了样式的组件自带一份 <Styles/>），不往 document.head 里塞。

import { h } from '../../runtime.js';

const CSS = [
  '.dsh-ex{display:flex;flex-direction:column;gap:12px;font:inherit;}',
  '.dsh-ex-head{display:flex;align-items:center;gap:8px;}',
  '.dsh-ex-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);}',
  '.dsh-ex-body{display:flex;gap:14px;align-items:flex-start;}',
  '.dsh-ex-list{flex:none;width:196px;display:flex;flex-direction:column;gap:4px;}',
  '.dsh-ex-item{display:flex;flex-direction:column;gap:2px;padding:7px 9px;border-radius:8px;border:1px solid transparent;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;}',
  '.dsh-ex-item:hover{background:var(--dsw-alias-interactive-bg-hover);}',
  '.dsh-ex-item.is-on{border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-elevated);}',
  '.dsh-ex-item-name{font-size:12px;color:var(--dsw-alias-label-primary);}',
  '.dsh-ex-item-meta{font-size:11px;color:var(--dsw-alias-label-tertiary);}',
  '.dsh-ex-detail{flex:1;min-width:0;display:flex;flex-direction:column;gap:10px;}',
  '.dsh-ex-field{display:flex;flex-direction:column;gap:4px;}',
  '.dsh-ex-label{font-size:12px;color:var(--dsw-alias-label-secondary);}',
  '.dsh-ex-hint{font-size:11px;color:var(--dsw-alias-label-tertiary);}',
  '.dsh-ex-input,.dsh-ex-textarea,.dsh-ex-select{box-sizing:border-box;width:100%;padding:6px 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;}',
  '.dsh-ex-textarea{min-height:76px;resize:vertical;line-height:1.5;}',
  '.dsh-ex-row{display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap;}',
  '.dsh-ex-btn{display:inline-flex;align-items:center;gap:4px;height:26px;padding:0 10px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer;white-space:nowrap;}',
  '.dsh-ex-btn:hover{background:var(--dsw-alias-interactive-bg-hover);}',
  '.dsh-ex-btn.is-primary{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);}',
  '.dsh-ex-btn.is-danger{color:var(--dsw-alias-label-danger, var(--dsw-alias-label-secondary));}',
  '.dsh-ex-btn[disabled]{opacity:.5;cursor:not-allowed;}',
  '.dsh-ex-switch{display:flex;align-items:center;gap:8px;}',
  '.dsh-ex-knob{position:relative;flex:none;width:30px;height:17px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:transparent;cursor:pointer;padding:0;}',
  '.dsh-ex-knob.is-on{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);}',
  '.dsh-ex-knob::after{content:"";position:absolute;top:2px;left:2px;width:11px;height:11px;border-radius:50%;background:var(--dsw-alias-label-tertiary);transition:left .12s ease;}',
  '.dsh-ex-knob.is-on::after{left:15px;background:var(--dsw-alias-bg-base);}',
  '.dsh-ex-memory{display:flex;flex-direction:column;gap:4px;max-height:180px;overflow:auto;}',
  '.dsh-ex-memory-item{display:flex;gap:8px;align-items:flex-start;padding:5px 7px;border-radius:6px;background:var(--dsw-alias-bg-elevated);font-size:12px;line-height:1.5;}',
  '.dsh-ex-memory-text{flex:1;min-width:0;white-space:pre-wrap;word-break:break-word;color:var(--dsw-alias-label-primary);}',
  '.dsh-ex-memory-kind{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary);}',
  '.dsh-ex-empty{padding:18px 0;font-size:12px;color:var(--dsw-alias-label-tertiary);}',
  '.dsh-ex-err{font-size:12px;color:var(--dsw-alias-label-danger, var(--dsw-alias-label-primary));}',
  '.dsh-ex-ok{font-size:12px;color:var(--dsw-alias-label-secondary);}',
  '.dsh-ex-actions{display:flex;gap:8px;justify-content:flex-end;}',
];

/**
 * 样式表。
 *
 * @returns {object} React 元素。
 */
export function Styles() {
  return h('style', { 'data-dsh-expert': '' }, CSS.join('\n'));
}
