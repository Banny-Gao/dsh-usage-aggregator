#!/usr/bin/env node
/**
 * scripts/ui-check-dingtalk.mjs
 *
 * 「钉钉沙发」的离线渲染自检：用真实的 react + react-dom/server 把**卡片正文**
 * 与**设置页视图**真渲染一遍（node scripts/ui-check-dingtalk.mjs）。
 *
 * 为什么需要它：组件一渲染就抛异常 → 整块卡片被清空，是客户端插件最难事后
 * 定位的故障（控制台只留一行 slot entry crashed）。这里把组件渲染成 HTML
 * 字符串并断言关键内容出现 —— 等于在没有浏览器的情况下跑一遍
 * 「渲染不崩 + 画对了 + 三个按钮都在 + 状态行对得上」。
 *
 * react 从本机 pnpm store 里取（客户端跑的就是 react 18.3.1）。找不到时**报错退出**，
 * 不静默通过 —— 静默通过等于「自检没跑但看着像跑过了」。
 */

import { strict as assert } from 'node:assert';
import { fileURLToPath } from 'node:url';

import { installRuntime } from '../src/client/runtime.js';
import { DingtalkCardBody } from '../src/client/features/dingtalk/card.js';
import { DingtalkEntry } from '../src/client/features/dingtalk/badge.js';
import { DingtalkPanel } from '../src/client/features/dingtalk/panel.js';
import { zh } from '../src/client/features/dingtalk/i18n.js';

// 卡片正文里的 <style> 要一个 document 才能插进去 —— Node 里没有，补一个最小的。
if (typeof globalThis.document === 'undefined') {
  globalThis.document = {
    head: { appendChild() {} },
    createElement: () => ({ setAttribute() {}, remove() {}, appendChild() {}, textContent: '', style: {} }),
  };
}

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

/** 把 {占位} 换成值的 translator。 */
const t = (key, vars) => {
  const text = zh[key] ?? key;
  if (vars === undefined) return text;
  return text.replace(/\{(\w+)\}/g, (_all, name) => String(vars[name] ?? ''));
};

/** 假的折叠组件（宿主的 FoldedText 在离线环境里用不着真折叠）。 */
const Folded = (props) => React.createElement('p', { className: 'folded' }, props.text);

/** 卡片提议。 */
const proposal = {
  callId: 'call-1',
  turn: 1,
  action: 'dingtalk.send',
  title: '验收示例：把结论发给验收人',
  brief: '验收用的一张示例卡片',
  details: {
    recipient: '验收示例·假人',
    recipientId: 'odt-fake-person-0001',
    channel: 'dm',
    reason: '验收三个按钮与回执回写',
    body: '结论：钉钉沙发已装进插件。\n复现步骤：设置页 → 钉钉 → 打开。',
  },
};

/**
 * 去掉 <style> 块再断言。
 *
 * 样式随组件渲染，里面也有 .dsh-dt-actions 这些类名 —— 直接在整段 HTML 上
 * 找会命中样式表，断言就分不清「元素在」还是「规则在」。
 *
 * @param {string} html 渲染结果。
 * @returns {string} 去掉样式块后的标记。
 */
function markup(html) {
  return html.replace(/<style[\s\S]*?<\/style>/g, '');
}

/** 渲染卡片正文。 */
function renderCard(decision) {
  return ReactDOMServer.renderToStaticMarkup(
    React.createElement(DingtalkCardBody, {
      proposal,
      decision,
      sessionId: 'session-1',
      summary: React.createElement('strong', { className: 'title' }, proposal.title),
      Folded,
      act: async () => ({ status: 'accepted' }),
      t,
    })
  );
}

/* ── 卡片：未确认时的样子 ── */

const fresh = renderCard(undefined);
const freshMarkup = markup(fresh);

check('卡片渲染得出来', () => assert.ok(fresh.length > 0));
check('顶部有标题带与状态徽标', () => {
  assert.ok(freshMarkup.includes('dsh-dt-head'));
  assert.ok(freshMarkup.includes('dsh-dt-badge'));
});
check('收件人带姓名与唯一标识片段', () => {
  assert.ok(freshMarkup.includes('验收示例·假人'));
  assert.ok(freshMarkup.includes('…0001'));
});
check('写了为什么发给他', () => assert.ok(freshMarkup.includes('验收三个按钮与回执回写')));
check('拟好的正文在卡片里', () => assert.ok(freshMarkup.includes('钉钉沙发已装进插件')));
check('三个按钮都在', () => {
  assert.ok(freshMarkup.includes('>发送<'));
  assert.ok(freshMarkup.includes('改一下'));
  assert.ok(freshMarkup.includes('不用了'));
});
check('有改稿输入框', () => assert.ok(freshMarkup.includes('dsh-dt-input')));
check('主按钮是 primary', () => assert.ok(freshMarkup.includes('dsh-dt-btn is-primary')));

