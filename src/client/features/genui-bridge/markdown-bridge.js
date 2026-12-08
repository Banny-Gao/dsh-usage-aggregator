// src/client/features/genui-bridge/markdown-bridge.js
//
// 卡片的第二条通路：从 markdown 层接管。
//
// 为什么需要它
// ------------
// 槽位委托（delegate.js）只能覆盖「走 DSH chat flow 渲染」的视图。实测发现 DS Bot 的
// **群聊气泡**不走 `conversation.chat.node` —— 它自己调 `primitives.MarkdownText`
// 渲染正文，所以那一层永远轮不到我们的槽位条目。
//
// 而这条路本来是被堵死的：`primitives` 的命名空间是 `Object.freeze(...)`，导出不可写。
// 但换个角度就通了 —— `MarkdownText` 本身是 `React.memo(fn)` 的**返回对象**：
//
//     MarkdownText = { $$typeof: REACT_MEMO_TYPE, type: <真正的函数>, compare: null }
//
// 冻结的是命名空间，不是这个 memo 对象。React 渲染 memo 组件时读的是 `.type`，
// 所以把 `.type` 换成我们的包装函数，**所有调用方**（ds-bot 的气泡、ui-chat、
// genui）都会经过我们 —— 不需要改任何第三方包。
//
// 包装器只在正文里真的切出 schema 卡片时才介入，其余情况原样调用原函数，
// 因此不会改变任何现有渲染。

import { React, h, requireModule } from '../../runtime.js';
import { GenuiCard } from './card.js';
import { Styles } from './styles.js';
import { mayContainSchema, splitSchema } from './split.js';

/** 目标模块。 */
const PRIMITIVES = '@deepseek-ai/dsh-client-ui-primitives';

/** 包装标记（避免重复包装）。 */
const PATCHED = '__dshGenuiBridgePatched';

/** 状态。 */
let state = { status: 'idle', reason: '', cards: 0, hit: 0 };

/** 还原用。 */
let installed = null;

/**
 * 读状态。
 *
 * @returns {object} 状态副本。
 */
export function markdownBridgeState() {
  return { ...state };
}

/**
 * 造包装函数。
 *
 * @param {Function} Original 原来的渲染函数（memo 的 type）。
 * @returns {Function} 包装后的函数。
 */
function createBridged(Original) {
  /**
   * 包装版 markdown 渲染。
   *
   * @param {object} props 原属性（text / streaming / labels / …）。
   * @returns {object} React 元素。
   */
  return function BridgedMarkdown(props) {
    const text = props !== null && props !== undefined && typeof props.text === 'string' ? props.text : '';
    const split = React.useMemo(() => {
      if (!mayContainSchema(text)) return null;
      const result = splitSchema(text);
      return result.hasSchema ? result : null;
    }, [text]);

    React.useEffect(() => {
      if (split !== null) state.hit += 1;
    }, [split]);

    if (split === null) return h(Original, props);

    const nodes = [];
    let index = 0;
    for (const segment of split.segments) {
      index += 1;
      if (segment.kind === 'schema') {
        nodes.push(h(GenuiCard, {
          key: 'card:' + index,
          className: 'dgb-card',
          content: segment.text,
          generating: props.streaming === true && segment.complete !== true,
          isJsonComplete: segment.complete === true,
        }));
        continue;
      }
      if (segment.text.trim() === '') continue;
      nodes.push(h(Original, { ...props, text: segment.text, key: 'text:' + index }));
    }
    // 会话里也要带上样式表（否则容器与气泡的规则都不生效）。
    return h(React.Fragment, null, [h(Styles, { key: 'styles' })].concat(nodes));
  };
}

/**
 * 装上 markdown 桥接（幂等）。
 *
 * @returns {object} 状态。
 */
export function installMarkdownBridge() {
  if (state.status === 'installed') return markdownBridgeState();

  let primitives;
  try {
    primitives = requireModule(PRIMITIVES);
  } catch (error) {
    state = { ...state, status: 'unavailable', reason: `解析不到 ${PRIMITIVES}：${error.message}` };
    return markdownBridgeState();
  }

  const memo = primitives === null || primitives === undefined ? undefined : primitives.MarkdownText;
  if (memo === null || memo === undefined || typeof memo !== 'object') {
    state = { ...state, status: 'unavailable', reason: 'primitives 的 MarkdownText 不是 memo 对象' };
    return markdownBridgeState();
  }
  if (typeof memo.type !== 'function') {
    state = { ...state, status: 'unavailable', reason: 'memo 对象上没有可替换的 type' };
    return markdownBridgeState();
  }
  if (memo[PATCHED] === true) {
    state = { ...state, status: 'installed', reason: '' };
    return markdownBridgeState();
  }

  const original = memo.type;
  try {
    memo.type = createBridged(original);
    memo[PATCHED] = true;
  } catch (error) {
    state = { ...state, status: 'unwritable', reason: `改不动 memo.type：${error.message}` };
    return markdownBridgeState();
  }

  installed = { memo: memo, original: original };
  state = { ...state, status: 'installed', reason: '' };
  console.info('[dsh-usage-aggregator/genui-bridge] markdown bridge installed (memo.type patched)');
  return markdownBridgeState();
}

/**
 * 卸下 markdown 桥接。
 *
 * @returns {object} 状态。
 */
export function uninstallMarkdownBridge() {
  if (installed !== null) {
    try {
      installed.memo.type = installed.original;
      delete installed.memo[PATCHED];
    } catch {
      // 还原失败就保持现状，不影响页面。
    }
    installed = null;
  }
  state = { ...state, status: 'off', reason: '' };
  return markdownBridgeState();
}