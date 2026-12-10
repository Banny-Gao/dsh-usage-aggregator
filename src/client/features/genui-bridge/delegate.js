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
import { hasFence, isFoldSeam, previewOf } from './preview.js';

/** 槽位名。 */
const SLOT = 'conversation.chat.node';

/** 取不到注册项时用的空表（同一份引用，避免每次渲染都新建数组）。 */
const EMPTY_ENTRIES = Object.freeze([]);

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
    return Array.isArray(list) ? list : EMPTY_ENTRIES;
  } catch {
    return EMPTY_ENTRIES;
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
 * 被 ds-bot 折叠过的正文要另判：围栏语言可能已经被切掉、JSON 也不完整，切分器
 * 认不出来（实测：含卡片的 2 万字符回答被折后，切分器一张都切不出）。那种情况下
 * 围栏本身就是「这里有卡片」的证据。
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
    if (hasFence(block.text) && isCutBlock(node, block.text)) return true;
  }
  return false;
}

/**
 * 节点带来的「整段回答」读取口（ds-bot 的 useFold 挂在 props 上，形如
 * `{length, load}`）。没有（历史消息只留了开头、或别的渲染器）就返回 undefined。
 *
 * @param {object} props 槽位交给我们的 owner props。
 * @returns {{load: () => Promise<{text?: string}|undefined>}|undefined} 读取口。
 */
function wholeOf(props) {
  const whole = props === null || props === undefined ? undefined : props.whole;
  if (whole === null || typeof whole !== 'object' || typeof whole.load !== 'function') return undefined;
  return { load: () => whole.load() };
}

/**
 * 一块正文是「ds-bot 折叠后的开头」吗。
 *
 * 条件：这一行不在流式输出、正文里有围栏、这一块已经短到不会再折，且末行是
 * ds-bot 折叠后留下的接缝（见 preview.isFoldSeam）。命中就意味着渲染器只拿到了
 * 开头，后面的卡与文字都在气泡外面。
 *
 * @param {object|undefined} node Chat 节点。
 * @param {string} text 这一块正文。
 * @returns {boolean} 是否被折叠。
 */
export function isCutBlock(node, text) {
  if (node === null || node === undefined) return false;
  const data = node.data;
  // 正在流式输出时不判（那时还没有折叠）。
  if (data === null || typeof data !== 'object' || data.status === 'running') return false;
  // 不能拿「有没有 schemaJson」当判据：被切开的围栏语言已经没了，预览里只剩裸标记。
  if (!hasFence(text)) return false;
  // 判据：这一块已经短到不再折，但围栏还撑着。正常的卡片消息不会命中 ——
  // 围栏里本来就有换行，整段远不到阈值时 previewOf 返回 null，而它的围栏是成对的。
  // 被 ds-bot 折过的开头同样很短、而且末行一定还带着围栏（实测两种：围栏带语言，
  // 或去掉语言后的裸标记 + 空行 + 闭合标记）。
  // 前缀比对在这里用不了：折过的开头不足以重新算出同一份预览（围栏语言已丢）。
  if (previewOf(text) !== null) return false;
  const lines = text.split('\n');
  return hasFence(text) && isFoldSeam(lines.slice(-3));
}

/**
 * 把一个节点的正文拆成「词句块」与「卡片」两部分。
 *
 * 为什么要拆：genui 的组件拿到整段文本后**自己没认出卡片**（实测：我们把行交给它，
 * 页面上仍是代码块）。而它的 markdown 渲染、标签、图片这些又确实好用 —— 于是分工：
 * 剥掉 schema 围栏后的正文继续交给它渲染，卡片由我们自己挂（`<dsh-genui-card>`）。
 *
 * `overflow` 出现在「正文本就是 ds-bot 折叠后的开头」时：卡片拿到读全文的 `load()`
 * 与完整的段列表，由它把前缀之后的卡与文字补出来（见 card.js 的 useWholeSegments）。
 *
 * @param {object} node Chat 节点。
 * @param {object} [load] {load: () => Promise<{text?: string}|undefined>}，节点带着 whole 时才有。
 * @returns {{proseBlocks: Array<object>, cards: Array<{text: string, complete: boolean, overflow?: object, parts?: Array<object>, index?: number}>}} 拆分结果。
 */
