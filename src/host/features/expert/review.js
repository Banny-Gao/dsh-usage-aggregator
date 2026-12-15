// src/host/features/expert/review.js
//
// 复审引擎：把一个会话这一回合干过的事，交给专家判一遍。
//
// 三件事，全部是**纯函数 + 一次模型调用**，不碰任何 DSH 服务：
//   1. 证据提取（collectEvidence）：从会话日志里取这一轮的工具调用与助手文本，
//      压成一段短摘要 —— 复审读摘要，不读全量 transcript（否则一次复审的
//      输入会随会话线性增长）；
//   2. 判据拼装（buildReviewPrompt）：专家人设 + 记忆 + 证据 + 输出格式；
//   3. 结论解析（parseVerdict）：把模型的回复收成 { ok, findings[], summary }。
//
// 为什么输出格式要写死：结论既要能给人看（投回会话），也要能落成记忆（被下一次
// 复审读到）。自由散文没法稳定地拆成这两半。

/** 判据模板（要求专家只报有依据的问题）。 */
const REVIEW_SYSTEM = [
  '你是复审专家。下面给你「你负责的判据」与「目标会话这一回合干了什么」的证据。',
  '请只报你能在证据里指出来的问题，每条都要给出依据（工具名 + 参数片段，或助手原话片段）。',
  '不要评价风格偏好，不要臆测证据之外的事实。',
  '',
  '输出格式（严格遵守，不要加任何额外文字）：',
  'VERDICT: pass 或 fail',
  'FINDING: 一句话问题 | 依据：可核对的片段',
  'FINDING: ……（可以有多条；没有就一条都不写）',
  'SUMMARY: 一句话结论',
].join('\n');

/** 证据里最多留多少条工具调用（后面的丢掉，避免 prompt 无界增长）。 */
const MAX_TOOL_EVENTS = 40;

/** 单条证据最多截多长。 */
const MAX_SNIPPET = 220;

/**
 * 从一个会话日志里取某几轮之后的证据。
 *
 * @param {object} session 会话（Session）。
 * @param {number} fromSeq 只要 seq 大于它的（通常传回合开始前的 seq）。
 * @returns {{toolCalls: Array<object>, assistantText: string, toolCount: number, errorText: string}} 证据。
 */
export function collectEvidence(session, fromSeq) {
  const toolCalls = [];
  let assistantText = '';
  let errorText = '';
  let toolCount = 0;
  let events = [];
  try {
    events = Array.from(session.ownEvents());
  } catch {
    return { toolCalls: [], assistantText: '', toolCount: 0, errorText: '' };
  }
  for (const event of events) {
    if (typeof fromSeq === 'number' && event.seq <= fromSeq) continue;
    if (event.type === 'tool/call') {
      toolCount += 1;
      if (toolCalls.length >= MAX_TOOL_EVENTS) continue;
      toolCalls.push({
        name: typeof event.data?.name === 'string' ? event.data.name : '(未知工具)',
        args: clip(typeof event.data?.arguments === 'string' ? event.data.arguments : ''),
      });
      continue;
    }
    if (event.type === 'assistant/message') {
      const blocks = Array.isArray(event.data?.message?.content) ? event.data.message.content : [];
      const joined = blocks
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n')
        .trim();
      if (joined !== '') assistantText = joined;
      continue;
    }
    if (event.type === 'tool/result' && event.data?.error !== undefined) {
      const reason = typeof event.data.error.reason === 'string' ? event.data.error.reason : '';
      errorText = clip((event.data.error.code ?? 'ERROR') + (reason === '' ? '' : '：' + reason));
    }
  }
  return { toolCalls: toolCalls, assistantText: assistantText, toolCount: toolCount, errorText: errorText };
}

/**
 * 截断一段文本。
 *
 * @param {string} text 原文。
 * @returns {string} 截断后的文本。
 */
function clip(text) {
  const value = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  return value.length <= MAX_SNIPPET ? value : value.slice(0, MAX_SNIPPET) + '…';
}

