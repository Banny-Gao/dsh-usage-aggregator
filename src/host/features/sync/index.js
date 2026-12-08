// src/host/features/sync/index.js
//
// 「DS Bot 同步」功能的 Host 装配。
//
// 这里只做接线：
//   settings.js      设置的默认值与归一化（纯函数）
//   store.js         用户设置的落盘（$DSH_HOME/dsh-usage-aggregator/sync.json）
//   manifest.js      哪些路径进快照、哪些路径能还原
//   redact.js        出仓库前清空 state.json 里的凭证
//   scan.js          提交前的密钥扫描
//   session-file.js  会话 cwd 的读取与改写（跨系统还原的关键）
//   snapshot.js      本机 → 仓库
//   restore.js       仓库 → 本机
//   git.js           跑 git
//   ops.js           门面：设置读写 + 同步动作
//   tool.js          Agent 工具 dsbot_sync
//   server.js        浏览器入口的路由声明
//
// ⚠️ 别在这里读 ctx.config：cordis 的 ctx 代理只放行 inject 里声明过的属性，
// 读 ctx.config 会直接抛错。配置从 apply 的参数进来。

import { createOps } from './ops.js';
import { applyPendingTeam } from './team-runtime.js';
import { resolveDshHome } from './store.js';
import { createRouteSpecs } from './server.js';
import { defaultsFromConfig } from './settings.js';
import { createSyncTool } from './tool.js';

/** 稳定标识。 */
export const id = 'sync';

/**
 * 该功能的路由前缀（挂在共享前缀之后）。
 *
 * ⚠️ 必须与客户端 src/client/shared/constants.js 的 SYNC_ENDPOINT 拼出来的路径
 * 一致：<shared.base>/sync。两处对不上就是 404 / SPA 兜底页。
 */
export const routePrefix = 'sync';

/**
 * 装配「DS Bot 同步」功能。
 *
 * @param {object} ctx 插件上下文。
 * @param {object} featureConfig config.sync 那一段。
 * @param {object} shared 共享上下文（base / allowRemote / routes() / registerRoutes()）。
 */
export function apply(ctx, featureConfig = {}, shared) {
  const config = featureConfig !== null && typeof featureConfig === 'object' ? featureConfig : {};
  const base = `${shared.base}/${routePrefix}`;

  const ops = createOps({
    env: process.env,
    defaults: defaultsFromConfig(config),
  });

  // 浏览器入口。webServer 由 web 组合提供；没有它（例如纯 CLI 组合）时
  // 这块整体不生效 —— 同步面板本来就是浏览器里的能力。
  ctx.inject(['webServer'], (host) => {
    host.effect(() => {
      const routes = shared.routes(createRouteSpecs({ ops: ops, base: base }));
      return shared.registerRoutes(host, routes);
    }, 'dsh-usage-aggregator: sync http routes');
  });

  // 启动时就地应用暂存的团队配置：此时 DS Bot 多半还没读 state.json，写进去才会
  // 被读到（team-runtime 会先确认它的 state.lock 还是冷的）。失败不抛错 —— 同步
  // 功能不该拖垮 Host 启动。
  try {
    const pending = applyPendingTeam(resolveDshHome(process.env));
    if (pending.applied > 0) {
      ctx.logger?.info?.(`dsh-usage-aggregator: 启动时应用了 ${pending.applied} 项团队配置`);
    }
  } catch {
    // 启动路径上的任何失败都只影响这次同步，不影响 Host。
  }

  // 对话入口。面板与工具共用同一份 ops，不存在第二套逻辑。
  ctx.effect(
    () => ctx.tools.register(createSyncTool({ ops: ops })),
    'dsh-usage-aggregator: dsbot_sync tool',
  );
}