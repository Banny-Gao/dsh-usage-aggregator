// src/host/features/expert/tool.js
//
// Agent 入口：让「持久专家」也能在对话里被调用。
//
// 两个工具，与面板共用同一份 ops（工具不是第二套逻辑）：
//   expert_ask    问某个专家一句话（会叫醒它的会话）
//   expert_memory 读 / 写 / 忘掉某个专家的记忆
//
// ⚠️ 工具的 `execute(args, exec)` 里 `exec.agent` 是**调用方**会话。专家自己的
//   会话不允许调这两个工具（否则它会自己问自己），所以先按「调用方是不是专家
//   会话」做一次拦截。

const ASK_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    expert: {
      type: 'string',
      description: '专家的名称或标识。先用 action=list 看有哪些专家。',
    },
    question: {
      type: 'string',
      description: '要问专家的问题。写清背景与你要的结论形式。',
    },
    context: {
      type: 'string',
      description: '可选的附加上下文（例如本次改动的文件列表、现象、报错）。',
    },
  },
  required: ['expert', 'question'],
};

const MEMORY_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: ['list', 'add', 'forget'],
      description: 'list = 看它记得什么；add = 记一条；forget = 忘掉一条。',
    },
    expert: {
      type: 'string',
      description: '专家的名称或标识。add / forget 时必填。',
    },
    text: {
      type: 'string',
      description: 'add 时的记忆正文；forget 时用它精确匹配要删的那条。',
    },
    index: {
      type: 'number',
      description: 'forget 时按序号删除（从 0 开始，对应 list 的输出顺序）。',
    },
    kind: {
      type: 'string',
      enum: ['lesson', 'verdict', 'error'],
      description: '记忆类型，默认 lesson。',
    },
  },
  required: ['action'],
};

/**
 * 构造 expert_ask 的工具定义。
 *
 * @param {object} ops ops.js 的门面。
 * @param {{isExpertSession?: Function}} [deps] 依赖。
 * @returns {object} ToolDefinition
 */
export function createAskTool(ops, deps = {}) {
  const isExpertSession = typeof deps.isExpertSession === 'function' ? deps.isExpertSession : () => false;
  return {
    name: 'expert_ask',
    description: [
      '向一个「持久专家」提问。专家有自己的会话与跨会话记忆，回答会带上它记得的事。',
      '什么时候用：需要专业口径的复审、判断或结论时（例如代码合规复审、发布风险评估）。',
      '什么时候别用：查资料、跑命令、改代码这类当前会话自己就能做的事 —— 叫醒专家要多一次模型回合。',
      '一次只问一个专家、一个问题；要问多个就分多次调用。',
    ].join(''),
    parameters: ASK_PARAMETERS,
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
        if (payload.ok === false) return [{ type: 'text', text: `问专家失败：${payload.error ?? '未知原因'}` }];
        return [{ type: 'text', text: typeof payload.text === 'string' ? payload.text : JSON.stringify(payload, null, 2) }];
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const input = args !== null && typeof args === 'object' ? args : {};
      const agent = exec !== null && exec !== undefined ? exec.agent : undefined;
      // 专家也可以问专家：是否允许由 ops 按调用方专家的 relate（consult）与
      // chainDepth 判断；成环 / 超深会带着明确原因返回。
      const question = typeof input.question === 'string' ? input.question.trim() : '';
      if (question === '') return { ok: false, error: 'question 不能为空' };
      const context = typeof input.context === 'string' && input.context.trim() !== ''
        ? { sessionId: typeof agent?.id === 'string' ? agent.id : '', note: input.context.trim() }
        : { sessionId: typeof agent?.id === 'string' ? agent.id : '' };
      const result = await ops.ask(input.expert, question, context);
      if (result.ok !== true) return { ok: false, error: result.error };
      return {
        ok: true,
        text: `【${input.expert}】\n${result.answer}\n\n（来自专家会话，${result.via === 'session' ? '已记入它的日志' : '模型直答，未落会话'}）`,
        expert: input.expert,
        via: result.via,
      };
    },
  };
}

/**
 * 构造 expert_assign 的工具定义：给专家派活（让它在自己的会话里用工具干）。
 *
 * @param {object} ops ops.js 的门面。
 * @returns {object} ToolDefinition
 */