/* ── 卡片：已发送 / 未确认送达 / 失败 ── */

check('已发送：显示 messageId，不再给动作', () => {
  const html = markup(renderCard({ callId: 'call-1', action: 'dingtalk.send', phase: 'sent', data: { messageId: 'msg-1' } }));
  assert.ok(html.includes('已发送'));
  assert.ok(html.includes('msg-1'));
  assert.ok(!html.includes('dsh-dt-actions'));
});
check('未确认送达：明说没确认，不报成功', () => {
  const html = markup(renderCard({ callId: 'call-1', action: 'dingtalk.send', phase: 'submitted', data: { taskId: 'task-1' } }));
  assert.ok(html.includes('未确认送达'));
});
check('失败：显示原因并留着重试', () => {
  const html = markup(renderCard({ callId: 'call-1', action: 'dingtalk.send', phase: 'failed', data: { error: '本机没有装 dws 命令' } }));
  assert.ok(html.includes('本机没有装 dws 命令'));
  assert.ok(html.includes('dsh-dt-actions'));
});
check('同名多人：列出候选', () => {
  const html = markup(renderCard({
    callId: 'call-1',
    action: 'dingtalk.send',
    phase: 'ambiguous',
    data: { candidates: [{ name: '张伟', label: '张伟（…0002）', openDingTalkId: 'odt-2' }] },
  }));
  assert.ok(html.includes('dsh-dt-candidate'));
  assert.ok(html.includes('张伟'));
});

/* ── 设置页 ── */

/**
 * 渲染设置页。
 *
 * @param {object} overrides 要覆盖的状态字段。
 * @returns {string} 渲染结果。
 */
function renderPanel(overrides) {
  const base = {
    ok: true,
    enabled: true,
    settings: { enabled: true, pollIntervalSeconds: 180 },
    availability: { installed: false, version: '', path: '', loggedIn: 'unknown', installers: [] },
    install: { running: false, stage: '', method: '', ok: false, error: '' },
    unread: 2,
    baselined: true,
    lastPollAt: 0,
    lastPollCount: 0,
    lastRelevant: 0,
    lastBaselined: 3,
    lastError: '',
  };
  return ReactDOMServer.renderToStaticMarkup(
    React.createElement(DingtalkPanel, { t, initialStatus: { ...base, ...overrides } })
  );
}

const panel = renderPanel({});

check('设置页渲染得出来', () => assert.ok(panel.length > 0));
check('设置页有开关与状态', () => {
  assert.ok(markup(panel).includes('启用'));
  assert.ok(markup(panel).includes('未读'));
});
check('没有 dws 时如实说没有', () => assert.ok(markup(panel).includes('没有 dws 命令')));

/* ── 设置页：缺 dws 时的自动安装 ── */

check('缺 dws 时给出自动安装按钮', () => {
  const html = markup(renderPanel({ availability: { installed: false, version: '', path: '', loggedIn: 'unknown', installers: [{ id: 'npm', label: 'npm 全局安装' }] } }));
  assert.ok(html.includes('自动安装 dws'), '要有安装按钮');
  assert.ok(html.includes('npm 全局'), '要说清会用哪条路');
});

check('本机没有安装器时如实说没有，并提示手动装', () => {
  const html = markup(renderPanel({ availability: { installed: false, version: '', path: '', loggedIn: 'unknown', installers: [] } }));
  assert.ok(html.includes('没找到可用的安装器'));
});

check('安装中：按钮禁用并显示进度', () => {
  const html = markup(renderPanel({
    availability: { installed: false, version: '', path: '', loggedIn: 'unknown', installers: [{ id: 'npm', label: 'npm 全局安装' }] },
    install: { running: true, stage: 'installing', method: 'npm', ok: false, error: '' },
  }));
  assert.ok(html.includes('正在装 dws'));
  assert.ok(html.includes('npm 全局'));
  assert.ok(html.includes('disabled'), '安装中按钮要禁用');
});

