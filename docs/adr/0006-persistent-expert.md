# ADR 0006 · 持久专家：可变配置的专家实体，落在本仓第 8 个功能

- **状态**：已采纳（待实现）
- **日期**：2026-12-15

## 背景

需求是「插件提供创建与管理**持久专家**的能力」：可配模型、名称、角色等，
创建出来的专家能**自我更新记忆**、能在会话被 `@` 或启用监听时出场、
能对会话内的任务做监督与复审。

动手前要先回答四个问题，每一个都决定最终形状：

1. **「专家」是配置还是实体？** 本仓 0.14.0 移除过「硬指标」预设
   （`CHANGELOG.md:10`）。移除原因是**那条预设本身不好用**，不是机制坏了 ——
   预设仍然可用，只是不适合承载「专家」。预设是**静态声明**，满足不了
   「用户在面板里随时新建、改名、改模型」，所以专家必须是可变实体。
2. **它有没有自己的身体？** 本仓宿主侧至今不依赖 `ctx.agents`（唯一一处
   `src/host/features/dingtalk/index.js:188` 是可选注入），而「独立会话」
   要求 `agents.create/resume`、`agentPresets`、某个 **Agent 预设** 三者同时到位。
3. **监督/复审能不能拦？** DSH 的执行路径上（`tools/pre-execute`、
   `agent/pre-step`、`agent/turn-stopping`）**不能**同步等待另一个 Agent ——
   那会形成循环依赖，把目标会话卡死。
4. **`@` 到底是不是召唤？** `@[label](dsh-session:…)` 只是把别的会话当上下文，
   不会叫醒被引用者（session-reference 子系统）。真正的召唤必须自己实现。

## 决策

### 1. 「专家」是本仓自己的可变实体，不是 DSH 的预设

专家 = 一条持久配置记录（`expert.json`）+ 一份记忆 + **一条属于自己的会话**。
它**不是** `@deepseek-ai/dsh-agent-preset` 声明：预设启动期声明、创建后不能改，
而专家必须能在面板里随时增删改。「硬指标」预设的移除不构成对预设机制的否定，
只是证明了「预设不适合表达可变实体」。

### 2. 专家必须有自己的身体：独立会话（不再有 `builtin` 档）

| 维度 | 决策 | 依赖 |
|---|---|---|
| 载体 | **一条真会话**（`parentSession` 指向创建者，`origin: 'subagent'`） | `agents` |
| 人格 | 由**通用 Agent 预设**提供（默认 `cordis`，可换 `standard` / `ptc` / `minimal`） | `agentPresets` |
| 人设 | 创建时由 LLM 依据 `duty` 生成，作为宿主文本注入 | `llm` |
| 记忆 | 会话日志 **+** 插件数据目录（跨会话可读） | 落盘 |

「有身体」的含义：它能被 `agents.resume` 叫醒、有自己的日志与上下文、
能在其中运行工具、也能被别人 `@` 到。**没有**身体就没有这些，
所以不再提供「随调用方」这种无身份形态。

### 3. 配置字段（v1）

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `id` | string | 创建时由名称派生 | 小写字母开头，2–24 位，**创建后不可改**（要进工具参数与路由） |
| `name` | string | — | 展示名，1–24 字 |
| `duty` | string | — | **职责与判据合一**：负责什么 + 凭什么判。创建时交给 LLM 分析 |
| `persona` | string | 由 LLM 生成 | 由 `duty` 生成的人设提示词，可在面板里改 |
| `enabled` | boolean | `true` | 关闭则只保存不上场 |
| `model` | `{provider, model, reasoningEffort?, maxOutputTokens}` \| null | `null` | `null` = 跟随调用方会话的模型 |
| `preset` | string | `'cordis'` | 承载人格的通用预设 |
| `workdir` | string | 继承调用方 | 独立会话的工作目录 |
| `parentSessionId` | string \| null | 创建者 | 建在哪棵树下（`null` = 独立根） |
| `tools.write` | boolean | `false` | 关闭 = 只给读取类工具，只许复审不许动手 |
| `memory.auto` | boolean | `true` | 复审后由 LLM 决定记什么 |
| `memory.max` | number | `200` | 超过按「最久未用 → 最早写入」淘汰 |
| `trigger` | string[] | `['manual']` | `manual` / `mention` / `idle` / `whitelist` 可多选 |
| `watch.sessionIds` | string[] | `[]` | `whitelist` 模式监听的会话 |
| `conclusion` | string[] | `['memory','reply']` | `memory` / `reply` / `ledger` 可多选 |
| `review.mode` | `'async' \| 'gate'` | `'gate'` | `gate` = 可在工具调用前否决 |
| `review.throttleSeconds` | number | `600` | 同一会话两次自动复审的最小间隔 |
| `relate` | string[] | `['consult']` | `consult` / `handoff` / `supervise` |
| `chainDepth` | number | `1` | 专家互相咨询的最大深度 |
| `delegate` | string[] | `[]` | `review`（只读）/ `any` |
| `retain` | `'unlimited' \| '90' \| '30'` | `'unlimited'` | 独立会话保留期 |

