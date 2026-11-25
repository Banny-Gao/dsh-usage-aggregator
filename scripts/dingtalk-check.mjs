#!/usr/bin/env node
/**
 * scripts/dingtalk-check.mjs
 *
 * 「钉钉沙发」的离线冒烟自检（node scripts/dingtalk-check.mjs）。
 *
 * 干什么：用一份假的 dws 可执行脚本（scripts/fixtures/dws-stub.sh），
 * 把 Host 半边的「发消息 / 收消息」链路真跑一遍并断言结果。
 *
 * 覆盖四块：
 *   1. **真 spawn** —— runDws 真的把假 dws 拉起来，JSON 能解析，失败形态如实上报；
 *   2. **发消息** —— 解析收件人、同名消歧、会话内复用、发正文，
 *      以及最要紧的一条：openTaskId 不是消息 ID，回查不到就只能说「未确认送达」；
 *   3. **收消息** —— 第一轮只做基线不打扰，第二轮才把项目内消息交给模型分析；
 *   4. **粗筛** —— 什么算「项目内」，需求号怎么归一化。
 *
 * 不联网、不碰真实钉钉、也不需要本机装 dws：假 dws 就是一个打印 JSON 的 shell 脚本。
 * 纯 node，不引测试框架：失败逐条打印，最后给一行总结。
 */

import { strict as assert } from 'node:assert';
import { register } from 'node:module';
import { access, chmod, constants, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// card.js 从宿主运行时引入 @deepseek-ai/dsh-llm（只用 createUserMessage）。
// 离线自检装不上那个包 —— 注册一个最小解析钩子，把它解析到内存里的桩模块，
// 桩只覆盖 createUserMessage 一处，不碰被测逻辑。
const LLM_STUB = 'export function createUserMessage(input) {'
  + ' return { content: input?.content ?? [], source: input?.source ?? null }; };';
register('data:text/javascript,' + encodeURIComponent([
  'export async function resolve(specifier, context, nextResolve) {',
  '  if (specifier === "@deepseek-ai/dsh-llm") {',
  '    return { url: "data:text/javascript," + ' + JSON.stringify(encodeURIComponent(LLM_STUB)) + ', shortCircuit: true };',
  '  }',
  '  return nextResolve(specifier, context);',
  '}',
].join('\n')));

// card.js 必须在解析钩子注册**之后**再加载，所以这里用动态 import。
const { createSendKind } = await import('../src/host/features/dingtalk/card.js');
const { parseAuthProgress, parseAuthResult, pickAuthProfile } = await import('../src/host/features/dingtalk/auth.js');
const { explainFailure, runDws } = await import('../src/host/features/dingtalk/dws.js');
const { detectEnvironment, installDws } = await import('../src/host/features/dingtalk/install.js');
const { collectChats, collectMessages, collectPeople } = await import('../src/host/features/dingtalk/shapes.js');
const { createOps } = await import('../src/host/features/dingtalk/ops.js');
const { classifyMessage, extractReqCodes } = await import('../src/host/features/dingtalk/relevance.js');
const { createContextReader } = await import('../src/host/features/dingtalk/context.js');
const { createReceiver } = await import('../src/host/features/dingtalk/receiver.js');

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');
const STUB = join(HERE, 'fixtures', 'dws-stub.sh');

let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    const result = fn();
    if (result instanceof Promise) {
      return result.then(() => { passed += 1; console.log(`  ✓ ${name}`); }, (error) => {
        failures.push({ name, error });
        console.log(`  ✗ ${name}\n     ${error.message}`);
      });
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
 * 记调用次数的假 dws：把每次调用记下来，再真的拉起假脚本。
 *
 * @param {string} bin 假 dws 的路径。
 * @returns {{calls: Array<string[]>, dws: Function}} 计数器与包装函数。
 */
function countingDws(bin) {
  const calls = [];
  const dws = (args, options = {}) => {
    calls.push(args.slice());
    return runDws(args, { ...options, bin });
  };
  return { calls, dws };
}

/**
 * 假卡片服务：记住每个 callId 的决定，好断言状态流转。
 *
 * @returns {object} 卡片服务。
 */
function fakeCards() {
  const decisions = {};
  return {
    decisions,
    record(agent, decision) {
      decisions[decision.callId] = decision;
      return decision;
    },
    view(session) {
      return { proposals: {}, decisions };
    },
  };
}

/**
 * 造一张卡片提议。
 *
 * @param {string} callId 提议 id。
 * @param {{recipient: string, body: string}} details 卡片内容。
 * @returns {object} 提议。
 */
function makeProposal(callId, details) {
  return {
    callId,
    turn: 1,
    action: 'dingtalk.send',
    title: '发给 ' + details.recipient,
    brief: '待确认的钉钉消息',
    details: {
      recipient: details.recipient,
      reason: '确认一下发布申请',
      body: details.body,
    },
  };
}

// 假会话：带工作目录与两条对话事件（决定项目上下文里的需求号与关键词）。
const agent = {
  id: 'agent-1',
  session: {
    header: { cwd: REPO },
    seq: 2,
    snapshotEvents() {
      return [
        {
          type: 'user/message',
          data: { message: { content: [{ type: 'text', text: '帮我把 REQ-1234 的钉钉沙发自检跑一遍' }] } },
        },
        {
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: '正在检查 dsh-usage-aggregator 的发布流程' }] } },
        },
      ];
    },
  },
  followup() {},
};

