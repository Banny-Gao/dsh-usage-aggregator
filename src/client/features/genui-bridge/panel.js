// src/client/features/genui-bridge/panel.js
//
// 卡片页签：看状态、开关、重新检测。
//
// 这一页的价值是**见证**：转交依赖两件事同时成立（我们能拿到槽位、对端有注册的组件），
// 任何一件不成立都必须是看得见的失败，而不是「卡片怎么还不出来」。

import { h, useCallback, useEffect, useState } from '../../runtime.js';
import { OUR_PRIORITY, delegateState, installDelegate, refreshAvailability, uninstallDelegate } from './delegate.js';
import { installMarkdownBridge, markdownBridgeState, uninstallMarkdownBridge } from './markdown-bridge.js';
import { Styles } from './styles.js';

/** 开关的 localStorage 键。 */
export const STORE_KEY = 'dsh-usage-aggregator:genui-bridge';

/**
 * 读开关偏好（默认开）。
 *
 * @returns {boolean} 是否启用。
 */
export function readEnabled() {
  try {
    const raw = window.localStorage.getItem(STORE_KEY);
    return raw === null ? true : raw === '1';
  } catch {
    return true;
  }
}

/**
 * 读当前外观（ds-bot 自己用同一个 localStorage 键）。
 *
 * 为什么要读它：ds-bot 只在 Bot 外观下注册回答行，Agent 外观下「ds-bot：未找到」
 * 是正常现象 —— 不把这件事说清楚，看到「未找到」会误判成功能坏了。
 *
 * @returns {string} bot / agent / 未知。
 */
export function readSurface() {
  try {
    return window.localStorage.getItem('ds-bot:surface') === 'agent' ? 'agent' : 'bot';
  } catch {
    return '';
  }
}

/**
 * 写开关偏好。
 *
 * @param {boolean} enabled 是否启用。
 * @returns {void}
 */
function writeEnabled(enabled) {
  try {
    window.localStorage.setItem(STORE_KEY, enabled ? '1' : '0');
  } catch {
    // 存不下就算了：本次会话仍然生效。
  }
}

/**
 * 状态徽标。
 *
 * @param {{t: Function, status: string}} props 属性。
 * @returns {object} React 元素。
 */
function Badge(props) {
  const t = props.t;
  const status = props.status;
  if (status === 'installed') return h('span', { className: 'dgb-badge is-ok' }, t('installed'));
  if (status === 'off') return h('span', { className: 'dgb-badge' }, t('off'));
  if (status === 'error') return h('span', { className: 'dgb-badge is-err' }, t('error'));
  return h('span', { className: 'dgb-badge is-warn' }, t('unavailable'));
}

/**
 * 卡片页签。
 *
 * @param {{t: Function, ctx: object}} props 属性。
 * @returns {object} React 元素。
 */
export function GenuiBridgePanel(props) {
  const t = props.t;
  const ctx = props.ctx;
  const [enabled, setEnabled] = useState(() => readEnabled());
  const [surface] = useState(() => readSurface());
  const [status, setStatus] = useState(() => delegateState());
  const [markdown, setMarkdown] = useState(() => markdownBridgeState());

  /**
   * 按开关应用一次，并刷新对端信息。
   *
   * @param {boolean} nextEnabled 是否启用。
   * @returns {void}
   */
  const apply = useCallback(function (nextEnabled) {
    try {
      if (!nextEnabled) uninstallMarkdownBridge();
      const result = nextEnabled ? installDelegate(ctx) : uninstallDelegate();
      const markdownResult = nextEnabled ? installMarkdownBridge() : markdownBridgeState();
      const refreshed = refreshAvailability(ctx);
      setStatus({ ...refreshed, status: result.status, reason: result.reason });
      setMarkdown({ ...markdownResult });
    } catch (error) {
      console.error('[dsh-usage-aggregator/genui-bridge] panel apply failed', error);
    }
  }, [ctx]);

  useEffect(() => {
    apply(enabled);
  }, [apply, enabled]);

  /**
   * 切开关。
   *
   * @param {boolean} next 是否启用。
   * @returns {void}
   */
  function toggle(next) {
    setEnabled(next);
    writeEnabled(next);
    apply(next);
  }

  return h('div', { className: 'dgb-root' },
    h(Styles, null),
    h('div', { className: 'dgb-head' },
      h('div', { className: 'dgb-headtext' },
        h('h3', { className: 'dgb-title' }, t('title')),
        h('p', { className: 'dgb-sub' }, t('intro'))
      ),
      h(Badge, { t: t, status: status.status })
    ),

    h('div', { className: 'dgb-card-box' },
      h('label', { className: 'dgb-check' },
        h('input', {
          type: 'checkbox',
          checked: enabled,
          onChange: function (event) { toggle(event.target.checked); }
        }),
        t('enabledLabel')
      ),
      h('p', { className: 'dgb-kv' }, t('enabledHint'))
    ),

    h('div', { className: 'dgb-card-box' },
      h('h4', { className: 'dgb-card-title' }, t('stateTitle')),
      h('div', { className: 'dgb-kv' },
        h(Badge, { t: t, status: status.status }),
        h('span', null, t('attempts', { priority: OUR_PRIORITY })),
        h('span', null, t('peerGenui', { value: status.hasGenui ? t('found') : t('missing') })),
        h('span', null, t('peerDsbot', { value: status.hasDsbot ? t('found') : t('missing') })),
        h('span', null, t('surface', { value: surface === '' ? t('missing') : surface })),
        h('span', null, t('withCards', { count: status.withCards ?? 0 })),
        h('span', null, t('delegated', { count: status.delegatedToGenui ?? 0 })),
        status.lastDecision === '' || status.lastDecision === undefined
          ? null
          : h('span', null, t('lastDecision', { value: status.lastDecision })),
        h('span', null, t('markdownBridge', { value: markdown.status === 'installed' ? t('found') : t('missing') })),
        h('span', null, t('markdownHits', { count: markdown.hit ?? 0 }))
      ),
      status.hasDsbot !== true && surface === 'agent'
        ? h('div', { className: 'dgb-banner' }, t('surfaceAgentHint'))
        : null,
      status.reason === '' ? null : h('div', { className: 'dgb-banner is-err' }, status.reason),
      h('div', { className: 'dgb-row' },
        h('button', {
          type: 'button',
          className: 'dgb-btn',
          onClick: function () { apply(enabled); }
        }, t('retry')),
        h('button', {
          type: 'button',
          className: 'dgb-btn',
          disabled: status.status !== 'installed',
          onClick: function () { toggle(false); }
        }, t('uninstall'))
      )
    ),

    h('div', { className: 'dgb-card-box' },
      h('h4', { className: 'dgb-card-title' }, t('noteTitle')),
      h('ul', { className: 'dgb-notes' },
        h('li', null, t('noteRouting')),
        h('li', null, t('noteFrozen')),
        h('li', null, t('noteFallback')),
        h('li', null, t('noteToggle')),
        h('li', null, t('noteTwoPaths')),
        h('li', null, t('noteButtons'))
      )
    )
  );
}