#!/usr/bin/env node
/**
 * scripts/ui-check-effort.mjs
 *
 * 「推理档位」功能的离线渲染自检：用真实的 react + react-dom/server 把
 * 徽标、面板与设置页视图**真渲染**一遍（node scripts/ui-check-effort.mjs）。
 *
 * 为什么需要它：组件一渲染就抛异常 → 整个浮层被清空，是客户端插件最难事后
 * 定位的故障（控制台只留一行 slot entry crashed）。这里把组件渲染成 HTML
 * 字符串并断言关键内容出现 —— 等于在没有浏览器的情况下跑一遍
 * 「渲染不崩 + 画对了 + 档位清单对得上 + 深度模式在不该开时是关的」。
 *
 * react 从本机 pnpm store 里取（客户端跑的就是 react 18.3.1）。找不到时**报错退出**，
 * 不静默通过 —— 静默通过等于「自检没跑但看着像跑过了」。
 */

import { strict as assert } from 'node:assert';
import { fileURLToPath } from 'node:url';

import { installRuntime } from '../src/client/runtime.js';
import * as effort from '../src/client/features/effort/index.js';
import { setState } from '../src/client/features/effort/store.js';
import { setPrefs } from '../src/client/features/effort/prefs.js';

const PLUGIN_DIR = fileURLToPath(new URL('..', import.meta.url));

/* ─────────────────────── 找一份本机已有的 react ─────────────────────── */

// react 在哪，各平台不一样（pnpm store 的位置、DSH profile、仓库 node_modules），
// 查找逻辑统一放在 scripts/react-host.mjs 里。
const { loadReact } = await import('./react-host.mjs');

/* ───────────────────────────── 断言 ───────────────────────────── */

let passed = 0;
const failures = [];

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
    return { createPortal: () => { throw new Error('SSR 环境不应调用 createPortal'); } };
  }
  throw new Error(`客户端只允许 require('react') / 'react-dom'，实际要了：${name}`);
});

const zh = effort.dictionaries.zh;
const en = effort.dictionaries.en;
const t = (key, vars) => {
  const text = zh[key] ?? key;
  return vars === undefined ? text : text.replace(/\{(\w+)\}/g, (match, name) => (vars[name] === undefined ? match : String(vars[name])));
};
const html = (element) => ReactDOMServer.renderToStaticMarkup(element);

/**
 * 剥掉内联样式块再断言。
 *
 * 样式是随组件渲染的（一份 <style> 挂在组件里），里面写着 `.dsh-ef-badge.is-on`
 * 与 `:disabled` 这类选择器 —— 不剥掉的话，「有没有高亮」「开关是不是禁用的」
 * 这两个断言会一直命中样式表而不是元素本身。
 *
 * @param {string} markup 渲染结果。
 * @returns {string} 去掉样式块的结果。
 */
function body(markup) {
  return markup.replace(/<style[\s\S]*?<\/style>/g, '');
}

/** 一份目录快照：当前模型提供 low / high / max，当前在 high。 */
const SNAPSHOT = {
  current: { provider: 'p1', model: 'm1', reasoningEffort: 'high' },
  groups: [{
    id: 'p1',
    models: [{
      id: 'm1',
      reasoning: {
        efforts: [
          { id: 'low', name: '低', description: '快一点' },
          { id: 'high', name: '高', description: '默认这一档' },
          { id: 'max', name: '最高', description: '最费' },
        ],
      },
    }],
  }],
};

check('功能契约：meta / dictionaries / apply / HubView 都在', () => {
  assert.ok(effort.meta !== undefined, '缺 meta');
  assert.equal(effort.meta.id, 'effort');
  assert.equal(effort.meta.namespace, 'pcEffort');
  assert.equal(typeof effort.meta.hubOrder, 'number');
  assert.equal(effort.meta.hubTabKey, 'tabEffort');
  assert.ok(effort.dictionaries !== undefined, '缺 dictionaries');
  assert.ok(typeof effort.dictionaries.zh === 'object', '缺 zh 字典');
  assert.ok(typeof effort.dictionaries.en === 'object', '缺 en 字典');
  assert.equal(typeof effort.apply, 'function', 'apply 必须是函数');
  assert.equal(typeof effort.HubView, 'function', 'HubView 必须是函数');
});

check('中英字典的键一一对应（en 缺 key 会退回中文）', () => {
  for (const key of Object.keys(zh)) {
    assert.equal(typeof en[key], 'string', `en 字典缺 '${key}'`);
  }
  for (const key of Object.keys(en)) {
    assert.equal(typeof zh[key], 'string', `zh 字典缺 '${key}'`);
  }
});

check('徽标：目录还没就绪时什么都不画', () => {
  const sessionId = 'ui-check-empty';
  setState(sessionId, { snapshot: null, settings: { enabled: true }, deep: { enabled: false, effort: null } });
  const markup = html(React.createElement(effort.__ui.EffortBadge, { t: t, sessionId: sessionId, ctx: {} }));
  assert.equal(markup, '', '目录没就绪时不该画出徽标');
});