**不设语言配置**：没有 `language` / `locale` 字段。创建时由 LLM 分析 `duty`，
直接产出人设提示词与判据；语言由调用方会话的语言与判据文本自身决定。

### 4. 能力清单与接缝

| 能力 | 工具 / 入口 | 接缝 | 同步路径 |
|---|---|---|---|
| 异步复审 | `expert_review` | `session/event` 的 `turn/end`（`{ global: true }`）+ `workspaceChanges` | 否 |
| 同步把关 | 无工具，`review.mode='gate'` 时生效 | `tools/pre-execute` / `tools/post-execute` + `agent/pre-step` | **是**（只用已缓存结论，绝不调模型） |
| 记忆 | `expert_memory` | `$DSH_HOME/dsh-usage-aggregator/expert.json` | 否 |
| 被咨询 | `expert_ask` | `ctx.llm`（`shared/llm.js`）或 `agents.resume` | 否 |
| 接活 | `expert_assign` | `agents.resume` + 专用子会话（`parentSession` + `origin:'subagent'`） | 否 |
| 派生预设 | 无工具，面板导出 | 把专家导出成 `@deepseek-ai/dsh-agent-preset` 声明片段（**给人读的文本，不自动注册**） | 否 |
| 审阅台 | `/dsh-usage-aggregator/expert/*` 路由 + 客户端页签 | 记忆里 `kind='verdict'` 的条目 | 否 |
| 监工 | 无工具，`trigger` 驱动 | `session/event` + `agent/status` | 否 |

「会话被 `@`」：**`@` 是召唤信号**。解析 `user/message` 里的 `dsh-session:`
mention 与专家 `name`，命中且 `trigger` 含 `mention` 时，专家会话被
`agents.resume` 唤醒并接手这一轮 —— 不是「读一段上下文就算了」。
DSH 原生的 mention 只做引用，本插件在它之上补出召唤语义。

### 5. 硬约束（实现时必须守住）

1. **咨询链有深度上限 + 环检测**：同一条链上同一个专家只许出现一次；
   `chainDepth` 是硬上限，超限当场报错而不是静默截断。
2. **把关分两段**：`gate` 主路径是「前一步的结论供下一步拦截」——每次
   `turn/end` 之后立即由专家出具下一轮的分诊结论并缓存，下一步的
   `tools/pre-execute` 只读缓存做放行/拒绝。**拦截点绝不调模型**。
   允许的一种例外：`agent/pre-step` 可以异步预取一次结论，但取不到就放行，
   绝不让目标会话等待。
3. **事件订阅必须带 `{ global: true }`**：不带只能收到本插件作用域内的事件。
4. **记忆与配置走同一份落盘与写链**：0700 目录 / 0600 文件 / 原子 rename，
   与 `dingtalk`、`autocomplete` 的 `store.js` 一致。
5. **模型不可用时安静降级**：复审失败写一条 `error` 记忆，不打断目标会话。
6. **工具调用者身份校验**：`expert_memory` 等面向专家的工具用 `exec.agent`
   确认调用者就是该专家的会话。
7. **`@` 命中的优先级：专家优先于会话引用**。召唤语义比「读一段上下文」
   更强、也更罕见，因此同时命中时由专家接手；投递的消息里必须显式标注
   「由专家 X 接手」，让目标会话的模型知道这段话的来路。
   专家名与专家 `id` 都要参与匹配，匹配前先去重（同一个专家不重复入场）。