check('装完：报成功并说清用的哪条路', () => {
  const html = markup(renderPanel({
    availability: { installed: true, version: 'dws 1.0.99', path: '/home/u/.local/bin/dws', loggedIn: 'yes', installers: [] },
    install: { running: false, stage: 'done', method: 'npm', ok: true, error: '' },
  }));
  assert.ok(html.includes('dws 装好了'));
  assert.ok(html.includes('npm 全局'));
  assert.ok(html.includes('/home/u/.local/bin/dws'), '要显示 dws 的实际路径');
});

check('装不上：显示原因', () => {
  const html = markup(renderPanel({
    availability: { installed: false, version: '', path: '', loggedIn: 'unknown', installers: [{ id: 'npm', label: 'npm 全局安装' }] },
    install: { running: false, stage: 'failed', method: 'npm', ok: false, error: 'E404 not found' },
  }));
  assert.ok(html.includes('装不上'));
  assert.ok(html.includes('E404 not found'));
});

check('装了但没登录：面板里给一键授权（插件不碰凭据）', () => {
  const html = markup(renderPanel({
    availability: { installed: true, version: 'dws 1.0.99', path: '', loggedIn: 'no', installers: [] },
    auth: { running: false, phase: 'idle', userCode: '', verifyUrl: '', profile: '', ok: false, error: '', startedAt: 0, finishedAt: 0 },
  }));
  assert.ok(html.includes('>一键授权<'), '要有【一键授权】按钮');
  assert.ok(html.includes('不用去终端'), '登录提示要指向面板按钮，不是终端');
  assert.ok(!html.includes('自动安装 dws'), '已经装了就不该再显示安装按钮');
});

/* ── 设置页：一键授权 ── */

check('授权中：摆出设备码与可点的验证链接', () => {
  const html = markup(renderPanel({
    availability: { installed: true, version: 'dws 1.0.99', path: '', loggedIn: 'no', installers: [] },
    auth: {
      running: true,
      phase: 'waiting',
      userCode: 'ABCD-1234',
      verifyUrl: 'https://login.dingtalk.com/oauth2/challenge?code=ABCD-1234',
      profile: 'default',
      ok: false,
      error: '',
      startedAt: 1,
      finishedAt: 0,
    },
  }));
  assert.ok(html.includes('ABCD-1234'), '要显示设备码');
  assert.ok(
    html.includes('href="https://login.dingtalk.com/oauth2/challenge?code=ABCD-1234"'),
    '验证链接要能点开（href 在 HTML 里）',
  );
  assert.ok(html.includes('复制'), '要有复制按钮');
  assert.ok(html.includes('授权中'), '按钮要显示进行中');
});

check('授权失败：显示原因并把按钮留着能再点一次', () => {
  const html = markup(renderPanel({
    availability: { installed: true, version: 'dws 1.0.99', path: '', loggedIn: 'no', installers: [] },
    auth: {
      running: false,
      phase: 'failed',
      userCode: '',
      verifyUrl: '',
      profile: 'default',
      ok: false,
      error: 'dws auth login 退出码 1',
      startedAt: 1,
      finishedAt: 2,
    },
  }));
  assert.ok(html.includes('授权失败'), '要说清是失败');
  assert.ok(html.includes('dws auth login 退出码 1'), '要给出失败原因');
  assert.ok(html.includes('>一键授权<'), '按钮要恢复可点（能重试）');
});

check('老 Host（status 里没有 auth 字段）：渲染不崩，仍有一键授权按钮', () => {
  const html = markup(renderPanel({
    availability: { installed: true, version: 'dws 1.0.99', path: '', loggedIn: 'no', installers: [] },
  }));
  assert.ok(html.includes('>一键授权<'), '老 Host 也要有一键授权按钮');
  assert.ok(!html.includes('设备码'), '没在授权就不该摆设备码');
});

/* ── 全局小徽标：待处理清单 ── */