console.log('→ 假 dws：能不能被真拉起来');
await check('假 dws 脚本在位且可执行', async () => {
  try {
    await access(STUB, constants.X_OK);
  } catch (error) {
    throw new Error('假 dws 不可执行：' + STUB + '（' + error.code + '）');
  }
});

await check('runDws 真 spawn 了假 dws：--version 拿到版本行', async () => {
  const version = await runDws(['--version'], { bin: STUB, format: false });
  assert.equal(version.code, 0, `退出码应该是 0，实际 ${version.code}`);
  assert.match(version.stdout, /dws 0\.9\.9/, 'stdout 里应该有版本行');
  // 版本横幅本来就不是 JSON —— runDws 必须如实报「输出不是 JSON」，不能当成功。
  assert.equal(version.ok, false, '非 JSON 输出不该算成功');
  assert.equal(version.reason, 'dws-unparsable');
  assert.match(explainFailure(version), /不是 JSON/);
});

await check('runDws 真 spawn 了假 dws：chat +at-me --page-all 解析出 JSON', async () => {
  const atme = await runDws(['chat', '+at-me', '--page-all'], { bin: STUB });
  assert.equal(atme.ok, true, `stderr: ${atme.stderr}`);
  assert.equal(atme.reason, '', '成功时 reason 应该是空串');
  assert.ok(Array.isArray(atme.json?.messages), 'json 里应该有 messages 数组');
  assert.equal(atme.json.messages.length, 2);
  assert.equal(atme.json.complete, true);
});

await check('未知命令按失败处理（退出码 1 + stderr 说明）', async () => {
  const bad = await runDws(['nope'], { bin: STUB });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'dws-exit');
  assert.equal(bad.code, 1);
  assert.equal(bad.stdout.trim(), '', '失败时 stdout 不该有内容');
  assert.match(explainFailure(bad), /unknown command/);
});

console.log('');
console.log('→ 形状转换：从假 dws 的 JSON 里取人 / 取消息');
await check('collectPeople 取出人（姓名 / userId / openDingTalkId / 部门）', async () => {
  const one = await runDws(['aisearch', 'person', '--query', '陈世康', '--dimension', 'name'], { bin: STUB });
  assert.equal(one.ok, true, one.stderr);
  const people = collectPeople(one.json);
  assert.equal(people.length, 1);
  assert.deepEqual(people[0], {
    name: '陈世康',
    userId: 'u-1001',
    openDingTalkId: 'odt-chen-shikang-0001',
    department: '后端组',
  });
});

await check('collectPeople 取同名候选（张伟是两个人）', async () => {
  const two = await runDws(['aisearch', 'person', '--query', '张伟', '--dimension', 'name'], { bin: STUB });
  const people = collectPeople(two.json);
  assert.equal(people.length, 2);
  assert.deepEqual(people.map((person) => person.openDingTalkId), [
    'odt-zhangwei-a-0002',
    'odt-zhangwei-b-0003',
  ]);
});

await check('collectMessages 取消息（id / 发送者 / 正文 / 时间戳）', async () => {
  const atme = await runDws(['chat', '+at-me', '--page-all'], { bin: STUB });
  const messages = collectMessages(atme.json);
  assert.equal(messages.length, 2);
  const [inside, outside] = messages;
  assert.equal(inside.messageId, 'msg-in-0001');
  assert.equal(inside.conversationId, 'conv-1');
  assert.equal(inside.sender, '陈世康');
  assert.equal(inside.senderId, '', '真 CLI 的 +at-me 不带 senderId —— 认成空串而不是瞎猜');
  assert.ok(inside.text.includes('REQ-1234'));
  assert.ok(inside.createTime > 0, '时间戳应该是当下的毫秒数，不是写死的旧值');
  assert.equal(outside.messageId, 'msg-out-0001');
  assert.equal(outside.sender, '前台小妹');
  assert.ok(outside.createTime > 0);
});

await check('真 CLI 给的是时间字符串与会话名数组 —— 都要认出来', async () => {
  // 桩里的 +at-me 给的是 `time: "2026-11-20 15:16:43"` 与 `conversation: ["项目群"]`，
  // 不是数字时间戳 —— 真 dws 就是这个形态，认不出来时间就永远是 0。
  const atme = await runDws(['chat', '+at-me', '--page-all'], { bin: STUB });
  const [inside] = collectMessages(atme.json);
  assert.ok(inside.createTime > 0, '字符串时间要能解析成毫秒时间戳');
  assert.equal(inside.chatName, '项目群', '会话名要从 conversation 数组里认出来');
  assert.ok(Math.abs(Date.now() - inside.createTime) < 60000, '时间戳应该是当下，不是写死的旧值');
});

await check('collectChats 取未读会话（会话名 + 会话 id）', async () => {
  const chats = await runDws(['chat', '+unread-chats', '--count', '3'], { bin: STUB });
  const list = collectChats(chats.json);
  assert.equal(list.length, 1);
  assert.equal(list[0].conversationId, 'conv-3');
  assert.equal(list[0].name, '安心筑APP错误上报群');
});

