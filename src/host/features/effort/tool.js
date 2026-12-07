// src/host/features/effort/tool.js
//
// Agent 工具：让「推理档位」也能在对话里被调用。
//
// 三个动作：
//   status    报当前会话的模型 / 档位 / 可选档位 / 深度模式状态（只读）
//   set       切档位（用户在对话里明确要求时才做）
//   deep_mode 开/关深度模式
//
// 与面板同一份实现（ops.js）—— 工具不是第二套逻辑，只是第二个调用者。
//
// ⚠️ 切档位走的是**会话自己的选择通道**（agent.model.select）：它往会话日志
//   里记一条 model/selection，官方模型菜单与本插件的徽标都跟着更新。没有另
//   一条旁路 —— 旁路会让「菜单显示的档位」和「实际生效的档位」分叉。

import { sessionIdOf, topManualEffort } from './decide.js';

const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: ['status', 'set', 'deep_mode'],
      description: 'status = 报当前档位与深度模式状态（只读）；set = 切到某个推理档位；deep_mode = 开/关深度模式（只在最高档有效）。',
    },
    effort: {
      type: 'string',
      description: 'set 时必填：目标档位 id（先用 action=status 看这个模型支持哪些档位）。',
    },
    enabled: {
      type: 'boolean',
      description: 'deep_mode 时必填：true = 开，false = 关。',
    },
  },
  required: ['action'],
};

/**
 * 构造工具定义。
 *
 * @param {object} ops ops.js 的操作层。
 * @returns {object} ToolDefinition
 */
