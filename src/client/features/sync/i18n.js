// src/client/features/sync/i18n.js
//
// 「DS Bot 同步」功能的文案。
//
// 命名空间 pcSync：新功能，取一个不会与既有包撞的名字（改它 = 用户已保存的
// 语言偏好对不上，所以定了就别动）。

/** locale 命名空间。 */
export const NS = 'pcSync';

export const zh = {
  title: '同步',
  intro: '把本机的 Bot 团队与历史同步到远端 git 仓库，或把远端内容拉回本机。导出会跳过全部凭证，并在提交前扫一遍历史正文；还原只写历史。一键同步会带上历史与团队定义（Bot / 群，按并集合并，本机删掉的不会回写远端）；整份 state.json、工作区清单、插件清单不上传。',

  // 状态
  repo: '仓库',
  repoPath: '工作副本',
  branchLabel: '分支',
  headLabel: '最近提交',
  divergence: '领先 {ahead} / 落后 {behind}',
  changes: '未提交改动 {count} 项',
  noChanges: '工作副本干净',
  notCloned: '还没克隆',
  lastRun: '上次同步：{at}',
  neverRun: '还没有同步过',
  syncState: '状态',

  // 表单
  formTitle: '仓库设置',
  repoUrlLabel: '远端仓库地址',
  repoUrlHint: '例如 git@github.com:you/ds-bot-history.git；留空则无法首次克隆',
  branchInput: '分支',
  localPathLabel: '工作副本路径',
  localPathHint: '留空则用插件数据目录下的 sync/repo',
  machineLabel: '机器标识',
  machineHint: '写进提交信息，留空用主机名',
  save: '保存设置',
  saved: '设置已保存',

  // 历史范围
  historyTitle: '同步范围',
  historyHint: '一键同步导出勾选类别里的历史，外加团队定义（Bot / 群）；整份 state.json / workspace.json / 插件清单不上传。凭证永远不进仓库。',
  historySessions: '会话历史',
  historyLedger: '群聊账本',
  historyMemory: 'Bot 记忆',
  historyAttachments: '附件',
  historyPromptLibrary: '提示词库',
  historyProfileConfig: '插件配置（不进一键同步）',

  // 范围（保留期 + 群 / Bot）
  scopeTitle: '保留期与群 / Bot',
  scopeHint: '这两项是压体积的两个旋钮：会话历史是仓库的大头（全开往往传不上去）。保留期按时间裁，会话按创建时刻、账本按记录时刻；勾选群 / Bot 后只同步它们相关的历史。',
  retentionLabel: '历史保留期',
  retention7: '最近 7 天',
  retention30: '最近 30 天',
  retention90: '最近 90 天',
  retentionAll: '不限（全部历史）',
  groupsLabel: '群',
  botsLabel: 'Bot',
  scopeEmpty: '（本机没有可同步的群 / Bot）',
  scopeAllHint: '当前没有勾选任何群或 Bot = 全部同步。',
  scopePickedHint: '只同步勾选的群与 Bot；范围变小后，仓库里不再需要的文件会在下一次同步时删掉。',

  // 维护
  maintenanceTitle: '仓库维护',
  maintenanceHint: '会话是追加写的，每同步一次就在历史里多留一份全量快照，仓库只会越来越大。重建把整段历史压成一次提交并强推远端，体积能立刻降下来。',
  repoSize: '仓库历史体积 {size}',
  repoLoose: '其中松散对象 {size}',
  rebuild: '重建仓库历史',
  rebuildConfirm: '确认重建（会强推远端）',
  rebuildCancel: '取消',
  rebuildBackup: '在远端留一个 archive/ 备份分支（留着备份远端体积不会变小，关掉才会真正瘦身）',

  // 路径映射
  pathTitle: '路径映射',
  pathHint: '会话头里记的是源机器的工作目录。跨系统还原（mac ↔ Windows）必须配好映射，否则会话会按原路径写入，DSH 找不到它。',
  pathFrom: '源路径',
  pathTo: '本机路径',
  pathAdd: '加一条',
  pathRemove: '删除',
  pathEmpty: '还没有映射。点「自动分析」，插件会读仓库里会话记录的工作目录推出映射；同一台机器上同步通常不需要配。',

  // 路径分析（由 Agent / 按钮触发，不靠人填）
  pathAnalyze: '自动分析',
  pathAnalyzing: '正在分析…',
  pathApply: '应用分析结果',
  pathProposal: '分析结果',
  pathProposalHint: '规则从仓库里会话记录的工作目录推出：只换「用户根」（家目录 / 盘符 / 用户名），后面的项目结构保持不变，所以一条规则覆盖几十个会话。',
  pathRuleEffect: '影响 {count} 个会话',
  pathConfidenceExists: '目标路径已存在',
  pathConfidenceDerived: '按用户根推导',
  pathLocal: '{count} 个会话的工作目录本机已存在，不需要映射',
  pathUnmatched: '{count} 个会话推断不出本机路径，会按原路径写入',
  pathNoNeed: '本机路径已经对得上，不需要映射。',
  pathNeedRepo: '还没有工作副本：先同步一次（会克隆仓库），再分析路径。',
  pathAnalyzeFailed: '分析失败：{error}',
  pathApplied: '映射已保存',
  pathManual: '手工补充（自动分析覆盖不到时）',

  // 动作
  run: '一键同步',
  running: '正在同步…',
  runHint: '拉取远端 → 导出本机 → 有变更就提交推送 → 还原历史到本机',
  stageRepo: '准备仓库',
  stagePull: '拉取远端',
  stageExport: '导出本机',
  stagePush: '提交并推送',
  stageRebuild: '重建历史',
  stageApply: '还原到本机',
  stageDone: '完成',
  stageFailed: '失败',

  // 结果
  doneOk: '同步完成。',
  doneFail: '同步失败：{error}',
  needRestart: '还原的历史要重启 DSH 之后才会出现在会话列表里。',
  configHint: '团队按「定义」合并，不搬整份 state.json：本机删掉的 Bot / 群不会回写远端，远端新增的会在同步时收下，两边都改过的保留本机并报出冲突。合并结果在 Host 运行期间先暂存，重启 DSH 时应用。',
  notEnabled: '同步已关闭：先在下面打开总开关。',
  enabledLabel: '启用同步',

  // 错误
  loadFailed: '读取同步状态失败：{error}',
  saveFailed: '保存失败：{error}',
  startFailed: '启动同步失败：{error}',
  busyElsewhere: '已经有一次同步在进行中。',

  // 兜底
  empty: '没有可显示的内容。',
};

