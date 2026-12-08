#!/usr/bin/env node
/**
 * scripts/ui-check-genui.mjs
 *
 * 「卡片」页签的离线渲染自检（node scripts/ui-check-genui.mjs）。
 *
 * 为什么要单独一条：这个页签曾经「打不开」。页签渲染崩掉在 DSH 里表现为内容区空白，
 * 控制台只留一行 slot entry crashed —— 事后很难定位。这里用真实 react 把面板渲染一遍，
 * 断言关键块都在、且**没有任何外部状态时也不崩**（第一次打开就是这种状态）。
 */

import { strict as assert } from 'node:assert';

import { installRuntime } from '../src/client/runtime.js';
import * as bridgeFeature from '../src/client/features/genui-bridge/index.js';

const { loadReact } = await import('./react-host.mjs');

let passed = 0;
const failures = [];

/**
 * 一条断言。
 *
 * @param {string} name 说明。
 * @param {Function} fn 断言体。
 * @returns {void}
 */
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`  ✗ ${name}\n     ${error.message}`);
  }
}

const { React, ReactDOMServer, version } = await loadReact();
console.log(`→ react ${version} 离线渲染`);

installRuntime((name) => {
  if (name === 'react') return React;
  if (name === 'react-dom' || name === 'react-dom/client') {
    return {
      createPortal: () => {
        throw new Error('SSR 环境不应调用 createPortal');
      },
    };
  }
  throw new Error(`客户端只允许 require('react') / 'react-dom'，实际要了：${name}`);
});

const zh = bridgeFeature.dictionaries.zh;

/**
 * 兜底翻译（与聚合入口给的真实 translator 同形）。
 *
 * @param {string} key 键名。
 * @param {object} [vars] 插值。
 * @returns {string} 文案。
 */
function t(key, vars) {
  const text = zh[key] !== undefined ? zh[key] : key;
  if (vars === undefined) return text;
  return text.replace(/\{(\w+)\}/g, (match, name) => (vars[name] === undefined ? match : String(vars[name])));
}

/**
 * 渲染面板（不传任何外部状态）。
 *
 * @returns {string} HTML。
 */
function render() {
  return ReactDOMServer.renderToStaticMarkup(
    React.createElement(bridgeFeature.HubView, { t: t, ctx: null }),
  );
}

check('无外部状态时渲染不崩', () => {
  const html = render();
  assert.ok(html.length > 0, '渲染结果为空');
  assert.ok(html.includes(zh.title), '应当画出标题');
});

const html = render();

check('画出总开关', () => {
  assert.ok(html.includes(zh.enabledLabel));
  const at = html.indexOf(zh.enabledLabel);
  assert.ok(html.lastIndexOf('<input', at) !== -1, '开关应当是复选框');
});

check('画出状态块', () => {
  assert.ok(html.includes(zh.stateTitle));
});

check('画出边界说明四条', () => {
  for (const key of ['noteRouting', 'noteFrozen', 'noteFallback', 'noteToggle', 'noteButtons']) {
    assert.ok(html.includes(zh[key]), `缺说明：${key}`);
  }
});

check('画出重试与卸载按钮', () => {
  assert.ok(html.includes(zh.retry));
  assert.ok(html.includes(zh.uninstall));
});

check('画出对端检测信息', () => {
  // 文案带插值，断言前缀即可。
  assert.ok(html.includes('dsh-genui'), '缺 genui 对端信息');
  assert.ok(html.includes('ds-bot'), '缺 ds-bot 对端信息');
  assert.ok(html.includes('0'), '缺计数');
});

check('apply 在没有 slots 时也不抛（装配阶段兜住了）', () => {
  // 离线环境没有 require，installBridge 会走 unavailable 分支；这里只要求不抛。
  let thrown = null;
  try {
    bridgeFeature.apply({}, t);
  } catch (error) {
    thrown = error;
  }
  assert.equal(thrown, null, '装配阶段抛错会让整个插件加载失败');
});

if (failures.length === 0) {
  console.log(`✓ 卡片页签渲染自检通过（${passed} 项）`);
  process.exit(0);
}
console.log(`✗ 卡片页签渲染自检有 ${failures.length} 项未通过`);
process.exit(1);