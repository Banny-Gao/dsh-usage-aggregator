// src/host/features/dsbot-nofold/index.js
//
// 让 ds-bot 不再折叠长消息（卡片被折成半张的根因）。
//
// 为什么需要
// ----------
// ds-bot 的客户端把长消息折成「前 10 行 + 显示全部」：
//   · 群聊 / 普通气泡按 FOLD_AT（1500 字符 / 25 行）；
//   · Bot 在自聊里按 FOLD_HUGE（20000 字符）。
// 折过之后交给渲染器的只是**开头几个字符**，genui 卡片的围栏被切在中间 ——
// 于是会话里只剩半张卡 +「显示全部 · N 字」，而且那条按钮还被渐隐遮罩一起裁掉。
//
// 卡片那边已经能做到「被折时读回全文再补」，但那只解决卡片；
// 用户要的是**所有消息都不折**，所以这里直接改 ds-bot 的折叠阈值。
//
// 怎么改
// ------
// ds-bot 的折叠阈值是客户端 bundle 里的两个常量（构建产物）：
//   var FOLD_AT = { chars: 1500, lines: 25 };
//   var FOLD_HUGE = { chars: 2e4, lines: Infinity };
// 把它们换成「永远不折」的值。幂等：已经是目标值就跳过；改前留一份 .bak-nofold。
//
// ⚠️ 这是改**别人的安装产物**，不是理想做法：
//   · ds-bot 升级会用新包覆盖，届时本功能在 DSH 下次启动时自动重打一次；
//   · 关掉本功能（config.enabled=false）不会还原已改过的文件（备份在 .bak-nofold）。
//
// 上游若某天提供了「不折叠」开关，这里就该退役。

import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * 解析 $DSH_HOME：与 dsh 自身一致，env 优先，其次 ~/.dsh。
 *
 * 本功能只要这一条路径，不为它去依赖别的功能模块。
 *
 * @param {object} [env] 环境变量。
 * @returns {string} $DSH_HOME 路径。
 */
function resolveDshHome(env = process.env) {
  const explicit = env.DSH_HOME;
  if (typeof explicit === 'string' && explicit.trim() !== '') return explicit.trim();
  return join(homedir(), '.dsh');
}

/** 稳定标识。 */
export const id = 'dsbotNoFold';

/** 该功能没有自己的 HTTP 前缀（只改文件）。 */
export const routePrefix = '';

/** 目标文件相对 $DSH_HOME 的位置（profile 名在装配时展开）。 */
const BUNDLE = ['profiles', '{profile}', 'node_modules', 'ds-bot', 'client.js'];

/** 原始常量 → 不折叠的常量。字符串级替换，不 eval。 */
const REPLACEMENTS = [
  ['var FOLD_AT = { chars: 1500, lines: 25 };', 'var FOLD_AT = { chars: 1e9, lines: 1e9 };'],
  ['var FOLD_HUGE = { chars: 2e4, lines: Infinity };', 'var FOLD_HUGE = { chars: 1e9, lines: 1e9 };'],
];

/**
 * ds-bot 客户端 bundle 的绝对路径。
 *
 * @param {object} env 环境变量。
 * @returns {string} 路径。
 */
function bundlePath(env) {
  const profile = typeof env.DSH_PROFILE === 'string' && env.DSH_PROFILE !== '' ? env.DSH_PROFILE : 'web';
  return join(resolveDshHome(env), ...BUNDLE.map((part) => (part === '{profile}' ? profile : part)));
}

/**
 * 装配：把 ds-bot 的折叠阈值改成「永不折叠」（幂等）。
 *
 * @param {object} ctx 插件上下文。
 * @param {object} config config.dsbotNoFold 那一段。
 * @param {object} shared 公共上下文。
 * @returns {void}
 */
export function apply(ctx, config = {}, shared = {}) {
  const settings = config !== null && typeof config === 'object' ? config : {};
  if (settings.enabled === false) return;

  // 与其它 Host 功能一致：直接用 process.env（shared 里没有 env 字段）。
  void shared;
  const env = process.env;
  const file = bundlePath(env);
  if (!existsSync(file)) return;

  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return;
  }

  let changed = false;
  let next = text;
  for (const [from, to] of REPLACEMENTS) {
    if (next.includes(to)) continue;
    if (!next.includes(from)) continue;
    next = next.replace(from, to);
    changed = true;
  }
  if (!changed) return;

  try {
    copyFileSync(file, file + '.bak-nofold');
    writeFileSync(file, next);
  } catch (error) {
    try {
      ctx.logger('dsh-usage-aggregator').warn('dsbotNoFold 改写失败：%s', error?.message ?? error);
    } catch {
      // 没有 logger 就算了，不要因为日志把装配带崩。
    }
    return;
  }
  try {
    ctx.logger('dsh-usage-aggregator').info('dsbotNoFold：已关闭 ds-bot 的长消息折叠（%s）', file);
  } catch {
    // 同上。
  }
}
