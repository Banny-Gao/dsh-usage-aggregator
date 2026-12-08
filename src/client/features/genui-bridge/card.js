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
 * 一张卡片。
 *
 * @param {{content: string, generating: boolean, isJsonComplete: boolean, className: string}} props 属性。
 * @returns {object} React 元素。
 */
export function GenuiCard(props) {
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