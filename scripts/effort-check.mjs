#!/usr/bin/env node
/**
 * scripts/effort-check.mjs
 *
 * 「推理档位」的自检（node scripts/effort-check.mjs）。
 *
 * 覆盖五块：
 *   1. **纯判定** —— 谁是当前会话、当前哪一档、要不要注入、哪个是 Auto、
 *      哪个是最高手动档。这些决定了提示词里到底有没有那段话，不能靠人记。
 *   2. **状态** —— 深度模式记的是「开启时那一档」；档位一变就自动失效；
 *      坏文件按「什么都没记」处理（坏文件绝不能把模式打开）。
 *   3. **设置** —— 脏值进不来（空文案、空变量名都退回默认值）。
 *   4. **路由** —— 四条路由的路径与方法固定（路径重复会让 webserver 直接 throw）。
 *   5. **客户端判定** —— 从目录快照里取出档位清单与当前档位。
 *
 * 落盘的读写只在一个**临时 DSH_HOME** 里做，绝不碰用户真实的设置。
 */

import { strict as assert } from 'node:assert';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  effortOfAgent,
  isAutoEffort,
  isDeepModeActive,
  sessionIdOf,
  topManualEffort,
} from '../src/host/features/effort/decide.js';
import { createOps } from '../src/host/features/effort/ops.js';
import { injectText, sectionOrder } from '../src/host/features/effort/prompt.js';
import { createRouteSpecs } from '../src/host/features/effort/server.js';
import { defaultsFromConfig, normalizeSettings, VARIABLE_NAME } from '../src/host/features/effort/settings.js';
import { normalizeState, readStateSync, sessionRecord, withSession, writeState } from '../src/host/features/effort/state.js';
import {
  currentEffort,
  effortName,
  effortsOf,
  isAutoEffort as clientIsAutoEffort,
  topManualEffort as clientTopManualEffort,
} from '../src/client/features/effort/decide.js';
import { getState, reconcileEffort, setState } from '../src/client/features/effort/store.js';

let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    const result = fn();
    if (result instanceof Promise) {
      return result.then(
        () => { passed += 1; console.log(`  ✓ ${name}`); },
        (error) => {
          failures.push({ name, error });
          console.log(`  ✗ ${name}\n     ${error.message}`);
        },
      );
    }
    passed += 1;
    console.log(`  ✓ ${name}`);
    return undefined;
  } catch (error) {
    failures.push({ name, error });
    console.log(`  ✗ ${name}\n     ${error.message}`);
    return undefined;
  }
}

/**
 * 造一个假的 agent。
 *
 * @param {{sessionId?: string, effort?: string|null}} options 会话 id 与当前档位。
 * @returns {object} 假 agent。
 */
function fakeAgent(options = {}) {
  const sessionId = options.sessionId === undefined ? 'session-1' : options.sessionId;
  const effort = options.effort === undefined ? 'max' : options.effort;
  return {
    id: sessionId,
    session: { id: sessionId },
    model: {
      current: () => ({ provider: 'p', model: 'm', reasoningEffort: effort === null ? undefined : effort }),
    },
    options: { reasoningEffort: effort === null ? undefined : effort },
  };
}

const tmpHome = await mkdtemp(join(tmpdir(), 'dsh-effort-check-'));
const env = { DSH_HOME: tmpHome };