const badgeItems = [
  {
    id: 'msg-1',
    sender: '钟鹏',
    excerpt: '@张弦 明天细聊一下，看一下这儿需不需要调整一下。',
    text: '@张弦 明天细聊一下，看一下这儿需不需要调整一下。',
    at: Date.now(),
    chatName: '安心筑APP错误上报群',
    conversationId: 'conv-3',
    inProject: true,
    at: true,
    sessionId: 'agent-1',
    cwd: '/Users/u/work/app',
    branch: 'feature/x',
    reqCodes: [],
  },
  {
    id: 'msg-2',
    sender: '前台小妹',
    excerpt: '楼下奶茶店今天买一送一',
    text: '楼下奶茶店今天买一送一',
    at: Date.now(),
    chatName: '前台',
    conversationId: 'conv-2',
    inProject: false,
    at: true,
    sessionId: '',
    cwd: '',
    branch: '',
    reqCodes: [],
  },
];

/**
 * 渲染小徽标。
 *
 * @param {object} overrides 要覆盖的属性。
 * @returns {string} 渲染结果。
 */
function renderBadge(overrides) {
  return ReactDOMServer.renderToStaticMarkup(
    React.createElement(DingtalkEntry, { t, ...overrides })
  );
}

check('徽标渲染得出来', () => assert.ok(renderBadge({ initialItems: badgeItems }).length > 0));
check('本功能的样式跟着组件渲染（漏了面板就是一堆裸元素）', () => {
  // 用**原始** HTML —— markup() 会把 <style> 剥掉，正好把要断言的东西抹了。
  const html = renderBadge({ initialItems: badgeItems });
  assert.ok(html.includes('data-dsh-usage-aggregator="dingtalk"'), '缺本功能的样式表');
});
check('徽标有条数时显示数字', () => {
  const html = markup(renderBadge({ initialItems: badgeItems }));
  assert.ok(html.includes('class="dsh-dock-count"'), '要有条数角标');
  assert.ok(html.includes('2'), '条数是 2');
});
check('有新消息时带闪烁类（常驻但不打断）', () => {
  const html = markup(renderBadge({ initialItems: badgeItems, initialBlinking: true }));
  assert.ok(html.includes('class="dsh-dock-btn dsh-dt-badge-blinking"'), '要有闪烁标记');
  const calm = markup(renderBadge({ initialItems: badgeItems }));
  assert.ok(!calm.includes('dsh-dt-badge-blinking"'), '没有新消息时不该闪');
});
check('入口挂在悬浮栏里，是自绘的气泡图标', () => {
  const html = markup(renderBadge({ initialItems: badgeItems }));
  assert.ok(html.includes('class="dsh-dock-btn'), '要挂在悬浮栏的按钮位上');
  assert.ok(html.includes('<svg'), '图标要自己画（SVG），不是文字');
  assert.ok(!html.includes('>钉<'), '不该再拿一个汉字当图标');
});
check('面板里每条都有【处理】【忽略】', () => {
  // 面板默认收起，这里渲染展开态：用一个带面板结构的初始状态。
  const html = markup(renderBadge({ initialItems: badgeItems, open: true }));
  assert.ok(html.includes('处理'), '要有处理按钮');
  assert.ok(html.includes('忽略'), '要有忽略按钮');
  assert.ok(html.includes('钟鹏'), '要显示发送者');
  assert.ok(html.includes('安心筑APP错误上报群'), '要显示会话名');
  assert.ok(html.includes('楼下奶茶店今天买一送一'), '要显示摘要');
});
check('@我 的条目标出「@我」（好判断这条是不是在找我）', () => {
  const html = markup(renderBadge({ initialItems: badgeItems, open: true }));
  assert.ok(html.includes('dsh-dt-badge-at'), '要有「@我」标记');
  assert.ok(html.includes('@我'), '标记里要写「@我」');
});

check('项目内那条标明会回到当初那个会话', () => {
  const html = markup(renderBadge({ initialItems: badgeItems, open: true }));
  assert.ok(html.includes('回到当初那个会话'), '要说明处理去向');
});

/* ───────────────────────────── 报告 ───────────────────────────── */

console.log('');
if (failures.length > 0) {
  console.error('✗ 钉钉沙发渲染自检未通过（' + failures.length + ' 项）：');
  for (const failure of failures) console.error('  - ' + failure.name + '：' + failure.error.message);
  process.exit(1);
}
console.log('✓ 钉钉沙发渲染自检通过（' + passed + ' 项）');
console.log('');
console.log('── 卡片渲染结果（未确认状态）─────────────────────────────');
console.log(fresh);
console.log('── 设置页渲染结果 ──────────────────────────────────────');
console.log(panel);
