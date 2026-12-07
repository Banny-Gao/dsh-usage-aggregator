// src/client/features/sync/styles.js
//
// 同步面板的样式。
//
// 只用 --dsw-alias-* 主题 token：浅色/深色两边都跟着宿主走，不写死任何颜色值。
// 样式随组件渲染（<style> 在组件树里），卸载时一起消失，不往 document.head 里塞。

import { h } from '../../runtime.js';

/** <style> 元素的 data-* 标记值。 */
const STYLE_ID = 'dsh-usage-aggregator-sync-style';

const CSS = [
  '.dps-root{display:flex;flex-direction:column;gap:14px;font-size:13px;line-height:1.6;color:var(--dsw-alias-label-primary);}',
  '.dps-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px 16px;flex-wrap:wrap;}',
  '.dps-headtext{flex:1 1 auto;min-width:0;}',
  '.dps-title{margin:0;font-size:16px;font-weight:600;}',
  '.dps-sub{margin:4px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary);max-width:78ch;}',
  '.dps-head-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:flex-end;}',

  '.dps-card{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:12px 14px;display:flex;flex-direction:column;gap:10px;}',
  '.dps-card-title{margin:0;font-size:13px;font-weight:600;}',
  '.dps-card-hint{margin:0;font-size:11px;color:var(--dsw-alias-label-secondary);}',

  '.dps-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px 14px;}',
  '.dps-field{display:flex;flex-direction:column;gap:3px;min-width:0;}',
  '.dps-label{font-size:11px;color:var(--dsw-alias-label-secondary);}',
  '.dps-input{width:100%;box-sizing:border-box;padding:5px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;}',
  '.dps-input:disabled{opacity:.6;}',
  '.dps-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;}',

  '.dps-kv{display:flex;flex-wrap:wrap;gap:6px 16px;font-size:12px;color:var(--dsw-alias-label-secondary);}',
  '.dps-kv b{color:var(--dsw-alias-label-primary);font-weight:600;}',
  '.dps-kv code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;overflow-wrap:anywhere;}',

  '.dps-checks{display:flex;flex-wrap:wrap;gap:6px 18px;}',
  '.dps-check{display:inline-flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;}',
  '.dps-check input{accent-color:var(--dsw-alias-brand-primary);}',

  '.dps-rows{display:flex;flex-direction:column;gap:8px;}',
  '.dps-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}',
  '.dps-row .dps-input{flex:1 1 180px;}',

  '.dps-btn{display:inline-flex;align-items:center;gap:6px;padding:5px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer;white-space:nowrap;}',
  '.dps-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);}',
  '.dps-btn.is-primary{background:var(--dsw-alias-button-primary-fill);border-color:transparent;color:var(--dsw-alias-label-primary-foreground);}',
  '.dps-btn.is-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover);}',
  '.dps-btn.is-quiet{border-color:transparent;color:var(--dsw-alias-label-secondary);}',
  '.dps-btn:disabled{opacity:.5;cursor:not-allowed;}',

  '.dps-stages{display:flex;flex-direction:column;gap:4px;font-size:12px;}',
  '.dps-stage{display:flex;align-items:flex-start;gap:8px;}',
  '.dps-stage-mark{flex:0 0 auto;font-weight:600;}',
  '.dps-stage.is-ok .dps-stage-mark{color:var(--dsw-alias-state-success-primary);}',
  '.dps-stage.is-fail .dps-stage-mark{color:var(--dsw-alias-state-error-primary);}',
  '.dps-stage.is-idle .dps-stage-mark{color:var(--dsw-alias-label-secondary);}',
  '.dps-stage-text{flex:1 1 auto;min-width:0;overflow-wrap:anywhere;}',
  '.dps-stage-name{font-weight:600;}',
  '.dps-stage-detail{color:var(--dsw-alias-label-secondary);}',

  '.dps-banner{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:10px 12px;border-radius:10px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);font-size:12px;}',
  '.dps-banner.is-error{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,var(--dsw-alias-bg-layer-1));border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 35%,transparent);}',
  '.dps-banner.is-ok{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,var(--dsw-alias-bg-layer-1));border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 32%,transparent);}',
  '.dps-banner.is-warn{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 10%,var(--dsw-alias-bg-layer-1));border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 35%,transparent);}',
  '.dps-banner-text{flex:1 1 auto;min-width:0;overflow-wrap:anywhere;}',
].join('\n');

/**
 * 样式组件。
 *
 * @returns {object} React 元素。
 */
export function Styles() {
  return h('style', { 'data-dsh-usage-aggregator': STYLE_ID, dangerouslySetInnerHTML: { __html: CSS } });
}