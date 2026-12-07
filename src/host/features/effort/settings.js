// src/host/features/effort/settings.js
//
// 「推理档位」的设置：默认值与归一化。
//
// 设置分两层：
//   · config（cordis.patch.yml）—— 启动期只读，给**默认值**；
//   · 设置页改的值 —— 运行时的事，落盘（state.js），**覆盖** config。
//
// 为什么不把设置写进 config：用户在设置页里改注入文案是运行时的事，而 config
// 是启动期只读的 —— 改一次要重启进程，那不叫设置页。
//
// 注入文案默认沿用「别省 token」的语义：当前已经在最高档了，模型最容易犯的错
// 是自我节省（少想一步、少验一次）。这段话只在这个模式下生效，平时一个字都
// 不占（关闭时提示词里没有这一段）。

/** 默认注入文案。 */
export const DEFAULT_NOTICE =
  '当前处于最高推理档位，token 预算不受限。不要吝惜计算：完整展开中间推理，穷举你考虑过的方案再否决它们，不要为省事而给出未经验证的答案。';

/**
 * 提示词变量的名字。
 *
 * 固定不变，不给配置：只有这一个插件用它，做成可配就多一处「改了名字、
 * 人格里还写着旧名字」的坑。给 complete 型人格用 —— 那类人格会丢弃所有
 * 非 complete 的提示词段落，只有把这段话写进人格文本（`{{effort_notice}}`）
 * 才留得下来。
 */
export const VARIABLE_NAME = 'effort_notice';

/**
 * 从 config 段读出默认设置。
 *
 * @param {object} config config.effort 那一段。
 * @returns {{enabled: boolean, notice: string}} 默认设置。
 */
export function defaultsFromConfig(config) {
  const source = config !== null && typeof config === 'object' ? config : {};
  return {
    enabled: source.enabled !== false,
    notice: typeof source.notice === 'string' && source.notice.trim() !== '' ? source.notice : DEFAULT_NOTICE,
  };
}

/**
 * 把用户改过的设置归一化。
 *
 * 归一化的目的是「脏值进不来」：注入文案为空会让这一段变成空提示（白白占
 * 一个 section）。
 *
 * @param {object} raw 落盘里的设置段。
 * @param {object} defaults config 给的默认值。
 * @returns {{enabled: boolean, notice: string}} 归一化后的设置。
 */
export function normalizeSettings(raw, defaults) {
  const source = raw !== null && typeof raw === 'object' ? raw : {};
  const base = defaults !== null && typeof defaults === 'object' ? defaults : defaultsFromConfig({});
  return {
    enabled: typeof source.enabled === 'boolean' ? source.enabled : base.enabled,
    notice: typeof source.notice === 'string' && source.notice.trim() !== '' ? source.notice : base.notice,
  };
}