/**
 * 把证据渲染成 prompt 里的一段。
 *
 * @param {object} evidence collectEvidence 的返回值。
 * @returns {string} 文本。
 */
export function renderEvidence(evidence) {
  const lines = [];
  lines.push(`工具调用：共 ${evidence.toolCount} 次`);
  for (const call of evidence.toolCalls) {
    lines.push(`- ${call.name}(${call.args})`);
  }
  if (evidence.toolCount > evidence.toolCalls.length) {
    lines.push(`- （另有 ${evidence.toolCount - evidence.toolCalls.length} 次未列出）`);
  }
  if (evidence.assistantText !== '') {
    lines.push('');
    lines.push('助手最后的说法：');
    lines.push(clip(evidence.assistantText));
  }
  if (evidence.errorText !== '') {
    lines.push('');
    lines.push('出现的错误：' + evidence.errorText);
  }
  return lines.join('\n');
}

/**
 * 拼复审提示词。
 *
 * @param {object} expert 专家。
 * @param {object} evidence 证据。
 * @param {{sessionId: string, turn: number}} meta 目标信息。
 * @returns {{system: string, user: string}} 提示词。
 */
export function buildReviewPrompt(expert, evidence, meta) {
  const persona = typeof expert.persona === 'string' && expert.persona !== ''
    ? expert.persona
    : `你是一位专职专家。\n职责：${expert.duty}`;
  const system = [persona, '', REVIEW_SYSTEM].join('\n');
  const memory = Array.isArray(expert.memory) && expert.memory.length > 0
    ? expert.memory.slice(-20).map((entry, index) => `${index + 1}. [${entry.kind}] ${entry.text}`).join('\n')
    : '（还没有记忆）';
  const criteria = Array.isArray(expert.criteria) && expert.criteria.length > 0
    ? expert.criteria.map((item, i) => `${i + 1}. ${item}`).join('\n')
    : (expert.duty === '' ? '（未填写）' : expert.duty);
  const user = [
    '## 你负责的判据',
    criteria,
    '',
    '## 你记得的事',
    memory,
    '',
    `## 证据（会话 ${meta.sessionId} 第 ${meta.turn} 回合）`,
    renderEvidence(evidence),
  ].join('\n');
  return { system: system, user: user };
}

/**
 * 解析模型给出的结论。
 *
 * 宽容策略：认不出的行忽略；**没有 VERDICT 行就当作 pass**（复审宁可漏报，
 * 也不要因为格式跑偏就天天报错）。
 *
 * @param {string} text 模型输出。
 * @returns {{ok: boolean, verdict: 'pass'|'fail', findings: Array<{text: string, basis: string}>, summary: string}} 结论。
 */
export function parseVerdict(text) {
  const raw = typeof text === 'string' ? text : '';
  let verdict = 'pass';
  const findings = [];
  let summary = '';
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('VERDICT:')) {
      const value = trimmed.slice('VERDICT:'.length).trim().toLowerCase();
      if (value.startsWith('fail') || value.includes('不通过') || value.includes('fail')) verdict = 'fail';
      else if (value.startsWith('pass') || value.includes('通过')) verdict = 'pass';
      continue;
    }
    if (trimmed.startsWith('FINDING:')) {
      const body = trimmed.slice('FINDING:'.length).trim();
      if (body === '') continue;
      const splitAt = body.indexOf('|');
      const head = splitAt === -1 ? body : body.slice(0, splitAt).trim();
      const tailRaw = splitAt === -1 ? '' : body.slice(splitAt + 1).trim();
      // 「| 依据：xxx」与「| xxx」都收；模型两种写法都有。
      const tail = tailRaw.replace(/^依据\s*[:：]?\s*/, '').trim();
      if (head !== '') findings.push({ text: head, basis: tail });
      continue;
    }
    if (trimmed.startsWith('SUMMARY:')) {
      summary = trimmed.slice('SUMMARY:'.length).trim();
    }
  }
  const ok = verdict === 'pass' && findings.length === 0;
  return { ok: ok, verdict: verdict, findings: findings, summary: summary };
}
