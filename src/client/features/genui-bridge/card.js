// src/client/features/genui-bridge/card.js
//
// 渲染一张 genui 卡片。
//
// genui 的卡片不是它包里的 React 组件，而是一个**页面级自定义元素**
// `<dsh-genui-card>`，实现在它自己的 Vue/OpenTiny 运行时里
// （`/dsh-genui/runtime.js`，由 dsh-genui 的 Host 半边提供）。
// 只要运行时被载入、元素被定义，任何 React 组件都能挂一张卡 ——
// 不需要 import genui 的包，也不需要它注册槽位。
//
// 元素契约（照 genui 自己的实现，是**属性**不是特性）：
//   content         —— schema 原文
//   generating      —— 流式生成中
//   isJsonComplete  —— schema 已完整
//   customActions   —— 卡片按钮的行动映射（本功能没有会话上下文，传 undefined，
//                      所以卡片上的按钮不响应；这是已知限制）

import { React, h, useEffect, useRef, useState } from '../../runtime.js';
import { splitSchema } from './split.js';

/** 自定义元素标签名（与 genui 运行时同一字符串）。 */
const CARD_TAG = 'dsh-genui-card';

/** 运行时地址。 */
const RUNTIME_URL = '/dsh-genui/runtime.js';

/** 载入中的 promise（并发调用共享一次请求）。 */
let loading = null;

/** 让外层气泡让出表面的类名（样式见 styles.js）。 */
const FLAT = 'dgb-flat';

/**
 * 每个被让出表面的气泡上挂着几张卡。
 *
 * 一个气泡里可能不止一张卡（一段正文里切出多张），摘类必须等最后一张卸载 ——
 * 否则先卸的那张会把还挂着的卡的表面还原回去。
 *
 * @type {WeakMap<Element, number>}
 */
const flatHeld = new WeakMap();

/**
 * 元素是否已定义。
 *
 * @returns {boolean} 是否可用。
 */
function defined() {
  return typeof customElements !== 'undefined' && customElements.get(CARD_TAG) !== undefined;
}

/**
 * 确保运行时已载入。
 *
 * @returns {Promise<void>} 完成或失败。
 */
export function ensureRuntime() {
  if (defined()) return Promise.resolve();
  if (loading !== null) return loading;
  if (typeof document === 'undefined') return Promise.reject(new Error('没有 document，无法载入 genui 运行时'));
  loading = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.type = 'module';
    script.src = RUNTIME_URL;
    script.addEventListener('load', () => resolve(), { once: true });
    script.addEventListener('error', () => {
      loading = null;
      script.remove();
      reject(new Error('载入 ' + RUNTIME_URL + ' 失败（dsh-genui 是否安装/启用？）'));
    }, { once: true });
    document.head.appendChild(script);
  });
  return loading;
}

/**
 * 被折叠的正文：读全文后重新切出卡片。
 *
 * ds-bot 对超过 20000 字符的 Bot 回答只把前 10 行 / 600 字符交给渲染器，围栏在中间
 * 断开。这里不去点那个「显示全部」（它被渐隐 mask 一起裁掉了，几乎点不到），而是在
 * 卡片自己这里按需取全文、重新切一遍：短回复里卡片照旧内联渲染，长回复里卡片完整。
 *
 * `load()` 成功返回全文时，`parts` 之前的段是渲染器给的前缀、之后才是补出来的；
 * 读不到（历史消息只留了开头）就保持原样：没有卡片可画就只留文字，不能把「拿不到」变成空白。
 *
 * @param {object|undefined} overflow {load: () => Promise<{text?: string}|undefined>}
 * @param {Array<{kind: string, text: string}>} parts 渲染器给的这一段。
 * @returns {Array<{kind: string, text: string}>} 展示用的段。
 */