check('徽标：画得出当前档位', () => {
  const sessionId = 'ui-check-badge';
  setState(sessionId, { snapshot: SNAPSHOT, settings: { enabled: true }, deep: { enabled: false, effort: null } });
  const markup = body(html(React.createElement(effort.__ui.EffortBadge, { t: t, sessionId: sessionId, ctx: {} })));
  assert.ok(markup.includes('dsh-ef-badge'), '缺徽标');
  assert.ok(markup.includes('高'), '缺当前档位名');
  assert.ok(!markup.includes('is-on'), '深度模式没开时不该是高亮态');
});

check('徽标：深度模式开着时是高亮态', () => {
  const sessionId = 'ui-check-badge-deep';
  setState(sessionId, { snapshot: SNAPSHOT, settings: { enabled: true }, deep: { enabled: true, effort: 'high' } });
  const markup = body(html(React.createElement(effort.__ui.EffortBadge, { t: t, sessionId: sessionId, ctx: {} })));
  assert.ok(markup.includes('is-on'), '深度模式开着时徽标该高亮');
});

check('徽标：总开关关掉时不画', () => {
  const sessionId = 'ui-check-badge-off';
  setState(sessionId, { snapshot: SNAPSHOT, settings: { enabled: false }, deep: { enabled: false, effort: null } });
  const markup = html(React.createElement(effort.__ui.EffortBadge, { t: t, sessionId: sessionId, ctx: {} }));
  assert.equal(markup, '', '总开关关掉时不该画出徽标');
});

check('面板：关着时什么都不画', () => {
  const sessionId = 'ui-check-panel-closed';
  setState(sessionId, { open: false, snapshot: SNAPSHOT, settings: { enabled: true }, deep: { enabled: false, effort: null } });
  const markup = html(React.createElement(effort.__ui.EffortPanel, { t: t, sessionId: sessionId, ctx: {} }));
  assert.equal(markup, '', '关着时不该画出面板');
});

check('面板：列出这个模型提供的档位', () => {
  const sessionId = 'ui-check-panel';
  setState(sessionId, { open: true, snapshot: SNAPSHOT, settings: { enabled: true }, deep: { enabled: false, effort: null } });
  const markup = html(React.createElement(effort.__ui.EffortPanel, { t: t, sessionId: sessionId, ctx: {} }));
  assert.ok(markup.includes('dsh-ef-panel'), '缺面板');
  assert.ok(markup.includes('低'), '缺档位「低」');
  assert.ok(markup.includes('最高'), '缺档位「最高」');
  assert.ok(markup.includes('模型默认档'), '缺「模型默认档」这一项');
  assert.ok(markup.includes('role="switch"'), '缺深度模式开关');
});

check('面板：不在最高档时深度模式开关是禁用的', () => {
  const sessionId = 'ui-check-panel-high';
  setState(sessionId, { open: true, snapshot: SNAPSHOT, settings: { enabled: true }, deep: { enabled: false, effort: null } });
  const markup = body(html(React.createElement(effort.__ui.EffortPanel, { t: t, sessionId: sessionId, ctx: {} })));
  const tag = markup.match(/<button[^>]*role="switch"[^>]*>/);
  assert.ok(tag !== null, '缺深度模式开关');
  assert.ok(tag[0].includes('disabled'), '不在最高档时开关该是禁用的');
  assert.ok(markup.includes('最高'), '提示里该说清最高档是哪一档');
});

check('面板：在最高档时深度模式开关可用', () => {
  const sessionId = 'ui-check-panel-max';
  const snapshot = {
    current: { provider: 'p1', model: 'm1', reasoningEffort: 'max' },
    groups: SNAPSHOT.groups,
  };
  setState(sessionId, { open: true, snapshot: snapshot, settings: { enabled: true }, deep: { enabled: false, effort: null } });
  const markup = body(html(React.createElement(effort.__ui.EffortPanel, { t: t, sessionId: sessionId, ctx: {} })));
  const tag = markup.match(/<button[^>]*role="switch"[^>]*>/);
  assert.ok(tag !== null, '缺深度模式开关');
  assert.ok(!tag[0].includes('disabled'), '在最高档时开关不该是禁用的');
});

check('设置页：标题、开关与文案框都在', () => {
  setPrefs({ settings: { enabled: true, notice: '别省 token' }, error: '', status: '', busy: false });
  const markup = html(React.createElement(effort.__ui.EffortSettings, { t: t }));
  assert.ok(markup.includes('dsh-ef-page'), '缺设置页容器');
  assert.ok(markup.includes(zh.title), '缺标题');
  assert.ok(markup.includes(zh.enabled), '缺总开关');
  assert.ok(markup.includes('别省 token'), '缺注入文案');
  assert.ok(markup.includes('effort_notice'), '缺 complete 人格要用到的变量名提示');
});

console.log('');
if (failures.length > 0) {
  console.error(`✗ 有 ${failures.length} 项未通过：`);
  for (const failure of failures) console.error(`  - ${failure.name}: ${failure.error.message}`);
  process.exit(1);
}
console.log(`✓ 推理档位渲染自检通过（${passed} 项）`);