console.log('');
console.log('→ 解析收件人：绝不猜人');
const { calls: opsCalls, dws: opsDws } = countingDws(STUB);
const ops = createOps({ dws: opsDws });

await check('resolveRecipient(陈世康) → resolved，并拿到 openDingTalkId', async () => {
  const result = await ops.resolveRecipient('陈世康', 'sess-1');
  assert.equal(result.status, 'resolved');
  assert.equal(result.person.name, '陈世康');
  assert.equal(result.person.openDingTalkId, 'odt-chen-shikang-0001');
});

await check('resolveRecipient(张伟) → ambiguous，两个候选摆出来', async () => {
  const result = await ops.resolveRecipient('张伟', 'sess-1');
  assert.equal(result.status, 'ambiguous');
  assert.equal(result.candidates.length, 2);
  assert.deepEqual(result.candidates.map((person) => person.userId), ['u-2001', 'u-2002']);
});

await check('resolveRecipient(查无此人) → not-found', async () => {
  const result = await ops.resolveRecipient('查无此人', 'sess-1');
  assert.equal(result.status, 'not-found');
  assert.match(result.error, /查无此人/);
});

await check('availability() 报「装了 dws」并带出版本', async () => {
  const probe = await ops.availability();
  assert.equal(probe.installed, true);
  assert.equal(probe.version, 'dws 0.9.9');
});

console.log('');
console.log('→ 会话内复用解析结果');
await check('同一会话第二次解析同名不再问 CLI', async () => {
  const local = countingDws(STUB);
  const localOps = createOps({ dws: local.dws });
  const first = await localOps.resolveRecipient('陈世康', 'sess-cache');
  const second = await localOps.resolveRecipient('陈世康', 'sess-cache');
  assert.equal(first.status, 'resolved');
  assert.equal(second.status, 'resolved');
  assert.equal(second.person.openDingTalkId, 'odt-chen-shikang-0001');
  const searches = local.calls.filter((args) => args[0] === 'aisearch');
  assert.equal(searches.length, 1, `同会话第二次不该再查通讯录，实际查了 ${searches.length} 次`);
});

await check('换一个会话又要重新查通讯录（缓存按会话隔离）', async () => {
  const local = countingDws(STUB);
  const localOps = createOps({ dws: local.dws });
  await localOps.resolveRecipient('陈世康', 'sess-a');
  await localOps.resolveRecipient('陈世康', 'sess-b');
  const searches = local.calls.filter((args) => args[0] === 'aisearch');
  assert.equal(searches.length, 2, '换个会话就该重新查一次');
});

console.log('');
console.log('→ 发消息：只拿任务 ID，不当已送达');
await check('sendMessage 成功只回 taskId，不回 messageId', async () => {
  const result = await ops.sendMessage({
    recipient: '陈世康',
    recipientId: '',
    channel: 'dm',
    body: '这是一条测试消息',
    sessionId: 'sess-send',
  });
  assert.equal(result.status, 'submitted');
  assert.equal(result.taskId, 'task-0001');
  assert.ok(!('messageId' in result), '返回值里不能有 messageId：openTaskId 是任务 ID，不是消息 ID');
});

await check('正文超过 5000 字直接失败（压根不发给钉钉）', async () => {
  const before = opsCalls.length;
  const result = await ops.sendMessage({
    recipient: '陈世康',
    channel: 'dm',
    body: '啊'.repeat(6000),
    sessionId: 'sess-send',
  });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /5000/, '错误里要说明 5000 字上限');
  assert.equal(opsCalls.length, before, '正文超长时不该调 dws');
});

console.log('');
console.log('→ 卡片：发送 / 改稿 / 校验');
const cards = fakeCards();
const injected = [];
const kind = createSendKind({
  ops,
  cards,
  now: () => Date.now(),
  inject: async (target, text) => { injected.push(text); },
});

await check('act(send) 回查到回执 → phase sent，带真实 messageId', async () => {
  const proposal = makeProposal('call-sent', { recipient: '陈世康', body: '回执：发布申请麻烦你确认一下' });
  const result = await kind.act(agent, proposal, 'send', {});
  assert.equal(result.status, 'settled');
  assert.equal(result.decision.phase, 'sent');
  assert.equal(result.decision.data.messageId, 'msg-real-0001');
  assert.equal(cards.decisions['call-sent'].phase, 'sent');
});

await check('act(send) 回查不到 → phase submitted（未确认送达）', async () => {
  const proposal = makeProposal('call-submitted', { recipient: '陈世康', body: '普通内容' });
  const result = await kind.act(agent, proposal, 'send', {});
  assert.equal(result.decision.phase, 'submitted');
  assert.equal(result.decision.data.taskId, 'task-0001');
  assert.ok(!('messageId' in result.decision.data), '回查不到就不该有 messageId');
  assert.equal(cards.decisions['call-submitted'].phase, 'submitted');
});

