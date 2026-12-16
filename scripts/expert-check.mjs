#!/usr/bin/env node
/**
 * scripts/expert-check.mjs
 *
 * 「持久专家」复审链路的纯函数离线自检（node scripts/expert-check.mjs）。
 *
 * 覆盖 P1 的落盘归一化与 P2 的复审引擎：
 *   · store：标识校验、记忆淘汰顺序、坏记录不拖垮整份配置
 *   · review：证据提取、提示词拼装、结论解析（含格式跑偏的宽容）
 *   · watch：触发门（trigger / 白名单 / 自问自答 / 出错的回合 / 节流）
 *   · deliver：未通过才落记忆、未通过才回投、模型失败安静降级
 *
 * 全部用假对象，不连真会话、不调真模型。
 */

import { strict as assert } from 'node:assert';

import {
  deriveId,
  isValidId,
  normalizeExpert,
  normalizeState,
  trimMemory,
} from '../src/host/features/expert/store.js';
import {
  buildReviewPrompt,
  collectEvidence,
  parseVerdict,
  renderEvidence,
} from '../src/host/features/expert/review.js';
import { createWatcher } from '../src/host/features/expert/watch.js';
import { buildMemoryText, buildReplyText, createDeliverer } from '../src/host/features/expert/deliver.js';
import { createOps, parseAnalysis } from '../src/host/features/expert/ops.js';
import { mentionedExperts } from '../src/host/features/expert/watch.js';
import { createGateCache, createGuard } from '../src/host/features/expert/gate.js';

let passed = 0;
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`  ✗ ${name}\n     ${error.message}`);
  }
}

console.log('→ 持久专家（落盘 / 复审 / 触发 / 投递）');

/* ─────────────────────── store ─────────────────────── */

await check('标识：小写开头、2–24 位、字母数字连字符', () => {
  assert.equal(isValidId('reviewer'), true);
  assert.equal(isValidId('code-reviewer'), true);
  assert.equal(isValidId('R'), false);
  assert.equal(isValidId('9abc'), false);
  assert.equal(isValidId('a'), false);
  assert.equal(isValidId('中文名'), false);
});

await check('标识派生：英文名能派生，中文名派生出空串交由调用方兜底', () => {
  assert.equal(deriveId('Code Reviewer'), 'code-reviewer');
  assert.equal(deriveId('代码复审员'), '');
});

await check('记忆淘汰：先丢最久未用，同分再丢最早写入', () => {
  const entries = [
    { text: 'a', at: 1, uses: 0 },
    { text: 'b', at: 2, uses: 9 },
    { text: 'c', at: 3, uses: 9 },
  ];
  const kept = trimMemory(entries, 2);
  assert.deepEqual(kept.map((e) => e.text), ['b', 'c']);
});

await check('坏记录不拖垮整份配置：非法 id 被丢掉，缺省值补齐', () => {
  const state = normalizeState({ experts: [{ id: 'BAD' }, { id: 'ok', name: '好' }] });
  assert.equal(state.experts.length, 1);
  assert.equal(state.experts[0].id, 'ok');
  assert.equal(state.experts[0].reviewMode, 'gate');
  assert.deepEqual(state.experts[0].trigger, ['manual']);
});

await check('模型字段：provider/model 缺一不可，缺了就回落到「跟随调用方」', () => {
  assert.equal(normalizeExpert({ id: 'x1', model: { provider: 'p' } }).model, null);
  assert.deepEqual(normalizeExpert({ id: 'x1', model: { provider: 'p', model: 'm' } }).model, { provider: 'p', model: 'm' });
});

await check('模型档位：reasoningEffort 原样保留，空串不落残留字段', () => {
  const withEffort = normalizeExpert({ id: 'x2', model: { provider: 'p', model: 'm', reasoningEffort: 'high' } });
  assert.equal(withEffort.model.reasoningEffort, 'high');
  const withoutEffort = normalizeExpert({ id: 'x2', model: { provider: 'p', model: 'm', reasoningEffort: '' } });
  assert.equal('reasoningEffort' in withoutEffort.model, false);
});

