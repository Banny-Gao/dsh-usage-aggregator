// src/host/features/expert/gate.js
//
// 「可拦」的实现：跨步生效的把关。
//
// 为什么不是「在拦截点现场调模型」：`tools/pre-execute` 跑在目标会话的同步
// 执行路径上，在那儿等另一个 Agent / 一次模型调用会形成循环依赖，DSH 的
// 自动审核插件也是先 `await classifyRisk` 再决定 —— 但它有自己的风险模型与
// 授权体系在位；本插件的专家复审是一次完整回合，绝不能塞进这条路径。
//
// 所以可拦的语义是**跨步**的：
//   回合 N 结束 → 专家复审 → 结论按会话缓存
//   回合 N+1 的每一次工具调用 → 只读缓存 → 放行 / 拒绝
//
// 缓存有 TTL（默认 30 分钟）与「整轮消费」两个约束：
//   · TTL：结论只对「紧接着的下一步」有意义，过期的判据不该继续拦人；
//   · 消费：一次拒绝只拦一次 —— 拒绝后清掉该条判据，避免同一个理由把
//     整轮所有工具调用全钉死（那会让会话彻底卡住，比不拦更糟）。

/** 缓存默认存活时间（毫秒）。 */
const DEFAULT_TTL_MS = 30 * 60 * 1000;

/**
 * 判据缓存。
 *
 * @param {{now?: Function, ttlMs?: number}} [options] 选项。
 * @returns {object} 缓存。
 */
export function createGateCache(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const ttlMs = Number.isFinite(Number(options.ttlMs)) ? Math.max(0, Number(options.ttlMs)) : DEFAULT_TTL_MS;
  /** sessionId → Array<{text, basis, at}> */
  const bySession = new Map();

  /**
   * 收下一条判据。
   *
   * @param {string} sessionId 会话 id。
   * @param {object} verdict 结论（parseVerdict 的形状）。
   * @returns {number} 收下的条数。
   */
  function put(sessionId, verdict) {
    if (typeof sessionId !== 'string' || sessionId === '') return 0;
    if (verdict === null || verdict === undefined || verdict.verdict !== 'fail') return 0;
    const findings = Array.isArray(verdict.findings) ? verdict.findings : [];
    if (findings.length === 0) return 0;
    const entries = findings.map((finding) => ({
      text: typeof finding.text === 'string' ? finding.text : '',
      basis: typeof finding.basis === 'string' ? finding.basis : '',
      at: now(),
    }));
    bySession.set(sessionId, entries);
    return entries.length;
  }

  /**
   * 取该会话当前**仍然有效**的判据。
   *
   * @param {string} sessionId 会话 id。
   * @returns {Array<object>} 判据（可能为空）。
   */
  function peek(sessionId) {
    const entries = bySession.get(sessionId);
    if (entries === undefined) return [];
    const fresh = entries.filter((entry) => now() - entry.at <= ttlMs);
    if (fresh.length === 0) {
      bySession.delete(sessionId);
      return [];
    }
    return fresh;
  }

  /**
   * 消费掉该会话的判据（拒绝之后调用）。
   *
   * @param {string} sessionId 会话 id。
   */
  function consume(sessionId) {
    bySession.delete(sessionId);
  }

  /**
   * 清空（测试 / 会话结束）。
   */
  function clear() {
    bySession.clear();
  }

  return { put: put, peek: peek, consume: consume, clear: clear, ttlMs: ttlMs };
}

/**
 * 造 pre-execute 守卫。
 *
 * 只读缓存，**绝不**发起任何模型调用或会话恢复 —— 这条路径上任何 await 都会
 * 让目标会话等，所以函数体里只有同步判断。
 *
 * @param {{cache: object, ops: object, enabled: Function, readOnlyTools: string[]}} deps 依赖。
 * @returns {Function} 守卫 (exec) → PreToolDecision | null（null = 交给后续监听器）。
 */
export function createGuard(deps) {
  const cache = deps.cache;
  const ops = deps.ops;
  const enabled = typeof deps.enabled === 'function' ? deps.enabled : () => true;
  const readOnly = new Set(Array.isArray(deps.readOnlyTools) ? deps.readOnlyTools : []);

  return function guard(exec) {
    if (!enabled()) return null;
    const agent = exec?.agent;
    const sessionId = typeof agent?.id === 'string' ? agent.id : '';
    if (sessionId === '') return null;
    const toolName = typeof exec?.name === 'string' ? exec.name : '';
    // 只读工具永远放行：拦读操作只会让专家连证据都拿不到。
    if (readOnly.has(toolName)) return null;

    const pending = cache.peek(sessionId);
    if (pending.length === 0) return null;

    // 专家自己的会话不被自己的判据拦（它正是在按判据干活）。
    const expertSession = ops.list().some((expert) => expert.sessionId === sessionId);
    if (expertSession) return null;

    // 一次拒绝只拦一次：拦完就清，避免同一个理由把整轮所有调用全钉死。
    cache.consume(sessionId);
    const lines = ['专家复审未通过，这次工具调用被拦下：'];
    for (const entry of pending) {
      lines.push('· ' + entry.text + (entry.basis === '' ? '' : `（依据：${entry.basis}）`));
    }
    return {
      kind: 'deny',
      reason: lines.join('\n'),
      info: { name: 'expert-gate', code: 'EXPERT_REVIEW_BLOCKED' },
    };
  };
}
