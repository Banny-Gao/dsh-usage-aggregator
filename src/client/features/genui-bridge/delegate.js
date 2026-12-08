// src/client/features/genui-bridge/delegate.js
//
// 卡片转交：让 Bot 会话里出现 genui 卡片，同时**尽量不动** ds-bot 的样子。
//
// 背景（两条都已实测确认，别再回头试）
// ------------------------------------
// 1. ds-bot 用优先级 -100 占住 `conversation.chat.node/assistant-step`（keyed 槽最低者渲染），
//    genui 的 -1 因此失活 —— 一条 key 只能有一个渲染器胜出，谁赢谁独占整行。
// 2. 「包装 primitives.MarkdownText」这条路是死的：前端产物里
//    `DK = Object.freeze(...)`，命名空间冻结、导出不可写（面板实测也报不可写）。
//
// 所以做法是**转交**：我们以 -200 注册同一条 key（比 ds-bot 更低，所以我们赢），
// 但渲染时不自己画，而是把这一行交给别人：
//   · 正文里有 schemaJson 卡片 → 交给 ds-genui 注册的组件（-1），它自己渲染卡片；
//   · 正文里没有卡片      → 原样交给 ds-bot 的组件（-100），Bot 的样子一点不变。
// 拿别人的组件不需要 import 它的包：`ctx.slots.entries(slot)` 里挂着每条注册的组件引用
// （genui 自己也是用这个 API 找自己那条的）。
//
// 守卫：ds-bot 的 shadow() 语义是「这条归我」，可能把同 key 的其它注册踢掉。一旦发现
// 我们那条不在槽里就重新注册回来 —— 否则会出现「面板显示已接管、会话里还是代码块」这种
// 最难自查的状态。

import { React, h } from '../../runtime.js';
import { splitSchema } from './split.js';
import { GenuiCard } from './card.js';
import { Styles } from './styles.js';

/** 槽位名。 */
const SLOT = 'conversation.chat.node';

/** 我们自己的优先级（比 ds-bot 的 -100 更低才能成为赢家）。 */
export const OUR_PRIORITY = -200;

/** 各家的优先级。 */
const GENUI_PRIORITY = -1;
const DSBOT_PRIORITY = -100;

/**
 * 一条注册「本来会赢」的排序值。
 *
 * 官方那条 assistant-step 注册**没写 priority**（client-ui-chat 的 register 里就没这个
 * 字段），所以在 entries 里 options.priority 是 undefined —— 不能拿 0 去等它，
 * 那永远匹配不上（踩过：agent 模式整行落到贴原文的兜底，markdown 全变成字面量）。
 *
 * @param {object} entry 条目。
 * @returns {number} 排序值，越小越优先。
 */
function rankOf(entry) {
  const priority = entry?.options?.priority;
  return typeof priority === 'number' ? priority : 0;
}

/** 状态：面板读它。 */
let state = {
  status: 'idle',
  reason: '',
  withCards: 0,
  delegatedToGenui: 0,
  hasGenui: false,
  hasDsbot: false,
  lastDecision: '',
};

/** 注册返回的 disposer。 */
let disposeRegistration = null;

/** 槽位订阅的 disposer。 */
let disposeWatch = null;

/** 定时校验的句柄。 */
let watchTimer = null;

/** 重新注册过几次（面板与控制台都看得见）。 */
let reRegistrations = 0;

/** 我们注册进去的组件引用（用来在槽位里认出自己）。 */
let ourComponent = null;

/**
 * 读状态。
 *
 * @returns {object} 状态副本。
 */
export function delegateState() {
  return { ...state };
}

/**
 * 列当前槽位里的条目。
 *
 * @param {object} ctx 插件上下文。
 * @returns {Array<object>} 条目（取不到时为空数组）。
 */