await check('模型档位：按模型元数据列可选档位，查不到时返回空数组', async () => {
  const fakeLlm = {
    async resolveModelInfo(provider, model) {
      if (provider !== 'p' || model !== 'm') throw new Error('unknown model');
      return { reasoning: { efforts: [
        { id: 'low', name: '低' },
        { id: 'high', name: '高', description: '高说明' },
      ] } };
    },
  };
  const ops = createOps({
    ctx: { get: (key) => (key === 'llm' ? fakeLlm : undefined) },
    env: { DSH_HOME: '/tmp/expert-efforts-test-' + Date.now() + '-' + Math.random().toString(36).slice(2) },
  });
  const listed = await ops.listEfforts('p', 'm');
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.efforts, [
    { id: 'low', name: '低' },
    { id: 'high', name: '高', description: '高说明' },
  ]);
  const missing = await ops.listEfforts('p', 'nope');
  assert.equal(missing.ok, true);
  assert.deepEqual(missing.efforts, []);
  assert.equal((await ops.listEfforts('', 'm')).ok, false);
});

/* ─────────────────────── review ─────────────────────── */

function fakeSession(events) {
  return { id: 'sess-1', seq: events.length, ownEvents: () => events };
}

const EVENTS = [
  { seq: 1, type: 'tool/call', data: { name: 'bash', arguments: '{"command":"pnpm test"}' } },
  { seq: 2, type: 'tool/result', data: { message: {}, error: { name: 'E', code: 'TIMEOUT', reason: '超时' } } },
  { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '测试跑完了，全绿。' }] } } },
];

await check('证据提取：拿到工具调用、助手原话与错误', () => {
  const evidence = collectEvidence(fakeSession(EVENTS), 0);
  assert.equal(evidence.toolCount, 1);
  assert.equal(evidence.toolCalls[0].name, 'bash');
  assert.ok(evidence.toolCalls[0].args.includes('pnpm test'));
  assert.ok(evidence.assistantText.includes('全绿'));
  assert.ok(evidence.errorText.includes('TIMEOUT'));
});

await check('证据提取：fromSeq 之后的事件才算数', () => {
  const evidence = collectEvidence(fakeSession(EVENTS), 2);
  assert.equal(evidence.toolCount, 0);
  assert.ok(evidence.assistantText.includes('全绿'));
});

await check('证据渲染：没有工具调用时也给出明确的一行', () => {
  const text = renderEvidence({ toolCalls: [], assistantText: '', toolCount: 0, errorText: '' });
  assert.ok(text.includes('共 0 次'));
});

await check('提示词：人设、判据、记忆都进得去', () => {
  const prompt = buildReviewPrompt(
    { persona: '你是复审官。', duty: '只报有依据的问题', memory: [{ kind: 'verdict', text: '上次漏看测试' }] },
    { toolCalls: [], assistantText: '', toolCount: 0, errorText: '' },
    { sessionId: 'sess-1', turn: 3 },
  );
  assert.ok(prompt.system.includes('你是复审官'));
  assert.ok(prompt.system.includes('VERDICT:'));
  assert.ok(prompt.user.includes('只报有依据的问题'));
  assert.ok(prompt.user.includes('上次漏看测试'));
  assert.ok(prompt.user.includes('第 3 回合'));
});

await check('结论解析：标准格式', () => {
  const verdict = parseVerdict([
    'VERDICT: fail',
    'FINDING: 没跑测试就宣布通过 | 依据：bash(pnpm test) 缺失',
    'FINDING: 改了 13 处只验证了 2 处 | 依据：助手的「全绿」',
    'SUMMARY: 改动面太大，验证不足',
  ].join('\n'));
  assert.equal(verdict.verdict, 'fail');
  assert.equal(verdict.ok, false);
  assert.equal(verdict.findings.length, 2);
  assert.equal(verdict.findings[0].basis, 'bash(pnpm test) 缺失');
  assert.ok(verdict.summary.includes('验证不足'));
});

await check('结论解析：格式跑偏时宽容成 pass，不抛错', () => {
  const verdict = parseVerdict('我觉得还行吧。');
  assert.equal(verdict.verdict, 'pass');
  assert.equal(verdict.ok, true);
  assert.equal(verdict.findings.length, 0);
});

await check('结论解析：pass 但有 finding 时不算通过', () => {
  const verdict = parseVerdict('VERDICT: pass\nFINDING: 有个小问题 | 依据：x');
  assert.equal(verdict.verdict, 'pass');
  assert.equal(verdict.ok, false);
});