export function createEffortTool(ops) {
  return {
    name: 'effort_control',
    description: [
      '查看与调整当前会话的推理档位（思考强度），以及「深度模式」开关。',
      '深度模式只在会话处于该模型的最高推理档时有效：开启后每次请求的系统提示词末尾会追加一段话，提醒模型不要自我节省、完整展开推理。',
      '切档位会影响消耗与速度，只在用户明确要求时执行；不要为了自己方便就调档。',
    ].join(''),
    parameters: PARAMETERS,
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
          error: { type: 'string' },
        },
      },
      render(_args, value) {
        const payload = value !== null && typeof value === 'object' ? value : {};
        if (payload.ok === false) return [{ type: 'text', text: `推理档位操作失败：${payload.error ?? '未知原因'}` }];
        return [{ type: 'text', text: typeof payload.text === 'string' ? payload.text : JSON.stringify(payload, null, 2) }];
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const input = args !== null && typeof args === 'object' ? args : {};
      const action = typeof input.action === 'string' ? input.action : '';
      const agent = exec !== null && exec !== undefined ? exec.agent : undefined;
      if (agent === undefined || agent === null) {
        return { ok: false, error: '拿不到当前会话的上下文（这个工具只能在会话里用）' };
      }
      try {
        if (action === 'status') return await status(agent);
        if (action === 'set') return await set(agent, input);
        if (action === 'deep_mode') return await deepMode(agent, input);
        return { ok: false, error: `不认识的 action：${action}` };
      } catch (error) {
        return { ok: false, error: `${error?.message ?? String(error)}` };
      }
    },
  };

  /**
   * 报当前档位与深度模式状态。
   *
   * @param {object} agent 当前会话的 agent。
   * @returns {Promise<object>} 结果。
   */
  async function status(agent) {
    const current = readSelection(agent);
    const sessionId = sessionIdOf(agent);
    const efforts = current === null ? [] : await ops.listEfforts(current.provider, current.model);
    const deep = ops.sessionState(sessionId === null ? '' : sessionId);
    const lines = [];
    if (current === null) {
      lines.push('当前会话还没有选定模型。');
    } else {
      lines.push(`模型：${current.provider}/${current.model}`);
      lines.push(`当前档位：${current.reasoningEffort ?? '（模型默认档）'}`);
      if (efforts.length > 0) {
        lines.push(`可选档位：${efforts.map((entry) => entry.id).join(' / ')}`);
      }
    }
    lines.push(`深度模式：${deep.enabled ? `开（记着的是 ${deep.effort} 档）` : '关'}`);
    return {
      ok: true,
      text: lines.join('\n'),
      model: current === null ? null : { provider: current.provider, model: current.model, reasoningEffort: current.reasoningEffort ?? null },
      efforts: efforts,
      deepMode: deep.enabled,
    };
  }

  /**
   * 切档位。
   *
   * @param {object} agent 当前会话的 agent。
   * @param {object} input 工具入参。
   * @returns {Promise<object>} 结果。
   */
  async function set(agent, input) {
    const effort = typeof input.effort === 'string' ? input.effort.trim() : '';
    if (effort === '') return { ok: false, error: 'set 需要 effort（目标档位 id）' };
    const current = readSelection(agent);
    if (current === null) return { ok: false, error: '当前会话还没有选定模型，无法切档位' };
    const efforts = await ops.listEfforts(current.provider, current.model);
    if (efforts.length > 0 && !efforts.some((entry) => entry.id === effort)) {
      return { ok: false, error: `这个模型不支持档位 ${effort}（支持的是：${efforts.map((entry) => entry.id).join(' / ')}）` };
    }
    agent.model.select({ provider: current.provider, model: current.model, reasoningEffort: effort });
    const sessionId = sessionIdOf(agent);
    const deep = ops.sessionState(sessionId === null ? '' : sessionId);
    let deepTurnedOff = false;
    if (deep.enabled && deep.effort !== effort) {
      // 深度模式记的是「开启时那一档」；档位变了，这一对就不成立了。
      const result = await ops.setDeepMode(sessionId === null ? '' : sessionId, false, null);
      deepTurnedOff = result.ok === true;
    }
    return {
      ok: true,
      text: `已切到 ${effort} 档。${deepTurnedOff ? '（档位变了，深度模式已自动关闭。）' : ''}`,
      reasoningEffort: effort,
      deepMode: deepTurnedOff ? false : deep.enabled,
    };
  }

  /**
   * 开/关深度模式。
   *
   * @param {object} agent 当前会话的 agent。
   * @param {object} input 工具入参。
   * @returns {Promise<object>} 结果。
   */
  async function deepMode(agent, input) {
    if (typeof input.enabled !== 'boolean') return { ok: false, error: 'deep_mode 需要 enabled（true / false）' };
    const sessionId = sessionIdOf(agent);
    if (sessionId === null) return { ok: false, error: '拿不到当前会话的 id' };
    const current = readSelection(agent);
    if (input.enabled === true) {
      const effort = current !== null && typeof current.reasoningEffort === 'string' ? current.reasoningEffort : null;
      if (effort === null || effort.length === 0) {
        return { ok: false, error: '当前走的是模型默认档，没有明确的档位可以记下来；请先用一个具体档位再开深度模式' };
      }
      const efforts = await ops.listEfforts(current.provider, current.model);
      const top = topManualEffort(efforts);
      if (top !== null && top.id !== effort) {
        return { ok: false, error: `深度模式只在最高档（${top.id}）有效，当前是 ${effort}` };
      }
    }
    const result = await ops.setDeepMode(sessionId, input.enabled, current !== null && typeof current.reasoningEffort === 'string' ? current.reasoningEffort : null);
    if (result.ok !== true) return { ok: false, error: result.error ?? '深度模式开关失败' };
    return {
      ok: true,
      text: input.enabled ? '深度模式已开启（当前档位记下来了，档位一变就自动失效）。' : '深度模式已关闭。',
      deepMode: input.enabled,
    };
  }
}

/**
 * 读当前会话的选择。
 *
 * @param {object} agent 当前会话的 agent。
 * @returns {{provider: string, model: string, reasoningEffort: string|null}|null} 选择；没有时是 null。
 */
function readSelection(agent) {
  try {
    const current = typeof agent.model?.current === 'function' ? agent.model.current() : undefined;
    if (current === null || current === undefined || typeof current !== 'object') return null;
    if (typeof current.provider !== 'string' || typeof current.model !== 'string') return null;
    return {
      provider: current.provider,
      model: current.model,
      reasoningEffort: typeof current.reasoningEffort === 'string' ? current.reasoningEffort : null,
    };
  } catch {
    return null;
  }
}
