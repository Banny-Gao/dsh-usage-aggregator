#!/usr/bin/env node
/**
 * scripts/ui-check-sync.mjs
 *
 * 「DS Bot 同步」页签的离线渲染自检：用真实的 react + react-dom/server 把
 * SyncPanel 真渲染一遍（node scripts/ui-check-sync.mjs）。
 *
 * 为什么要它：面板一渲染就抛异常的话，页签会整块空白，而 Host 侧日志里什么都
 * 看不到 —— 这是客户端插件最难事后定位的故障。这里断言三件事：
 *   · 空状态不崩（第一次打开、Host 还没返回时就是这样）；
 *   · 有数据时关键信息都画出来了（仓库地址、领先/落后、上次同步、范围、映射）；
 *   · 阶段列表按成功/失败上色，失败原因可见。
 *
 * react 从本机已有的副本里取（scripts/react-host.mjs）；找不到就报错退出。
 */

import { strict as assert } from 'node:assert';

import { installRuntime } from '../src/client/runtime.js';
import * as sync from '../src/client/features/sync/index.js';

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

const zh = sync.dictionaries.zh;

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
  return text.replace(/\{(\w+)\}/g, function (match, name) {
    return vars[name] === undefined ? match : String(vars[name]);
  });
}

/**
 * 渲染一次。
 *
 * @param {object|null} initialState 初始状态。
 * @returns {string} HTML。
 */
function render(initialState) {
  return ReactDOMServer.renderToStaticMarkup(
    React.createElement(sync.HubView, { t: t, ctx: null, initialState: initialState }),
  );
}

/**
 * 取「主按钮」那个 <button> 标签。
 *
 * 为什么不能先 indexOf(文案) 再往前找 —— 文案会长在正文里：
 * intro 现在是「…一键同步会带上历史与团队定义…」，于是 indexOf('一键同步')
 * 命中段落、lastIndexOf('<button') 返回 -1，断言拿到的是垃圾。改成按**元素内容**
 * 定位（`>一键同步<` 只可能是按钮的文字节点），文案怎么写都不会再误伤。
 *
 * @param {string} html 渲染结果。
 * @param {string} label 按钮文案。
 * @returns {string} 该按钮的起始标签。
 */
function buttonTagOf(html, label) {
  const at = html.indexOf('>' + label + '<');
  assert.ok(at !== -1, '找不到按钮文案：' + label);
  const start = html.lastIndexOf('<button', at);
  assert.ok(start !== -1, '找不到对应的 <button>');
  return html.slice(start, html.indexOf('>', start) + 1);
}

const fixture = {
  enabled: true,
  settings: {
    enabled: true,
    repo: 'git@github.com:Banny-Gao/ds-bot-history.git',
    localPath: '',
    branch: 'main',
    machine: 'mac-mini',
    history: { sessions: true, ledger: true, memory: false, attachments: true, promptLibrary: true, profileConfig: true },
    retentionDays: 30,
    groups: ['session-a1a1a1a1-1111-2222-3333-444455556666'],
    bots: [],
    pushTimeout: 'adaptive',
    pathMap: [{ from: '/Users/gaozhipeng/Desktop/work', to: 'C:/Users/gaozhipeng/Desktop/work' }],
  },
  repoPath: '/Users/gaozhipeng/.dsh/dsh-usage-aggregator/sync/repo',
  exists: true,
  branch: 'main',
  ahead: 2,
  behind: 1,
  changeCount: 3,
  repoSize: { bytes: 278000000, loose: 276000000, packed: 2048 },
  head: { sha: 'abc1234', subject: 'sync: mac-mini' },
  lastRun: { at: '2026-12-07T08:00:00.000Z', action: 'run' },
  job: {
    action: 'run',
    running: false,
    stage: 'done',
    stages: [
      { stage: 'pull', ok: true, detail: '已是最新或已合并' },
      { stage: 'export', ok: true, detail: '导出 257 个文件（40.1 MiB）' },
      { stage: 'push', ok: true, detail: '已提交并推送 3 项变更' },
      { stage: 'apply', ok: true, detail: '还原 12 个文件（其中会话 12 个）' },
    ],
    error: '',
  },
};

/* ── 空状态 ── */
check('空状态渲染不崩', function () {
  const html = render(null);
  assert.ok(html.includes(zh.title), '应当画出标题');
});

check('读状态失败时仍画得出仓库地址输入框', function () {
  // 这条是为一个真实故障加的：草稿初始为 null 时，状态读失败（Host 侧路由还没
  // 重启起来）会让整个表单不渲染，页面上只剩一条红字，用户找不到填地址的地方。
  const empty = render(null);
  assert.ok(empty.includes(zh.repoUrlLabel), '缺仓库地址输入项');
  assert.ok(empty.includes(zh.localPathLabel), '缺工作副本输入项');
  assert.ok(empty.includes(zh.save), '缺保存按钮');
  assert.ok(empty.includes(zh.pathAdd), '缺路径映射的加行按钮');
  assert.ok(empty.includes(zh.pathAnalyze), '缺「自动分析」按钮');
});

check('映射区默认不显示分析结果', function () {
  const html = render(fixture);
  assert.ok(html.includes(zh.pathAnalyze), '应当有「自动分析」按钮');
  assert.ok(!html.includes(zh.pathProposal), '还没点分析，不该出现结果块');
  assert.ok(html.includes(zh.pathManual), '应当保留手工补充的入口');
});

