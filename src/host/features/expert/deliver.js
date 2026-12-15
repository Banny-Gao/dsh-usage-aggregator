// src/host/features/expert/deliver.js
//
// 复审结论的三个落点（ADR 0006）：写记忆 / 投回原会话 / 审阅台。
//
// 投递走官方管线：`sessionController.prompt({ sessionId, mode: 'queue', content })`。
// 为什么不用 `agent.followup`：那要求手里已经有一个 live 的 Agent 实例；
// 而「复审一个刚结束回合的会话」时它可能正好在冷却/重建，走 controller 才稳。
//
// ⚠️ 投递一律 `mode: 'queue'`：复审是**旁路**结论，抢在某条用户输入前面插话
//   会打乱对话顺序。queue 是「排在队尾」，这正是复审要的位置。

/**
 * 投递用的取消信号。
 *
 * `sessionController.prompt` 要求传 AbortSignal；这里只做「入队」这一个动作，
 * 不需要长时等待，给一个有限的超时即可，避免信号永不中止。
 *
 * @returns {AbortSignal} 信号。
 */
function promptSignal() {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(30000)
    : new AbortController().signal;
}

/** 结论里 memory 落点最多写几条（判据失败时一次也只留一条，见下）。 */
const MAX_MEMORY_PER_REVIEW = 1;

/**
 * 造投递器。
 *
 * @param {{
 *   ops: object,
 *   controllerOf: Function,
 *   now: Function,
 *   log: Function,
 *   randomId: Function,
 *   cache?: object,
 * }} deps 依赖。cache 是 gate.js 的判据缓存（可选）。
 * @returns {Function} deliver(expert, session, turn, verdict, errorText) → Promise<object>。
 */
export function createDeliverer(deps) {
  const ops = deps.ops;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const cache = deps.cache ?? null;
  /** 这个专家要不要用「拦」的方式（gate）而不是「说」的方式（reply）。 */
  const wantsGate = (expert) => expert.reviewMode === 'gate';

  /**
   * 送一次结论。
   *
   * @param {object} expert 专家快照。
   * @param {object} session 目标会话。
   * @param {number} turn 回合号。
   * @param {object|null} verdict parseVerdict 的结果；模型失败时是 null。
   * @param {string} errorText 失败原因。
   * @returns {Promise<{delivered: boolean, wrote?: string[]}>} 结果。
   */
  return async function deliver(expert, session, turn, verdict, errorText) {
    const wrote = [];
    const conclusion = Array.isArray(expert.conclusion) ? expert.conclusion : ['memory', 'reply'];

    if (verdict === null) {
      // 模型不可用：安静降级。写一条 error 记忆便于排查，不打扰目标会话。
      if (conclusion.includes('memory')) {
        try {
          await ops.remember(expert.id, {
            text: `复审失败（会话 ${session.id} 第 ${turn} 回合）：${errorText}`,
            kind: 'error',
          });
          wrote.push('memory');
        } catch (error) {
          log('写失败记忆时出错：' + (error?.message ?? String(error)));
        }
      }
      return { delivered: false, wrote: wrote };
    }

    // 只有未通过才落记忆 —— 通过的结论是噪音，攒多了会把真正的判据淹掉。
    if (verdict.verdict === 'fail' && conclusion.includes('memory') && MAX_MEMORY_PER_REVIEW > 0) {
      try {
        await ops.remember(expert.id, {
          text: buildMemoryText(verdict, session.id, turn, now()),
          kind: 'verdict',
        });
        wrote.push('memory');
      } catch (error) {
        log('写结论记忆时出错：' + (error?.message ?? String(error)));
      }
    }

    // 未通过时：gate 模式把判据挂到缓存里，供下一次工具调用前拦截；
    // reply 模式把结论投回会话。两者互斥 —— 拦住的动作不需要再被通知一遍。
    if (wantsGate(expert) && cache !== null) {
      const armed = cache.put(session.id, verdict);
      if (armed > 0) {
        return { delivered: cache !== null, wrote: wrote, armed: armed };
      }
    }

    if (verdict.verdict !== 'fail' || !conclusion.includes('reply')) {
      return { delivered: false, wrote: wrote };
    }

    // 投回原会话。模型这一轮已经结束，投递只是排进队列，不会打断它。
    const controller = deps.controllerOf();
    if (controller === null || typeof controller.prompt !== 'function') {
      log('没有可用的会话控制器，结论只写进了记忆');
      return { delivered: false, wrote: wrote };
    }
    try {
      // ⚠️ prompt(request, signal) 的第二个参数是必填的 AbortSignal —— 少传会
      //   在内部 signal.throwIfAborted() 处崩（真机踩过：投递全部静默失败）。
      await controller.prompt({
        requestId: deps.randomId(),
        sessionId: session.id,
        mode: 'queue',
        content: [{ type: 'text', text: buildReplyText(expert, verdict) }],
      }, promptSignal());
      return { delivered: true, wrote: wrote };
    } catch (error) {
      log('投递结论失败：' + (error?.message ?? String(error)));
      return { delivered: false, wrote: wrote };
    }
  };
}

/**
 * 落库的记忆正文。
 *
 * @param {object} verdict 结论。
 * @param {string} sessionId 会话 id。
 * @param {number} turn 回合号。
 * @param {number} at 时间戳。
 * @returns {string} 正文。
 */
export function buildMemoryText(verdict, sessionId, turn, at) {
  const stamp = new Date(at).toISOString().slice(0, 16).replace('T', ' ');
  const lines = [`[${stamp}] 会话 ${sessionId} 第 ${turn} 回合未通过`];
  if (typeof verdict.summary === 'string' && verdict.summary !== '') lines.push(verdict.summary);
  for (const finding of verdict.findings) {
    lines.push('· ' + finding.text + (finding.basis === '' ? '' : `（依据：${finding.basis}）`));
  }
  return lines.join('\n');
}

/**
 * 投回会话的人话。
 *
 * @param {object} expert 专家。
 * @param {object} verdict 结论。
 * @returns {string} 正文。
 */
export function buildReplyText(expert, verdict) {
  const name = typeof expert?.name === 'string' && expert.name !== '' ? expert.name : '专家';
  const lines = [`【${name} · 复审未通过】`];
  if (typeof verdict.summary === 'string' && verdict.summary !== '') lines.push(verdict.summary);
  for (const finding of verdict.findings) {
    lines.push('· ' + finding.text + (finding.basis === '' ? '' : `（依据：${finding.basis}）`));
  }
  lines.push('');
  lines.push('以上是持久专家的旁路复审，仅供参考，不必回复它。');
  return lines.join('\n');
}