await check('act(send) 同名多人 → phase ambiguous，两个候选', async () => {
  const proposal = makeProposal('call-ambiguous', { recipient: '张伟', body: '你好' });
  const result = await kind.act(agent, proposal, 'send', {});
  assert.equal(result.decision.phase, 'ambiguous');
  assert.equal(result.decision.data.candidates.length, 2);
  assert.equal(result.decision.data.candidates[0].name, '张伟');
  assert.ok(String(result.decision.data.candidates[0].label).includes('张伟'), '候选要带「姓名 + 标识片段」的回显标签');
});

await check('act(revise) → phase revising，并把改稿要求注入会话', async () => {
  const before = injected.length;
  const proposal = makeProposal('call-revise', { recipient: '陈世康', body: '这是一段要改的正文' });
  const result = await kind.act(agent, proposal, 'revise', { instruction: '太啰嗦了' });
  assert.equal(result.decision.phase, 'revising');
  assert.equal(result.decision.data.instruction, '太啰嗦了');
  assert.equal(injected.length, before + 1, '注入器应该被调一次');
  const text = injected[injected.length - 1];
  assert.ok(text.includes('太啰嗦了'), '注入文本里要有用户的修改要求');
  assert.ok(text.includes('这是一段要改的正文'), '注入文本里要有原正文');
});

await check('未知 verb 直接拒绝（不做事）', async () => {
  const proposal = makeProposal('call-unknown', { recipient: '陈世康', body: '正文' });
  const result = await kind.act(agent, proposal, 'whatever', {});
  assert.equal(result.status, 'refused');
  assert.equal(result.reason, 'unknown-verb');
});

await check('details 校验：缺字段失败，齐全时给出 trim 过的值', () => {
  const missingRecipient = kind.details.safeParse({ reason: '确认一下', body: '正文' });
  assert.equal(missingRecipient.success, false, '缺 recipient 应该校验失败');
  assert.ok(missingRecipient.error.issues.some((issue) => issue.path[0] === 'recipient'));
  const missingBody = kind.details.safeParse({ recipient: '陈世康', reason: '确认一下' });
  assert.equal(missingBody.success, false, '缺 body 应该校验失败');
  assert.ok(missingBody.error.issues.some((issue) => issue.path[0] === 'body'));
  const good = kind.details.safeParse({
    recipient: '  陈世康  ',
    reason: '  确认一下  ',
    body: '  正文  ',
    channel: 'dm',
  });
  assert.equal(good.success, true);
  assert.equal(good.data.recipient, '陈世康');
  assert.equal(good.data.body, '正文');
  assert.equal(good.data.channel, 'dm');
});

console.log('');
console.log('→ 收消息：先基线，再打扰');
const contextReader = createContextReader({
  run: async () => ({ ok: true, stdout: 'feature/dingtalk-sofa\n' }),
});
const injectCalls = [];
const receiver = createReceiver({
  ops,
  agents: { roots: () => [agent] },
  contextReader,
  inject: async (target, text) => { injectCalls.push(text); },
  now: () => Date.now(),
});

await check('第一轮 poll 只做基线：不注入提示，项目外消息只加未读', async () => {
  const result = await receiver.poll();
  assert.equal(result.ok, true, result.error);
  assert.equal(injectCalls.length, 0, '第一轮不该唤醒模型');
  const status = receiver.status();
  assert.equal(status.unread, 2, '两条项目外的（一条 @我 的 + 一条未读会话的）各累一个未读');
  assert.equal(status.baselined, true);
  assert.equal(status.lastRelevant, 1, 'REQ-1234 那条算项目内');
  assert.equal(status.lastBaselined, 1);
  assert.equal(status.pendingCount, 0, '基线轮不进待处理清单 —— 打开功能之前就有的消息不算待办');
});

await check('未读会话里的消息也拉到了（没 @ 我的那条只能靠这条路进来）', async () => {
  const lines = opsCalls.map((args) => args.join(' '));
  assert.ok(lines.some((line) => line.includes('+unread-chats')), '应该走过未读会话列表那条路');
  assert.ok(lines.some((line) => line.includes('+chat-messages')), '应该读过未读会话里的消息');
});

await check('第二轮 poll：项目内的新消息才注入分析提示', async () => {
  process.env.DWS_STUB_EXTRA_ID = 'msg-in-0002';
  process.env.DWS_STUB_EXTRA_TEXT = 'REQ-1234 的发布申请再确认一下';
  process.env.DWS_STUB_EXTRA_OUT_ID = 'msg-out-0002';
  process.env.DWS_STUB_EXTRA_OUT_TEXT = '楼下奶茶店今天买一送一（新的）';
  process.env.DWS_STUB_EXTRA_CHAT_ID = 'msg-chat-0002';
  process.env.DWS_STUB_EXTRA_CHAT_TEXT = '@张弦 那个方案我看过了，按你说的改（新的）';
  const result = await receiver.poll();
  delete process.env.DWS_STUB_EXTRA_ID;
  delete process.env.DWS_STUB_EXTRA_TEXT;
  delete process.env.DWS_STUB_EXTRA_OUT_ID;
  delete process.env.DWS_STUB_EXTRA_OUT_TEXT;
  delete process.env.DWS_STUB_EXTRA_CHAT_ID;
  delete process.env.DWS_STUB_EXTRA_CHAT_TEXT;
  assert.equal(result.ok, true, result.error);
  assert.equal(result.count, 3, '三条新消息（@我 的两条 + 未读会话里的一条）都算新的');
  assert.equal(injectCalls.length, 1, '第二轮应该注入一次分析提示（只有项目内那条）');
  const text = injectCalls[0];
  assert.ok(text.includes('REQ-1234 的发布申请再确认一下'), '注入文本里要有消息原文');
  assert.ok(text.includes('只做分析'), '注入文本里要说明「只做分析，不要动手」');
  assert.ok(text.includes('ask_user_question'), '注入文本里要教模型用 ask_user_question 问用户');
  assert.equal(receiver.status().unread, 4, '两条新的项目外消息各累一个未读');
});