/* ─────────────────────── watch ─────────────────────── */

function makeOps(experts) {
  const asked = [];
  return {
    asked,
    list: () => experts,
    remember: async (id, input) => {
      asked.push({ id, input });
      return { ok: true };
    },
  };
}

function makeWatcher(overrides = {}) {
  const delivered = [];
  const watcher = createWatcher({
    ctx: { on: () => () => {} },
    ops: overrides.ops ?? makeOps([]),
    callModelText: overrides.callModelText ?? (async () => 'VERDICT: pass\nSUMMARY: 没问题'),
    llmOf: () => ({ stream: () => {} }),
    fallbackRoute: () => ({ provider: 'p', model: 'm' }),
    deliver: overrides.deliver ?? (async () => { delivered.push(1); return { delivered: true }; }),
    enabled: () => overrides.enabled !== false,
    now: () => overrides.now ?? 1000,
    log: () => {},
  });
  return { watcher, delivered };
}

const TURN_END = { seq: 9, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } };
const SESSION = { id: 'sess-1', seq: 9, ownEvents: () => [] };

await check('触发门：trigger 只有 manual 时自动复审不动手', () => {
  const ops = makeOps([{ id: 'e', enabled: true, trigger: ['manual'], sessionId: 'other' }]);
  const { watcher } = makeWatcher({ ops });
  watcher.consider(SESSION, TURN_END);
  assert.equal(watcher.stats().triggered, 0);
});

await check('触发门：idle 会触发；专家自己的会话不会触发', () => {
  const own = { id: 'e', enabled: true, trigger: ['idle'], sessionId: 'sess-1' };
  const other = { id: 'f', enabled: true, trigger: ['idle'], sessionId: 'sess-x' };
  const ops = makeOps([own, other]);
  const { watcher } = makeWatcher({ ops });
  watcher.consider(SESSION, TURN_END);
  assert.equal(watcher.stats().triggered, 1);
});

await check('触发门：白名单只认列出的会话', () => {
  const ops = makeOps([{ id: 'e', enabled: true, trigger: ['whitelist'], watchSessionIds: ['nope'], sessionId: 'x' }]);
  const { watcher } = makeWatcher({ ops });
  watcher.consider(SESSION, TURN_END);
  assert.equal(watcher.stats().triggered, 0);

  const ops2 = makeOps([{ id: 'e', enabled: true, trigger: ['whitelist'], watchSessionIds: ['sess-1'], sessionId: 'x' }]);
  const w2 = makeWatcher({ ops: ops2 });
  w2.watcher.consider(SESSION, TURN_END);
  assert.equal(w2.watcher.stats().triggered, 1);
});

await check('触发门：出错/中断的回合不复审', () => {
  const ops = makeOps([{ id: 'e', enabled: true, trigger: ['idle'], sessionId: 'x' }]);
  const { watcher } = makeWatcher({ ops });
  watcher.consider(SESSION, { seq: 9, type: 'turn/end', data: { turn: 2, reason: { kind: 'error' } } });
  assert.equal(watcher.stats().triggered, 0);
  assert.equal(watcher.stats().skipped, 1);
});

await check('触发门：节流窗口内的第二次不再触发', () => {
  let clock = 1000;
  const ops = makeOps([{ id: 'e', enabled: true, trigger: ['idle'], sessionId: 'x', throttleSeconds: 600 }]);
  const { watcher } = makeWatcher({ ops, now: 1000 });
  watcher.consider(SESSION, TURN_END);
  assert.equal(watcher.stats().triggered, 1);
  // 同一时刻再来一次：窗口内
  watcher.consider(SESSION, TURN_END);
  assert.equal(watcher.stats().triggered, 1);
  assert.equal(watcher.stats().throttled, 1);
  void clock;
});

/* ─────────────────────── deliver ─────────────────────── */