export function createAssignTool(ops) {
  return {
    name: 'expert_assign',
    description: [
      '给一个「持久专家」派一件活：它会在自己的会话里使用可用工具把任务做完，再回报结果。',
      '与 expert_ask 的区别：ask 是咨询（只回答不动手），assign 是接活（可以改文件、跑命令，受该专家的只读开关约束）。',
      '什么时候用：需要某个专家独立完成一段工作并把结论交回来。',
    ].join(''),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        expert: { type: 'string', description: '专家的名称或标识。' },
        task: { type: 'string', description: '要交给它的任务：目标、范围、交付形式。' },
        context: { type: 'string', description: '可选的附加上下文（文件列表、现象、约束）。' },
      },
      required: ['expert', 'task'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: { ok: { type: 'boolean' }, text: { type: 'string' }, error: { type: 'string' } },
      },
      render(_args, value) {
        const payload = value !== null && typeof value === 'object' ? value : {};
        if (payload.ok === false) return [{ type: 'text', text: `派活给专家失败：${payload.error ?? '未知原因'}` }];
        return [{ type: 'text', text: typeof payload.text === 'string' ? payload.text : JSON.stringify(payload, null, 2) }];
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const input = args !== null && typeof args === 'object' ? args : {};
      const agent = exec !== null && exec !== undefined ? exec.agent : undefined;
      const task = typeof input.task === 'string' ? input.task.trim() : '';
      if (task === '') return { ok: false, error: 'task 不能为空' };
      const context = typeof input.context === 'string' && input.context.trim() !== ''
        ? { sessionId: typeof agent?.id === 'string' ? agent.id : '', note: input.context.trim() }
        : { sessionId: typeof agent?.id === 'string' ? agent.id : '' };
      const result = await ops.assign(input.expert, task, context);
      if (result.ok !== true) return { ok: false, error: result.error };
      return {
        ok: true,
        text: `【${input.expert}】已完成指派：\n${result.answer}\n\n（来自专家会话，${result.via === 'session' ? '已记入它的日志' : '模型直答，未落会话'}）`,
        expert: input.expert,
        via: result.via,
      };
    },
  };
}

/**
 * 构造 expert_memory 的工具定义。
 *
 * @param {object} ops ops.js 的门面。
 * @param {{isExpertSession?: Function}} [deps] 依赖。
 * @returns {object} ToolDefinition
 */
export function createMemoryTool(ops, deps = {}) {
  const isExpertSession = typeof deps.isExpertSession === 'function' ? deps.isExpertSession : () => false;
  return {
    name: 'expert_memory',
    description: [
      '读 / 写 / 忘掉某个「持久专家」的记忆。记忆跨会话保存，专家每次作答都会带上它。',
      'list 只看记得什么；add 记一条（只记会被反复用到的事实与判据，不要记一次性的对话内容）；',
      'forget 按 index 或 text 删一条 —— 记错了要主动删，别留着误导后来的判断。',
    ].join(''),
    parameters: MEMORY_PARAMETERS,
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
        if (payload.ok === false) return [{ type: 'text', text: `专家记忆操作失败：${payload.error ?? '未知原因'}` }];
        return [{ type: 'text', text: typeof payload.text === 'string' ? payload.text : JSON.stringify(payload, null, 2) }];
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const input = args !== null && typeof args === 'object' ? args : {};
      const agent = exec !== null && exec !== undefined ? exec.agent : undefined;
      if (agent !== undefined && isExpertSession(agent.id)) {
        return { ok: false, error: '专家不能改所有专家的记忆；请在普通会话里调用' };
      }
      const action = typeof input.action === 'string' ? input.action : '';
      try {
        if (action === 'list') {
          const experts = ops.list();
          if (experts.length === 0) return { ok: true, text: '还没有任何专家。' };
          const lines = [];
          for (const expert of experts) {
            lines.push(`【${expert.name}】(${expert.id}) ${expert.memory.length} 条`);
            expert.memory.forEach((entry, index) => {
              lines.push(`  ${index}. [${entry.kind}] ${entry.text}`);
            });
          }
          return { ok: true, text: lines.join('\n') };
        }
        if (action === 'add') {
          const result = await ops.remember(input.expert, {
            text: input.text,
            kind: input.kind,
            sourceSessionId: typeof agent?.id === 'string' ? agent.id : '',
          });
          if (result.ok !== true) return { ok: false, error: result.error };
          return { ok: true, text: `已记住（${result.expert.memory.length} 条）。` };
        }
        if (action === 'forget') {
          const result = await ops.forget(input.expert, { index: input.index, text: input.text });
          if (result.ok !== true) return { ok: false, error: result.error };
          return { ok: true, text: result.removed > 0 ? `已删掉 ${result.removed} 条。` : '没有匹配的记忆。' };
        }
        return { ok: false, error: `不认识的 action：${action}` };
      } catch (error) {
        return { ok: false, error: `${error?.message ?? String(error)}` };
      }
    },
  };
}