console.log('');
console.log('→ 待处理清单：@我 的 + 命中项目判据的才进，忽略能去掉');
await check('项目内的记下了路由会话，@我 但项目外的没有', async () => {
  const pending = receiver.pending();
  assert.ok(pending.count > 0, '新消息该进清单');
  const inside = pending.items.find((item) => item.excerpt.includes('REQ-1234'));
  assert.ok(inside !== undefined, '项目内那条该在清单里');
  assert.equal(inside.sessionId, 'agent-1', '项目内的要记下当初路由到的会话');
  assert.equal(inside.inProject, true);
  assert.equal(inside.at, true, '它也是 @我 的');
  const outside = pending.items.find((item) => item.excerpt.includes('奶茶店'));
  assert.ok(outside !== undefined, '@我 的那条即使项目外也要进清单（有人在找我）');
  assert.equal(outside.sessionId, '', '项目外的没有路由会话');
  assert.equal(outside.inProject, false);
  assert.equal(outside.at, true, '要标出它是 @我 的');
});

await check('没 @ 我、也不命中项目判据的：只累未读，不进清单', async () => {
  const pending = receiver.pending();
  const noise = pending.items.find((item) => item.excerpt.includes('张弦'));
  assert.ok(noise === undefined, '群里别人回复别人的那条不该进清单（清单会被噪声淹掉）');
});

await check('清单里带会话名与时间（要能看出是谁、什么时候、哪个群）', async () => {
  const item = receiver.pending().items[0];
  assert.ok(item.chatName !== '', '要带会话名');
  assert.ok(item.at > 0, '要带时间');
  assert.ok(item.excerpt !== '', '要带一句摘要');
});

await check('ignore：把一条从清单里去掉', () => {
  const before = receiver.pending().count;
  const target = receiver.pending().items[0];
  const result = receiver.ignore(target.id);
  assert.equal(result.ok, true);
  assert.equal(result.removed, 1);
  assert.equal(receiver.pending().count, before - 1);
});

console.log('');
console.log('→ 粗筛：什么算项目内');
await check('classifyMessage：需求号 / 分支 / 关键词命中才算项目内', () => {
  const context = {
    branch: 'feature/dingtalk-sofa',
    reqCodes: ['REQ-1234'],
    keywords: ['dsh-usage-aggregator'],
  };
  const byReq = classifyMessage({ text: 'REQ-1234 的发布申请麻烦你确认一下' }, context);
  assert.equal(byReq.inProject, true);
  assert.ok(byReq.reasons.includes('req'));
  const byBranch = classifyMessage({ text: 'feature/dingtalk-sofa 这条流水线挂了' }, context);
  assert.equal(byBranch.inProject, true);
  assert.ok(byBranch.reasons.includes('branch'));
  const byKeyword = classifyMessage({ text: 'dsh-usage-aggregator 的用法要看 README' }, context);
  assert.equal(byKeyword.inProject, true);
  assert.ok(byKeyword.reasons.includes('keyword'));
  const outside = classifyMessage({ text: '楼下奶茶店今天买一送一' }, context);
  assert.equal(outside.inProject, false);
  assert.deepEqual(outside.reasons, []);
});

await check('extractReqCodes 把需求号与缺陷号归一化', () => {
  assert.deepEqual(extractReqCodes('REQ-1234 与 BUG-88'), ['REQ-1234', 'BUG-88']);
});

console.log('');
console.log('→ 环境自检与依赖安装：缺 dws 就装上');
const FAKE_HOME = await mkdtemp(join(tmpdir(), 'dws-env-'));
const FAKE_PREFIX = join(FAKE_HOME, 'npm-prefix');
const FAKE_DWS = join(FAKE_HOME, '.local', 'bin', 'dws');

/**
 * 造一条成功的结果。
 *
 * @param {string} stdout 标准输出。
 * @returns {object} 结果。
 */
function okResult(stdout = '') {
  return { ok: true, code: 0, stdout, stderr: '', timedOut: false, missing: false };
}

/**
 * 造一条「命令不存在」的结果。
 *
 * @returns {object} 结果。
 */
function missingResult() {
  return { ok: false, code: 1, stdout: '', stderr: '', timedOut: false, missing: true };
}

/** 假环境的可变状态。 */
const fakeState = { installed: false };