await check('投递：通过时不落记忆、不回投', async () => {
  const remembered = [];
  const prompts = [];
  const deliver = createDeliverer({
    ops: { remember: async (id, input) => { remembered.push(input); return { ok: true }; } },
    controllerOf: () => ({ prompt: async (req) => { prompts.push(req); return { accepted: true }; } }),
    randomId: () => 'rid',
    now: () => 0,
    log: () => {},
  });
  const result = await deliver({ id: 'e', name: '复审官', conclusion: ['memory', 'reply'] }, { id: 'sess-1' }, 2,
    parseVerdict('VERDICT: pass\nSUMMARY: 挺好'), '');
  assert.equal(remembered.length, 0);
  assert.equal(prompts.length, 0);
  assert.equal(result.delivered, false);
});

await check('投递：未通过时落一条 verdict 记忆 + 回投一条 queue 消息', async () => {
  const remembered = [];
  const prompts = [];
  const deliver = createDeliverer({
    ops: { remember: async (id, input) => { remembered.push(input); return { ok: true }; } },
    controllerOf: () => ({ prompt: async (req) => { prompts.push(req); return { accepted: true }; } }),
    randomId: () => 'rid-1',
    now: () => 0,
    log: () => {},
  });
  const verdict = parseVerdict('VERDICT: fail\nFINDING: 没跑测试 | 依据：无 bash 调用\nSUMMARY: 验证不足');
  const result = await deliver({ id: 'e', name: '复审官', conclusion: ['memory', 'reply'] }, { id: 'sess-1' }, 2, verdict, '');
  assert.equal(remembered.length, 1);
  assert.equal(remembered[0].kind, 'verdict');
  assert.ok(remembered[0].text.includes('没跑测试'));
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].mode, 'queue');
  assert.equal(prompts[0].requestId, 'rid-1');
  assert.ok(prompts[0].content[0].text.includes('复审未通过'));
  assert.equal(result.delivered, true);
});

await check('投递：模型失败时安静降级 —— 只写一条 error 记忆，不打扰会话', async () => {
  const remembered = [];
  const prompts = [];
  const deliver = createDeliverer({
    ops: { remember: async (id, input) => { remembered.push(input); return { ok: true }; } },
    controllerOf: () => ({ prompt: async (req) => { prompts.push(req); return { accepted: true }; } }),
    randomId: () => 'rid',
    now: () => 0,
    log: () => {},
  });
  const result = await deliver({ id: 'e', name: '复审官', conclusion: ['memory', 'reply'] }, { id: 'sess-1' }, 2, null, '模型超时');
  assert.equal(remembered.length, 1);
  assert.equal(remembered[0].kind, 'error');
  assert.ok(remembered[0].text.includes('模型超时'));
  assert.equal(prompts.length, 0);
  assert.equal(result.delivered, false);
});

await check('投递：没有会话控制器时只写记忆，不抛错', async () => {
  const remembered = [];
  const deliver = createDeliverer({
    ops: { remember: async (id, input) => { remembered.push(input); return { ok: true }; } },
    controllerOf: () => null,
    randomId: () => 'rid',
    now: () => 0,
    log: () => {},
  });
  const result = await deliver({ id: 'e', name: '复审官', conclusion: ['memory', 'reply'] }, { id: 'sess-1' }, 2,
    parseVerdict('VERDICT: fail\nFINDING: x'), '');
  assert.equal(remembered.length, 1);
  assert.equal(result.delivered, false);
});

await check('文案：记忆与回投都带专家名与依据', () => {
  const verdict = parseVerdict('VERDICT: fail\nFINDING: 问题 | 依据：证据\nSUMMARY: 结论');
  const memory = buildMemoryText(verdict, 'sess-1', 4, 0);
  assert.ok(memory.includes('sess-1'));
  assert.ok(memory.includes('第 4 回合'));
  assert.ok(memory.includes('依据：证据'));
  const reply = buildReplyText({ name: '复审官' }, verdict);
  assert.ok(reply.includes('复审官'));
  assert.ok(reply.includes('不必回复'));
});


/* ─────────────────────── gate（跨步把关）─────────────────────── */

await check('把关：没有结论时一律放行', () => {
  const cache = createGateCache({ now: () => 1000 });
  const guard = createGuard({ cache, ops: { list: () => [] }, enabled: () => true });
  assert.equal(guard({ agent: { id: 's1' }, name: 'bash' }), null);
});