try {
  console.log('→ 纯判定');
  await check('会话 id 取自 agent.session.id', () => {
    assert.equal(sessionIdOf(fakeAgent({ sessionId: 'abc' })), 'abc');
  });

  await check('没有 session 时退到 agent.id', () => {
    assert.equal(sessionIdOf({ id: 'fallback' }), 'fallback');
  });

  await check('什么都没有时是 null', () => {
    assert.equal(sessionIdOf(null), null);
    assert.equal(sessionIdOf(undefined), null);
  });

  await check('当前档位取自 model.current()', () => {
    assert.equal(effortOfAgent(fakeAgent({ effort: 'xhigh' })), 'xhigh');
  });

  await check('model.current() 取不到时退到 options', () => {
    const agent = { id: 's', options: { reasoningEffort: 'high' }, model: { current: () => { throw new Error('boom'); } } };
    assert.equal(effortOfAgent(agent), 'high');
  });

  await check('记下的选择没带 effort 时是 null（不拿过期的 options 兜底）', () => {
    // 选项是「还没记过选择时」的活路由兜底；一旦记下了选择，它就不该再说话 ——
    // 否则「切回模型默认档」会被判成还在旧档上。
    const agent = { id: 's', options: { reasoningEffort: 'max' }, model: { current: () => ({ provider: 'p', model: 'm' }) } };
    assert.equal(effortOfAgent(agent), null);
  });

  await check('深度模式：开着且档位没变才注入', () => {
    assert.equal(isDeepModeActive({ deep: true, effort: 'max' }, 'max'), true);
    assert.equal(isDeepModeActive({ deep: true, effort: 'max' }, 'high'), false);
    assert.equal(isDeepModeActive({ deep: false, effort: 'max' }, 'max'), false);
    assert.equal(isDeepModeActive(null, 'max'), false);
    assert.equal(isDeepModeActive({ deep: true, effort: 'max' }, null), false);
  });

  await check('Auto 档按 id 或 name 认', () => {
    assert.equal(isAutoEffort({ id: 'auto', name: 'Auto' }), true);
    assert.equal(isAutoEffort({ id: 'AUTO', name: '自动' }), true);
    assert.equal(isAutoEffort({ id: 'x', name: 'Auto' }), true);
    assert.equal(isAutoEffort({ id: 'max', name: '最高' }), false);
    assert.equal(isAutoEffort(null), false);
  });

  await check('最高手动档是最后一个非 Auto 的条目', () => {
    const efforts = [
      { id: 'low', name: '低' },
      { id: 'high', name: '高' },
      { id: 'auto', name: 'Auto' },
    ];
    assert.deepEqual(topManualEffort(efforts), { id: 'high', name: '高' });
    assert.equal(topManualEffort([]), null);
    assert.equal(topManualEffort([{ id: 'auto', name: 'Auto' }]), null);
  });

  console.log('');
  console.log('→ 设置');
  await check('config 给的默认值', () => {
    const defaults = defaultsFromConfig({ enabled: false, notice: '自定义' });
    assert.equal(defaults.enabled, false);
    assert.equal(defaults.notice, '自定义');
  });

  await check('空文案退回默认文案', () => {
    const defaults = defaultsFromConfig({});
    assert.equal(normalizeSettings({ notice: '   ' }, defaults).notice, defaults.notice);
    assert.equal(normalizeSettings({ enabled: 'yes' }, defaults).enabled, defaults.enabled);
  });

  await check('提示词变量名固定', () => {
    assert.equal(VARIABLE_NAME, 'effort_notice');
  });

  console.log('');
  console.log('→ 状态');
  await check('坏文件按「什么都没记」处理', async () => {
    const dir = join(tmpHome, 'dsh-usage-aggregator');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'effort.json'), '{ 这不是 JSON', 'utf8');
    const state = readStateSync(defaultsFromConfig({}), env);
    assert.deepEqual(state.sessions, {});
  });

  await check('落盘再读回来：档位与开关都在', async () => {
    const next = withSession({ version: 1, settings: null, sessions: {} }, 's1', { deep: true, effort: 'max' });
    await writeState(next, env);
    const state = readStateSync(defaultsFromConfig({}), env);
    assert.deepEqual(sessionRecord(state, 's1'), { deep: true, effort: 'max' });
    assert.equal(sessionRecord(state, 'other'), null);
  });

  await check('归一化丢掉半截记录（没有 effort 的不算开着）', () => {
    const state = normalizeState({ sessions: { a: { deep: true }, b: { deep: true, effort: 'max' } } }, defaultsFromConfig({}));
    assert.deepEqual(Object.keys(state.sessions), ['b']);
  });

  await check('会话数有上限，超出丢最旧的', () => {
    let state = { version: 1, settings: null, sessions: {} };
    for (let i = 0; i < 300; i += 1) {
      state = withSession(state, 's' + i, { deep: true, effort: 'max' });
    }
    assert.equal(Object.keys(state.sessions).length, 256);
    assert.equal(sessionRecord(state, 's0'), null);
    assert.notEqual(sessionRecord(state, 's299'), null);
  });

  console.log('');
  console.log('→ 操作层');
  let ops = null;
  await check('开深度模式：记下开启时那一档', async () => {
    ops = createOps({ config: {}, env });
    const result = await ops.setDeepMode('s1', true, 'max');
    assert.equal(result.ok, true);
    assert.equal(ops.sessionState('s1').enabled, true);
    assert.equal(ops.sessionState('s1').effort, 'max');
  });

  await check('档位没变 → 注入', () => {
    assert.equal(ops.shouldInject(fakeAgent({ sessionId: 's1', effort: 'max' })), true);
  });

  await check('档位变了 → 不注入', () => {
    assert.equal(ops.shouldInject(fakeAgent({ sessionId: 's1', effort: 'high' })), false);
  });

  await check('别的会话不受影响', () => {
    assert.equal(ops.shouldInject(fakeAgent({ sessionId: 's2', effort: 'max' })), false);
  });

  await check('降档自关：档位对不上就关掉', async () => {
    const turned = await ops.syncEffort(fakeAgent({ sessionId: 's1', effort: 'high' }), 'high');
    assert.equal(turned, true);
    assert.equal(ops.sessionState('s1').enabled, false);
  });

  await check('总开关关掉 → 一律不注入', async () => {
    await ops.saveSettings({ enabled: false });
    await ops.setDeepMode('s3', true, 'max');
    assert.equal(ops.shouldInject(fakeAgent({ sessionId: 's3', effort: 'max' })), false);
    await ops.saveSettings({ enabled: true });
  });

  await check('开深度模式时必须带档位', async () => {
    const result = await ops.setDeepMode('s4', true, null);
    assert.equal(result.ok, false);
  });

  console.log('');
  console.log('→ 提示词');
  await check('段的位置跟在人格后缀之后', () => {
    assert.equal(sectionOrder({ getSectionOrder: () => 10200 }), 10250);
    assert.equal(sectionOrder({}), 10250);
  });

  await check('该注入时是那段话，不该注入时是空串', () => {
    const fake = { settings: () => ({ notice: '别省 token' }), shouldInject: () => true };
    assert.equal(injectText({ agent: fakeAgent({ effort: 'max' }) }, fake), '别省 token');
    const off = { settings: () => ({ notice: '别省 token' }), shouldInject: () => false };
    assert.equal(injectText({ agent: fakeAgent({ effort: 'max' }) }, off), '');
  });

  await check('装配上下文里没有 agent 时是空串（不抛错）', () => {
    const fake = { settings: () => ({ notice: 'x' }), shouldInject: () => true };
    assert.equal(injectText({}, fake), '');
    assert.equal(injectText(null, fake), '');
  });

  console.log('');
  console.log('→ 路由');
  await check('四条路由的路径与方法固定', () => {
    const specs = createRouteSpecs({ ops: null, base: '/dsh-usage-aggregator/effort' });
    assert.deepEqual(
      specs.map((spec) => spec.method + ' ' + spec.path),
      [
        'GET /dsh-usage-aggregator/effort/settings',
        'POST /dsh-usage-aggregator/effort/settings/save',
        'GET /dsh-usage-aggregator/effort/state',
        'POST /dsh-usage-aggregator/effort/state/save',
      ],
    );
  });

  console.log('');
  console.log('→ 客户端判定');
  await check('从目录快照里取出档位清单', () => {
    const snapshot = {
      current: { provider: 'p1', model: 'm1', reasoningEffort: 'high' },
      groups: [{ id: 'p1', models: [{ id: 'm1', reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }] } }] }],
    };
    assert.deepEqual(effortsOf(snapshot), [
      { id: 'low', name: '低', description: '' },
      { id: 'high', name: '高', description: '' },
    ]);
    assert.equal(currentEffort(snapshot), 'high');
  });

  await check('模型换了就取那个模型的档位', () => {
    const snapshot = {
      current: { provider: 'p1', model: 'm2' },
      groups: [{ id: 'p1', models: [{ id: 'm1', reasoning: { efforts: [{ id: 'low' }] } }, { id: 'm2', reasoning: { efforts: [{ id: 'max' }] } }] }],
    };
    assert.deepEqual(effortsOf(snapshot).map((entry) => entry.id), ['max']);
    assert.equal(currentEffort(snapshot), null);
  });

  await check('目录还没就绪时是空清单', () => {
    assert.deepEqual(effortsOf(null), []);
    assert.deepEqual(effortsOf({ current: null, groups: [] }), []);
    assert.equal(currentEffort(null), null);
  });

  await check('客户端那份判定与 Host 那份一致', () => {
    const efforts = [{ id: 'low', name: '低' }, { id: 'auto', name: 'Auto' }, { id: 'max', name: '最高' }];
    assert.equal(clientIsAutoEffort({ id: 'auto' }), isAutoEffort({ id: 'auto' }));
    assert.deepEqual(clientTopManualEffort(efforts), topManualEffort(efforts));
  });

  await check('显示名取自清单，取不到就退回 id', () => {
    const efforts = [{ id: 'max', name: '最高' }];
    assert.equal(effortName(efforts, 'max', 'x'), '最高');
    assert.equal(effortName(efforts, 'nope', 'x'), 'nope');
    assert.equal(effortName(efforts, null, '默认'), '默认');
  });

  console.log('');
  console.log('→ 客户端的降档自关');
  await check('目录还没读到时不动深度模式（未知 ≠ 变了）', () => {
    const sessionId = 'reconcile-unknown';
    setState(sessionId, { deep: { enabled: true, effort: 'max' } });
    reconcileEffort(sessionId, null);
    assert.equal(getState(sessionId).deep.enabled, true, '还没读到目录就把开着模式关了');
  });

  await check('档位还在那一档时不动深度模式', () => {
    const sessionId = 'reconcile-same';
    setState(sessionId, { deep: { enabled: true, effort: 'max' } });
    reconcileEffort(sessionId, {
      current: { provider: 'p', model: 'm', reasoningEffort: 'max' },
      groups: [{ id: 'p', models: [{ id: 'm', reasoning: { efforts: [{ id: 'max', name: '最高' }] } }] }],
    });
    assert.equal(getState(sessionId).deep.enabled, true);
  });

  await check('档位变了就把深度模式关掉', () => {
    const sessionId = 'reconcile-changed';
    setState(sessionId, { deep: { enabled: true, effort: 'max' } });
    reconcileEffort(sessionId, {
      current: { provider: 'p', model: 'm', reasoningEffort: 'high' },
      groups: [{ id: 'p', models: [{ id: 'm', reasoning: { efforts: [{ id: 'high', name: '高' }] } }] }],
    });
    assert.equal(getState(sessionId).deep.enabled, false);
  });
} finally {
  await rm(tmpHome, { recursive: true, force: true });
}

console.log('');
if (failures.length > 0) {
  console.error(`✗ 有 ${failures.length} 项未通过：`);
  for (const failure of failures) console.error(`  - ${failure.name}: ${failure.error.message}`);
  process.exit(1);
}
console.log(`✓ 推理档位自检通过（${passed} 项）`);
