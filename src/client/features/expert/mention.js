// src/client/features/expert/mention.js
//
// 把「持久专家」接进 `@` 菜单。
//
// DSH 的 `@` 菜单由 input-trigger 管线驱动：任何客户端插件都能通过
// `ctx.inputTriggers.registerSource()` 注册一个分组（ui-reference 的
// 文件 / 会话引用就是这么进去的）。这里注册的是**专家分组**。
//
// 为什么只插纯文本 `@专家名`，不做 chip：
//   · Host 侧的 @ 召唤（features/expert/watch.js 的 mentionedExperts）认的就是
//     文本里的 `@名称`，插文本与它天然对齐；
//   · chip 需要 ReferenceCodec + 外观类型 + 预览，收益只是好看，代价是一整套
//     契约。等真的需要再补。
//
// 列全部已启用的专家：显式 @ 一律召唤（trigger 只管自动复审）。

import { api } from './api.js';

/** 清单缓存时长（毫秒）。菜单每敲一个字都会问一次，不能每次都打接口。 */
const CACHE_TTL_MS = 15000;

/** 列表缓存：{ at, rows }。 */
let cache = { at: 0, rows: [] };

/**
 * 读专家清单（带短缓存）。
 *
 * @returns {Promise<Array<object>>} 可被 @ 的专家。
 */
async function loadExperts() {
  if (Date.now() - cache.at < CACHE_TTL_MS) return cache.rows;
  try {
    const result = await api.list();
    const rows = Array.isArray(result?.experts) ? result.experts : [];
    cache = {
      at: Date.now(),
      // 列全部已启用的专家：显式 @ 一律召唤，不看 trigger（那是自动复审的开关）。
      rows: rows.filter((expert) => expert !== null
        && typeof expert === 'object'
        && expert.enabled !== false),
    };
  } catch {
    // 接口不可用就保持上一次的结果，不把菜单清空
    cache = { at: Date.now(), rows: cache.rows };
  }
  return cache.rows;
}

/**
 * 强制下次重新拉清单（面板改过专家之后调用）。
 */
export function invalidateMentionCache() {
  cache = { at: 0, rows: [] };
}

/**
 * 造 `@` 菜单的专家分组。
 *
 * @param {Function} t 本功能命名空间的 translator。
 * @returns {object} InputTriggerSource。
 */
export function createMentionSource(t) {
  return {
    trigger: '@',
    name: t('mentionGroup'),
    // 排在文件 / 会话之后：专家是低频选择，不该顶掉最常用的那两个分组。
    order: 50,
    async candidates(session, req) {
      const rows = await loadExperts();
      const query = req !== null && typeof req === 'object' && typeof req.query === 'string'
        ? req.query.trim().toLowerCase()
        : '';
      const hits = query === ''
        ? rows
        : rows.filter((expert) => String(expert.name ?? '').toLowerCase().includes(query)
          || String(expert.id ?? '').toLowerCase().includes(query));
      return hits.slice(0, 20).map((expert) => ({
        name: String(expert.name ?? expert.id),
        description: typeof expert.duty === 'string' && expert.duty !== ''
          ? expert.duty.slice(0, 80)
          : undefined,
        value: expert.id,
      }));
    },
    onPick(pick) {
      const candidate = pick !== null && typeof pick === 'object' ? pick.candidate : null;
      if (candidate === null || typeof candidate !== 'object') return undefined;
      const name = typeof candidate.name === 'string' ? candidate.name.trim() : '';
      if (name === '') return undefined;
      // 末尾留一个空格：mention 后面紧跟正文，避免粘连
      return { text: '@' + name + ' ' };
    },
  };
}