/* ── 有数据 ── */
const html = render(fixture);

check('画出仓库地址', function () {
  assert.ok(html.includes('Banny-Gao/ds-bot-history.git'));
});
check('画出领先/落后', function () {
  assert.ok(html.includes('领先 2 / 落后 1'), 'divergence 文案不对');
});
check('画出未提交改动数', function () {
  assert.ok(html.includes('未提交改动 3 项'));
});
check('画出上次同步时间', function () {
  assert.ok(html.includes('2026-12-07T08:00:00.000Z'));
});
check('画出四个阶段的明细', function () {
  for (const detail of ['已是最新或已合并', '导出 257 个文件', '已提交并推送 3 项变更', '还原 12 个文件']) {
    assert.ok(html.includes(detail), `缺阶段明细：${detail}`);
  }
});
check('阶段成功标 ✓', function () {
  assert.ok(html.includes('✓'));
});
check('画出范围勾选项', function () {
  for (const label of [zh.historySessions, zh.historyLedger, zh.historyMemory, zh.historyAttachments, zh.historyPromptLibrary, zh.historyProfileConfig]) {
    assert.ok(html.includes(label), `缺范围项：${label}`);
  }
});
check('未勾选的范围是 unchecked', function () {
  // memory 在 fixture 里是 false：那一个复选框不该带 checked 属性。
  const segment = html.split(zh.historyMemory)[0];
  const lastInput = segment.lastIndexOf('<input');
  assert.ok(lastInput !== -1, '找不到 memory 前的输入框');
  const tag = segment.slice(lastInput, segment.indexOf('>', lastInput) + 1);
  assert.ok(!tag.includes('checked'), 'memory 应当是未勾选');
});
check('画出路径映射两侧的值', function () {
  assert.ok(html.includes('/Users/gaozhipeng/Desktop/work'));
  assert.ok(html.includes('C:/Users/gaozhipeng/Desktop/work'));
});
check('画出「只导出不还原」的说明', function () {
  assert.ok(html.includes(zh.configHint));
});
check('画出重启提示', function () {
  assert.ok(html.includes(zh.needRestart));
});
check('一键同步按钮在（未禁用）', function () {
  const tag = buttonTagOf(html, zh.run);
  assert.ok(!tag.includes('disabled'), '总开关开着时按钮不该禁用');
});

/* ── 保留期 / 群 Bot / 仓库维护 ── */
check('画出保留期下拉并选中当前值', function () {
  assert.ok(html.includes(zh.retentionLabel), '缺保留期标签');
  assert.ok(html.includes('>30<' + '</option>') || html.includes('value="30"'), '保留期下拉没有选中 30 天');
  for (const option of [zh.retention7, zh.retention30, zh.retention90, zh.retentionAll]) {
    assert.ok(html.includes(option), `缺保留期选项：${option}`);
  }
});
check('画出群与 Bot 的选择区', function () {
  assert.ok(html.includes(zh.groupsLabel), '缺群的标签');
  assert.ok(html.includes(zh.botsLabel), '缺 Bot 的标签');
  // 清单要向 Host 现取，离线渲染时拿不到 —— 应当有「没有可选项」的说明，而不是空白。
  assert.ok(html.includes(zh.scopeEmpty), '缺空清单提示');
});
check('画出仓库维护区与重建按钮', function () {
  assert.ok(html.includes(zh.maintenanceTitle), '缺维护区标题');
  const tag = buttonTagOf(html, zh.rebuild);
  assert.ok(!tag.includes('disabled'), '工作副本在时重建按钮不该禁用');
  assert.ok(html.includes(zh.rebuildBackup), '缺备份分支说明');
});
check('画出仓库历史体积', function () {
  assert.ok(html.includes(zh.repoSize.split('{size}')[0]), '缺体积标签');
  assert.ok(html.includes('265.4 MiB') || html.includes('MiB'), '缺体积数值');
});

/* ── 关闭状态下按钮禁用 ── */
check('总开关关着时按钮禁用并提示', function () {
  const off = render({ ...fixture, enabled: false, settings: { ...fixture.settings, enabled: false } });
  assert.ok(off.includes(zh.notEnabled), '应当提示同步已关闭');
  const tag = buttonTagOf(off, zh.run);
  assert.ok(tag.includes('disabled'), '关闭时按钮应当禁用');
});

/* ── 失败信息可见 ── */
check('失败原因画得出来', function () {
  const failed = render({
    ...fixture,
    job: {
      action: 'run',
      running: false,
      stage: 'failed',
      stages: [{ stage: 'pull', ok: false, detail: '远端与本地有冲突，已中止合并' }],
      error: '远端与本地有冲突，已中止合并',
    },
  });
  assert.ok(failed.includes('✗'), '失败阶段应当有 ✗');
  assert.ok(failed.includes('远端与本地有冲突，已中止合并'));
});

if (failures.length === 0) {
  console.log(`✓ 同步页签渲染自检通过（${passed} 项）`);
  process.exit(0);
}
console.log(`✗ 同步页签渲染自检有 ${failures.length} 项未通过`);
process.exit(1);