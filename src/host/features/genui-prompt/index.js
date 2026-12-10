// src/host/features/genui-prompt/index.js
//
// 「卡片」功能的 Host 半边：往系统提示词里加一段「什么时候该用卡片」。
//
// 为什么需要这一段
// ----------------
// 面板里那套（槽位委托 + markdown 桥接）解决的是**渲染**；而 DS Bot 的 Agent 侧
// 提示词里压根没有 genui 这个词（实测：ds-bot 的客户端与 Host 提示词里
// `schemaJson` / `genui` / `TinyCard` 命中数全是 0），它推的是自己的 show_view 工具。
// 于是 Bot 很少主动写 ```schemaJson 围栏 —— 卡片自然出不来。
//
// 这一段就是把「什么时候写卡片」补进系统提示词，让渲染层有东西可渲染。
//
// 注入点：dsh-system-prompt 的 `ctx.systemPrompt.section({ name, order, text })`。
// order 用 9000 —— 排在 DSH 自己的固定段之后（身份 / 人设 / 工具说明在 100-10200 之间），
// 属于「补充约定」，不该抢在前面的位置。

/**
 * 稳定标识（Host 与客户端功能 id 对齐，便于在 config 里按名字关掉）。
 */
export const id = 'genuiPrompt';

/** 默认的提示词正文。
 *
 * ⚠️ 这里**不重复**卡片语法：dsh-genui 自己已经注册了一段完整说明
 * （sectionName `genui:cards`，默认 order 80），讲清楚 componentName 怎么填、
 * 围栏怎么写。再讲一遍只会让模型看到两份措辞不同的同一件事。
 *
 * 这段只补 genui 管不到的那一格：**ds-bot 在自己的提示词里推销 show_view**
 * （bot-team-rules，order 640），而 genui 的说明排在 80 —— 模型先读到卡片、
 * 紧接着被 ds-bot 说服去用 show_view。所以本段用 order 9000 落在 ds-bot
 * 所有段之后，专门裁决「这两套撞一起时听谁的」。
 */
const DEFAULT_TEXT = [
  '## 卡片优先于 show_view',
  '',
  '本部署同时装着 genui 卡片（schemaJson 围栏）与 show_view。两者都能画图、表格、选项时，**用 genui 卡片**：',
  '',
  '- 前面那段「卡片」说明是权威写法，按它填 componentName 与 children。',
  '- show_view 只在你确认当前会话渲染不了卡片时才用；默认假设卡片可用。',
  '- 需要用户拍板时，卡片里放 TinyButton + methods 里的 JSFunction，',
  '  通过 callAction(\'continueChat\') 把选择带回来 —— 不要退化成纯文字列选项。',
  '- 内容有结构（多个条目、可对比的数值、需要挑选、需要填写）就用卡片；',
  '  纯文本只留给确实是一两句话的叙述。',
].join('\n');

/**
 * 装配。
 *
 * 注册方式与 dsh-genui、ds-bot 保持同构：**用插件根 ctx 直接调**
 * `ctx.systemPrompt.section(...)`，挂在 `ctx.effect` 上。
 *
 * ⚠️ 为什么不是 `ctx.inject(['systemPrompt'], scope => scope.systemPrompt.section(...))`：
 * 那样注册的段落在**子作用域层**，真实插件加载器里拿到的 ctx 已被包过一层，
 * 全局 assemble（普通 Agent / Bot 会话）看不到它 —— 离线探针当时用根 ctx 调用，
 * 所以是绿的，装到真机上却不生效。踩过一次，别再改回去。
 *
 * 前置条件：插件入口 `src/host/index.js` 的 inject 必须声明 `systemPrompt`，
 * 否则这里的 `ctx.systemPrompt` 取不到。
 *
 * @param {object} ctx 插件上下文（根）。
 * @param {object} config config.genuiPrompt 那一段。
 */
export function apply(ctx, config = {}) {
  const settings = config !== null && typeof config === 'object' ? config : {};
  if (settings.enabled === false) return;

  const text = typeof settings.text === 'string' && settings.text.trim() !== ''
    ? settings.text
    : DEFAULT_TEXT;
  const order = Number.isFinite(settings.order) ? settings.order : 9000;

  // 服务没就绪时不能直接调：ctx.systemPrompt 可能还不存在（实测抛
  // 「Cannot read properties of undefined (reading 'section')」，整个插件
  // 会记成加载失败 —— 界面上表现为这个插件整个消失）。
  if (ctx.systemPrompt === null || ctx.systemPrompt === undefined || typeof ctx.systemPrompt.section !== 'function') {
    return;
  }

  ctx.effect(() => {
    const dispose = ctx.systemPrompt.section({
      name: 'dsh-usage-aggregator:genui',
      order: order,
      text: text,
      // 自然语言正文，没有变量引用；关掉插值免得正文里的花括号被当模板语法。
      interpolate: false,
    });
    return () => {
      if (typeof dispose === 'function') dispose();
    };
  }, 'dsh-usage-aggregator: genui prompt section');
}
