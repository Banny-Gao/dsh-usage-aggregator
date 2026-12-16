// src/host/features/expert/ops.js
//
// 「持久专家」的操作门面：配置 CRUD、记忆读写、叫醒专家并问它一句话。
//
// 面板（HTTP 路由）与对话（Agent 工具）共用这一份实现 —— 工具不是第二套逻辑。
//
// 三种身体的语义（ADR 0006 定稿）：
//   · 专家有一条**自己的会话**（惰性创建：第一次用它才建）；
//   · 人设由 LLM 按 duty 生成（创建时），作为宿主文本注入；
//   · 记忆落在插件数据目录，跨会话可读。
//
// ⚠️ agents / presets / systemPrompt 全是**可选**依赖：缺任何一个都只降级，
//   不让这个功能的 apply 抛错（抛错会让整个插件 entry 加载失败）。

import { randomUUID } from 'node:crypto';
import { callModelText, listReasoningEfforts } from '../../shared/llm.js';
import { deriveId, isValidId, normalizeExpert, readStateSync, trimMemory, writeState } from './store.js';

/** 人设生成失败时的兜底提示词前缀（不阻断创建）。 */
const FALLBACK_PERSONA_HEAD = '你是一位专职专家。';

/** 把用户原文分析成「一句话职责 + 判据清单 + 人设」的 system 提示词。 */
const ANALYZE_SYSTEM = [
  '你是「专家配置分析器」。用户会给你一段原始文字（可能很长、可能从别处的规则文档整段粘贴）。',
  '你要把它整理成可以直接驱动一个专家去工作的配置。',
  '',
  '输出**严格 JSON**，不要任何解释、不要 markdown 代码块：',
  '{',
  '  "summary": "一句话说清这个专家负责什么（不超过 60 字）",',
  '  "criteria": ["一条可判定的判据", "…"],',
  '  "persona": "第二人称的人设提示词（不超过 400 字）"',
  '}',
  '',
  '规则：',
  '1. summary 只写职责，不抄原文；',
  '2. criteria 是**可判定**的条目：每条要么能对照证据判真假，要么能明确说「不适用」。',
  '   把原文里的原则、禁令、流程拆成这样的条目；一条只讲一件事；',
  '   标注「纯推定 / 无可算判据」的内容不要硬凑成判据，宁可不收；最多 30 条；',
  '3. persona 用第二人称写「你是谁、你负责什么、你不做什么」，不要寒暄；',
  '4. 原文如果混杂了写作格式、引用规范、工具用法，把**能判定的**留下，其余归入 persona 的行为说明；',
  '5. 全程用中文。',
].join('\n');

/** 内置预设的中文说明（DSH 的预设声明不带描述字段，只能在这里认）。 */
const PRESET_HINTS = {
  cordis: '定制 DSH 本身（带 dsh-doc 技能）',
  standard: '通用编码（读写文件、跑命令、网页）',
  ptc: '通用编码 + 程序化工具调用',
  minimal: '最精简（只有文件读写）',
  chat: '纯聊天（不带编码工具）',
};

/** 生成人设的 system 提示词。 */
const PERSONA_SYSTEM = [
  '你在为一个 AI 助手写「专家人设」。',
  '输入是用户填写的职责与判据。输出要能直接放进系统提示词，用第二人称。',
  '要求：',
  '1. 第一行写清「你是谁、你负责什么」；',
  '2. 把职责里可判定的部分展开为具体判据，每条一行；',
  '3. 写清你不做什么（越权、猜测、无依据断言）；',
  '4. 不要写寒暄、不要写「好的」、不要解释你在做什么；',
  '5. 全文不超过 400 字。',
].join('\n');

/** 没有会话服务时的报错文案。 */
const NO_AGENTS_SERVICE = '当前 profile 没有会话服务（agents），专家无法拥有会话';

/** 「只许复审、不许动手」要收掉的工具。 */
const WRITE_TOOLS = [
  'bash', 'pwsh', 'write', 'edit', 'apply_patch',
  'plugin_manager', 'plugin_update', 'system_boost',
  'schedule_create', 'schedule_edit',
];

/**
 * 解析分析结果。
 *
 * 宽容策略：模型可能包一层 ```json 或前后带话，这里取第一个 `{` 到最后一个 `}`。
 * 解析不出来就返回 null，由调用方决定降级 —— 不抛。
 *
 * @param {string} text 模型输出。
 * @returns {{summary: string, criteria: string[], persona: string}|null} 结果。
 */
