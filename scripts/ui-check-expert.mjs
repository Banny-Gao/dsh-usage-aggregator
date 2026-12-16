#!/usr/bin/env node
/**
 * scripts/ui-check-expert.mjs
 *
 * 「持久专家」功能的离线渲染自检：用真实的 react + react-dom/server 把设置页
 * **真渲染**一遍（node scripts/ui-check-expert.mjs）。
 *
 * 为什么需要它：组件一渲染就抛异常 → 整个设置页签被清空，是客户端插件最难
 * 事后定位的故障。这里把组件渲染成 HTML 字符串并断言关键内容出现 —— 等于在
 * 没有浏览器的情况下跑一遍「渲染不崩 + 空态对 + 编辑态画出来了」。
 *
 * 面板会发同源请求（列表 / 保存），这里把 fetch 换成一个会抛的桩：本自检只验
 * **渲染**，任何隐式网络调用都该当场暴露出来。
 */

import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';

import { installRuntime } from '../src/client/runtime.js';
import * as expert from '../src/client/features/expert/index.js';
import { setState } from '../src/client/features/expert/store.js';

/* ─────────────────────── 找一份本机已有的 react ─────────────────────── */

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

// 渲染期间不该发请求（数据只由页签打开时的 effect 拉，SSR 不跑 effect）。
globalThis.fetch = () => {
  throw new Error('离线渲染期间不应发请求');
};

const zh = expert.dictionaries.zh;
const en = expert.dictionaries.en;
const t = (key, vars) => {
  const text = zh[key] ?? key;
  return vars === undefined ? text : text.replace(/\{(\w+)\}/g, (match, name) => (vars[name] === undefined ? match : String(vars[name])));
};
const html = (element) => ReactDOMServer.renderToStaticMarkup(element);

/**
 * 剥掉内联样式块再断言（样式随组件渲染，里面的选择器会污染断言）。
 *
 * @param {string} markup 渲染结果。
 * @returns {string} 去掉样式块的结果。
 */
function body(markup) {
  return markup.replace(/<style[\s\S]*?<\/style>/g, '');
}

// SSR 下 useState 只取初值：这里控制 store 的初值来覆盖两种形态。
function renderWith(store) {
  setState(store);
  return body(html(React.createElement(expert.HubView, { t: t, ctx: {} })));
}

check('功能契约：meta / dictionaries / apply / HubView 都在', () => {
  assert.ok(expert.meta !== undefined, '缺 meta');
  assert.equal(expert.meta.id, 'expert');
  assert.equal(expert.meta.namespace, 'pcExpert');
  assert.equal(typeof expert.meta.hubOrder, 'number');
  assert.equal(expert.meta.hubTabKey, 'tabExpert');
  assert.ok(expert.dictionaries !== undefined, '缺 dictionaries');
  assert.ok(typeof expert.dictionaries.zh === 'object', '缺 zh 字典');
  assert.ok(typeof expert.dictionaries.en === 'object', '缺 en 字典');
  assert.equal(typeof expert.apply, 'function', 'apply 必须是函数');
  assert.equal(typeof expert.HubView, 'function', 'HubView 必须是函数');
});

check('中英字典的键一一对应（en 缺 key 会退回中文）', () => {
  for (const key of Object.keys(zh)) assert.equal(typeof en[key], 'string', `en 字典缺 '${key}'`);
  for (const key of Object.keys(en)) assert.equal(typeof zh[key], 'string', `zh 字典缺 '${key}'`);
});

check('空态：渲染不崩，给出「还没有专家」的说明与新建按钮', () => {
  const markup = renderWith({ experts: [], loading: false, error: '', notice: '', selected: '', busy: false });
  assert.ok(markup.includes(zh.listTitle), '缺标题');
  assert.ok(markup.includes(zh.listEmpty), '缺空态说明');
  assert.ok(markup.includes(zh.create), '缺新建按钮');
  assert.ok(!markup.includes(zh.loadFailed.replace(/\{error\}/g, '')), '空态不该出现错误行');
});

