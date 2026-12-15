// src/host/features/expert/watch.js
//
// 事件监听与触发策略：什么时候让专家自己去复审。
//
// 触发面只有一个 —— `session/event` 里的 `turn/end`：
//   · 它是**这一回合不可撤销的终点**（在 agent.ts 的 finally 里同步 append，
//     早于任何完成通知），所以「回合结束了再复审」不会有竞态；
//   · 不能挂在 `agent/turn-stopping` 上：那是回合内的同步闸门，在里面叫醒
//     另一个会话会把目标会话拖住。
//
// 每道门都刻意便宜（纯内存判断），真正花钱的模型调用在门全过之后才发生：
//   enabled → 回合是否出错 → 是否自问自答 → trigger 是否含 idle
//   → 工作区是否匹配 → 节流窗口 → 并发上限。

import { buildReviewPrompt, collectEvidence, parseVerdict } from './review.js';

/**
 * 从一段用户消息里找出被 @ 到的专家（按名称或标识）。
 *
 * 认两种写法：`@代码复审员` 与 markdown 引用 `@[代码复审员](...)`。匹配用
 * 包含判定 —— mention 后面一般跟空格/标点/句尾。
 *
 * @param {string} text 消息正文。
 * @param {Array<object>} experts 候选专家。
 * @returns {Array<object>} 命中的专家（去重）。
 */
export function mentionedExperts(text, experts) {
  if (typeof text !== 'string' || text === '' || !Array.isArray(experts)) return [];
  const normalized = text.replace(/@\[([^\]]+)\]\([^)]*\)/g, '@$1');
  const hits = [];
  const seen = new Set();
  for (const expert of experts) {
    if (expert === null || typeof expert !== 'object') continue;
    if (expert.enabled !== true) continue;
    // 显式 @ 就是用户的明确意图，不再要求 trigger 含 mention ——
    // trigger 管的是「自动复审」（idle / whitelist），与「被点名」是两件事。
    const name = typeof expert.name === 'string' ? expert.name.trim() : '';
    const id = typeof expert.id === 'string' ? expert.id.trim() : '';
    const named = (name !== '' && normalized.includes('@' + name)) || (id !== '' && normalized.includes('@' + id));
    if (!named) continue;
    if (seen.has(expert.id)) continue;
    seen.add(expert.id);
    hits.push(expert);
  }
  return hits;
}

/** 默认节流窗口（秒）。 */
const DEFAULT_THROTTLE_SECONDS = 600;

/** 同一时刻最多几个复审在跑（防止一次批量操作把所有会话都判一遍）。 */
const MAX_CONCURRENT = 2;

/**
 * 造监听器。
 *
 * @param {{
 *   ctx: object,
 *   ops: object,
 *   callModelText: Function,
 *   llmOf: Function,
 *   fallbackRoute: Function,
 *   deliver: Function,
 *   enabled: Function,
 *   now: Function,
 *   log: Function,
 * }} deps 依赖。
 * @returns {{start: Function, stop: Function, stats: Function}} 监听器。
 */