/**
 * 假的环境命令：npm 装 dws 时会在 ~/.local/bin 放一个可执行的假 dws。
 *
 * 故意让 PATH 上的 'dws' **永远不存在** —— 官方脚本装的就是 PATH 之外的位置，
 * 这样才验得到「装在 PATH 外也认得出」这条。
 *
 * @param {string} command 命令。
 * @param {string[]} args 参数。
 * @returns {Promise<object>} 结果。
 */
function fakeRunner(command, args = []) {
  const cmd = String(command);
  const list = args.map((item) => String(item));
  if (cmd === 'npm') {
    if (list[0] === '--version') return Promise.resolve(okResult('11.16.0'));
    if (list[0] === 'config') return Promise.resolve(okResult(FAKE_PREFIX));
    if (list[0] === 'install') {
      fakeState.installed = true;
      return mkdir(join(FAKE_HOME, '.local', 'bin'), { recursive: true })
        .then(() => writeFile(FAKE_DWS, '#!/usr/bin/env bash\nprintf "dws 1.0.99\\n"\n'))
        .then(() => chmod(FAKE_DWS, 0o755))
        .then(() => okResult('added 1 package'));
    }
    return Promise.resolve(missingResult());
  }
  if (cmd === 'brew' || cmd === 'curl') return Promise.resolve(missingResult());
  if (cmd === 'sh') return Promise.resolve(okResult(''));
  if (cmd === 'dws') return Promise.resolve(missingResult());
  if (cmd === FAKE_DWS) {
    if (fakeState.installed !== true) return Promise.resolve(missingResult());
    if (list[0] === 'auth') return Promise.resolve(okResult('not logged in'));
    return Promise.resolve(okResult('dws 1.0.99'));
  }
  return Promise.resolve(missingResult());
}

/** 假环境：PATH 上没有 dws，家目录指向临时目录。 */
const fakeEnv = { HOME: FAKE_HOME, PATH: '' };

/**
 * 等一个条件成立（后台任务收尾用）。
 *
 * @param {Function} predicate 条件。
 * @param {number} timeoutMs 超时（毫秒）。
 * @returns {Promise<void>} 完成。
 */
async function waitFor(predicate, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('等待超时');
}

await check('没有 dws 时如实说没装，并列出本机可用的安装器', async () => {
  fakeState.installed = false;
  const detected = await detectEnvironment({ env: fakeEnv, run: fakeRunner, platform: 'linux' });
  assert.equal(detected.installed, false);
  assert.equal(detected.version, '');
  assert.equal(detected.loggedIn, 'unknown', '没装时不该猜登录态');
  assert.deepEqual(detected.installers.map((item) => item.id), ['npm'], '本机只有 npm 这一条路');
});

await check('装完重新探测：装在 PATH 之外也认得出（记绝对路径）', async () => {
  const result = await installDws({ env: fakeEnv, run: fakeRunner, platform: 'linux' });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.method, 'npm');
  assert.equal(result.path, FAKE_DWS, '要记绝对路径，不能只说 PATH 上有');
  assert.equal(result.version, 'dws 1.0.99');
});

await check('登录态：dws 说没登录就报没登录（插件不碰凭据）', async () => {
  const detected = await detectEnvironment({ env: fakeEnv, run: fakeRunner, platform: 'linux' });
  assert.equal(detected.installed, true);
  assert.equal(detected.path, FAKE_DWS);
  assert.equal(detected.loggedIn, 'no');
});

await check('ops.startInstall：后台装完状态转 done，availability 跟着变已装', async () => {
  fakeState.installed = false;
  const ops = createOps({ env: fakeEnv, run: fakeRunner, platform: 'linux' });
  const started = await ops.startInstall();
  assert.equal(started.ok, true);
  await waitFor(() => ops.installState().running === false);
  const job = ops.installState();
  assert.equal(job.ok, true, job.error);
  assert.equal(job.method, 'npm');
  const probe = await ops.availability();
  assert.equal(probe.installed, true, '装完 availability 要说已装');
  assert.equal(probe.path, FAKE_DWS);
});

await check('ops.ensureInstalled：已经装了就跳过，不重复装', async () => {
  const calls = [];
  const counting = (command, args = []) => {
    calls.push([String(command), ...args.map((item) => String(item))]);
    return fakeRunner(command, args);
  };
  const ops = createOps({ env: fakeEnv, run: counting, platform: 'linux' });
  const result = await ops.ensureInstalled();
  assert.equal(result.ok, true);
  assert.equal(result.skipped, true, '已经装了就该跳过');
  assert.equal(calls.filter((row) => row[1] === 'install').length, 0, '已装不该再跑 npm install');
});

await check('装不上时如实报失败（不假装成功）', async () => {
  const failing = (command, args = []) => {
    const cmd = String(command);
    if (cmd === 'npm' && args[0] === '--version') return Promise.resolve(okResult('11.16.0'));
    if (cmd === 'npm' && args[0] === 'config') return Promise.resolve(okResult(FAKE_PREFIX));
    if (cmd === 'npm') {
      return Promise.resolve({ ok: false, code: 1, stdout: '', stderr: 'E404 not found', timedOut: false, missing: false });
    }
    return Promise.resolve(missingResult());
  };
  const result = await installDws({ env: fakeEnv, run: failing, platform: 'linux' });
  assert.equal(result.ok, false);
  assert.match(result.error, /npm/, '失败要说清是哪条路挂的');
});