function useWholeSegments(overflow, parts) {
  const [whole, setWhole] = useState(() => null);
  const load = overflow !== null && overflow !== undefined ? overflow.load : undefined;
  // 读全文是异步的，首帧必须在**同一个位置**返回与之后一样多的节点：
  // 卡片里用了 useLayoutEffect，首帧换成别的元素会让 React 直接抛错。
  // 所以读之前先用渲染器给的前缀占位，读回来再整体替换。
  const known = React.useMemo(() => {
    // 首帧还没有卡片（围栏被切在半路）：只占位置，等全文回来再画 —— 先画一张空卡
    // 会让 genui 运行时吐出「显示异常」。genui-check 里有断言守着。
    const placeholder = parts.length === 1 && parts[0].kind === 'schema' && parts[0].text === '';
    return placeholder ? [] : parts.slice();
  }, [parts]);
  useEffect(() => {
    if (typeof load !== 'function') return undefined;
    let cancelled = false;
    Promise.resolve()
      .then(() => load())
      .then((value) => {
        if (cancelled) return;
        if (value !== null && typeof value === 'object' && typeof value.text === 'string') setWhole(value.text);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [load]);
  return React.useMemo(() => {
    if (whole === null) return known;
    const result = splitSchema(whole);
    return result.hasSchema ? result.segments : known;
  }, [whole, known]);
}

/**
 * 渲染一段卡片或正文。
 *
 * @param {object} props 属性。
 * @returns {object|null} React 元素。
 */
function CardAt(props) {
  if (props.segment.kind === 'text') {
    const text = props.segment.text.trim();
    return text === '' ? null : h('pre', { className: 'dgb-card-text' }, text);
  }
  return h(CardElement, {
    content: props.segment.text,
    generating: props.segment.complete !== true,
    isJsonComplete: props.segment.complete === true,
    className: props.className,
  });
}

/**
 * 一张卡片（入口）。
 *
 * 短回复：与以前一样，只画渲染器给出的那张卡。
 * 被折叠的正文（`overflow`）：读回全文重切，由这个位置上的卡片把后面的段一起画出来 ——
 * 气泡里只有「被折了多少」这一个位置，不能凭空多插节点。
 *
 * @param {{content: string, generating: boolean, isJsonComplete: boolean, className: string, overflow?: object, parts?: Array<object>, index?: number}} props 属性。
 * @returns {object|null} React 元素。
 */
export function GenuiCard(props) {
  const parts = Array.isArray(props.parts) ? props.parts : null;
  if (props.overflow !== undefined && parts !== null) {
    return h(CardSequence, { ...props, parts: useWholeSegments(props.overflow, parts) });
  }
  const segment = {
    kind: 'schema',
    text: typeof props.content === 'string' ? props.content : '',
    complete: props.isJsonComplete !== false,
  };
  return h(CardAt, { segment, className: props.className });
}

/**
 * 从第 `props.index` 段起画完（补出来的段都挂在这里）。
 *
 * @param {object} props 属性。
 * @returns {object|null} React 元素。
 */
function CardSequence(props) {
  const index = typeof props.index === 'number' ? props.index : 0;
  const nodes = [];
  for (let at = index; at < props.parts.length; at += 1) {
    const node = h(CardAt, { segment: props.parts[at], className: props.className });
    if (node === null) continue;
    nodes.push(h(React.Fragment, { key: at }, node));
  }
  if (nodes.length === 0) return null;
  return h(React.Fragment, null, nodes);
}

/**
 * 一张卡片（元素本身）。
 *
 * @param {object} props 属性。
 * @returns {object} React 元素。
 */
function CardElement(props) {
  const content = typeof props.content === 'string' ? props.content : '';
  const generating = props.generating === true;
  const complete = props.isJsonComplete !== false;
  const className = typeof props.className === 'string' ? props.className : '';
  const ref = useRef(null);
  const [status, setStatus] = useState(() => (defined() ? 'ready' : 'loading'));

  // 内容不是合法 JSON、又不在生成中：按代码块兜底，**不挂卡片**（避免渲染器吐 [显示异常]）。
  const parsed = React.useMemo(() => {
    try {
      return JSON.parse(content);
    } catch {
      return undefined;
    }
  }, [content]);
  const usable = parsed !== undefined || generating;

  useEffect(() => {
    if (status !== 'loading' || !usable) return undefined;
    let cancelled = false;
    ensureRuntime().then(() => {
      if (!cancelled) setStatus('ready');
    }, () => {
      if (!cancelled) setStatus('error');
    });
    return () => {
      cancelled = true;
    };
  }, [status, usable]);

  React.useLayoutEffect(() => {
    const el = ref.current;
    if (el === null || status !== 'ready' || !usable) return;
    el.content = content;
    el.generating = generating;
    el.isJsonComplete = complete;
    el.customActions = undefined;
  }, [status, content, generating, complete, usable]);

  // 卡片被 ds-bot 的气泡包着时，把气泡的表面让出来（只在**装着卡片的**那个气泡上
  // 加类，普通消息的气泡不受影响 —— 见 styles.js 的说明）。
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (el === null || typeof el.closest !== 'function') return undefined;
    const bubble = el.closest('.bt-bubble');
    if (bubble === null) return undefined;
    flatHeld.set(bubble, (flatHeld.get(bubble) ?? 0) + 1);
    bubble.classList.add(FLAT);
    return () => {
      const left = (flatHeld.get(bubble) ?? 1) - 1;
      if (left > 0) {
        flatHeld.set(bubble, left);
        return;
      }
      flatHeld.delete(bubble);
      bubble.classList.remove(FLAT);
    };
  }, [status, usable]);

  if (!usable) {
    return h('div', { className: 'dgb-card-fallback', 'data-dsh-genui-card-skipped': '' },
      h('span', { className: 'dgb-card-fallback-text' }, '内容不是合法 schema，按原样显示：'),
      h('pre', { className: 'dgb-card-code' }, content));
  }
  if (status === 'error') {
    return h('div', { className: 'dgb-card-fallback', 'data-dsh-genui-card-error': '' },
      h('span', { className: 'dgb-card-fallback-text' }, '卡片运行时没能载入，把 schema 原样贴出来：'),
      h('pre', { className: 'dgb-card-code' }, content));
  }
  if (status === 'loading') {
    return h('div', { className: 'dgb-card-fallback', 'data-dsh-genui-card-pending': '', 'aria-busy': true },
      h('span', { className: 'dgb-card-fallback-text' }, generating ? '正在生成卡片…' : '正在载入卡片运行时…'));
  }
  return h(CARD_TAG, { ref: ref, className: className, 'data-dsh-genui-card': '' }, null);
}