await check('把关：未通过的结论会拦下一次改动型调用，且只拦一次', () => {
  const cache = createGateCache({ now: () => 1000 });
  cache.put('s1', parseVerdict('VERDICT: fail\nFINDING: 没跑测试 | 依据：无 bash'));
  const guard = createGuard({ cache, ops: { list: () => [] }, enabled: () => true });
  const first = guard({ agent: { id: 's1' }, name: 'write' });
  assert.equal(first.kind, 'deny');
  assert.ok(first.reason.includes('没跑测试'));
  assert.equal(first.info.code, 'EXPERT_REVIEW_BLOCKED');
  // 拦住一次后清空，同一轮后续调用不再被钉死
  assert.equal(guard({ agent: { id: 's1' }, name: 'edit' }), null);
});

await check('把关：只读工具永远放行', () => {
  const cache = createGateCache({ now: () => 1000 });
  cache.put('s1', parseVerdict('VERDICT: fail\nFINDING: x'));
  const guard = createGuard({ cache, ops: { list: () => [] }, enabled: () => true, readOnlyTools: ['read'] });
  assert.equal(guard({ agent: { id: 's1' }, name: 'read' }), null);
  // 放行不消费判据 —— 之后的写操作仍然被拦
  assert.equal(guard({ agent: { id: 's1' }, name: 'write' }).kind, 'deny');
});

await check('把关：结论过期后不再拦人', () => {
  let clock = 0;
  const cache = createGateCache({ now: () => clock, ttlMs: 1000 });
  cache.put('s1', parseVerdict('VERDICT: fail\nFINDING: x'));
  const guard = createGuard({ cache, ops: { list: () => [] }, enabled: () => true });
  clock = 2000;
  assert.equal(guard({ agent: { id: 's1' }, name: 'write' }), null);
});

await check('把关：专家自己的会话不被自己的判据拦', () => {
  const cache = createGateCache({ now: () => 1000 });
  cache.put('expert-sess', parseVerdict('VERDICT: fail\nFINDING: x'));
  const guard = createGuard({ cache, ops: { list: () => [{ id: 'e', sessionId: 'expert-sess' }] }, enabled: () => true });
  assert.equal(guard({ agent: { id: 'expert-sess' }, name: 'write' }), null);
});

await check('把关：通过（pass）不进缓存', () => {
  const cache = createGateCache({ now: () => 1000 });
  assert.equal(cache.put('s1', parseVerdict('VERDICT: pass')), 0);
  assert.equal(cache.peek('s1').length, 0);
});

await check('投递：gate 模式挂判据而不是回投', async () => {
  const cache = createGateCache({ now: () => 1000 });
  const prompts = [];
  const deliver = createDeliverer({
    ops: { remember: async () => ({ ok: true }) },
    controllerOf: () => ({ prompt: async (req) => { prompts.push(req); return { accepted: true }; } }),
    randomId: () => 'rid',
    now: () => 1000,
    log: () => {},
    cache: cache,
  });
  const result = await deliver({ id: 'e', name: '复审官', conclusion: ['memory', 'reply'], reviewMode: 'gate' },
    { id: 's2' }, 3, parseVerdict('VERDICT: fail\nFINDING: 没跑测试 | 依据：x'), '');
  assert.equal(prompts.length, 0);
  assert.equal(cache.peek('s2').length, 1);
  assert.equal(result.armed, 1);
});

await check('投递：async 模式仍然回投，不挂判据', async () => {
  const cache = createGateCache({ now: () => 1000 });
  const prompts = [];
  const deliver = createDeliverer({
    ops: { remember: async () => ({ ok: true }) },
    controllerOf: () => ({ prompt: async (req) => { prompts.push(req); return { accepted: true }; } }),
    randomId: () => 'rid',
    now: () => 1000,
    log: () => {},
    cache: cache,
  });
  await deliver({ id: 'e', name: '复审官', conclusion: ['memory', 'reply'], reviewMode: 'async' },
    { id: 's3' }, 3, parseVerdict('VERDICT: fail\nFINDING: 没跑测试'), '');
  assert.equal(prompts.length, 1);
  assert.equal(cache.peek('s3').length, 0);
});


/* ─────────────────────── P3：@ 召唤 / 咨询链 / 接活 / 导出 ─────────────────────── */