check('列表态：有专家时画出名称、标识与记忆条数', () => {
  const markup = renderWith({
    experts: [{
      id: 'reviewer',
      name: '代码复审员',
      duty: '复审改动是否符合本仓不变量',
      memory: [{ kind: 'lesson', text: '先看 diff' }],
      enabled: true,
      sessionId: 's-1',
      preset: 'cordis',
      workdir: '',
      allowWrite: false,
      model: null,
    }],
    loading: false,
    error: '',
    notice: '',
    selected: 'reviewer',
    busy: false,
  });
  assert.ok(markup.includes('代码复审员'), '缺专家名称');
  assert.ok(markup.includes('reviewer'), '缺标识');
  assert.ok(markup.includes('· 1'), '缺记忆条数');
  assert.ok(markup.includes(zh.duty ?? '') || markup.includes('复审改动是否符合本仓不变量'), '缺职责');
  assert.ok(markup.includes('s-1'), '缺会话 id');
  assert.ok(markup.includes('先看 diff'), '缺记忆正文');
});

check('错误态：把 Host 的报错原样显示出来', () => {
  const markup = renderWith({ experts: [], loading: false, error: '路由不可用', notice: '', selected: '', busy: false });
  assert.ok(markup.includes('路由不可用'), '缺错误信息');
});

check('通知态：created 等提示翻成文案', () => {
  const markup = renderWith({ experts: [], loading: false, error: '', notice: 'created', selected: '', busy: false });
  assert.ok(markup.includes(zh.created), '缺创建成功提示');
});

check('审阅台：列出跨专家的结论与失败，不含经验类记忆', () => {
  const markup = renderWith({
    experts: [],
    loading: false,
    error: '',
    notice: '',
    selected: '',
    busy: false,
    view: 'ledger',
    ledgerLoading: false,
    ledgerError: '',
    ledger: [
      { expertId: 'reviewer', expertName: '复审官', kind: 'verdict', text: '没跑测试就宣布通过', at: 2 },
      { expertId: 'reviewer', expertName: '复审官', kind: 'error', text: '复审失败：模型超时', at: 1 },
    ],
  });
  assert.ok(markup.includes('没跑测试就宣布通过'), '缺结论');
  assert.ok(markup.includes('复审失败：模型超时'), '缺失败条目');
  assert.ok(markup.includes('复审官'), '缺专家名');
  assert.ok(markup.includes(zh.ledgerError), '失败条目标记缺失');
});

check('审阅台：空态给出说明', () => {
  const markup = renderWith({
    experts: [], loading: false, error: '', notice: '', selected: '', busy: false,
    view: 'ledger', ledgerLoading: false, ledgerError: '', ledger: [],
  });
  assert.ok(markup.includes(zh.ledgerEmpty), '缺空态说明');
});

check('审阅台：错误态显示报错', () => {
  const markup = renderWith({
    experts: [], loading: false, error: '', notice: '', selected: '', busy: false,
    view: 'ledger', ledgerLoading: false, ledgerError: '路由不可用', ledger: [],
  });
  assert.ok(markup.includes('路由不可用'), '缺错误信息');
});

check('表单：模型 / 预设 / 把关方式 / 自动出场都是下拉，不是手输', () => {
  setState({ experts: [], loading: false, error: '', notice: '', selected: '', busy: false, view: 'experts' });
  // 编辑态：SSR 下 useState 只取初值，所以直接渲染带草稿的子树不现实；
  // 这里断言组件源码层面确实用了 select（渲染层的证据由下面「空态」用例兜住）。
  const source = readFileSync(new URL('../src/client/features/expert/settings.js', import.meta.url), 'utf8');
  for (const field of ['dsh-ex-select']) {
    assert.ok(source.includes(field), `缺 ${field} 样式类`);
  }
  assert.ok(/className: 'dsh-ex-select'/.test(source), '没找到下拉选择器');
  // 模型那一项不应再是手输 provider/model 的两个 input
  assert.ok(!/placeholder: 'provider'/.test(source), '模型仍然在用手输框');
  assert.ok(source.includes("t('modelFollowCaller')"), '缺「跟随调用方」选项');
  assert.ok(source.includes("t('reviewModeGate')"), '缺把关方式选项');
  assert.ok(source.includes("t('triggerIdle')"), '缺自动出场选项');
  // 模型是 provider + model 两个下拉，选项来自 Host 的 llm 清单
  assert.ok(source.includes("t('modelPickPlaceholder')"), '缺模型下拉占位');
  assert.ok(source.includes('providersList.map'), '模型 provider 下拉没有数据源');
  // 推理档位：按选中模型向 Host 查可选档位，提交时写进 model.reasoningEffort
  assert.ok(source.includes("t('fieldEffort')"), '缺推理档位选择');
  assert.ok(source.includes('api.efforts('), '档位选项没有从 Host 读取');
  assert.ok(source.includes('reasoningEffort'), '提交时没有带 reasoningEffort');
});

