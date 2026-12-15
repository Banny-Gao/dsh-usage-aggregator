// src/client/hub/quick.js
//
// 聚合面板在侧栏的图标。
//
// 为什么是这个形状：侧栏顶部那组「插件 / 插件市场 / 自动化任务」不是普通按钮，
// 而是**主面板**（layout 的 `main` 槽 + 侧栏的 `sidebar.panellist` 行）。
// 面板一旦注册，点侧栏那一行就由侧栏自己切过去 —— 不需要我们做浮层，
// 也不需要「打开设置」这种客户端并不存在的服务。
//
// 所以这里只剩两样东西：面板 id（两处注册的 key）与那一行的图标。

import { h } from '../runtime.js';

/** 主面板的身份。`main` 槽的 key 与 `sidebar.panellist` 的 id 必须一致。 */
export const HUB_PANEL_ID = 'usage-aggregator-panel';

/**
 * 侧栏导航行图标（内联 SVG，不依赖官方图标集里的具体名字）。
 *
 * @param {{size?: number}} props 属性。
 * @returns {object} React 元素。
 */
export function HubPanelIcon(props) {
  const size = props !== null && typeof props?.size === 'number' ? props.size : 16;
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.7,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    // 三层叠片：读作「把多件能力叠成一层」—— 与「插件」的方块、
    // 「插件市场」的实心方阵、「更多」的点阵、「自动化任务」的时钟都不同形。
    h('path', { d: 'M12 3.2 21 8.1 12 13 3 8.1Z' }),
    h('path', { d: 'M3.6 12.4 12 17 20.4 12.4' }),
    h('path', { d: 'M3.6 16.6 12 21.2 20.4 16.6' }),
  );
}
