// src/host/features/expert/index.js
//
// 「持久专家」的 Host 半边：装配。
//
// 这里只做接线 —— 每块能力各自住在自己的模块里：
//   store.js   落盘与读回（专家配置 + 记忆，同一个文件一次原子写）
//   ops.js     门面：配置 CRUD / 记忆读写 / 叫醒专家会话 / 问一句话
//   server.js  浏览器入口（管理面路由）
//   tool.js    Agent 入口（expert_ask / expert_memory）
//
// 两段语义刻意不可切碎：
//   · 专家**必须有身体** —— 创建时就建它自己的会话，建不出来就放弃创建，
//     不留下「配置写了但没有会话」的半成品；
//   · 会话惰性叫醒 —— 只有真正被问到时才 resume，闲置不占进程、不烧 token。
//
// ⚠️ agents / agentPresets 走**可选注入**：任意一个不在位，只是专家少一条
//   能力（建不出会话就报错给调用方），绝不能让插件 entry 卡在 pending。
// ⚠️ 别在这里读 ctx.config：cordis 的 ctx 代理只放行 inject 里声明过的属性。
//   配置从 apply 的第二个参数进来。

import { createOps } from './ops.js';
import { createWatcher } from './watch.js';
import { createGateCache, createGuard } from './gate.js';
import { createDeliverer } from './deliver.js';
import { callModelText } from '../../shared/llm.js';
import { createRouteSpecs, ROUTE_PREFIX } from './server.js';
import { createAskTool, createAssignTool, createMemoryTool } from './tool.js';
import { randomUUID } from 'node:crypto';

/** 稳定标识。 */
export const id = 'expert';

/** 该功能路由相对公共前缀的一段（/dsh-usage-aggregator/expert）。 */
export const routePrefix = ROUTE_PREFIX;

/**
 * 装配「持久专家」功能的 Host 半边。
 *
 * @param {object} ctx 插件上下文。
 * @param {object} featureConfig config.expert 那一段（enabled / fallback）。
 * @param {object} shared 共享上下文（base / allowRemote / routes() / registerRoutes()）。
 */