## 理由

- **配置实体而非预设**：预设解决「一类 Agent 长什么样」，专家解决「一个具体的
  人干哪一件事」。后者的生命周期是用户驱动的（随时建、随时改、随时解雇），
  与预设「声明即固定」的语义相反。
- **必须有身体，而不是「随调用方」**：无身份的形态满足不了「专家自己有记忆、
  有自己的日志、能被单独 `@` 到」这三件事；一次性咨询本来就不需要专家，
  直接问当前会话的模型即可。代价是 `agents` / `agentPresets` 成为硬依赖。
- **人设由 LLM 生成而非用户手写**：用户只写职责，判据由模型按「可判定性」
  展开；这既降低了配置门槛，也让判据结构一致（便于 `gate` 与阅台复用）。
- **结论三落点分权**：写记忆（长期学习）/ 投回原会话（即时提醒）/
  审阅台（离线查看）语义不同，混成一种一定有一方不满意。
- **`gate` 只读缓存**：DSH 明确不允许在拦截点同步等另一个 Agent，所以
  「可拦」是**跨步生效**的 —— 判据在回合结束到下一步之间产生，拦截在下一步
  发生。这与「拦」的字面预期一致：它拦住的是**下一步动作**，不是已经发生的动作。
- **`@` 变成召唤**：mention 从「引用上下文」升级为「唤醒并接手」，
  意味着 `@` 一个专家会真的产生一次回合与一次 token 开销。

## 后果

- **八项能力全开（用户确认）意味着这不是一期能交付的范围**：至少 6 个工具、
  2 个可选注入服务、1 个会话载体、1 个阅台（路由 + 客户端页签）与 1 个
  导出器。按 `ARCHITECTURE.md §11` 落地，但**分四期验收**：

| 期 | 范围 | 依赖 | 验收标准 |
|---|---|---|---|
| P1 | 配置 CRUD + 专家会话载体 + `expert_ask` + `expert_memory` | `agents` / `agentPresets` / `llm` | 建一个专家（生成自己的会话）、问它一句、它记住一条再被问到 |
| P2 | 异步复审 + 节流 + 结论 `reply` / `memory` | `session/event` | 一个会话结束回合后，专家自动给出带 `文件:行号` 的结论 |
| P3 | `expert_assign` + 专家咨询链（深度 + 环检测）+ `@` 召唤 | `agents` | 专家能把活干完并回投结论；`@` 一个专家会唤醒它 |
| P4 | `gate` 把关 + 监工（`whitelist`）+ 阅台 + 派生预设导出 | `tools/*-execute` | 缓存结论能拦住下一步动作；阅台能列出全部 `verdict` |

- **`agents` / `agentPresets` 成为硬依赖**：任意一个不可用，专家功能整体
  不装配（`ctx.inject` 回调不触发），其余七个功能不受影响。
- **默认关闭**：功能开关与 `trigger` 默认都是保守值，装完不自动烧 token。
- **工具与路由命名**：`expert_*` 与 `expert_review` 等进 `scripts/check-host.mjs`
  的 `EXPECTED_TOOLS`；路由前缀 `expert` 全局唯一。

## 备选方案

- **专家 = Agent 预设**：最贴合 DSH 原生语义，但预设启动期声明、创建后不可改，
  表达不了可变实体。「硬指标」的失败正是这个错配的实证。放弃。
- **专家 = 临时子智能体（`subagent`）**：完成即散，换会话不认，
  不满足「跨会话持久」；且 `send_message` 只在一棵树内。放弃，
  但专家的会话**本身**就以 `origin:'subagent'` 的形态存在。
- **不建独立会话，随调用方作答**：零依赖但无身份、无记忆归属、无法被单独 `@`，
  与「专家是实体」直接冲突。放弃。
- **同步拦截时现场调模型**：语义最强，但在 DSH 执行路径上不可行 ——
  会形成「A 等 B、B 等 A」的循环依赖，且 `tools/pre-execute` 是同步闸门。
  采用「前一步出结论、下一步用它拦」的跨步方案替代。