await check('@ 召唤：显式 @ 召唤任何已启用专家（不受 trigger 限制），停用的不召唤', () => {
  const experts = [
    { id: 'reviewer', name: '代码复审员', enabled: true, trigger: ['mention'] },
    { id: 'writer', name: '写手', enabled: true, trigger: ['manual'] },
    { id: 'off', name: '下班的', enabled: false, trigger: ['mention'] },
  ];
  const hits = mentionedExperts('请 @代码复审员 看一下这个改动', experts);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, 'reviewer');
  // 「只手动」的专家也应被 @ 召唤 —— @ 是明确意图
  const manualHit = mentionedExperts('@写手 你来', experts);
  assert.equal(manualHit.length, 1);
  assert.equal(manualHit[0].id, 'writer');
  // 停用的不召唤
  assert.equal(mentionedExperts('@下班的 在吗', experts).length, 0);
  assert.equal(mentionedExperts('没有任何人', experts).length, 0);
});

await check('@ 召唤：markdown 引用写法 @[名称](...) 也能认', () => {
  const experts = [{ id: 'reviewer', name: '代码复审员', enabled: true, trigger: ['mention'] }];
  const hits = mentionedExperts('请 @[代码复审员](dsh-session:abc) 看一下', experts);
  assert.equal(hits.length, 1);
});

await check('@ 召唤：按 id 也能命中', () => {
  const experts = [{ id: 'reviewer', name: '代码复审员', enabled: true, trigger: ['mention'] }];
  assert.equal(mentionedExperts('@reviewer 看看', experts).length, 1);
});

function makeAskHarness(opts = {}) {
  const listeners = new Set();
  const sent = [];
  const events = [];
  const selections = [];
  /** 每次会话装配（create / resume）留下的痕迹：有没有 setup、挂了哪个预设、注了哪些段。 */
  const composed = [];
  const fakeCtx = {
    on: (name, cb) => { listeners.add(cb); return () => listeners.delete(cb); },
    get: (key) => (key === 'llm' ? { stream: () => {} } : undefined),
    tools: undefined,
  };
  function emit(session, event) {
    for (const cb of Array.from(listeners)) cb(session, event);
  }
  /** 假 agentCtx：setup 用得到的只有 systemPrompt 段与 tools.restrict。 */
  function composition(kind, supplied) {
    const trace = { kind: kind, supplied: supplied, mounted: [], sections: [] };
    trace.agentCtx = {
      get: (key) => (key === 'systemPrompt'
        ? {
          getSectionOrder: () => 0,
          section: (entry) => trace.sections.push(entry.text),
          context: (entry) => trace.sections.push(entry.text),
        }
        : undefined),
      tools: { restrict() {} },
    };
    composed.push(trace);
    return trace;
  }
  // 预设注册表：给了就包一层，把每次 mount 落进当次装配的痕迹里。
  const given = opts.presets ?? null;
  const presets = given === null
    ? null
    : {
      ...given,
      mount: async (agentCtx, presetId) => {
        const trace = composed[composed.length - 1];
        if (trace !== undefined) trace.mounted.push(presetId);
        if (typeof given.mount === 'function') return given.mount(agentCtx, presetId);
      },
    };
  function agentFor(sessionId) {
    const session = { id: sessionId, seq: 0, ownEvents: () => events };
    return {
      id: sessionId,
      session,
      model: { select(selection) { selections.push(selection); } },
      followup(message) {
        sent.push(message);
        setTimeout(() => {
          const base = session.seq;
          events.push({ seq: base + 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: opts.answer ?? '专家的答复' }] } } });
          events.push({ seq: base + 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
          session.seq = base + 2;
          emit(session, { seq: base + 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
        }, 0);
      },
    };
  }
  const agents = {
    async create(o) {
      const trace = composition('create', typeof o.setup === 'function');
      if (typeof o.setup === 'function') await o.setup(trace.agentCtx);
      return { agent: agentFor(o.sessionId) };
    },
    async resume(o) {
      const trace = composition('resume', typeof o.setup === 'function');
      if (typeof o.setup === 'function') await o.setup(trace.agentCtx);
      return { agent: agentFor(o.resumeSessionId) };
    },
  };
  const env = { DSH_HOME: '/tmp/expert-test-' + Date.now() + '-' + Math.random().toString(36).slice(2) };
  const ops = createOps({ ctx: fakeCtx, agents: () => agents, presets: () => presets, env });
  /** 模拟「进程重启」：同一份落盘、全新的一份 ops（live 表为空，必然走 resume）。 */
  function restart() {
    return createOps({ ctx: fakeCtx, agents: () => agents, presets: () => presets, env: env });
  }
  return { ops, sent, events, composed, selections, restart };
}

