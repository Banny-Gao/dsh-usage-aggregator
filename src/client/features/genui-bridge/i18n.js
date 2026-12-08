// src/client/features/genui-bridge/i18n.js
//
// 「卡片」功能的文案。命名空间 pcGenuiBridge。

/** locale 命名空间。 */
export const NS = 'pcGenuiBridge';

export const zh = {
  title: '卡片',
  intro: '让 Bot 会话里也能看到 genui 卡片。做法是插在回答行前面做「转交」：正文里有 schemaJson 卡片的消息交给 dsh-genui 渲染，没有卡片的照旧交给 ds-bot —— 所以 Bot 平时那套样子（头像、步骤、工具卡、@提及）一条都没动。',

  enabledLabel: '启用卡片转交',
  enabledHint: '关闭后立即把这一行还给 ds-bot，行为回到没有本功能之前。',

  stateTitle: '状态',
  installed: '已接管',
  off: '已关闭',
  unavailable: '不可用',
  error: '出错',
  attempts: '当前优先级 {priority}（ds-bot 是 −100，最低者渲染）',
  peerGenui: 'dsh-genui：{value}',
  peerDsbot: 'ds-bot：{value}',
  surface: '当前外观：{value}',
  surfaceAgentHint: 'Agent 外观下 ds-bot 不注册回答行（它只挂在 Bot 外观），所以「ds-bot：未找到」是正常现象。切回 Bot 外观后，没有卡片的回复才会交回 ds-bot 渲染。',
  found: '已注册',
  missing: '未找到',
  withCards: '含卡片的回答：{count} 条',
  delegated: '交给 genui 渲染：{count} 次',
  lastDecision: '最近一次转交：{value}',
  markdownBridge: 'Markdown 通路：{value}',
  markdownHits: '经 markdown 通路命中：{count} 次',

  noteTitle: '边界',
  noteRouting: '只有**含 schemaJson 卡片**的消息走 genui 的那一行；其余消息原样交给 ds-bot，外观与安装前完全一致。',
  noteFrozen: '为什么不再包装 MarkdownText：primitives 的命名空间被 Object.freeze 冻结，导出不可写（实测已确认），那条路走不通。',
  noteFallback: '找不到 genui 或 ds-bot 的组件时不抛错、不白屏，这一行会让给官方渲染器。',
  noteToggle: '关掉开关或卸载，槽位立刻还给 ds-bot。',
  noteButtons: '已知限制：卡片上的按钮不响应（markdown 层拿不到会话 actions）。',
  noteTwoPaths: '两条通路互补：① 槽位委托覆盖走 DSH chat flow 的视图；② 替换 MarkdownText 这个 memo 对象的 .type，覆盖 ds-bot 自己的群聊气泡（它直接调这个组件）。',

  retry: '重新检测并安装',
  uninstall: '立即卸载',
};

export const en = {
  title: 'Cards',
  intro: 'Render genui cards inside Bot sessions. This sits in front of the answer row and delegates: messages that contain a schemaJson card go to dsh-genui, everything else goes to ds-bot untouched — so the Bot look (avatars, steps, tool cards, mentions) stays exactly as before.',

  enabledLabel: 'Enable card delegation',
  enabledHint: 'Turning this off hands the row straight back to ds-bot.',

  stateTitle: 'Status',
  installed: 'Delegating',
  off: 'Disabled',
  unavailable: 'Unavailable',
  error: 'Error',
  attempts: 'Priority {priority} (ds-bot is −100; lowest renders)',
  peerGenui: 'dsh-genui: {value}',
  peerDsbot: 'ds-bot: {value}',
  surface: 'Surface: {value}',
  surfaceAgentHint: 'In Agent surface ds-bot does not register the answer row (it only mounts in Bot surface), so "ds-bot: not found" is expected. Switch back to Bot surface and card-free replies return to ds-bot rendering.',
  found: 'registered',
  missing: 'not found',
  withCards: 'Answers carrying cards: {count}',
  delegated: 'Delegated to genui: {count}',
  lastDecision: 'Last routing: {value}',
  markdownBridge: 'Markdown path: {value}',
  markdownHits: 'Hit via markdown path: {count}',

  noteTitle: 'Limits',
  noteRouting: 'Only messages that actually carry a schemaJson card go through genui; every other message is handed to ds-bot unchanged.',
  noteFrozen: 'Why not wrap MarkdownText: the primitives namespace is Object.freeze\'d and its exports are not writable (confirmed at runtime), so that route is closed.',
  noteFallback: 'If neither genui nor ds-bot is found, the row falls through to the official renderer instead of throwing or going blank.',
  noteToggle: 'Turning the switch off or uninstalling returns the row to ds-bot immediately.',
  noteButtons: 'Card buttons come from genui\'s own renderer, so they behave as they originally do.',

  retry: 'Re-check and install',
  uninstall: 'Uninstall now',
};
