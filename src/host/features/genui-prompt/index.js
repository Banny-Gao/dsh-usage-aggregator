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

/** 默认的提示词正文。 */
const DEFAULT_TEXT = [
  '结构化展示：当你要给用户看**选项、清单、对比、指标或表单**时，用一张 genui 卡片，比纯文本更好读。',
  '写法是在回复正文里放一个围栏代码块，语言标记为 schemaJson，内容是一段 JSON schema：',
  '',
  '```schemaJson',
  '{ "componentName": "Page", "children": [',
  '  { "componentName": "TinyCard", "children": [',
  '    { "componentName": "h3", "children": "标题" },',
  '    { "componentName": "Text", "props": { "text": "一句话说明" } }',
  '  ] }',
  '] }',
  '```',
  '',
  '规则：',
  // 判据是「内容有没有结构」，不是「好不好看」——好看本来就是目的，不是罪状。
  // 早先这句写成「不要为了好看就发卡」，等于把动机定义成不该有，会让模型畏手畏脚。
  '- 只要内容有结构（多个条目、可对比的数值、需要用户挑选、需要填写），就用卡片。',
  '- 卡片是默认选择：清晰、好读就是目的本身。纯文本只在内容确实是一两句话的叙述时才用。',
  '- 需要用户拍板时，卡片里放按钮（TinyButton + methods 里的 JSFunction）；按钮通过',
  '  callAction(\'continueChat\') 把用户的选择带回来。',
  '- 一张回复里最多两张卡片；卡片之外的话照常写在正文里。',
  '- schemaJson 围栏必须独占行（语言标记后面紧跟换行或 JSON 都可以），不要塞进行内代码。',
].join('\n');

/**
 * 装配。
 *
 * @param {object} ctx 插件上下文。
 * @param {object} config config.genuiPrompt 那一段。
 */
export function apply(ctx, config = {}) {
  const settings = config !== null && typeof config === 'object' ? config : {};
  if (settings.enabled === false) return;

  const text = typeof settings.text === 'string' && settings.text.trim() !== ''
    ? settings.text
    : DEFAULT_TEXT;
  const order = Number.isFinite(settings.order) ? settings.order : 9000;

  // systemPrompt 是可选的：没有它（例如 headless 组合）就安静跳过，
  // 不能因为一段提示词装不上就让整个插件加载失败。
  ctx.inject(['systemPrompt'], (scope) => {
    scope.effect(() => {
      const dispose = scope.systemPrompt.section({
        name: 'dsh-usage-aggregator:genui',
        order: order,
        text: text,
        // 这段是给人看的自然语言，里面没有变量引用；关掉插值免得 JSON 里的
        // 花括号被当成模板语法。
        interpolate: false,
      });
      return () => {
        if (typeof dispose === 'function') dispose();
      };
    }, 'dsh-usage-aggregator: genui prompt section');
  });
}