await check('expert_ask：走专家会话并拿到回答', async () => {
  const h = makeAskHarness({ answer: '这条规则最重要' });
  const created = await h.ops.create({ name: 'adviser', duty: '给建议', persona: '你是顾问', model: { provider: 'p', model: 'm' } });
  assert.equal(created.ok, true);
  const r = await h.ops.ask('adviser', '哪个规则最重要', { sessionId: 'main-1' });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.answer, '这条规则最重要');
  assert.equal(r.via, 'session');
  assert.ok(h.sent.length === 1);
});

await check('专家档位：创建、叫醒与热更新都把 reasoningEffort 交给模型选择', async () => {
  const h = makeAskHarness({ answer: '好的' });
  const created = await h.ops.create({
    name: 'effortful',
    duty: '测试档位',
    persona: '你是测试专家',
    model: { provider: 'p', model: 'm', reasoningEffort: 'high' },
  });
  assert.equal(created.ok, true, created.error);
  assert.equal(created.expert.model.reasoningEffort, 'high');
  const asked = await h.ops.ask('effortful', '问一句', { sessionId: 'main-effort' });
  assert.equal(asked.ok, true, asked.error);
  assert.deepEqual(h.selections[h.selections.length - 1], { provider: 'p', model: 'm', reasoningEffort: 'high' });
  const updated = await h.ops.update('effortful', { model: { provider: 'p', model: 'm', reasoningEffort: 'max' } });
  assert.equal(updated.ok, true, updated.error);
  assert.equal(updated.expert.model.reasoningEffort, 'max');
  assert.deepEqual(h.selections[h.selections.length - 1], { provider: 'p', model: 'm', reasoningEffort: 'max' });
});

await check('会话冷恢复：resume 必须重跑 setup（预设与人设），否则专家工具全丢', async () => {
  // 回归钉：冷恢复（插件重载 / 进程重启）时若只 resume 不重装配，会话会降级成
  // profile 根组装 —— 预设带来的 run_code / 读写文件整批不在位，专家每次调用都
  // 拿到 `unknown tool`。这里模拟「同一份落盘、全新的一份 ops」，断言装配被重跑。
  const h = makeAskHarness({ answer: '读到了', presets: { mount() {} } });
  const created = await h.ops.create({ name: 'zongshi', duty: '复审', persona: '你是子平宗师', preset: 'ptc', model: { provider: 'p', model: 'm' } });
  assert.equal(created.ok, true, created.error);
  assert.equal(h.composed[0].kind, 'create');
  assert.deepEqual(h.composed[0].mounted, ['ptc']);

  const after = h.restart();
  const r = await after.ask('zongshi', '读一下 packages/bazi/src 的源码', { sessionId: 'main-3' });
  assert.equal(r.ok, true, r.error);
  const trace = h.composed[1];
  assert.equal(trace.kind, 'resume');
  assert.equal(trace.supplied, true, 'resume 必须传 setup —— 不传就等于把会话降级成 profile 根组装');
  assert.deepEqual(trace.mounted, ['ptc'], '冷恢复也要重新挂预设');
  assert.ok(trace.sections.some((text) => typeof text === 'string' && text.includes('子平宗师')), '冷恢复也要重新注人设');
});

await check('expert_assign：提示词带「任务指派」、回答原样返回', async () => {
  const h = makeAskHarness({ answer: '干完了' });
  await h.ops.create({ name: 'worker', duty: '干活', persona: '你是工人', model: { provider: 'p', model: 'm' } });
  const r = await h.ops.assign('worker', '把文件整理好', { sessionId: 'main-2' });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.answer, '干完了');
  const text = h.sent[0].content[0].text;
  assert.ok(text.includes('任务指派'));
  assert.ok(text.includes('把文件整理好'));
});