export function createWatcher(deps) {
  const ctx = deps.ctx;
  const ops = deps.ops;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const log = typeof deps.log === 'function' ? deps.log : () => {};

  /** 节流窗口：`<expertId>:<sessionId>` → 上次复审时间。 */
  const lastRun = new Map();
  /** 正在跑的复审数。 */
  let running = 0;
  /** 统计（面板与自检都能读）。 */
  const stats = { triggered: 0, throttled: 0, skipped: 0, failed: 0, delivered: 0, mentions: 0 };
  /** @ 召唤去重：`<会话>:<seq>:<专家>`。 */
  const mentionSeen = new Set();
  let dispose = null;

  /**
   * 订阅会话事件。
   *
   * @returns {Function} 退订函数。
   */
  function start() {
    if (dispose !== null) return dispose;
    const off = ctx.on('session/event', onEvent, { global: true });
    dispose = typeof off === 'function' ? off : () => {};
    return dispose;
  }

  /**
   * 退订。
   */
  function stop() {
    if (dispose === null) return;
    try {
      dispose();
    } catch {
      // 已经退订
    }
    dispose = null;
  }

  /**
   * 事件入口。
   *
   * @param {object} session 会话。
   * @param {object} event 事件。
   */
  function onEvent(session, event) {
    if (!deps.enabled()) return;
    if (event?.type === 'user/message') {
      try {
        handleMention(session, event);
      } catch (error) {
        log('@ 召唤处理失败：' + (error?.message ?? String(error)));
      }
      return;
    }
    if (event?.type !== 'turn/end') return;
    try {
      consider(session, event);
    } catch (error) {
      log('复审调度失败：' + (error?.message ?? String(error)));
    }
  }

  /**
   * 处理一条用户消息里的 @ 召唤。
   *
   * 只对「人发的」消息生效（source.kind === 'user' / 'dingtalk' 等；专家自己
   * 发的消息 source.kind === 'expert' 跳过，避免专家之间互相 @ 无限触发）。
   *
   * @param {object} session 会话。
   * @param {object} event user/message 事件。
   */
  function handleMention(session, event) {
    const message = event?.data !== null && typeof event?.data === 'object' ? event.data : null;
    if (message === null) return;
    const source = message.source !== null && typeof message.source === 'object' ? message.source : {};
    if (source.kind === 'expert') return;
    const blocks = Array.isArray(message.content) ? message.content : [];
    const text = blocks
      .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
    if (!text.includes('@')) return;
    // 专家「接手回应」的消息是我们自己投进去的，跳过它避免互相 @ 套娃。
    if (/^【[^】]+ · 接手回应】/.test(text.trim())) return;
    const sessionId = typeof session?.id === 'string' ? session.id : '';
    if (sessionId === '') return;
    const candidates = ops.list().filter((expert) => expert.sessionId === '' || expert.sessionId !== sessionId);
    const hits = mentionedExperts(text, candidates);
    for (const expert of hits) {
      const key = sessionId + ':' + String(event.seq) + ':' + expert.id;
      if (mentionSeen.has(key)) continue;
      mentionSeen.add(key);
      stats.mentions += 1;
      Promise.resolve()
        .then(() => deps.onMention(expert, session, text))
        .catch((error) => log('@ 召唤专家失败：' + (error?.message ?? String(error))));
    }
  }

  /**
   * 判断这一回合该不该复审，该就派发。
   *
   * @param {object} session 会话。
   * @param {object} event turn/end 事件。
   */
  function consider(session, event) {
    const reason = event.data?.reason;
    // 出错的回合不复审：错误本身已经是一条明确的信号，模型没有可判的东西。
    if (reason?.kind === 'error' || reason?.kind === 'aborted') {
      stats.skipped += 1;
      return;
    }
    const sessionId = typeof session?.id === 'string' ? session.id : '';
    if (sessionId === '') return;
    const turn = Number.isFinite(Number(event.data?.turn)) ? Number(event.data.turn) : 0;
    const experts = ops.list();
    for (const expert of experts) {
      if (expert.enabled !== true) continue;
      // 专家自己的会话不审自己（否则它每答一次就给自己判一次，无限套娃）。
      if (expert.sessionId !== '' && expert.sessionId === sessionId) continue;
      if (!matchesTrigger(expert, session)) continue;
      if (isThrottled(expert, sessionId)) {
        stats.throttled += 1;
        continue;
      }
      if (running >= MAX_CONCURRENT) {
        stats.skipped += 1;
        continue;
      }
      stats.triggered += 1;
      lastRun.set(keyOf(expert.id, sessionId), now());
      void runReview(expert, session, turn);
    }
  }

  /**
   * 这个专家要不要对这条会话的事件出手。
   *
   * @param {object} expert 专家。
   * @param {object} session 会话。
   * @returns {boolean} 要不要。
   */
  function matchesTrigger(expert, session) {
    const trigger = Array.isArray(expert.trigger) ? expert.trigger : ['manual'];
    if (trigger.includes('idle')) return true;
    if (trigger.includes('whitelist')) {
      const list = Array.isArray(expert.watchSessionIds) ? expert.watchSessionIds : [];
      return list.includes(session?.id);
    }
    return false;
  }

  /**
   * 节流判断。
   *
   * @param {object} expert 专家。
   * @param {string} sessionId 会话 id。
   * @returns {boolean} 是否还在窗口内。
   */
  function isThrottled(expert, sessionId) {
    const windowSeconds = Number.isFinite(Number(expert.throttleSeconds))
      ? Math.max(0, Number(expert.throttleSeconds))
      : DEFAULT_THROTTLE_SECONDS;
    if (windowSeconds === 0) return false;
    const last = lastRun.get(keyOf(expert.id, sessionId));
    if (last === undefined) return false;
    return now() - last < windowSeconds * 1000;
  }

  /**
   * 节流键。
   *
   * @param {string} expertId 专家 id。
   * @param {string} sessionId 会话 id。
   * @returns {string} 键。
   */
  function keyOf(expertId, sessionId) {
    return expertId + ':' + sessionId;
  }

  /**
   * 跑一次复审并把结论送出去。
   *
   * @param {object} expert 专家（快照）。
   * @param {object} session 目标会话。
   * @param {number} turn 回合号。
   * @returns {Promise<void>} 完成。
   */
  async function runReview(expert, session, turn) {
    running += 1;
    let verdict = null;
    let errorText = '';
    try {
      // 复审是后台触发，没有「调用方会话」可继承模型；专家必须自己选了模型，
      // 否则这次复审跳过（宁可不审，也不要拿一个猜出来的 provider 去撞）。
      const route = expert.model !== null ? expert.model : deps.fallbackRoute(null);
      if (route === null) {
        errorText = '没有可用模型（专家没配 model，config.expert.fallback 也没配）';
      } else {
        const evidence = collectEvidence(session, typeof session.seq === 'number' ? 0 : 0);
        const prompt = buildReviewPrompt(expert, evidence, { sessionId: session.id, turn: turn });
        const text = await deps.callModelText(deps.llmOf(), {
          provider: route.provider,
          model: route.model,
          system: prompt.system,
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt.user }] }],
          maxTokens: 600,
          attempts: 1,
        });
        verdict = parseVerdict(text);
      }
    } catch (error) {
      errorText = error?.message ?? String(error);
    } finally {
      running -= 1;
    }

    try {
      const outcome = await deps.deliver(expert, session, turn, verdict, errorText);
      if (outcome?.delivered === true) stats.delivered += 1;
    } catch (error) {
      stats.failed += 1;
      log('复审结论送达失败：' + (error?.message ?? String(error)));
    }
  }

  return {
    start: start,
    stop: stop,
    stats: () => ({ ...stats, running: running }),
    /** 自检用：直接喂一条 turn/end，不必真的起一个会话。 */
    consider: consider,
    /** 自检用：直接喂一条 user/message，走与真实事件相同的 @ 处理链。 */
    mention: handleMention,
  };
}