export const en = {
  title: 'Sync',
  intro: 'Sync this machine\'s Bot team config and history to a remote git repository, or pull the remote copy back. Exports skip every credential and scan history text before committing; restores write history only — team config is export-only by design.',

  repo: 'Repository',
  repoPath: 'Working copy',
  branchLabel: 'Branch',
  headLabel: 'Last commit',
  divergence: '{ahead} ahead / {behind} behind',
  changes: '{count} uncommitted change(s)',
  noChanges: 'Working copy clean',
  notCloned: 'Not cloned yet',
  lastRun: 'Last sync: {at}',
  neverRun: 'Never synced',
  syncState: 'Status',

  formTitle: 'Repository settings',
  repoUrlLabel: 'Remote URL',
  repoUrlHint: 'e.g. git@github.com:you/ds-bot-history.git; required for the first clone',
  branchInput: 'Branch',
  localPathLabel: 'Working copy path',
  localPathHint: 'Leave empty to use sync/repo inside the plugin data directory',
  machineLabel: 'Machine label',
  machineHint: 'Written into the commit message; empty uses the hostname',
  save: 'Save settings',
  saved: 'Settings saved',

  historyTitle: 'What to sync',
  historyHint: 'Only checked categories are exported. Credentials (secrets.json / .credentials.yaml / MCP connectors) never enter the repository regardless of these switches.',
  historySessions: 'Session history',
  historyLedger: 'Group ledger',
  historyMemory: 'Bot memory',
  historyAttachments: 'Attachments',
  historyPromptLibrary: 'Prompt library',
  historyProfileConfig: 'Plugin config (export only)',

  scopeTitle: 'Retention and groups / bots',
  scopeHint: 'Two dials for size: session history is the bulk of the repository (syncing all of it often fails to push). Retention trims by time (sessions by creation time, ledgers by record time); picking groups / bots syncs only their history.',
  retentionLabel: 'Retention',
  retention7: 'Last 7 days',
  retention30: 'Last 30 days',
  retention90: 'Last 90 days',
  retentionAll: 'Unlimited (all history)',
  groupsLabel: 'Groups',
  botsLabel: 'Bots',
  scopeEmpty: '(no group / bot to sync on this machine)',
  scopeAllHint: 'Nothing picked = everything is synced.',
  scopePickedHint: 'Only the picked groups and bots are synced; files the repository no longer needs are removed on the next sync.',

  maintenanceTitle: 'Repository maintenance',
  maintenanceHint: 'Sessions are append-only, so every sync leaves another full snapshot in the history and the repository only grows. Rebuild squashes the history into a single commit and force-pushes it, which shrinks it right away.',
  repoSize: 'Repository history {size}',
  repoLoose: 'loose objects {size}',
  rebuild: 'Rebuild history',
  rebuildConfirm: 'Confirm rebuild (force-pushes the remote)',
  rebuildCancel: 'Cancel',
  rebuildBackup: 'Keep an archive/ backup branch on the remote (with a backup the remote stays big; only turning it off really shrinks it)',

  pathTitle: 'Path mapping',
  pathHint: 'Session headers record the source machine\'s working directory. Cross-OS restores (mac ↔ Windows) need this mapping; without it sessions keep the source path and DSH will not find them.',
  pathFrom: 'Source path',
  pathTo: 'Local path',
  pathAdd: 'Add row',
  pathRemove: 'Remove',
  pathEmpty: 'No mapping yet. Hit "Analyze" to derive it from the working directories recorded in the repository; same-machine syncs usually need none.',

  pathAnalyze: 'Analyze',
  pathAnalyzing: 'Analyzing…',
  pathApply: 'Apply result',
  pathProposal: 'Analysis result',
  pathProposalHint: 'Rules are derived from the working directories recorded in the repository: only the user root (home directory / drive / username) is swapped, so one rule covers dozens of sessions.',
  pathRuleEffect: '{count} session(s)',
  pathConfidenceExists: 'target path exists',
  pathConfidenceDerived: 'derived from user root',
  pathLocal: '{count} session(s) already point at existing local paths',
  pathUnmatched: '{count} session(s) cannot be mapped and keep their original path',
  pathNoNeed: 'Local paths already line up; no mapping needed.',
  pathNeedRepo: 'No working copy yet: sync once (it clones the repo) then analyze.',
  pathAnalyzeFailed: 'Analysis failed: {error}',
  pathApplied: 'Mapping saved',
  pathManual: 'Manual override (when analysis cannot cover a case)',

  run: 'Sync now',
  running: 'Syncing…',
  runHint: 'Pull remote → export local → commit and push if changed → restore history locally',
  stageRepo: 'Prepare repository',
  stagePull: 'Pull remote',
  stageExport: 'Export local',
  stagePush: 'Commit and push',
  stageRebuild: 'Rebuild history',
  stageApply: 'Restore locally',
  stageDone: 'Done',
  stageFailed: 'Failed',

  doneOk: 'Sync finished.',
  doneFail: 'Sync failed: {error}',
  needRestart: 'Restored history appears in the session list after a DSH restart.',
  configHint: 'Team config (state.json) is exported but never restored: while the host runs it is an in-memory copy and would be overwritten. To pull another machine\'s config, run apply once after DSH stops.',
  notEnabled: 'Sync is off: enable it below first.',
  enabledLabel: 'Enable sync',

  loadFailed: 'Failed to read sync status: {error}',
  saveFailed: 'Save failed: {error}',
  startFailed: 'Failed to start sync: {error}',
  busyElsewhere: 'Another sync is already running.',

  empty: 'Nothing to show.',
};