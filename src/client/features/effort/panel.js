// src/client/features/effort/panel.js
//
// 档位面板：看当前模型支持哪些档位、切档位、开/关深度模式。
//
// 落点：conversation.input.dock —— 输入框卡片**上方**的整行区。徽标在输入框
// 右侧（conversation.input.right），面板放在这里，两者是两个槽位、两个组件，
// 共用同一份会话状态（store.js）。
//
// 为什么不放进输入框卡片里：卡片是 docked 的（贴底），卡片内的固定定位浮层
// 会相对卡片而不是相对视口，位置算不准。放在卡片外、走正常文档流，位置由
// 布局本身决定。
//
// 深度模式**只在最高档可开**：这是产品的规则，不是技术限制 —— 档位没到顶，
// 让模型「不要吝惜计算」没有意义（它能想的就那么多）。

import { h, useEffect, useState } from '../../runtime.js';
import { currentEffort, effortName, effortsOf, topManualEffort } from './decide.js';
import { createDirectoryAccess } from './directory.js';
import { setDeepMode, setState, useEffortState } from './store.js';
import { Styles } from './styles.js';

/**
 * 档位面板。
 *
 * @param {{t: Function, sessionId: string, ctx: object}} props 属性。
 * @returns {object} React 元素（关着时是 null）。
 */
export function EffortPanel(props) {
  const t = props.t;
  const sessionId = props.sessionId;
  const ctx = props.ctx;
  const state = useEffortState(sessionId);
  const [busy, setBusy] = useState(false);

  const open = state.open === true;

  // 面板开着的时候才订阅模型目录 —— 关着的时候没必要。
  useEffect(function () {
    if (!open) return undefined;
    if (typeof sessionId !== 'string' || sessionId === '' || ctx === null || ctx === undefined) return undefined;
    const access = createDirectoryAccess(ctx, sessionId);
    const read = function () { setState(sessionId, { snapshot: access.snapshot() }); };
    read();
    const unsubscribe = access.subscribe(read);
    return function () {
      unsubscribe();
      access.close();
    };
  }, [sessionId, ctx, open]);

  if (!open) return null;

  const snapshot = state.snapshot;
  const efforts = effortsOf(snapshot);
  const effortId = currentEffort(snapshot);
  const current = snapshot !== null && snapshot !== undefined && typeof snapshot === 'object' ? snapshot.current : null;
  const top = topManualEffort(efforts);
  const atTop = top !== null && effortId !== null && top.id === effortId;
  const deepOn = state.deep.enabled === true;
  const disabled = busy || state.busy === true;

  /**
   * 切档位。
   *
   * @param {string|null} nextEffort 目标档位；null 表示回到模型默认档。
   */
  function choose(nextEffort) {
    if (current === null || current === undefined || disabled) return;
    setBusy(true);
    const access = createDirectoryAccess(ctx, sessionId);
    void access
      .select({
        provider: current.provider,
        model: current.model,
        ...nextEffort === null ? {} : { reasoningEffort: nextEffort },
      })
      .then(function (result) {
        setBusy(false);
        access.close();
        if (result.ok !== true) setState(sessionId, { error: t('panelFailed', { error: result.error ?? '' }) });
      });
  }

  /**
   * 开/关深度模式。
   */
  function toggleDeep() {
    if (disabled) return;
    void setDeepMode(sessionId, !deepOn, effortId);
  }

  const rows = [];
  rows.push(
    h(
      'button',
      {
        key: 'effort:default',
        type: 'button',
        className: 'dsh-ef-row' + (effortId === null ? ' is-on' : ''),
        disabled: disabled,
        onClick: function () { choose(null); },
      },
      h('span', { className: 'dsh-ef-row-name' }, t('panelDefaultEffort')),
    ),
  );
  for (const entry of efforts) {
    rows.push(
      h(
        'button',
        {
          key: 'effort:' + entry.id,
          type: 'button',
          className: 'dsh-ef-row' + (effortId === entry.id ? ' is-on' : ''),
          disabled: disabled,
          title: entry.description,
          onClick: function () { choose(entry.id); },
        },
        h('span', { className: 'dsh-ef-row-name' }, entry.name),
        entry.description !== '' ? h('span', { className: 'dsh-ef-row-desc' }, entry.description) : null,
      ),
    );
  }

  let deepHint = t('panelDeepHint');
  if (top === null) {
    deepHint = t('panelDeepNoTop');
  } else if (!atTop) {
    deepHint = t('panelDeepNeedsTop', {
      top: effortName(efforts, top.id, top.id),
      current: effortId === null ? t('panelDefaultEffort') : effortName(efforts, effortId, effortId),
    });
  }

  return h(
    'div',
    { className: 'dsh-ef-wrap' },
    h(
      'div',
      { className: 'dsh-ef-panel', role: 'dialog', 'aria-label': t('panelTitle') },
      h(
        'div',
        { className: 'dsh-ef-head' },
        h('span', { className: 'dsh-ef-title' }, t('panelTitle')),
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-ef-close',
            'aria-label': t('panelClose'),
            title: t('panelClose'),
            onClick: function () { setState(sessionId, { open: false }); },
          },
          '×',
        ),
      ),

      h(
        'div',
        { className: 'dsh-ef-section' },
        h('span', { className: 'dsh-ef-label' }, t('panelEffort')),
        efforts.length === 0
          ? h('div', { className: 'dsh-ef-hint' }, t('panelEmpty'))
          : h('div', { className: 'dsh-ef-list' }, rows),
      ),

      h(
        'div',
        { className: 'dsh-ef-deep' + (atTop ? '' : ' is-off') },
        h(
          'button',
          {
            type: 'button',
            role: 'switch',
            'aria-checked': deepOn ? 'true' : 'false',
            'aria-label': t('panelDeep'),
            className: 'dsh-ef-switch' + (deepOn ? ' is-on' : ''),
            disabled: !atTop || disabled,
            onClick: toggleDeep,
          },
          h('span', { className: 'dsh-ef-knob' }),
        ),
        h(
          'div',
          { className: 'dsh-ef-deep-text' },
          h('span', { className: 'dsh-ef-deep-name' }, t('panelDeep') + ' · ' + (deepOn ? t('panelOn') : t('panelOff'))),
          h('span', { className: 'dsh-ef-deep-hint' }, deepHint),
        ),
      ),

      state.error !== '' ? h('div', { className: 'dsh-ef-error' }, state.error) : null,
    ),
    h(Styles, null),
  );
}