export function parseAnalysis(text) {
  const raw = typeof text === 'string' ? text : '';
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  let value;
  try {
    value = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const summary = typeof value.summary === 'string' ? value.summary.trim().slice(0, 200) : '';
  const criteria = Array.isArray(value.criteria)
    ? value.criteria
      .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
      .filter((entry) => entry !== '')
      .slice(0, 30)
    : [];
  const persona = typeof value.persona === 'string' ? value.persona.trim().slice(0, 2000) : '';
  if (summary === '' && criteria.length === 0 && persona === '') return null;
  return { summary: summary, criteria: criteria, persona: persona };
}

/**
 * 造操作门面。
 *
 * @param {{config?: object, env?: object, ctx?: object, agents?: Function, presets?: Function, now?: Function}} options 依赖。
 * @returns {object} 门面。
 */
export function createOps(options = {}) {
  const env = options.env ?? process.env;
  const config = options.config !== null && typeof options.config === 'object' ? options.config : {};
  const hostCtx = options.ctx ?? null;
  const agentsOf = typeof options.agents === 'function' ? options.agents : () => null;
  const presetsOf = typeof options.presets === 'function' ? options.presets : () => null;
  const defaultModelOf = typeof options.defaultModel === 'function' ? options.defaultModel : () => null;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();

  let state = readStateSync(env);
  /** 串行写链：并发保存不会互相覆盖。 */
  let chain = Promise.resolve();

  /** 正在忙的专家会话（同一个专家同一时刻只跑一次咨询）。 */
  const busy = new Set();
  /** live 的专家 agent（id → agent），用于复用已经叫醒的那个。 */
  const live = new Map();
  /** 正在进行的专家回合的咨询链：专家会话 id → [专家 id…]（从最初提问者算起）。 */
  const activeChains = new Map();

  /**
   * 串行落盘。
   *
   * @param {object} next 新状态。
   * @returns {Promise<void>} 写完成。
   */
  function persist(next) {
    state = next;
    const task = chain.then(() => writeState(next, env));
    chain = task.then(() => undefined, () => undefined);
    return task;
  }

  /**
   * 全部专家（只读副本）。
   *
   * @returns {Array<object>} 专家列表。
   */
  function list() {
    return state.experts.map((expert) => ({ ...expert }));
  }

  /**
   * 按标识或名称找专家（名称匹配用于 `@` 召唤与工具入参）。
   *
   * @param {string} key 标识或名称。
   * @returns {object|null} 专家；找不到时 null。
   */
  function find(key) {
    if (typeof key !== 'string') return null;
    const wanted = key.trim();
    if (wanted === '') return null;
    const byId = state.experts.find((expert) => expert.id === wanted);
    if (byId !== undefined) return { ...byId };
    const byName = state.experts.find((expert) => expert.name === wanted);
    return byName === undefined ? null : { ...byName };
  }

  /**
   * 换一个专家记录进去（内部用，按 id 替换）。
   *
   * @param {object} expert 新记录。
   * @returns {object} 新状态。
   */
  function replaced(expert) {
    return {
      ...state,
      experts: state.experts.map((entry) => (entry.id === expert.id ? expert : entry)),
    };
  }

  /**
   * 新建专家。
   *
   * @param {object} input 用户输入（name / duty / id / preset / model / ...）。
   * @returns {Promise<{ok: boolean, expert?: object, error?: string}>} 结果。
   */
  async function create(input) {
    const patch = input !== null && typeof input === 'object' ? input : {};
    const name = typeof patch.name === 'string' ? patch.name.trim().slice(0, 24) : '';
    if (name === '') return { ok: false, error: '专家必须有名称' };
    const duty = typeof patch.duty === 'string' ? patch.duty.trim() : '';
    if (duty === '') return { ok: false, error: '专家必须有职责（写清负责什么、凭什么判）' };
    const requested = typeof patch.id === 'string' && patch.id.trim() !== '' ? patch.id.trim() : deriveId(name);
    const id = isValidId(requested) ? requested : `expert-${now().toString(36)}`;
    if (state.experts.some((expert) => expert.id === id)) {
      return { ok: false, error: `标识 ${id} 已被占用（标识创建后不可改，换一个名称或显式指定 id）` };
    }
    const stamp = now();
    const draft = normalizeExpert({
      ...patch,
      id: id,
      name: name,
      duty: duty,
      persona: typeof patch.persona === 'string' && patch.persona.trim() !== '' ? patch.persona : '',
      createdAt: stamp,
      updatedAt: stamp,
    });
    if (draft === null) return { ok: false, error: '专家记录不合法' };

    // 分析：把用户那段原文变成「一句话职责 + 判据清单 + 人设」。
    // 这是创建的关键一步 —— 原样存用户的输入等于没配置。
    // 失败不阻断创建：退回「原文当职责 + 兜底人设」，并把原因带回去给用户看。
    let analysisError = '';
    if (draft.duty !== '') {
      const original = draft.duty;
      const analyzed = await analyzeDraft(draft);
      if (analyzed.ok) {
        draft.rawDuty = original;
        if (analyzed.summary !== '') draft.duty = analyzed.summary;
        if (Array.isArray(analyzed.criteria) && analyzed.criteria.length > 0) draft.criteria = analyzed.criteria;
        if (analyzed.persona !== '') draft.persona = analyzed.persona;
      } else {
        analysisError = analyzed.error ?? '';
      }
    }
    if (draft.persona === '') draft.persona = `${FALLBACK_PERSONA_HEAD}\n职责：${draft.duty}`;

    // 身体：创建即建会话。建不出来就整个创建失败 —— 没有身体的专家不成立。
    const adopted = await ensureSession(draft);
    if (adopted.ok !== true) {
      return { ok: false, error: `专家会话建不起来，已放弃创建：${adopted.error}` };
    }
    const expert = adopted.expert;
    await persist({ ...state, experts: [...state.experts, expert] });
    const reply = { ...expert };
    if (analysisError !== '') reply.analysisError = analysisError;
    return { ok: true, expert: reply };
  }

  /**
   * 改专家记录。标识不可改，会话 id 不可改。
   *
   * @param {string} idOrName 标识或名称。
   * @param {object} patch 要改的字段。
   * @returns {Promise<{ok: boolean, expert?: object, error?: string}>} 结果。
   */
  async function update(idOrName, patch) {
    const current = state.experts.find((expert) => expert.id === (typeof idOrName === 'string' ? idOrName.trim() : ''));
    if (current === undefined) return { ok: false, error: `没有这个专家：${idOrName}` };
    const input = patch !== null && typeof patch === 'object' ? patch : {};
    const next = normalizeExpert({
      ...current,
      ...input,
      id: current.id,
      sessionId: current.sessionId,
      createdAt: current.createdAt,
      memory: current.memory,
      updatedAt: now(),
    });
    if (next === null) return { ok: false, error: '改完之后的记录不合法' };
    // 职责被改了 → 重新分析。判据与人设必须跟着走，否则专家还用着旧的判据。
    let analysisError = '';
    // reanalyze=true 强制重跑分析：老数据里 duty 存的是原文，需要它才能纠正。
    const forced = input.reanalyze === true;
    const dutyChanged = (typeof input.duty === 'string' && input.duty.trim() !== current.duty) || forced;
    if (dutyChanged && next.duty !== '') {
      const original = next.duty;
      const analyzed = await analyzeDraft(next);
      if (analyzed.ok) {
        next.rawDuty = original;
        if (analyzed.summary !== '') next.duty = analyzed.summary;
        if (Array.isArray(analyzed.criteria) && analyzed.criteria.length > 0) next.criteria = analyzed.criteria;
        if (analyzed.persona !== '') next.persona = analyzed.persona;
      } else {
        analysisError = analyzed.error ?? '';
      }
    }
    await persist(replaced(next));
    // 模型换了就落到会话日志里，下一次请求才真的换模型。
    if (next.model !== null && live.has(next.id)) {
      try {
        live.get(next.id).model.select(next.model);
      } catch {
        // 会话已冷：下一次叫醒时会重新应用。
      }
    }
    const reply = { ...next };
    if (analysisError !== '') reply.analysisError = analysisError;
    return { ok: true, expert: reply };
  }

  /**
   * 删专家（连同它的记忆；会话本身留在 DSH 里，不删用户数据）。
   *
   * @param {string} idOrName 标识或名称。
   * @returns {Promise<{ok: boolean, id?: string, error?: string}>} 结果。
   */
  async function remove(idOrName) {
    const target = typeof idOrName === 'string' ? idOrName.trim() : '';
    if (!state.experts.some((expert) => expert.id === target)) return { ok: false, error: `没有这个专家：${idOrName}` };
    await persist({ ...state, experts: state.experts.filter((expert) => expert.id !== target) });
    live.delete(target);
    return { ok: true, id: target };
  }

  /**
   * 读记忆（按「最近用过的排后面」给出的顺序原样返回）。
   *
   * @param {string} idOrName 标识或名称。
   * @returns {{ok: boolean, memory?: Array<object>, error?: string}} 结果。
   */
  function readMemory(idOrName) {
    const expert = find(idOrName);
    if (expert === null) return { ok: false, error: `没有这个专家：${idOrName}` };
    return { ok: true, memory: expert.memory };
  }

  /**
   * 列出可用的模型（provider → models）。
   *
   * 与「用量查询」同一套做法（features/usage/ops.js 的 listAnalysisModels）：
   * 走 Host 的 llm.listProviders() / llm.listModels()，不依赖会话上下文。
   * 单个 provider 拉取失败（没配密钥 / 不支持列举）只跳过它，不影响其它。
   *
   * @returns {Promise<{ok: boolean, providers: Array<object>, error?: string}>} 清单。
   */
  async function listModels() {
    const llm = hostCtx !== null && typeof hostCtx.get === 'function' ? hostCtx.get('llm') : undefined;
    if (llm === null || llm === undefined) return { ok: false, providers: [], error: '本 profile 没有可用的 llm 服务' };
    let infos;
    try {
      infos = typeof llm.listProviders === 'function' ? llm.listProviders() : [];
    } catch (error) {
      return { ok: false, providers: [], error: `模型清单读取失败：${error?.message ?? String(error)}` };
    }
    const providers = [];
    for (const info of infos.slice(0, 50)) {
      const providerId = typeof info?.id === 'string' ? info.id : '';
      if (providerId === '') continue;
      try {
        const models = await llm.listModels(providerId);
        providers.push({
          id: providerId,
          name: typeof info.name === 'string' && info.name !== '' ? info.name : providerId,
          models: (Array.isArray(models) ? models : []).slice(0, 200).map((model) => ({
            id: typeof model?.id === 'string' ? model.id : '',
            name: typeof model?.name === 'string' && model.name !== '' ? model.name : (model?.id ?? ''),
          })).filter((model) => model.id !== ''),
        });
      } catch (error) {
        providers.push({ id: providerId, name: info?.name ?? providerId, models: [], error: String(error?.message ?? error) });
      }
    }
    return { ok: true, providers: providers };
  }

  /**
   * 列出某个模型可选的推理档位。
   *
   * @param {string} provider provider。
   * @param {string} model 模型 id。
   * @returns {Promise<{ok: boolean, efforts: Array<object>, error?: string}>} 清单。
   */
  async function listEfforts(provider, model) {
    const providerId = typeof provider === 'string' ? provider.trim() : '';
    const modelId = typeof model === 'string' ? model.trim() : '';
    if (providerId === '' || modelId === '') return { ok: false, efforts: [], error: '缺少 provider 或 model' };
    const llm = hostCtx !== null && typeof hostCtx.get === 'function' ? hostCtx.get('llm') : undefined;
    if (llm === null || llm === undefined) return { ok: false, efforts: [], error: '本 profile 没有可用的 llm 服务' };
    const efforts = await listReasoningEfforts(llm, providerId, modelId);
    return { ok: true, efforts: efforts };
  }

  /**
   * 列出可用的 Agent 预设（给人选的清单）。
   *
   * 与模型清单同理走 Host：客户端的设置页 ctx 没有 inject 过 remote，
   * 在那里读 ctx.remote 会直接抛错。
   *
   * @returns {Promise<{ok: boolean, presets: Array<object>, error?: string}>} 清单。
   */
  async function listPresets() {
    const presets = presetsOf();
    if (presets === null || presets === undefined || typeof presets.list !== 'function') {
      return { ok: false, presets: [], error: '本 profile 没有可用的预设注册表' };
    }
    try {
      const rows = await presets.list();
      return {
        ok: true,
        presets: (Array.isArray(rows) ? rows : []).map((row) => {
          const id = typeof row?.id === 'string' ? row.id : '';
          const describe = typeof row?.description === 'string' && row.description !== ''
            ? row.description
            : (PRESET_HINTS[id] ?? '');
          return {
            id: id,
            name: typeof row?.name === 'string' && row.name !== '' ? row.name : id,
            description: describe,
            broken: typeof row?.broken === 'string' ? row.broken : undefined,
          };
        }).filter((row) => row.id !== ''),
      };
    } catch (error) {
      return { ok: false, presets: [], error: `预设清单读取失败：${error?.message ?? String(error)}` };
    }
  }

  /**
   * 把专家导出成一段 `@deepseek-ai/dsh-agent-preset` 声明（文本，给人读/粘贴用）。
   *
   * 不会自动注册：预设是启动期声明，专家是可变的；导出只是方便把某个专家
   * 固化成一个从出生就带的预设。
   *
   * @param {string} idOrName 标识或名称。
   * @returns {{ok: boolean, yaml?: string, id?: string, error?: string}} 结果。
   */
  function exportPreset(idOrName) {
    const expert = find(idOrName);
    if (expert === null) return { ok: false, error: `没有这个专家：${idOrName}` };
    const presetId = `expert-${expert.id}`.slice(0, 48);
    const persona = expert.persona !== '' ? expert.persona : `${FALLBACK_PERSONA_HEAD}\n职责：${expert.duty}`;
    const indent = (text, spaces) => String(text).split('\n').map((line) => ' '.repeat(spaces) + line).join('\n');
    const lines = [
      `# 由「持久专家」导出的预设片段：${expert.name}（${expert.id}）`,
      '# 用法：粘贴到 profile 的 cordis.patch.yml（- insert: 列表下）或由你自己的 bundle 挂载。',
      `- id: ${presetId}`,
      "  name: '@deepseek-ai/dsh-agent-preset'",
      '  config:',
      `    id: ${presetId}`,
      `    name: ${JSON.stringify(expert.name)}`,
      '    plugins:',
      '      - id: persona',
      "        name: '@deepseek-ai/dsh-persona'",
      '        config:',
      '          prefix: |',
      indent(persona, 12),
    ];
    if (expert.model !== null) {
      lines.push('      # 建议模型（由使用方按需映射到自己的 provider）：');
      lines.push(`      #   provider: ${expert.model.provider}`);
      lines.push(`      #   model: ${expert.model.model}`);
    }
    return { ok: true, id: presetId, yaml: lines.join('\n') + '\n' };
  }

  /**
   * 审阅台：把各专家的「判据类」记忆汇总成一份跨专家清单。
   *
   * 只收 kind === 'verdict'（复审结论）与 'error'（复审失败）—— 'lesson' 是专家
   * 自己攒的经验，不是给人看的待办。
   *
   * @param {{limit?: number, includeErrors?: boolean}} [options] 选项。
   * @returns {Array<object>} 条目（最新的在前）。
   */
  function ledger(options = {}) {
    const limit = Number.isSafeInteger(Number(options.limit)) && Number(options.limit) > 0
      ? Math.min(500, Number(options.limit))
      : 100;
    const includeErrors = options.includeErrors !== false;
    const rows = [];
    for (const expert of state.experts) {
      for (const entry of expert.memory) {
        if (entry.kind !== 'verdict' && !(includeErrors && entry.kind === 'error')) continue;
        rows.push({
          expertId: expert.id,
          expertName: expert.name,
          kind: entry.kind,
          text: entry.text,
          at: entry.at,
          sessionId: entry.sourceSessionId,
        });
      }
    }
    rows.sort((a, b) => b.at - a.at);
    return rows.slice(0, limit);
  }

  /**
   * 写一条记忆。
   *
   * @param {string} idOrName 标识或名称。
   * @param {{text: string, kind?: string, sourceSessionId?: string}} input 内容。
   * @returns {Promise<{ok: boolean, expert?: object, error?: string}>} 结果。
   */
  async function remember(idOrName, input) {
    const expert = state.experts.find((entry) => entry.id === (find(idOrName)?.id ?? ''));
    if (expert === undefined) return { ok: false, error: `没有这个专家：${idOrName}` };
    const text = typeof input?.text === 'string' ? input.text.trim() : '';
    if (text === '') return { ok: false, error: '记忆内容不能为空' };
    const kind = input?.kind === 'verdict' ? 'verdict' : input?.kind === 'error' ? 'error' : 'lesson';
    const entry = {
      at: now(),
      kind: kind,
      text: text,
      sourceSessionId: typeof input?.sourceSessionId === 'string' ? input.sourceSessionId : '',
      uses: 0,
    };
    const memory = trimMemory([...expert.memory, entry], expert.memoryMax);
    const next = { ...expert, memory: memory, updatedAt: now() };
    await persist(replaced(next));
    return { ok: true, expert: { ...next } };
  }

  /**
   * 忘掉一条记忆（按内容精确匹配，或按序号）。
   *
   * @param {string} idOrName 标识或名称。
   * @param {{index?: number, text?: string}} input 定位方式。
   * @returns {Promise<{ok: boolean, removed?: number, error?: string}>} 结果。
   */
  async function forget(idOrName, input) {
    const hit = find(idOrName);
    if (hit === null) return { ok: false, error: `没有这个专家：${idOrName}` };
    const expert = state.experts.find((entry) => entry.id === hit.id);
    const index = Number(input?.index);
    const text = typeof input?.text === 'string' ? input.text.trim() : '';
    let memory = expert.memory;
    let removed = 0;
    if (Number.isSafeInteger(index) && index >= 0 && index < memory.length) {
      memory = memory.filter((_, i) => i !== index);
      removed = 1;
    } else if (text !== '') {
      memory = memory.filter((entry) => {
        if (entry.text === text) {
          removed += 1;
          return false;
        }
        return true;
      });
    } else {
      return { ok: false, error: '要么给 index，要么给 text' };
    }
    const next = { ...expert, memory: memory, updatedAt: now() };
    await persist(replaced(next));
    return { ok: true, removed: removed };
  }

  /**
   * 某会话当前的咨询链。
   *
   * @param {string} sessionId 调用方会话 id。
   * @returns {string[]} 专家 id 链（普通会话是空数组）。
   */
  function chainForSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return [];
    const active = activeChains.get(sessionId);
    if (Array.isArray(active)) return active.slice();
    const owner = state.experts.find((entry) => entry.sessionId === sessionId);
    return owner === undefined ? [] : [owner.id];
  }

  /**
   * 问专家一句话（被询问者作答，不改盘）。
   *
   * @param {string} idOrName 标识或名称。
   * @param {string} question 问题。
   * @param {object} [context] 附加上下文（例如调用方会话 id）。
   * @returns {Promise<{ok: boolean, answer?: string, expertId?: string, error?: string}>} 结果。
   */
  async function ask(idOrName, question, context) {
    return runExpert(idOrName, question, context, 'ask');
  }

  /**
   * 给专家派活（可以在它自己的会话里用工具干活——受 allowWrite 约束）。
   *
   * @param {string} idOrName 标识或名称。
   * @param {string} task 任务描述。
   * @param {object} [context] 附加上下文。
   * @returns {Promise<{ok: boolean, answer?: string, expertId?: string, error?: string}>} 结果。
   */
  async function assign(idOrName, task, context) {
    return runExpert(idOrName, task, context, 'assign');
  }

  /**
   * 咨询 / 接活的公共实现：校验、链检查、提示词、执行。
   *
   * @param {string} idOrName 标识或名称。
   * @param {string} text 问题或任务。
   * @param {object} [context] 附加上下文。
   * @param {'ask'|'assign'} mode 模式。
   * @returns {Promise<{ok: boolean, answer?: string, expertId?: string, error?: string}>} 结果。
   */
  async function runExpert(idOrName, text, context, mode) {
    const expert = find(idOrName);
    if (expert === null) return { ok: false, error: `没有这个专家：${idOrName}` };
    if (expert.enabled !== true) return { ok: false, error: `专家 ${expert.name} 已停用` };
    const question = typeof text === 'string' ? text.trim() : '';
    if (question === '') return { ok: false, error: mode === 'assign' ? '任务不能为空' : '问题不能为空' };

    const callerSessionId = context !== null && typeof context === 'object' && typeof context.sessionId === 'string'
      ? context.sessionId
      : '';
    const chain = chainForSession(callerSessionId);
    if (chain.length > 0) {
      const callerExpert = state.experts.find((entry) => entry.sessionId === callerSessionId) ?? null;
      const need = mode === 'assign' ? 'handoff' : 'consult';
      const relate = callerExpert !== null && Array.isArray(callerExpert.relate) ? callerExpert.relate : [];
      if (!relate.includes(need)) {
        return {
          ok: false,
          error: `专家 ${callerExpert?.name ?? callerSessionId} 没有开启「${need === 'consult' ? '互相咨询' : '转交接活'}」，不能调用 ${mode === 'assign' ? 'expert_assign' : 'expert_ask'}`,
        };
      }
      if (chain.includes(expert.id)) {
        return { ok: false, error: `咨询成环：${chain.join(' → ')} → ${expert.id}` };
      }
      if (chain.length > callerExpert.chainDepth) {
        return { ok: false, error: `超过咨询链深度上限（${callerExpert.name} 的 chainDepth=${callerExpert.chainDepth}，当前链 ${chain.join(' → ')}）` };
      }
    }
    if (busy.has(expert.id)) return { ok: false, error: `专家 ${expert.name} 正在处理上一条，稍后再试` };

    busy.add(expert.id);
    try {
      const touched = touchMemoryUses(expert);
      const body = buildAskPrompt(touched, question, context, mode);
      const nextChain = [...chain, expert.id];
      const viaSession = await askThroughSession(touched, body, nextChain);
      if (viaSession.ok) return { ok: true, answer: viaSession.answer, expertId: expert.id, via: 'session' };
      const viaModel = await askThroughModel(touched, body);
      if (viaModel.ok) return { ok: true, answer: viaModel.answer, expertId: expert.id, via: 'model' };
      return { ok: false, error: `${viaSession.error}；${viaModel.error}` };
    } finally {
      busy.delete(expert.id);
    }
  }

  /**
   * 取（并在必要时叫醒）专家的 agent。
   *
   * @param {object} expert 专家。
   * @returns {Promise<{ok: boolean, agent?: object, error?: string}>} 结果。
   */
  async function ensureSession(expert) {
    const agents = agentsOf();
    const stamp = now();

    // 还没有会话：这是创建路径，只要 create 在就行。
    if (typeof expert.sessionId !== 'string' || expert.sessionId === '') {
      if (agents === null || typeof agents.create !== 'function') return { ok: false, error: NO_AGENTS_SERVICE };
      const sessionId = randomUUID();
      const composition = await sessionSetup(expert);
      let created;
      try {
        created = await agents.create({
          sessionId: sessionId,
          meta: {
            cwd: typeof expert.workdir === 'string' && expert.workdir !== '' ? expert.workdir : undefined,
            origin: 'subagent',
            delegationDepth: 1,
            agentPreset: expert.preset,
          },
          setup: composition.setup,
        });
      } catch (error) {
        return { ok: false, error: `建会话失败：${error?.message ?? String(error)}` };
      }
      live.set(expert.id, created.agent);
      return { ok: true, expert: { ...expert, sessionId: sessionId, updatedAt: stamp }, agent: created.agent };
    }

    // 已经有会话：叫醒它。
    if (live.has(expert.id)) return { ok: true, expert: expert, agent: live.get(expert.id) };
    if (agents === null) return { ok: false, error: NO_AGENTS_SERVICE };
    // ⚠️ resume **只读回会话日志，不重建会话的装配**：预设、人设、记忆、只读收刀
    //   全在 setup 里。冷恢复（插件重载 / 进程重启）不重跑 setup，等于把这条会话
    //   降级成「本 profile 的根组装」——实测后果是预设带来的工具（run_code、读写
    //   文件、bash）整批不在位，专家每一次工具调用都拿到 `unknown tool`，人设也退回
    //   宿主的默认人格。所以这里必须和创建路径一样重新装配一遍。
    const composition = await sessionSetup(expert);
    try {
      const handle = await agents.resume({ resumeSessionId: expert.sessionId, setup: composition.setup });
      live.set(expert.id, handle.agent);
      return { ok: true, expert: expert, agent: handle.agent };
    } catch (error) {
      return { ok: false, error: `叫醒会话 ${expert.sessionId} 失败：${error?.message ?? String(error)}` };
    }
  }

  /**
   * 造 setup：挂预设（可选）、注入人设与记忆、按 allowWrite 收刀具。
   *
   * @param {object} expert 专家。
   * @returns {Promise<{setup: Function}>} setup 回调。
   */
 async function sessionSetup(expert) {
    const setup = async (agentCtx) => {
      const presets = presetsOf();
      if (presets !== null && typeof presets.mount === 'function') {
        // 预设在位：先挂组合，人设行由下面覆盖。
        await presets.mount(agentCtx, expert.preset);
      }
      // 没有预设服务（例如自定义组合）时退化成「继承宿主组装」：不额外挂载即可。
      // ⚠️ agentCtx 上没有 `tools` 服务：工具的收窄走 ctx.tools.restrict（宿主上下文）。
      const prompt = agentCtx.get('systemPrompt');
      if (prompt !== undefined) {
        const text = expert.persona !== '' ? expert.persona : `${FALLBACK_PERSONA_HEAD}\n职责：${expert.duty}`;
        prompt.section({
          name: 'deployment:persona-prefix',
          order: prompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
          text: text,
        });
        const memoryText = renderMemoryBlock(expert);
        if (memoryText !== '') {
          prompt.context({ name: 'expert:memory', order: 900, text: memoryText });
        }
      }
      // 只读专家（allowWrite=false）在**装配期**就收掉写工具。
      // 官方 child-agent 也是在这里调 childCtx.tools.restrict —— agentCtx 上
      // 有 tools（按服务名访问），但不是 get('tools') 那个根注册表。
      if (expert.allowWrite !== true) {
        try {
          if (agentCtx.tools !== undefined && typeof agentCtx.tools.restrict === 'function') {
            agentCtx.tools.restrict({ deny: WRITE_TOOLS });
          }
        } catch {
          // 收窄失败不该让创建失败：最坏是多几把工具，后续再修。
        }
      }
    };
    return { setup: setup };
  }

  /**
   * 把记忆里最近用过的条目记一次 use（影响淘汰顺序）。
   *
   * @param {object} expert 专家。
   * @returns {object} 更新后的专家（不落盘，随下一次写一起落）。
   */
  function touchMemoryUses(expert) {
    if (expert.memory.length === 0) return expert;
    const memory = expert.memory.map((entry) => ({ ...entry, uses: entry.uses + 1 }));
    return { ...expert, memory: memory };
  }

  /**
   * 渲染记忆块（注进专家的系统提示词上下文）。
   *
   * @param {object} expert 专家。
   * @returns {string} 文本；没有记忆时是空串。
   */
  function renderMemoryBlock(expert) {
    const recent = expert.memory.slice(-20);
    if (recent.length === 0) return '';
    const lines = recent.map((entry, index) => `${index + 1}. [${entry.kind}] ${entry.text}`);
    return ['## 你记得的事（跨会话）', ...lines].join('\n');
  }

  /**
   * 拼咨询用的提示词。
   *
   * @param {object} expert 专家。
   * @param {string} question 问题。
   * @param {object} [context] 附加上下文。
   * @returns {{system: string, user: string}} 提示词。
   */
  function buildAskPrompt(expert, question, context, mode) {
    const blocks = [];
    if (expert.persona !== '') blocks.push(expert.persona);
    else blocks.push(`${FALLBACK_PERSONA_HEAD}\n职责：${expert.duty}`);
    if (mode === 'assign') {
      blocks.push('这是一次「任务指派」：你可以在自己的会话里用可用工具把活干完，最后给出结论或交付物摘要。');
      if (expert.allowWrite !== true) blocks.push('你当前是只读模式：不能修改文件，也不能运行会改盘或改配置的命令。');
    }
    const memory = renderMemoryBlock(expert);
    if (memory !== '') blocks.push(memory);
    const from = context !== null && typeof context === 'object' && typeof context.sessionId === 'string'
      ? `（由会话 ${context.sessionId} ${mode === 'assign' ? '指派任务' : '提问'}）`
      : '';
    const header = mode === 'assign'
      ? '【任务指派】请在你的会话里用可用工具把这件事干完，最后给出结论或交付物摘要。' +
        (expert.allowWrite !== true ? '（当前只读：不能改文件、不能跑会改盘或改配置的命令。）' : '') + '\n\n'
      : '';
    // ⚠️ 会话路径里 system 提示词的 persona 段会被预设自带的 persona 段盖住
    //   （实测：专家回答成了宿主会话的「词库助手」身份）。所以把专家身份也写进
    //   **用户消息**里 —— 无论系统提示词怎么组装，模型都看得到自己的职责与判据。
    const identity = [
      '## 你的专家身份（以此为准）',
      expert.persona !== '' ? expert.persona : `${FALLBACK_PERSONA_HEAD}\n职责：${expert.duty}`,
      '',
      '## 你的职责',
      expert.duty === '' ? '（未填写）' : expert.duty,
      '',
      '## 你的判据（逐条对照）',
      Array.isArray(expert.criteria) && expert.criteria.length > 0
        ? expert.criteria.map((item, i) => `${i + 1}. ${item}`).join('\n')
        : '（没有判据：按职责自行判断，并说明你的依据）',
      memory !== '' ? `\n${memory}` : '',
      '',
      '---',
      '',
    ].join('\n');
    return {
      system: blocks.join('\n\n'),
      user: `${header}${identity}${from}${question}`,
    };
  }

  /**
   * 走专家会话：把问题排进它的收件箱，等这一轮结束，取它的回答。
   *
   * @param {object} expert 专家。
   * @param {{system: string, user: string}} prompt 提示词。
   * @returns {Promise<{ok: boolean, answer?: string, error?: string}>} 结果。
   */
  async function askThroughSession(expert, prompt, chain) {
    const ensured = await ensureSession(expert);
    if (!ensured.ok) return { ok: false, error: ensured.error };
    const agent = ensured.agent;
    // ⚠️ agent 上没有 ctx：订阅要挂到宿主上下文上，再用会话 id 认领自己那一份事件。
    if (hostCtx === null || typeof hostCtx.on !== 'function') {
      return { ok: false, error: '没有可订阅的宿主上下文，无法等待专家作答' };
    }
    if (expert.model !== null) {
      try {
        agent.model.select({ ...expert.model });
      } catch (error) {
        return { ok: false, error: `设置专家模型失败：${error?.message ?? String(error)}` };
      }
    }
    const message = await userMessage(prompt.user);
    const before = typeof agent.session?.seq === 'number' ? agent.session.seq : 0;
    const agentSessionId = typeof agent.session?.id === 'string' ? agent.session.id : agent.id;
    if (Array.isArray(chain)) activeChains.set(agentSessionId, chain);
    try {
      try {
        agent.followup(message);
      } catch (error) {
        return { ok: false, error: `投递失败：${error?.message ?? String(error)}` };
      }
      const output = await waitForTurn(agent, before);
      if (output.ok) return output;
      return { ok: false, error: output.error };
    } finally {
      activeChains.delete(agentSessionId);
    }
  }

  /**
   * 等专家会话把这一轮跑完，取最后一次助手文本。
   *
   * @param {object} agent 专家的 agent。
   * @param {number} fromSeq 投递前的日志位置。
   * @returns {Promise<{ok: boolean, answer?: string, error?: string}>} 结果。
   */
  function waitForTurn(agent, fromSeq) {
    const timeoutMs = 180000;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          off();
        } catch {
          // 已经退订
        }
        resolve(value);
      };
      const timer = setTimeout(() => {
        finish({ ok: false, error: '等专家作答超时（180 秒）' });
      }, timeoutMs);
      if (typeof timer?.unref === 'function') timer.unref();
      let off = () => {};
      try {
        off = hostCtx.on('session/event', (session, event) => {
          if (session?.id !== agent.session?.id) return;
          if (event.seq <= fromSeq) return;
          if (event.type !== 'turn/end') return;
          const answer = lastAssistantText(session, fromSeq);
          if (event.data?.reason?.kind === 'error') {
            finish({ ok: false, error: `专家这一轮出错：${event.data.reason.error?.message ?? '未知原因'}` });
            return;
          }
          finish(answer === '' ? { ok: false, error: '专家这一轮没有给出文字回答' } : { ok: true, answer: answer });
        });
      } catch (error) {
        finish({ ok: false, error: `订阅专家输出失败：${error?.message ?? String(error)}` });
        return;
      }
      // 订阅装好之前这一轮就已经结束的竞态：补一次检查。
      queueMicrotask(() => {
        if (settled) return;
        const seq = typeof agent.session?.seq === 'number' ? agent.session.seq : 0;
        if (seq > fromSeq) {
          const answer = lastAssistantText(agent.session, fromSeq);
          if (answer !== '') finish({ ok: true, answer: answer });
        }
      });
    });
  }

  /**
   * 从会话日志里取最后一次助手文本。
   *
   * @param {object} session 会话。
   * @param {number} fromSeq 起点。
   * @returns {string} 文本；没有时是空串。
   */
  function lastAssistantText(session, fromSeq) {
    let text = '';
    try {
      for (const event of session.ownEvents()) {
        if (event.seq <= fromSeq) continue;
        if (event.type !== 'assistant/message') continue;
        const blocks = Array.isArray(event.data?.message?.content) ? event.data.message.content : [];
        const joined = blocks
          .filter((block) => block?.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text)
          .join('\n')
          .trim();
        if (joined !== '') text = joined;
      }
    } catch {
      return '';
    }
    return text;
  }

  /**
   * 兜底：不走会话，直接调模型（会话服务不在位时的降级路径）。
   *
   * @param {object} expert 专家。
   * @param {{system: string, user: string}} prompt 提示词。
   * @returns {Promise<{ok: boolean, answer?: string, error?: string}>} 结果。
   */
  async function askThroughModel(expert, prompt) {
    const route = expert.model !== null ? expert.model : routeFor();
    if (route === null) return { ok: false, error: '专家没有指定模型，调用方也没有可用模型' };
    try {
      const text = await callModelText(modelService(), {
        provider: route.provider,
        model: route.model,
        ...route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort },
        system: prompt.system,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt.user }] }],
        maxTokens: route.maxOutputTokens,
        attempts: 2,
      });
      return text.trim() === '' ? { ok: false, error: '模型没有返回内容' } : { ok: true, answer: text.trim() };
    } catch (error) {
      return { ok: false, error: `调模型失败：${error?.message ?? String(error)}` };
    }
  }

  /**
   * 专家没有指定模型时用什么。
   *
   * 不设插件级兜底：模型由用户在创建/编辑时显式选择（表单是下拉，选的就是
   * 真实可用的项）。没选就退回「调用方会话当前模型」——它必然存在，也不会
   * 像写死 provider 那样在换 profile 后失效。
   *
   * @param {object} [callerAgent] 发起调用的 agent（工具路径下会有）。
   * @returns {{provider: string, model: string}|null} 路由。
   */
  function routeFor(callerAgent) {
    try {
      const current = typeof callerAgent?.model?.current === 'function' ? callerAgent.model.current() : null;
      if (current !== null && current !== undefined
        && typeof current.provider === 'string' && typeof current.model === 'string') {
        return {
          provider: current.provider,
          model: current.model,
          ...typeof current.reasoningEffort === 'string' && current.reasoningEffort !== '' ? { reasoningEffort: current.reasoningEffort } : {},
        };
      }
    } catch {
      // 拿不到就往下走
    }
    return null;
  }

  /**
   * 取模型服务（宿主上下文里的 llm）。
   *
   * @returns {object} llm 服务；拿不到就抛。
   */
  function modelService() {
    const llm = hostCtx !== null && typeof hostCtx.get === 'function' ? hostCtx.get('llm') : undefined;
    if (llm === null || llm === undefined || typeof llm.stream !== 'function') {
      throw new Error('当前 profile 没有可用的模型服务（llm）');
    }
    return llm;
  }

  /**
   * 把用户原文分析成「一句话职责 + 判据清单 + 人设」。
   *
   * 这是创建/编辑的核心一步：用户粘一段规则文档进来，原样存是没有用的 ——
   * 专家需要的是可判定的判据，不是一坨文本。
   *
   * @param {object} expert 草稿专家（读 name / duty）。
   * @param {object} [route] 模型路由；缺省用专家自己的 model。
   * @returns {Promise<{ok: boolean, summary?: string, criteria?: string[], persona?: string, error?: string}>} 结果。
   */
  async function analyzeDraft(expert, route) {
    const fallback = defaultModelOf();
    const chosen = route ?? (expert.model !== null ? expert.model : (fallback !== null ? fallback : null));
    if (chosen === null) return { ok: false, error: '没有可用模型，无法分析职责' };
    let llm;
    try {
      llm = modelService();
    } catch (error) {
      return { ok: false, error: error.message };
    }
    try {
      const text = await callModelText(llm, {
        provider: chosen.provider,
        model: chosen.model,
        ...chosen.reasoningEffort === undefined ? {} : { reasoningEffort: chosen.reasoningEffort },
        system: ANALYZE_SYSTEM,
        messages: [{
          role: 'user',
          content: [{ type: 'text', text: `专家名称：${expert.name}\n\n原始职责与判据：\n${expert.duty}` }],
        }],
        maxTokens: 2000,
        attempts: 2,
      });
      const parsed = parseAnalysis(text);
      if (parsed === null) return { ok: false, error: '模型返回的不是可解析的 JSON' };
      return { ok: true, summary: parsed.summary, criteria: parsed.criteria, persona: parsed.persona };
    } catch (error) {
      return { ok: false, error: `分析失败：${error?.message ?? String(error)}` };
    }
  }

  /**
   * 按职责生成人设。
   *
   * @param {object} expert 草稿专家。
   * @returns {Promise<{text: string, error?: string}>} 人设；失败时 text 为空串。
   */
  async function generatePersona(expert) {
    const route = expert.model !== null ? expert.model : routeFor();
    if (route === null) return { text: '', error: '没有可用模型，人设按职责兜底' };
    try {
      let llm;
      try {
        llm = modelService();
      } catch (error) {
        return { text: '', error: error.message };
      }
      const text = await callModelText(llm, {
        provider: route.provider,
        model: route.model,
        ...route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort },
        system: PERSONA_SYSTEM,
        messages: [{ role: 'user', content: [{ type: 'text', text: `名称：${expert.name}\n职责与判据：${expert.duty}` }] }],
        maxTokens: 800,
        attempts: 2,
      });
      return { text: text.trim().slice(0, 1200) };
    } catch (error) {
      return { text: '', error: `生成人设失败：${error?.message ?? String(error)}` };
    }
  }

  /**
   * 造一条用户消息（优先用 DSH 官方构造器，拿不到就手写等价物）。
   *
   * @param {string} text 正文。
   * @returns {Promise<object>} 消息。
   */
  async function userMessage(text) {
    // 优先用 DSH 官方构造器（它会盖上稳定 id 并冻结消息）；拿不到就退回等价手写 ——
    // 详见 features/dingtalk/card.js 的 userMessage，同一个理由。
    try {
      const mod = await import('@deepseek-ai/dsh-llm');
      if (typeof mod.createUserMessage === 'function') {
        return mod.createUserMessage({ content: [{ type: 'text', text: text }], source: { kind: 'expert' } });
      }
    } catch {
      // 落下去手写
    }
    return { role: 'user', id: randomUUID(), content: [{ type: 'text', text: text }], source: { kind: 'expert' } };
  }

  return {
    fallbackRoute: (callerAgent) => routeFor(callerAgent),
    list: list,
    find: find,
    create: create,
    update: update,
    remove: remove,
    readMemory: readMemory,
    ledger: ledger,
    listModels: listModels,
    listEfforts: listEfforts,
    listPresets: listPresets,
    exportPreset: exportPreset,
    remember: remember,
    forget: forget,
    ask: ask,
    assign: assign,
    /** 把当前内存状态直接给测试用（只读）。 */
    snapshot: () => ({ ...state, experts: state.experts.map((expert) => ({ ...expert })) }),
  };
}
