// src/client/features/usage/widget.js
//
// 用量查询在悬浮栏里的入口。
//
// 为什么要有它：本功能原来只有一个落点 —— 会话头右侧的芯片
// （`conversation.session.header.utilities`）。而 DS Bot 外观会**整块接管会话头**，
// 那个芯片在 Bot 界面里根本挂不出来，用户就找不到用量了。
//
// 悬浮栏（src/client/shared/dock.js）挂在 `shell.overlay` 上，是帧级浮层，
// 两种外观都在 —— 把入口放到这里，Bot 里也点得到。
//
// ⚠️ 位置与拖拽归悬浮栏管，这里只管图标与面板。

import { React, h } from '../../runtime.js';
import { DockBody, DockButton, DockPanel } from '../../shared/dock.js';
import { UsageIcon } from './hover.js';
import { PanelShell } from './styles.js';

/**
 * 悬浮栏里的用量入口。
 *
 * @param {{t: Function, open: boolean, onToggle: Function}} props 属性。
 * @returns {object} React 元素。
 */
export function UsageEntry(props) {
  const t = props.t;
  const open = props.open === true;
  const label = typeof t('tab') === 'string' ? t('tab') : 'Usage';
  return h(React.Fragment, null,
    h(DockButton, {
      title: label,
      open: open,
      onClick: typeof props.onToggle === 'function' ? props.onToggle : undefined,
    }, h(UsageIcon, { size: 18, active: open })),
    open ? h(DockPanel, { label: label }, h(DockBody, null, h(PanelShell, { t: t }))) : null);
}