await rm(FAKE_HOME, { recursive: true, force: true });

console.log('');
console.log('→ 一键授权：面板点一下就能扫码登录');
const AUTH_HOME = await mkdtemp(join(tmpdir(), 'dws-auth-'));
const AUTH_ARGS_FILE = join(AUTH_HOME, 'args.txt');

/** 假环境：dws 就是那份假脚本；登录态由测试自己改（验证缓存作废）。 */
const authEnv = { loggedIn: 'no' };

/**
 * 假的环境探测。
 *
 * @returns {Promise<object>} 探测结果。
 */
function fakeDetect() {
  return Promise.resolve({
    installed: true,
    version: 'dws 0.9.9',
    path: STUB,
    loggedIn: authEnv.loggedIn,
    installers: [],
  });
}

/** 真 CLI 的 auth login --device 输出形态（设备码 + 验证链接）。 */
const REAL_LOGIN_OUTPUT = [
  '● Step 1: Requesting device authorization code...',
  '',
  '  authorization code: TRFP-DDXS',
  '  Authorization code will expire in 900 seconds.',
  '',
  '  Authorization link (code included):',
  'https://login.dingtalk.com/oauth2/device/verify.htm?caller=dws&callerUmt=abc123&user_code=TRFP-DDXS',
  '',
  '  Link for entering the code manually:',
  'https://login.dingtalk.com/oauth2/device/verify.htm?caller=dws&callerUmt=abc123',
].join('\n');

await check('parseAuthProgress：从真 CLI 形态的输出里认出设备码与验证链接', () => {
  const progress = parseAuthProgress(REAL_LOGIN_OUTPUT);
  assert.equal(progress.userCode, 'TRFP-DDXS', '要认出 authorization code 那一行');
  assert.ok(progress.verifyUrl.includes('user_code=TRFP-DDXS'), '要挑带 user_code 的那个链接');
  assert.ok(!progress.verifyUrl.endsWith('callerUmt=abc123'), '不能挑「手动输码」那条链接');
  const empty = parseAuthProgress('一点线索都没有');
  assert.equal(empty.userCode, '');
  assert.equal(empty.verifyUrl, '');
});

await check('parseAuthResult：尾部那份 JSON 说了算（成功与失败各认一次）', () => {
  const good = parseAuthResult([
    '● Step 4: Checking organization CLI auth status...',
    '{',
    '  "success": true,',
    '  "message": "登录成功",',
    '  "token_valid": true',
    '}',
  ].join('\n'));
  assert.equal(good.ok, true);
  assert.equal(good.error, '');
  const bad = parseAuthResult('{\n  "success": false,\n  "message": "授权失败：用户拒绝了本次授权请求",\n  "token_valid": false\n}');
  assert.equal(bad.ok, false, 'success 为 false 不能算成功');
  assert.match(bad.error, /用户拒绝/, '失败原因取结果里的 message');
  const none = parseAuthResult('命令行崩了，什么结果都没有');
  assert.equal(none.ok, false, '没有结果 JSON 不能算成功');
  assert.ok(none.error !== '', '没有结果 JSON 时要给一句实话（输出最后一行）');
});

await check('pickAuthProfile：过期的优先，其次当前的，认不出来就是 null', () => {
  const expired = pickAuthProfile({
    success: true,
    currentProfile: '示例科技-陈世康',
    profiles: [
      { profile: 'ding-b:222', corpId: 'ding-b', corpName: '示例科技', userId: '222', userName: '陈世康', status: 'expired', isCurrent: false },
      { profile: '示例科技-陈世康', corpId: 'ding-a', corpName: '示例科技', userId: '111', userName: '陈世康', status: 'active', isCurrent: true },
    ],
  });
  assert.equal(expired.id, 'ding-b:222', '过期的那个优先于当前的');
  assert.equal(expired.userName, '陈世康');
  const current = pickAuthProfile({
    currentProfile: '示例科技-陈世康',
    profiles: [
      { profile: 'ding-a:111', corpId: 'ding-a', corpName: '示例科技', userId: '111', userName: '陈世康', status: 'active', isCurrent: false },
      { profile: '示例科技-陈世康', corpId: 'ding-a', corpName: '示例科技', userId: '111', userName: '陈世康', status: 'active', isCurrent: true },
    ],
  });
  assert.equal(current.id, 'ding-a:111', '当前那条是显示名时，改用同一个身份的稳定标识');
  assert.equal(pickAuthProfile('这不是 JSON'), null, '认不出来就返回 null，不猜');
  assert.equal(pickAuthProfile({ profiles: [] }), null);
});

