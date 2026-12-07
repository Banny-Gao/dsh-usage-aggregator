// src/client/features/effort/badge.js
//
// 输入框右侧的档位徽标。
//
// 落点：conversation.input.right —— 官方给它的定位是「提交按钮之前的紧凑控件」。
//
// 徽标只做两件事：显示**当前档位**（官方只在模型菜单打开时才露档位，平时看
// 不见），点一下把面板打开。它不复制官方的档位选择器 —— 官方模型菜单里已经
// 有那一行，本徽标是「一眼看见当前在哪一档」的那一份。
//
// 档位是从**模型目录**读的（ctx.modelDirectories），不是从 DOM 上猜的：
// 目录是官方模型选择器与本徽标共用的同一份状态，切了哪一档两边一定一致。

import { h, useEffect } from '../../runtime.js';
import { currentEffort, effortName, effortsOf } from './decide.js';
import { createDirectoryAccess } from './directory.js';
import { reconcileEffort, refreshState, setState, useEffortState } from './store.js';
import { Styles } from './styles.js';

/**
 * 档位徽标。
 *
 * @param {{t: Function, sessionId: string, ctx: object}} props 属性。
 * @returns {object} React 元素（不该出现时是 null）。
 */
export function EffortBadge(props) {
  const t = props.t;
  const sessionId = props.sessionId;
  const ctx = props.ctx;
  const state = useEffortState(sessionId);

  // 订阅模型目录。快照放在会话状态里 —— 面板读的是同一份。
  useEffect(function () {
    if (typeof sessionId !== 'string' || sessionId === '' || ctx === null || ctx === undefined) return undefined;
    const access = createDirectoryAccess(ctx, sessionId);
    const read = function () { setState(sessionId, { snapshot: access.snapshot() }); };
    read();
    const unsubscribe = access.subscribe(read);
    return function () {
      unsubscribe();
      access.close();
    };
  }, [sessionId, ctx]);

  // 读一次 Host 侧的设置与深度模式状态。
  useEffect(function () {
    void refreshState(sessionId);
  }, [sessionId]);

  const snapshot = state.snapshot;
  const efforts = effortsOf(snapshot);
  const effortId = currentEffort(snapshot);

  // 档位变了就核对一次深度模式（离开开启时那一档就关掉）。
  //
  // ⚠️ 目录还没读到时什么也不做：那时档位是「未知」，不是「用户切走了」。
  //    拿未知当「变了」去关，会在挂载那一刻把开着的深度模式误关掉。
  useEffect(function () {
    reconcileEffort(sessionId, snapshot);
  }, [sessionId, snapshot]);

  const settings = state.settings;
  if (settings !== null && settings.enabled !== true) return null;
  // 目录还没就绪，或者这个模型压根不提供档位 —— 都不显示。
  if (snapshot === null) return null;
  if (efforts.length === 0 && effortId === null) return null;

  const name = effortId === null ? t('badgeDefault') : effortName(efforts, effortId, effortId);
  const deepOn = state.deep.enabled === true;

  return h(
    'button',
    {
      type: 'button',
      className: 'dsh-ef-badge' + (deepOn ? ' is-on' : ''),
      title: t('badgeTitle', { name: name }),
      'aria-label': t('badgeTitle', { name: name }),
      'aria-expanded': state.open === true ? 'true' : 'false',
      onClick: function () {
        setState(sessionId, { open: !state.open });
      },
    },
    deepOn ? h('span', { className: 'dsh-ef-badge-dot' }) : null,
    h('span', null, name),
    h(Styles, null),
  );
}
