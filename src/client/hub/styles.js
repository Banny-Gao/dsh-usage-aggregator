// src/client/hub/styles.js
//
// 聚合设置页的样式。
//
// 只用 --dsw-alias-* 主题 token（不写死颜色），浅色/深色两边都跟着宿主走。
// 样式随组件渲染、卸载时一起消失（不往 document.head 里塞）。

import { h } from '../runtime.js';

export const CSS = `
.dua-hub{display:flex;flex-direction:column;gap:14px;min-width:0;}
.dua-hub-tabs{display:flex;flex-wrap:wrap;gap:6px;align-items:center;}
.dua-hub-tab{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:500;line-height:1;padding:7px 12px;border-radius:999px;cursor:pointer;transition:background .15s ease,border-color .15s ease,color .15s ease;}
.dua-hub-tab:hover{background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l3);color:var(--dsw-alias-label-primary);}
.dua-hub-tab:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;}
/* 选中态：不要色块，只用「品牌色描边 + 品牌色文字 + 加粗」表达。 */
.dua-hub-tab-active{background:transparent;border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);font-weight:700;}
.dua-hub-tab-active:hover{background:transparent;border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);}
.dua-hub-body{min-width:0;}
.dua-hub-hint{font-size:12px;color:var(--dsw-alias-label-tertiary);margin:0;}
/* ── 主面板形态（侧栏 Aggregator 整页）──────────────────────────────
   设置页里这些类不生效：那边由设置外壳给内边距，重复加会双层留白。 */
.dua-hub-page{box-sizing:border-box;height:100%;overflow:auto;padding:20px 28px 48px;background:var(--dsw-alias-bg-base);}
.dua-hub-page-inner{display:flex;flex-direction:column;gap:16px;width:100%;max-width:1040px;margin:0 auto;}
.dua-hub-page-head{display:flex;align-items:baseline;gap:12px;min-width:0;}
.dua-hub-page-title{margin:0;font-size:18px;font-weight:650;line-height:1.3;color:var(--dsw-alias-label-primary);}
.dua-hub-page-meta{font-size:11px;color:var(--dsw-alias-label-tertiary);}
/* 页签吸顶：整页滚动时还能换页签 */
.dua-hub-page .dua-hub-tabs{position:sticky;top:0;z-index:2;padding:8px 0 10px;background:var(--dsw-alias-bg-base);border-bottom:1px solid var(--dsw-alias-border-l2);}
`;

/**
 * 样式组件：把 CSS 渲染成一个 <style>，随组件树卸载。
 *
 * @returns {object} React 元素。
 */
export function Styles() {
  return h('style', { dangerouslySetInnerHTML: { __html: CSS } });
}