export function apply(ctx, featureConfig = {}, shared) {
  const config = featureConfig !== null && typeof featureConfig === 'object' ? featureConfig : {};
  if (config.enabled === false) return;
  const base = `${shared.base}/${routePrefix}`;

  // 可选服务：会话注册表与预设注册表。
  let agents = null;
  let presets = null;
  let controller = null;
  let llm = null;
  let defaultModel = null;

  const ops = createOps({
    config: config,
    env: process.env,
    ctx: ctx,
    agents: () => agents,
    presets: () => presets,
    defaultModel: () => {
      try {
        const selection = typeof defaultModel?.currentSelection === 'function' ? defaultModel.currentSelection() : null;
        if (selection !== null && typeof selection === 'object'
          && typeof selection.provider === 'string' && typeof selection.model === 'string') {
          return { provider: selection.provider, model: selection.model };
        }
      } catch {
        // 拿不到就返回 null，由调用方报「没有可用模型」
      }
      return null;
    },
  });

  ctx.inject(['agents'], (scope) => {
    agents = scope.agents ?? null;
  });
  ctx.inject(['agentPresets'], (scope) => {
    presets = scope.agentPresets ?? null;
  });
  ctx.inject(['sessionController'], (scope) => {
    controller = scope.sessionController ?? null;
  });
  ctx.inject(['llm'], (scope) => {
    llm = scope.llm ?? null;
  });
  // 分析职责需要一个模型；专家没选就用 profile 的默认模型。
  ctx.inject(['agentDefaultModel'], (scope) => {
    defaultModel = scope.agentDefaultModel ?? null;
  });

  /** 调用方是不是某个专家的会话（专家不能自问自答）。 */
  function isExpertSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return false;
    return ops.list().some((expert) => expert.sessionId === sessionId);
  }

  // 对话入口。面板与工具共用同一份 ops，不存在第二套逻辑。
  const deps = { isExpertSession: isExpertSession };
  ctx.effect(
    () => ctx.tools.register(createAskTool(ops, deps)),
    'dsh-usage-aggregator: expert_ask tool',
  );
  ctx.effect(
    () => ctx.tools.register(createMemoryTool(ops, deps)),
    'dsh-usage-aggregator: expert_memory tool',
  );
  ctx.effect(
    () => ctx.tools.register(createAssignTool(ops)),
    'dsh-usage-aggregator: expert_assign tool',
  );

  // ── 复审（P2）──────────────────────────────────────────────────────
  //
  // 只有满足两件事才起监听：config 打开复审，且模型服务在位。
  // 没有 llm 的 profile 里「自动复审」根本跑不起来，与其起一个永远失败的监听，
  // 不如不起 —— 免得日志里每回合刷一行失败。
  const reviewEnabled = config.review !== null && typeof config.review === 'object'
    ? config.review.enabled !== false
    : true;
  if (reviewEnabled) {
    const gateCache = createGateCache({ ttlMs: config.review?.gateTtlSeconds !== undefined
      ? Number(config.review.gateTtlSeconds) * 1000
      : undefined });
    const deliver = createDeliverer({
      ops: ops,
      cache: gateCache,
      controllerOf: () => controller,
      randomId: () => randomUUID(),
      log: (message) => {
        try {
          ctx.logger('dsh-usage-aggregator').warn('[expert] %s', message);
        } catch {
          console.warn('[dsh-usage-aggregator/expert] ' + message);
        }
      },
    });
    const watcher = createWatcher({
      ctx: ctx,
      ops: ops,
      callModelText: callModelText,
      llmOf: () => llm,
      fallbackRoute: () => ops.fallbackRoute(),
      deliver: deliver,
      enabled: () => llm !== null,
      onMention: async (expert, session, text) => {
        const result = await ops.ask(expert.id, `用户在此会话中 @ 了你，请直接回应用户：\n${text}`, { sessionId: session.id });
        if (result.ok !== true) {
          try {
            ctx.logger('dsh-usage-aggregator').warn('[expert] @ 召唤失败：%s', result.error ?? '未知原因');
          } catch {
            console.warn('[dsh-usage-aggregator/expert] @ 召唤失败：' + (result.error ?? '未知原因'));
          }
          return;
        }
        if (controller === null || typeof controller.prompt !== 'function') return;
        await controller.prompt({
          requestId: randomUUID(),
          sessionId: session.id,
          mode: 'queue',
          content: [{ type: 'text', text: `【${expert.name} · 接手回应】\n${result.answer}` }],
          // ⚠️ prompt(request, signal) 的第二个参数是必填 AbortSignal —— 少传会在
          //   内部 signal.throwIfAborted() 处崩（真机踩过：@ 接手回应静默失败）。
        }, typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(30000) : new AbortController().signal);
      },
      log: (message) => {
        try {
          ctx.logger('dsh-usage-aggregator').warn('[expert] %s', message);
        } catch {
          console.warn('[dsh-usage-aggregator/expert] ' + message);
        }
      },
    });
    ctx.effect(() => {
      watcher.start();
      return () => watcher.stop();
    }, 'dsh-usage-aggregator: expert review watch');

    // ── 可拦（P4）────────────────────────────────────────────────────
    //
    // 只有在「至少有一个专家开了 gate 模式」时才挂这个监听：没开的人不该为
    // 别人的把关付一份每调一次的判断开销。
    const gateEnabled = () => ops.list().some((expert) => expert.enabled === true && expert.reviewMode === 'gate');
    if (config.review?.gate !== false) {
      const guard = createGuard({
        cache: gateCache,
        ops: ops,
        enabled: gateEnabled,
        readOnlyTools: ['read', 'grep', 'glob', 'list_agents', 'web_search', 'web_fetch', 'timeline_read', 'timeline_pull', 'expert_ask', 'expert_memory'],
      });
      ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
        const decision = guard(exec);
        if (decision === null) return next();
        return decision;
      }), 'dsh-usage-aggregator: expert gate');
    }
  }

  // 浏览器入口。webServer 由 web 组合提供；没有它（例如纯 CLI 组合）时
  // 这块整体不生效 —— 管理面板是浏览器里的能力。
  ctx.inject(['webServer'], (host) => {
    host.effect(() => {
      const routes = shared.routes(createRouteSpecs({ ops: ops, base: base }));
      return shared.registerRoutes(host, routes);
    }, 'dsh-usage-aggregator: expert http routes');
  });
}