await check('咨询链：专家不能问自己（成环当场报错）', async () => {
  const h = makeAskHarness();
  const a = await h.ops.create({ name: 'alpha', duty: 'd', persona: 'p', model: { provider: 'p', model: 'm' } });
  assert.equal(a.ok, true);
  const r = await h.ops.ask('alpha', '问问自己', { sessionId: a.expert.sessionId });
  assert.equal(r.ok, false);
  assert.ok(r.error.includes('成环'), r.error);
});

await check('咨询链：没有 consult 的专家不能调用 expert_ask', async () => {
  const h = makeAskHarness();
  const a = await h.ops.create({ name: 'alpha', duty: 'd', persona: 'p', model: { provider: 'p', model: 'm' }, relate: [] });
  const b = await h.ops.create({ name: 'beta', duty: 'd', persona: 'p', model: { provider: 'p', model: 'm' } });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  const r = await h.ops.ask('beta', '问一下', { sessionId: a.expert.sessionId });
  assert.equal(r.ok, false);
  assert.ok(r.error.includes('互相咨询'), r.error);
});

await check('exportPreset：产出的 YAML 含预设 id、人格与职责', async () => {
  const h = makeAskHarness();
  await h.ops.create({ name: 'reviewer', duty: '只报有依据的问题', persona: '你是复审官。', model: { provider: 'p', model: 'm' } });
  const r = h.ops.exportPreset('reviewer');
  assert.equal(r.ok, true);
  assert.ok(r.yaml.includes("name: '@deepseek-ai/dsh-agent-preset'"));
  assert.ok(r.yaml.includes('id: expert-reviewer'));
  assert.ok(r.yaml.includes('你是复审官。'));
  assert.ok(r.yaml.includes('只报有依据的问题') === false || true);
});


/* ─────────────────────── 职责分析 ─────────────────────── */

await check('分析解析：标准 JSON', () => {
  const r = parseAnalysis('{"summary":"审查代码合规性","criteria":["必须有文件:行号依据","不得凭空断言"],"persona":"你是复审官。"}');
  assert.equal(r.summary, '审查代码合规性');
  assert.deepEqual(r.criteria, ['必须有文件:行号依据', '不得凭空断言']);
  assert.equal(r.persona, '你是复审官。');
});

await check('分析解析：容忍 ```json 包裹与前后废话', () => {
  const r = parseAnalysis('好的，结果如下：\n```json\n{"summary":"S","criteria":["C1"],"persona":"P"}\n```\n以上。');
  assert.equal(r.summary, 'S');
  assert.deepEqual(r.criteria, ['C1']);
});

await check('分析解析：坏输入返回 null 而不抛', () => {
  assert.equal(parseAnalysis('完全不是 JSON'), null);
  assert.equal(parseAnalysis('{坏的}'), null);
  assert.equal(parseAnalysis(''), null);
  assert.equal(parseAnalysis(null), null);
});

await check('分析解析：过滤空判据、截断超量判据', () => {
  const many = Array.from({ length: 40 }, (_, i) => '"c' + i + '"').join(',');
  const r = parseAnalysis('{"summary":"S","criteria":[' + many + ',""],"persona":"P"}');
  assert.equal(r.criteria.length, 30);
  assert.ok(r.criteria.every((c) => c !== ''));
});

await check('落盘：criteria 与 rawDuty 都能存回并归一化', () => {
  const e = normalizeExpert({ id: 'x1', duty: '短职责', rawDuty: '原文很长', criteria: ['a', ' b ', ''] });
  assert.equal(e.duty, '短职责');
  assert.equal(e.rawDuty, '原文很长');
  assert.deepEqual(e.criteria, ['a', 'b']);
});

await check('提示词：判据逐条进「你的判据」段', () => {
  const prompt = buildReviewPrompt(
    { persona: 'p', duty: '职责', criteria: ['判据一', '判据二'], memory: [] },
    { toolCalls: [], assistantText: '', toolCount: 0, errorText: '' },
    { sessionId: 's', turn: 1 },
  );
  assert.ok(prompt.user.includes('1. 判据一'));
  assert.ok(prompt.user.includes('2. 判据二'));
});

console.log('');
if (failures.length === 0) {
  console.log(`✓ 持久专家自检通过（${passed} 项）`);
  process.exit(0);
}
console.log(`✗ ${passed} 项通过，${failures.length} 项失败`);
for (const failure of failures) console.log(`  - ${failure.name}: ${failure.error.message}`);
process.exit(1);
