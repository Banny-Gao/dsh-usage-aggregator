// src/host/features/effort/ops.js
//
// 「推理档位」的操作层：面板、Agent 工具与提示词段共用的同一份实现。
//
// 状态在内存里（提示词段的文本是**同步**求值的，没有 await 的位置），落盘
// 走一条串行的写链：两个写同时发生会互相覆盖（后写的赢，先写的丢掉），
// 而「开关被点掉」和「降档自动关掉」完全可能同时发生。
//
// 三段语义刻意不可切碎：
//   · 深度模式记录的是**开启时那一档** —— 档位变了就自然失效，Host 不必
//     知道哪个 id 算「最高档」；
//   · 写档位与开关是**两件事**：档位走客户端的模型目录，开关走这里。
//     Agent 工具切档位时也要顺手把开关关掉（见 tool.js）。

import { effortOfAgent, isDeepModeActive, sessionIdOf } from './decide.js';
import { defaultsFromConfig } from './settings.js';
import { readStateSync, sessionRecord, withSession, writeState } from './state.js';

/**
 * 造一份操作层。
 *
 * @param {{config: object, env?: object, llm?: Function}} options 配置段、环境变量与 llm 取用函数。
 * @returns {object} 操作层。
 */
export function createOps(options) {
  const config = options?.config !== null && typeof options?.config === 'object' ? options.config : {};
  const env = options?.env !== undefined && options.env !== null ? options.env : process.env;
  const llmProvider = typeof options?.llm === 'function' ? options.llm : () => null;
  const defaults = defaultsFromConfig(config);

  let state = readStateSync(defaults, env);
  let chain = Promise.resolve();

  /**
   * 串行落盘。调用方可以 await 真正的写；链本身不会因为一次失败而断掉。
   *
   * @param {object} next 要落盘的新状态。
   * @returns {Promise<void>} 写完成（失败时 reject）。
   */
  function persist(next) {
    state = next;
    const task = chain.then(() => writeState(next, env));
    chain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  /**
   * 当前生效的设置（config 默认值 + 用户改过的）。
   *
   * @returns {{enabled: boolean, notice: string, variableName: string}} 设置。
   */
  function settings() {
    return state.settings;
  }

  /**
   * 存设置（只改传进来的字段）。
   *
   * @param {object} patch 要改的字段。
   * @returns {Promise<{ok: boolean, settings?: object, error?: string}>} 结果。
   */
  async function saveSettings(patch) {
    const body = patch !== null && typeof patch === 'object' ? patch : {};
    const next = { ...state.settings };
    if (typeof body.enabled === 'boolean') next.enabled = body.enabled;
    if (typeof body.notice === 'string' && body.notice.trim() !== '') next.notice = body.notice;
    const normalized = { enabled: next.enabled, notice: next.notice };
    try {
      await persist({ version: state.version, settings: normalized, sessions: state.sessions });
    } catch (error) {
      return { ok: false, error: `设置保存失败：${error?.message ?? String(error)}` };
    }
    return { ok: true, settings: normalized };
  }

  /**
   * 一个会话的深度模式状态。
   *
   * @param {string} sessionId 会话 id。
   * @returns {{enabled: boolean, effort: string|null, settings: object}} 状态。
   */
  function sessionState(sessionId) {
    const record = sessionRecord(state, sessionId);
    return {
      enabled: record !== null && record.deep === true,
      effort: record !== null && typeof record.effort === 'string' ? record.effort : null,
      settings: state.settings,
    };
  }

  /**
   * 开关深度模式。
   *
   * 开启时把**当前这一档**记下来：之后档位一变，这一档就不再匹配，深度模式
   * 自然失效（客户端会立刻显示为关，Host 这边也不再注入）。
   *
   * @param {string} sessionId 会话 id。
   * @param {boolean} enabled 要开还是要关。
   * @param {string|null} effort 开启时记下的档位。
   * @returns {Promise<{ok: boolean, state?: object, error?: string}>} 结果。
   */
  async function setDeepMode(sessionId, enabled, effort) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { ok: false, error: '缺少 sessionId' };
    }
    const record = enabled === true
      ? (typeof effort === 'string' && effort.length > 0 ? { deep: true, effort: effort } : null)
      : null;
    if (enabled === true && record === null) {
      return { ok: false, error: '开启深度模式需要带上当前档位（effort）' };
    }
    const next = withSession(state, sessionId, record);
    try {
      await persist(next);
    } catch (error) {
      return { ok: false, error: `状态保存失败：${error?.message ?? String(error)}` };
    }
    return { ok: true, state: sessionState(sessionId) };
  }

  /**
   * 这个 agent 当前要不要注入深度模式的提示词。
   *
   * @param {object} agent 装配上下文里的 agent。
   * @returns {boolean} 该注入时是 true。
   */
  function shouldInject(agent) {
    if (state.settings.enabled !== true) return false;
    const sessionId = sessionIdOf(agent);
    if (sessionId === null) return false;
    return isDeepModeActive(sessionRecord(state, sessionId), effortOfAgent(agent));
  }

  /**
   * 档位已经变了就把深度模式关掉（降档自关的兜底）。
   *
   * 客户端在切档位时会立刻关掉开关 —— 那是**用户看得见**的那一步。这条是
   * 兜底：Agent 自己改了档位、或者会话没有打开输入框时，客户端那一侧压根
   * 不会触发，这里保证「记着开启、实际已经不在那一档」的状态不会一直挂着。
   *
   * @param {object} agent 请求里的 agent。
   * @param {string|null} effort 这次请求真正生效的档位；取不到时退回会话里记着的那一档。
   * @returns {Promise<boolean>} 这次有没有真的关掉。
   */
  async function syncEffort(agent, effort) {
    const sessionId = sessionIdOf(agent);
    if (sessionId === null) return false;
    const record = sessionRecord(state, sessionId);
    if (record === null) return false;
    const current = typeof effort === 'string' && effort.length > 0 ? effort : effortOfAgent(agent);
    if (current === null) return false;
    if (record.effort === current) return false;
    try {
      await persist(withSession(state, sessionId, null));
      return true;
    } catch (error) {
      console.error(`[dsh-usage-aggregator/effort] 关闭深度模式失败：${error?.message ?? String(error)}`);
      return false;
    }
  }

  /**
   * 这个模型提供哪些推理档位。
   *
   * 查的是**模型自己的元数据**（llm.resolveModelInfo），不是一张写死的表：
   * 不同模型提供的档位不一样（有的只有 low/high，有的到 max），写死的表会
   * 把模型明明支持的档位判成不支持。
   *
   * @param {string} provider provider。
   * @param {string} model 模型 id。
   * @returns {Promise<Array<{id: string, name: string}>>} 档位清单；查不到时是空数组。
   */
  async function listEfforts(provider, model) {
    const llm = llmProvider();
    if (llm === null || llm === undefined || typeof llm.resolveModelInfo !== 'function') return [];
    try {
      const info = await llm.resolveModelInfo(provider, model);
      const reasoning = info !== null && info !== undefined && typeof info === 'object' ? info.reasoning : null;
      const efforts = reasoning !== null && reasoning !== undefined && typeof reasoning === 'object' && Array.isArray(reasoning.efforts)
        ? reasoning.efforts
        : [];
      return efforts
        .filter((entry) => entry !== null && entry !== undefined && typeof entry === 'object' && typeof entry.id === 'string' && entry.id.length > 0)
        .map((entry) => ({ id: entry.id, name: typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : entry.id }));
    } catch {
      // 查不到就是查不到：调用方据此放弃「校验」这一步，而不是假装模型没有档位。
      return [];
    }
  }

  return {
    settings: settings,
    saveSettings: saveSettings,
    sessionState: sessionState,
    setDeepMode: setDeepMode,
    shouldInject: shouldInject,
    syncEffort: syncEffort,
    listEfforts: listEfforts,
    currentState: () => state,
  };
}
