// src/client/features/expert/i18n.js
//
// 「持久专家」功能的文案。
//
// ⚠️ 命名空间必须与别的功能互不相同（settings.axzoTheme / usage-query /
// pluginExpander / pcBoost / pcAutocomplete / pcDingtalk / pcEffort）——
// 同一个命名空间同时只能被一个包注册，撞名会让新旧插件并存时探不到自己的字典。
//
// 页签标签不在这里：它归**聚合页自己**的字典（src/client/hub/i18n.js）。

/** locale 命名空间。 */
export const NS = 'pcExpert';

/** 中文（基准字典）。 */
export const zh = {
  tab: '持久专家',

  // `@` 菜单里的分组名（同一次触发下不能与其他插件重名）
  mentionGroup: '持久专家',

  // 列表
  listTitle: '持久专家',
  listEmpty: '还没有专家。每个专家都有自己的会话与跨会话记忆。',
  loadFailed: '读取失败：{error}',
  retry: '重试',
  create: '新建专家',
  edit: '编辑',
  remove: '解雇',
  cancel: '取消',
  save: '保存',
  saving: '保存中…',
  working: '处理中…',

  // 表单
  formTitleCreate: '新建专家',
  formTitleEdit: '编辑专家',
  fieldName: '名称',
  fieldNameHint: '给人看的名字，1–24 字',
  fieldId: '标识',
  fieldIdHint: '小写字母、数字、连字符；创建后不可改',
  fieldDuty: '职责与判据',
  fieldDutyHint: '写清它负责什么、凭什么判。保存时由模型据此生成人设。',
  fieldModel: '模型',
  fieldModelHint: '留空 = 跟随调用方会话的模型',
  fieldEffort: '推理档位',
  fieldEffortHint: '留空 = 用模型默认档',
  fieldEffortEmpty: '这个模型没有提供可选档位，只能用默认档',
  effortLoading: '读取档位中…',
  effortDefault: '模型默认档',
  fieldPreset: '人格预设',
  fieldPresetHint: '承载它的通用预设，决定它有哪些工具',
  fieldWorkdir: '工作目录',
  fieldWorkdirHint: '留空 = 继承调用方',
  fieldAllowWrite: '允许改文件',
  fieldAllowWriteHint: '关掉 = 只许复审，不许动手',
  fieldEnabled: '启用',
  fieldEnabledHint: '关掉 = 只保存不上场',
  modelFollowCaller: '跟随调用方会话的模型',
  modelPickPlaceholder: '先选 provider',
  modelEmptyHint: '没读到模型清单，这一项暂时只有「跟随调用方」可选{error}',
  fieldReviewMode: '把关方式',
  fieldReviewModeHint: '可拦 = 下一次改动型调用前拦；仅提醒 = 把结论投回会话',
  reviewModeGate: '可拦（跨步生效）',
  reviewModeAsync: '仅提醒（投回会话）',
  fieldTrigger: '自动出场',
  fieldTriggerHint: '只手动 = 不自动复审；全域自检 = 所有会话回合结束都判；白名单 = 只判列出的会话。在输入框 @ 专家名可随时召唤，不受这一项限制',
  triggerManual: '只手动调用',
  triggerIdle: '全域自检',
  triggerWhitelist: '白名单会话',
  fieldFallback: '兜底模型',
  fieldFallbackHint: '专家没指定模型、调用方也问不出模型时用它（生成人设、模型直答）',

  // 判据
  criteriaTitle: '判据',
  criteriaEmpty: '还没有判据：保存时会由模型从你写的职责里拆出来。',
  rawDutyHint: '你输入的原文（{count} 字）已保留为分析依据。',

  // 记忆
  memoryTitle: '记忆',
  memoryEmpty: '还没有记忆。问它的时候会带上这里的内容。',
  memoryAdd: '记住一条',
  memoryPlaceholder: '要被反复用到的事实或判据',
  memoryForget: '忘掉',
  memoryKind: '类型',

  // 审阅台
  ledgerTitle: '审阅台',
  ledgerHint: '各专家的复审结论汇总，最新在前。',
  ledgerEmpty: '还没有复审结论。',
  ledgerNormal: '专家',
  ledgerError: '失败',
  ledgerRefresh: '刷新',

  // 会话
  sessionLabel: '会话',
  sessionNone: '尚未建立',
  sessionHint: '专家第一次被问到时建会话；之后一直被复用。',

  // 提示
  created: '已建好，它的会话也起来了。',
  updated: '已保存。',
  removed: '已解雇。它的记忆一并删除，会话日志仍留在 DSH 里。',
  confirmRemove: '解雇后它的记忆会一起删掉（会话日志保留）。确定吗？',
  reanalyze: '重新分析职责',
  exportPreset: '复制预设片段',
  exported: '已复制预设片段到剪贴板。',
  exportFailed: '复制失败，请检查浏览器剪贴板权限。',
};

