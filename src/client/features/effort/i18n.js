// src/client/features/effort/i18n.js
//
// 「推理档位」功能的文案。
//
// ⚠️ 命名空间必须与别的功能互不相同（settings.axzoTheme / usage-query /
// pluginExpander / pcBoost / pcAutocomplete / pcDingtalk）—— 同一个命名空间
// 同时只能被一个包注册，撞名会让新旧插件并存时探不到自己的字典，界面上一片
// 裸的 key。
//
// 页签标签不在这里：它归**聚合页自己**的字典（见 src/client/hub/i18n.js 与
// 本功能的 meta.hubTabKey）。

/** locale 命名空间。 */
export const NS = 'pcEffort';

/** 中文（基准字典）。 */
export const zh = {
  tab: '推理档位',

  // 徽标（输入框右侧）
  badgeLabel: '推理档位',
  badgeTitle: '推理档位：{name}',
  badgeDefault: '默认档',

  // 面板
  panelTitle: '推理档位',
  panelEffort: '档位',
  panelDefaultEffort: '模型默认档',
  panelDeep: '深度模式',
  panelDeepHint: '开着的时候，每次请求的系统提示词末尾会追加一段话，提醒模型不要自我节省、完整展开推理。',
  panelDeepNeedsTop: '只在最高档（{top}）有效；当前是 {current}。',
  panelDeepNoTop: '这个模型没有可用的手动档位。',
  panelEmpty: '这个模型没有提供推理档位。',
  panelLoading: '正在读模型目录…',
  panelOn: '开',
  panelOff: '关',
  panelClose: '收起',
  panelFailed: '操作失败：{error}',

  // 设置页
  title: '推理档位',
  intro: '输入框右侧多一枚档位徽标：点开可以看当前模型支持哪些推理档位、直接切换，也可以在最高档时打开「深度模式」。深度模式开着的时候，每次请求的系统提示词末尾会追加一段提醒，让模型不要自我节省、把推理完整展开。',
  enabled: '启用推理档位',
  enabledHint: '关掉后徽标与面板都不出现，深度模式也不再注入提示词。',
  notice: '深度模式的提示词',
  noticeHint: '这段话会追加在系统提示词末尾，只在深度模式开启时出现。',
  noticePlaceholder: '留空表示用默认文案',
  save: '保存',
  saved: '已保存',
  saveFailed: '保存失败：{error}',
  reset: '恢复默认',
  variableHint: 'complete 型人格会丢弃所有非 complete 的提示词段落 —— 那类人格请在人格文本里写 {{effort_notice}}，这段话才会出现。',
};

/** 英文。 */
export const en = {
  tab: 'Effort',

  badgeLabel: 'Reasoning effort',
  badgeTitle: 'Reasoning effort: {name}',
  badgeDefault: 'Default',

  panelTitle: 'Reasoning effort',
  panelEffort: 'Effort',
  panelDefaultEffort: 'Model default',
  panelDeep: 'Deep mode',
  panelDeepHint: 'While on, a short reminder is appended to the system prompt so the model does not economise on thinking.',
  panelDeepNeedsTop: 'Only applies at the top tier ({top}); this session is on {current}.',
  panelDeepNoTop: 'This model offers no manual effort tier.',
  panelEmpty: 'This model offers no reasoning effort.',
  panelLoading: 'Loading the model directory…',
  panelOn: 'On',
  panelOff: 'Off',
  panelClose: 'Close',
  panelFailed: 'Failed: {error}',

  title: 'Reasoning effort',
  intro: 'A badge appears at the right of the composer: open it to see which reasoning tiers the current model offers, switch tier, and turn on deep mode at the top tier. While deep mode is on, a short reminder is appended to the system prompt so the model does not economise on thinking.',
  enabled: 'Enable the effort badge',
  enabledHint: 'Turn off to hide the badge and the panel, and to stop the deep-mode prompt.',
  notice: 'Deep-mode prompt',
  noticeHint: 'Appended to the end of the system prompt, and only while deep mode is on.',
  noticePlaceholder: 'Leave empty to use the default wording',
  save: 'Save',
  saved: 'Saved',
  saveFailed: 'Save failed: {error}',
  reset: 'Restore defaults',
  variableHint: 'Complete personas drop every non-complete prompt section — with one, put {{effort_notice}} in the persona text for this to appear.',
};