export function splitNode(node, load) {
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
    // 被折叠：整行由卡片接着画（卡片不能重排到 prefix 之前，否则就是凭空插了一段）。
    // 判它要放在切分之前：围栏语言早被切掉，切分器什么都切不出来。
    const overflow = load !== undefined && isCutBlock(node, block.text) ? load : undefined;
    if (!result.hasSchema && overflow === undefined) {
      proseBlocks.push(block);
      continue;
    }
    const prose = result.segments.filter((segment) => segment.kind === 'text').map((segment) => segment.text).join('\n\n');
    // 被折叠时，这块正文的每一段都挂在卡片后面（由它按顺序画完），不能再给 genui
    // 渲染一遍 —— 否则同一段文字会出现两次。
    if (prose.trim() !== '' && overflow === undefined) proseBlocks.push({ ...block, text: prose });
    const parts = result.segments.map((segment) => ({ kind: segment.kind, text: segment.text, complete: segment.complete }));
    // 被折叠的开头常常切不出一张「真卡片」（围栏语言没了、JSON 也不完整），但它是卡片
    // 的证据：这一行仍要交给卡片渲染，由它读回全文补出完整的卡。
    if (overflow !== undefined && !cards.some((card) => card.overflow === overflow)) {
      cards.push({ text: '', complete: false, overflow, parts, index: 0 });
    }
    result.segments.forEach((segment, index) => {
      if (segment.kind !== 'schema') return;
      cards.push(overflow === undefined
        ? { text: segment.text, complete: segment.complete }
        : { text: segment.text, complete: segment.complete, overflow, parts, index });
    });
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
    // 插件被停用/重载后，这条注册可能还在渲染最后几帧 —— 此时 ctx 已经失效，
    // slots.entries 会抛（实测：cannot create effect on inactive context）。
    // 渲染函数绝不能抛：抛了就是整行空白，比「这次不接管」严重得多。
    let entries = EMPTY_ENTRIES;
    try {
      entries = entriesOf(ctx);
    } catch {
      entries = EMPTY_ENTRIES;
    }
    const genui = pick(entries, GENUI_PRIORITY);
    // 没有我们时这条槽位本来会渲染谁：ds-bot（-100）、genui（-1）或官方（无 priority）。
    const winner = pickWinner(entries);
    const node = props === null || props === undefined ? undefined : props.node;
    const wantsCards = nodeHasCards(node);
    // 有卡片才换成 genui 渲染正文；没有卡片就用**本来会赢的那个**，样子分毫不动。
    const target = wantsCards ? (genui ?? winner) : winner;

    React.useEffect(() => {
      if (wantsCards) {
        console.info('[dsh-usage-aggregator/genui-bridge] rendered card row → ' + (genui !== null ? 'genui' : (winner !== null ? describe(winner) : 'fallback')));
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
      // ds-bot 把整段回答挂在节点上（whole）：被折叠时卡片靠它读回全文，把后面的卡补出来。
      const { proseBlocks, cards } = splitNode(node, wholeOf(props));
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
          ...(cards[at].overflow === undefined ? {} : { overflow: cards[at].overflow, parts: cards[at].parts, index: cards[at].index }),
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
  // 上下文已经失效（插件被停用或正在重载）：这时候重注册必然抛
  // 「cannot create effect on inactive context」，而且永远不可能成功 ——
  // 直接退出，等下一次真正安装时再注册。实测：停用插件后控制台一直刷这个错。
  if (typeof ctx?.assertActive === 'function') {
    try {
      ctx.assertActive();
    } catch {
      return;
    }
  }
  // 认不出是不是失效的环境（老版本没有 assertActive）：先探一下 stillRegistered，
  // 它内部会碰 slots，抛错同样说明上下文没了。
  let present;
  try {
    present = stillRegistered(ctx);
  } catch {
    return;
  }
  if (present) return;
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
        // 订阅回调会在插件停用之后继续被调用几次：ensureRegistered 里已经把
        // 「上下文失效」判掉了，这里再兜一层，最后一行日志都不要变成报错。
        try {
          ensureRegistered(ctx);
        } catch (error) {
          if (typeof ctx?.assertActive === 'function') {
            try {
              ctx.assertActive();
            } catch {
              return;
            }
          }
          console.warn('[dsh-usage-aggregator/genui-bridge] re-register skipped: ' + (error?.message ?? error));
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