/** English. */
export const en = {
  tab: 'Experts',

  mentionGroup: 'Persistent experts',

  listTitle: 'Persistent Experts',
  listEmpty: 'No experts yet. Each expert owns its own session and cross-session memory.',
  loadFailed: 'Failed to load: {error}',
  retry: 'Retry',
  create: 'New expert',
  edit: 'Edit',
  remove: 'Dismiss',
  cancel: 'Cancel',
  save: 'Save',
  saving: 'Saving…',
  working: 'Working…',

  formTitleCreate: 'New expert',
  formTitleEdit: 'Edit expert',
  fieldName: 'Name',
  fieldNameHint: 'Display name, 1–24 characters',
  fieldId: 'Id',
  fieldIdHint: 'Lowercase letters, digits, hyphens; cannot change after creation',
  fieldDuty: 'Duty and criteria',
  fieldDutyHint: 'What it owns and how it judges. The model turns this into a persona on save.',
  fieldModel: 'Model',
  fieldModelHint: 'Leave empty to follow the calling session',
  fieldEffort: 'Reasoning effort',
  fieldEffortHint: 'Leave on model default to follow the model default',
  fieldEffortEmpty: 'This model exposes no selectable efforts; model default only',
  effortLoading: 'Loading efforts…',
  effortDefault: 'Model default',
  fieldPreset: 'Persona preset',
  fieldPresetHint: 'The generic preset that decides which tools it gets',
  fieldWorkdir: 'Working directory',
  fieldWorkdirHint: 'Leave empty to inherit from the caller',
  fieldAllowWrite: 'May change files',
  fieldAllowWriteHint: 'Off means review only, no hands on the repo',
  fieldEnabled: 'Enabled',
  fieldEnabledHint: 'Off keeps it saved but off stage',
  modelFollowCaller: 'Follow the calling session model',
  modelPickPlaceholder: 'Pick a provider first',
  modelEmptyHint: 'Model list unavailable; only "follow caller" is selectable{error}',
  fieldReviewMode: 'Enforcement',
  fieldReviewModeHint: 'Block = deny the next mutating call; Notify = post the verdict back',
  reviewModeGate: 'Block (next step)',
  reviewModeAsync: 'Notify only',
  fieldTrigger: 'Auto trigger',
  fieldTriggerHint: 'Manual = never auto-review; Idle = judge every session; Whitelist = only listed sessions. @ the expert name in the composer to summon it at any time',
  triggerManual: 'Manual only',
  triggerIdle: 'All sessions',
  triggerWhitelist: 'Whitelisted sessions',
  fieldFallback: 'Fallback model',
  fieldFallbackHint: 'Used when neither the expert nor the caller has a model',

  // Criteria
  criteriaTitle: 'Criteria',
  criteriaEmpty: 'No criteria yet: the model derives them from your duty text on save.',
  rawDutyHint: 'Your original text ({count} chars) is kept as the analysis source.',

  memoryTitle: 'Memory',
  memoryEmpty: 'No memory yet. What it remembers is fed to it on every question.',
  memoryAdd: 'Remember this',
  memoryPlaceholder: 'A fact or criterion worth reusing',
  memoryForget: 'Forget',
  memoryKind: 'Kind',


  // Ledger
  ledgerTitle: 'Review ledger',
  ledgerHint: 'Review verdicts across all experts, newest first.',
  ledgerEmpty: 'No review verdicts yet.',
  ledgerNormal: 'Expert',
  ledgerError: 'Failed',
  ledgerRefresh: 'Refresh',

  sessionLabel: 'Session',
  sessionNone: 'Not created yet',
  sessionHint: 'A session is created the first time it is asked, then reused.',

  created: 'Created, and its session is live.',
  updated: 'Saved.',
  removed: 'Dismissed. Its memory is gone; the session log stays in DSH.',
  confirmRemove: 'Dismissing deletes its memory (the session log is kept). Continue?',
  reanalyze: 'Re-analyze duty',
  exportPreset: 'Copy preset snippet',
  exported: 'Preset snippet copied to clipboard.',
  exportFailed: 'Copy failed; check clipboard permission.',
};