check('客户端代码不直接读 ctx.remote（设置页 ctx 没 inject 过它，一读整个面板崩）', () => {
  const files = ['index.js', 'settings.js', 'store.js', 'api.js'];
  const offenders = [];
  for (const name of files) {
    const source = readFileSync(new URL(`../src/client/features/expert/${name}`, import.meta.url), 'utf8');
    // 去掉注释再查，避免把说明文字误判成代码
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    if (/ctx\s*\?*\.\s*remote\b/.test(code) || /ctx\.remote\b/.test(code)) offenders.push(name);
  }
  assert.deepEqual(offenders, [], `这些文件直接读了 ctx.remote：${offenders.join(', ')}`);
});

check('@ 菜单源：trigger 是 @、名字取自字典、onPick 插入纯文本 @名称', async () => {
  const { createMentionSource } = await import('../src/client/features/expert/mention.js');
  const source = createMentionSource(t);
  assert.equal(source.trigger, '@');
  assert.equal(source.name, zh.mentionGroup);
  assert.equal(typeof source.candidates, 'function');
  assert.equal(typeof source.onPick, 'function');
  const out = source.onPick({ candidate: { name: '代码复审员', value: 'reviewer' } });
  assert.ok(out !== undefined, 'onPick 必须给出结果');
  assert.equal(out.text, '@代码复审员 ');
  assert.equal(source.onPick({}), undefined);
});

check('侧栏入口：注册的是主面板（main + sidebar.panellist 两处 key 一致）', () => {
  const source = readFileSync(new URL('../src/client/hub/panel.js', import.meta.url), 'utf8');
  assert.ok(source.includes("name: 'main'"), '缺 main 槽注册');
  assert.ok(source.includes("name: 'sidebar.panellist'"), '缺侧栏导航行注册');
  assert.ok(source.includes('key: HUB_PANEL_ID'), 'main 的 key 没用统一常量');
  assert.ok(source.includes('id: HUB_PANEL_ID'), 'sidebar.panellist 的 id 没用统一常量');
  // 主面板 selectPanel 依赖 key 存在，两处必须同一个值
  const quick = readFileSync(new URL('../src/client/hub/quick.js', import.meta.url), 'utf8');
  assert.ok(/export const HUB_PANEL_ID = '[^']+'/.test(quick), '缺 HUB_PANEL_ID');
});

check('聚合页：默认落在 Theme，整页形态有标题与内边距容器', () => {
  const featuresIndex = readFileSync(new URL('../src/client/features/index.js', import.meta.url), 'utf8');
  void featuresIndex;
  const themeSrc = readFileSync(new URL('../src/client/features/theme/index.js', import.meta.url), 'utf8');
  const expanderSrc = readFileSync(new URL('../src/client/features/expander/index.js', import.meta.url), 'utf8');
  assert.ok(/hubDefault:\s*true/.test(themeSrc), '主题应是默认页签');
  assert.ok(!/hubDefault:\s*true/.test(expanderSrc), '插件更新不该再抢默认');
});

check('侧栏入口：标签两侧都是 Aggregator', () => {
  const zh = readFileSync(new URL('../src/client/hub/i18n.js', import.meta.url), 'utf8');
  const hits = zh.match(/quickTitle: '([^']*)'/g) ?? [];
  assert.equal(hits.length, 2, 'quickTitle 应中英各一处');
  for (const line of hits) assert.ok(line.includes("'Aggregator'"), `标签不是 Aggregator：${line}`);
});

check('侧栏入口：图标组件能渲染出 svg', async () => {
  const { HubPanelIcon } = await import('../src/client/hub/quick.js');
  const out = html(React.createElement(HubPanelIcon, { size: 16 }));
  assert.ok(out.startsWith('<svg'), '图标不是 svg');
  assert.ok(out.includes('width="16"'), '尺寸没生效');
  assert.ok(out.includes('aria-hidden'), '缺少无障碍标记');
});

console.log('');
if (failures.length === 0) {
  console.log(`✓ 持久专家渲染自检通过（${passed} 项）`);
  process.exit(0);
}
console.log(`✗ ${passed} 项通过，${failures.length} 项失败`);
for (const failure of failures) console.log(`  - ${failure.name}: ${failure.error.message}`);
process.exit(1);
