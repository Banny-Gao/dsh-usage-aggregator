// src/client/shared/constants.js
//
// 客户端与 Host 之间唯一的「路径契约」。
//
// ⚠️ 这里必须与 cordis.patch.yml 里的 config.endpoint 保持一致。
// 客户端 bundle 在浏览器里独立加载，读不到 Host 的 config，所以这个前缀只能
// 两边各写一份 —— 但**只写这一处**：改前缀只改这个文件 + patch 一处。
//
// 五段路由：
//   /dsh-usage-aggregator/usage/*      —— 用量查询
//   /dsh-usage-aggregator/expander/*   —— 插件更新
//   /dsh-usage-aggregator/boost/*      —— 电脑加速与清理
//   /dsh-usage-aggregator/autocomplete/* —— AI 自动补全
//   /dsh-usage-aggregator/dingtalk/*     —— 钉钉沙发
//   /dsh-usage-aggregator/effort/*       —— 推理档位
//   /dsh-usage-aggregator/sync/*         —— DS Bot 配置与历史同步
// 主题功能没有 Host 路由（它的可调项走 localStorage）。

/** 所有插件路由的公共前缀。 */
export const ENDPOINT_BASE = '/dsh-usage-aggregator';

/** 用量查询的路由前缀。 */
export const USAGE_ENDPOINT = ENDPOINT_BASE + '/usage';

/** 插件更新的路由前缀。 */
export const EXPANDER_ENDPOINT = ENDPOINT_BASE + '/expander';

/** 电脑加速与清理的路由前缀。 */
export const BOOST_ENDPOINT = ENDPOINT_BASE + '/boost';

/** AI 自动补全的路由前缀。 */
export const AUTOCOMPLETE_ENDPOINT = ENDPOINT_BASE + '/autocomplete';

/** 钉钉沙发的路由前缀。 */
export const DINGTALK_ENDPOINT = ENDPOINT_BASE + '/dingtalk';

/** 推理档位的路由前缀。 */
export const EFFORT_ENDPOINT = ENDPOINT_BASE + '/effort';

/** DS Bot 同步的路由前缀。 */
export const SYNC_ENDPOINT = ENDPOINT_BASE + '/sync';