await check('pickAuthProfile：真机上 dws profile list 的输出认得出来', () => {
  // 这一段是真机上 dws v1.0.69 的 profile list --format json 原样输出：
  // currentProfile 给的是**显示名**，同一个人另有一条稳定标识的条目。
  const real = JSON.parse([
    '{',
    '  "success": true,',
    '  "currentProfile": "一智科技(成都)有限公司-高志鹏",',
    '  "previousProfile": "ding509fc72d6685d56d4ac5d6980864d335:17115982080624778",',
    '  "profiles": [',
    '    {',
    '      "profile": "ding509fc72d6685d56d4ac5d6980864d335:17115982080624778",',
    '      "corpId": "ding509fc72d6685d56d4ac5d6980864d335",',
    '      "corpName": "一智科技(成都)有限公司",',
    '      "userId": "17115982080624778",',
    '      "userName": "高志鹏",',
    '      "status": "active",',
    '      "isCurrent": false',
    '    },',
    '    {',
    '      "profile": "一智科技(成都)有限公司-高志鹏",',
    '      "corpId": "ding509fc72d6685d56d4ac5d6980864d335",',
    '      "corpName": "一智科技(成都)有限公司",',
    '      "userName": "高志鹏",',
    '      "status": "active",',
    '      "isCurrent": true',
    '    }',
    '  ]',
    '}',
  ].join('\n'));
  const picked = pickAuthProfile(real);
  assert.equal(picked.id, 'ding509fc72d6685d56d4ac5d6980864d335:17115982080624778', '要拿稳定标识那条，不要显示名那条');
  assert.equal(picked.corpName, '一智科技(成都)有限公司');
  assert.equal(picked.userName, '高志鹏');
});

process.env.DWS_STUB_ARGS_FILE = AUTH_ARGS_FILE;
const authOps = createOps({ detect: fakeDetect });

await check('startAuth：后台发起授权，状态先到 waiting（有设备码与验证链接）', async () => {
  const started = await authOps.startAuth();
  assert.equal(started.ok, true, started.error);
  assert.equal(started.started, true);
  await waitFor(() => authOps.authState().userCode !== '', 5000);
  const waiting = authOps.authState();
  assert.equal(waiting.phase, 'waiting');
  assert.equal(waiting.userCode, 'TRFP-DDXS');
  assert.ok(waiting.verifyUrl.includes('user_code=TRFP-DDXS'), '要给出带码的验证链接');
  assert.equal(waiting.running, true);
  assert.equal(waiting.ok, false, '还没扫码完不能算成功');
});

await check('授权在跑时再点一次：拒绝，且不起第二个进程', async () => {
  const again = await authOps.startAuth();
  assert.equal(again.ok, false);
  assert.match(again.error, /已经在进行中/);
});

await check('授权成功：phase 转 done、ok 为真', async () => {
  await waitFor(() => authOps.authState().phase === 'done' || authOps.authState().phase === 'failed', 15000);
  const state = authOps.authState();
  assert.equal(state.phase, 'done', '授权失败原因：' + state.error);
  assert.equal(state.ok, true);
  assert.equal(state.error, '');
  assert.equal(state.running, false);
  assert.ok(state.finishedAt > 0, '要有结束时间');
});

await check('授权时带的是过期那个 profile（--profile 传对了）', async () => {
  const lines = (await readFile(AUTH_ARGS_FILE, 'utf8')).split('\n').filter((line) => line !== '');
  const logins = lines.filter((line) => line.includes('auth login --device'));
  assert.equal(logins.length, 1, '只该起一个授权进程，实际起了 ' + logins.length + ' 个');
  assert.match(logins[0], /--profile/, '要带 --profile');
  assert.match(logins[0], /ding509fc72d6685d56d4ac5d6980864d335:17115982080624778/, '带的是过期那个 profile（稳定标识那条）');
});

await check('授权成功后作废探测缓存：登录态重新探成已登录', async () => {
  authEnv.loggedIn = 'yes';
  const probe = await authOps.availability();
  assert.equal(probe.loggedIn, 'yes', '授权后要重新探测，登录态才认得出来');
});

const failOps = createOps({ detect: fakeDetect });
await check('授权失败：phase 是 failed、error 非空，不谎报成功', async () => {
  process.env.DWS_STUB_LOGIN_FAIL = '1';
  try {
    const started = await failOps.startAuth();
    assert.equal(started.ok, true, started.error);
    await waitFor(() => failOps.authState().phase === 'failed' || failOps.authState().phase === 'done', 15000);
  } finally {
    delete process.env.DWS_STUB_LOGIN_FAIL;
  }
  const state = failOps.authState();
  assert.equal(state.phase, 'failed', '失败要说失败');
  assert.equal(state.ok, false, '失败不能报成功');
  assert.ok(state.error !== '', '失败要有原因');
  assert.match(state.error, /用户拒绝/);
});

const noDwsOps = createOps({
  detect: () => Promise.resolve({
    installed: false,
    version: '',
    path: '',
    loggedIn: 'unknown',
    installers: [],
  }),
});
await check('本机没装 dws 时如实说没装（不起进程）', async () => {
  const result = await noDwsOps.startAuth();
  assert.equal(result.ok, false);
  assert.match(result.error, /没有装 dws/);
});

delete process.env.DWS_STUB_ARGS_FILE;
await rm(AUTH_HOME, { recursive: true, force: true });

console.log('');
if (failures.length > 0) {
  console.error(`✗ 有 ${failures.length} 项未通过：`);
  for (const failure of failures) console.error(`  - ${failure.name}: ${failure.error.message}`);
  process.exit(1);
}
console.log(`✓ 钉钉沙发自检通过（${passed} 项）`);