function entriesOf(ctx) {
  try {
    const list = ctx.slots.entries?.(SLOT);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/**
 * 按优先级找一条 assistant-step 的注册。
 *
 * @param {Array<object>} entries 条目。
 * @param {number} priority 目标优先级。
 * @returns {object|null} 条目或 null。
 */
function pick(entries, priority) {
  for (const entry of entries) {
    if (entry === null || entry === undefined) continue;
    const options = entry.options;
    if (options === undefined || options.key !== 'assistant-step') continue;
    if (options.priority !== priority) continue;
    if (entry.component === undefined || entry.component === null) continue;
    return entry;
  }
  return null;
}

/**
 * 我们不注册时这条槽位本来会渲染谁。
 *
 * 只排除我们自己的注册，其余按优先级取最小（官方那条没有 priority，按 0 算）。
 * 这是「不接管就完全保持原样」的保证 —— 没有卡片时原样交给它，一个字都不改。
 *
 * @param {Array<object>} entries 条目。
 * @returns {object|null} 条目或 null。
 */
function pickWinner(entries) {
  let best = null;
  for (const entry of entries) {
    if (entry === null || entry === undefined) continue;
    const options = entry.options;
    if (options === undefined || options.key !== 'assistant-step') continue;
    if (options.priority === OUR_PRIORITY) continue;
    if (entry.component === undefined || entry.component === null) continue;
    if (best === null || rankOf(entry) < rankOf(best)) best = entry;
  }
  return best;
}

/**
 * 一条注册的可读名字（面板与日志用）。
 *
 * @param {object} entry 条目。
 * @returns {string} 名字。
 */
function describe(entry) {
  const priority = entry?.options?.priority;
  if (priority === DSBOT_PRIORITY) return 'ds-bot';
  if (priority === GENUI_PRIORITY) return 'genui';
  return typeof priority === 'number' ? `priority ${priority}` : '官方';
}

/**
 * 我们那条是否还在槽里。
 *
 * @param {object} ctx 插件上下文。
 * @returns {boolean} 是否还在。
 */
function stillRegistered(ctx) {
  return entriesOf(ctx).some((entry) => {
    const options = entry === null || entry === undefined ? undefined : entry.options;
    return options !== undefined && options.key === 'assistant-step' && options.priority === OUR_PRIORITY;
  });
}

/**
 * 这个节点里有没有 schemaJson 卡片。
 *
 * 判据复用切分器（genui-check 里有 20 多项断言守着）：只要有一块正文能切出真卡片，
 * 这一行就交给 genui。
 *
 * @param {object} node Chat 节点。
 * @returns {boolean} 是否含卡片。
 */
export function nodeHasCards(node) {
  const blocks = node === null || node === undefined ? undefined : node.data?.blocks;
  if (!Array.isArray(blocks)) return false;
  for (const block of blocks) {
    if (block === null || block === undefined || block.kind !== 'text') continue;
    if (typeof block.text !== 'string') continue;
    if (splitSchema(block.text).hasSchema) return true;
  }
  return false;
}

/**
 * 把一个节点的正文拆成「词句块」与「卡片」两部分。
 *
 * 为什么要拆：genui 的组件拿到整段文本后**自己没认出卡片**（实测：我们把行交给它，
 * 页面上仍是代码块）。而它的 markdown 渲染、标签、图片这些又确实好用 —— 于是分工：
 * 剥掉 schema 围栏后的正文继续交给它渲染，卡片由我们自己挂（`<dsh-genui-card>`）。
 *
 * @param {object} node Chat 节点。
 * @returns {{proseBlocks: Array<object>, cards: Array<{text: string, complete: boolean}>}} 拆分结果。
 */
export function splitNode(node) {
  const blocks = node === null || node === undefined ? undefined : node.data?.blocks;
  if (!Array.isArray(blocks)) return { proseBlocks: [], cards: [] };

  const proseBlocks = [];
  const cards = [];
  for (const block of blocks) {
    if (block === null || block === undefined || block.kind !== 'text' || typeof block.text !== 'string') {
      proseBlocks.push(block);
      continue;
    }
    const result = splitSchema(block.text);
    if (!result.hasSchema) {
      proseBlocks.push(block);
      continue;
    }
    const prose = result.segments.filter((segment) => segment.kind === 'text').map((segment) => segment.text).join('\n\n');
    if (prose.trim() !== '') proseBlocks.push({ ...block, text: prose });
    for (const segment of result.segments) {
      if (segment.kind === 'schema') cards.push({ text: segment.text, complete: segment.complete });
    }
  }
  return { proseBlocks, cards };
}

/**
 * 造委托组件。
 *
 * @param {object} ctx 插件上下文。
 * @returns {Function} 组件。
 */
function createDelegateComponent(ctx) {
  /**
   * 委托渲染：按当前节点内容决定交给谁。
   *
   * @param {object} props 槽位交给我们的 owner props。
   * @returns {object|null} React 元素。
   */
  return function AssistantStepDelegate(props) {
    const entries = entriesOf(ctx);
    const genui = pick(entries, GENUI_PRIORITY);
    // 没有我们时这条槽位本来会渲染谁：ds-bot（-100）、genui（-1）或官方（无 priority）。
    const winner = pickWinner(entries);
    const node = props === null || props === undefined ? undefined : props.node;
    const wantsCards = nodeHasCards(node);
    // 有卡片才换成 genui 渲染正文；没有卡片就用**本来会赢的那个**，样子分毫不动。
    const target = wantsCards ? (genui ?? winner) : winner;

    React.useEffect(() => {
      if (wantsCards) {
        console.info('[dsh-usage-aggregator/genui-bridge] rendered card row → ' + (genui !== null ? 'genui' : (dsbot !== null ? 'ds-bot' : 'fallback')));
      }
      state.hasGenui = genui !== null;
      state.hasDsbot = pick(entries, DSBOT_PRIORITY) !== null;
      if (wantsCards) state.withCards += 1;
      if (wantsCards && genui !== null) state.delegatedToGenui += 1;
      state.lastDecision = wantsCards
        ? (genui === null ? 'cards→(无 genui，退回原渲染器)' : 'cards→genui')
        : (winner === null ? 'text→(无接手方)' : `text→${describe(winner)}`);
    }, [wantsCards, genui, winner, entries]);

    // 含卡片：正文交 genui（它擅长 markdown/标签/图片），卡片由我们自己挂。
    if (wantsCards && target !== null) {
      const { proseBlocks, cards } = splitNode(node);
      const nodes = [];
      if (proseBlocks.length > 0) {
        const proseNode = {
          ...node,
          data: { ...node.data, blocks: proseBlocks },
        };
        nodes.push(h(target.component, { ...props, node: proseNode, key: 'prose' }));
      }
      for (let at = 0; at < cards.length; at += 1) {
        nodes.push(h(GenuiCard, {
          key: 'card:' + at,
          className: 'dgb-card',
          content: cards[at].text,
          generating: cards[at].complete !== true,
          isJsonComplete: cards[at].complete === true,
        }));
      }
      // ⚠️ 样式表必须随卡片一起挂进会话 —— 之前只挂在设置页里，
      // 于是会话里那条 .bt-bubble 让位规则、--tr-* 变量一条都没生效。
      return h('div', { 'data-dsh-genui-bridge': 'cards' }, [h(Styles, { key: 'styles' })].concat(nodes));
    }

    if (target !== null) return h(target.component, props);

    // 兜底：槽位里一条都取不到（正常情况下不会走到 —— 官方那条总在）。
    // 宁可贴原文，也不要留一行空白。
    const blocks = props === null || props === undefined ? undefined : props.node?.data?.blocks;
    const text = Array.isArray(blocks)
      ? blocks.filter((block) => block !== null && block !== undefined && block.kind === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n\n')
      : '';
    if (text === '') return null;
    return h('pre', { className: 'dgb-plain-fallback' }, text);
  };
}

/**
 * 注册一次。
 *
 * @param {object} ctx 插件上下文。
 * @returns {void}
 */
function register(ctx) {
  if (ourComponent === null) ourComponent = createDelegateComponent(ctx);
  disposeRegistration = ctx.slots.inject(SLOT, () =>
    ctx.slots.register(
      { name: SLOT, key: 'assistant-step', priority: OUR_PRIORITY, locale: 'chat' },
      ourComponent,
    ));
}

/**
 * 不在就重新注册（守卫）。
 *
 * @param {object} ctx 插件上下文。
 * @returns {void}
 */
function ensureRegistered(ctx) {
  if (ourComponent === null) return;
  if (state.status !== 'installed') return;
  if (stillRegistered(ctx)) return;
  if (typeof disposeRegistration === 'function') {
    try {
      disposeRegistration();
    } catch {
      // 已失效。
    }
  }
  reRegistrations += 1;
  console.warn('[dsh-usage-aggregator/genui-bridge] our entry vanished, re-registering (#' + reRegistrations + ')');
  register(ctx);
}

/**
 * 安装委托（幂等）。
 *
 * @param {object} ctx 插件上下文（需要 slots）。
 * @returns {object} 状态。
 */
export function installDelegate(ctx) {
  if (state.status === 'installed') return delegateState();
  if (ctx === null || ctx === undefined || ctx.slots === undefined || typeof ctx.slots.register !== 'function') {
    state = { ...state, status: 'unavailable', reason: '上下文里没有 slots 服务，无法注册委托' };
    return delegateState();
  }
  if (typeof ctx.slots.entries !== 'function') {
    state = { ...state, status: 'unavailable', reason: 'slots 服务没有 entries()，看不到对端注册；不接管，避免整行空白' };
    return delegateState();
  }

  try {
    register(ctx);
    if (typeof ctx.slots.subscribe === 'function') {
      disposeWatch = ctx.slots.subscribe(SLOT, () => {
        try {
          ensureRegistered(ctx);
        } catch (error) {
          console.error('[dsh-usage-aggregator/genui-bridge] re-register failed', error);
        }
      });
    }
    // ⚠️ 不要用 setInterval 里重新注册：回调运行时 cordis 上下文已经失效，
    // `slots.inject` 会抛 `cannot create effect on inactive context`（实测踩过）。
    // 订阅回调能拿到活的上下文，所以只保留订阅这一条路。
    state = { ...state, status: 'installed', reason: '' };
    console.info('[dsh-usage-aggregator/genui-bridge] delegate installed at priority ' + OUR_PRIORITY);
  } catch (error) {
    state = {
      ...state,
      status: 'error',
      reason: String(error !== null && error !== undefined && error.message ? error.message : error),
    };
    console.error('[dsh-usage-aggregator/genui-bridge] delegate install failed', error);
  }
  return delegateState();
}

/**
 * 卸载委托（把槽位让回去）。
 *
 * @returns {object} 状态。
 */
export function uninstallDelegate() {
  if (watchTimer !== null && typeof window !== 'undefined' && typeof window.clearInterval === 'function') {
    window.clearInterval(watchTimer);
  }
  watchTimer = null;
  if (typeof disposeWatch === 'function') {
    try {
      disposeWatch();
    } catch {
      // 已失效。
    }
  }
  disposeWatch = null;
  if (typeof disposeRegistration === 'function') {
    try {
      disposeRegistration();
    } catch {
      // 已失效。
    }
  }
  disposeRegistration = null;
  state = { ...state, status: 'off', reason: '' };
  return delegateState();
}

/**
 * 刷新「对端是否存在」（面板打开时调一次）。
 *
 * @param {object} ctx 插件上下文。
 * @returns {object} 状态。
 */
export function refreshAvailability(ctx) {
  const entries = entriesOf(ctx);
  state = {
    ...state,
    hasGenui: pick(entries, GENUI_PRIORITY) !== null,
    hasDsbot: pick(entries, DSBOT_PRIORITY) !== null,
  };
  return delegateState();
}