// src/host/features/sync/tool.js
//
// Agent 入口：dsbot_sync。
//
// 为什么是一个工具而不是五个：这五个动作共用同一份设置、同一个仓库、同一条
// 执行链（见 ops.js），摊成五个工具只会让模型在「该点哪个」上多花 token。
// 一个工具 + 一个 action 参数，语义边界反而更清楚。
//
// 为什么 run 要在工具里等：一键同步的用户预期是「说完就完事」；把任务丢到后台
// 让模型自己轮询，等于把进度条塞进对话里，还要多花几轮 token。wait 有上限，
// 超时就把当前任务快照如实交回去，不假装成功。

/** 工具等一次同步最多等多久（毫秒）。超时就返回进行中的快照。 */
const WAIT_TIMEOUT_MS = 240000;

/** 轮询间隔（毫秒）。 */
const POLL_INTERVAL_MS = 800;

/** 各动作的中文名（回执里用）。 */
const ACTION_LABEL = Object.freeze({
  run: '一键同步',
  pull: '拉取远端',
  push: '导出并推送',
  export: '只导出到本地仓库',
  apply: '从仓库还原到本机',
  rebuild: '重建仓库历史',
  scope: '同步范围',
  status: '查看同步状态',
});

/**
 * 造 dsbot_sync 工具。
 *
 * @param {{ops: object}} deps 依赖。
 * @returns {object} ToolDefinition。
 */
export function createSyncTool(deps) {
  const ops = deps.ops;
  return {
    name: 'dsbot_sync',
    description: [
      '同步本机 DSH / DS Bot 的配置与历史到远端 git 仓库，或把远端内容拉回本机。',
      'action=run 就是「一键同步」：拉取远端 → 导出本机快照 → 有变更就提交推送 → 还原历史到本机。',
      '一键同步带历史 + 团队定义（Bot / 群）：团队按并集与基线做三方合并，本机删掉的不会回写远端，',
      '远端新增的会被收下，两边改过的保留本机并报冲突；整份 state.json 与插件清单不上传。',
      '导出会跳过全部凭证（secrets.json、.credentials.yaml、MCP 连接器里的 Key），并清空 state.json 里的 IM token；',
      '提交前还会扫一遍历史正文，发现疑似 Key 就整次中止，不提交也不推送。',
      '还原只写历史（会话、群聊账本、Bot 记忆、附件、提示词库）；团队配置 state.json 只导出不还原 ——',
      '它在 Host 运行期间是内存副本，写下去会被覆盖，要拉配置得等 Host 停止后再做。',
      '会话按事件流比较：本机较新的不会被仓库覆盖、仓库较新的会被还原；',
      '两边各自续写过同一个会话（真打架）时，按「谁最后发言保留谁的」：最后一条事件更晚的那份整份留下，',
      '早的那份先备份到 sync/trash 再被覆盖；导出与还原同一口径，所以两台机器会收敛到同一份；',
      '群聊账本与 Bot 记忆流水同样按「谁更长谁新」判定，两边各自追加过就按时间并成一份，谁都不会丢记录；',
      '任何覆盖前会先把本机旧会话备份到 sync/trash。',
      '账本/记忆写进磁盘后，DS Bot 要重启才会重新读盘（它把账本整个缓存在内存里）。',
      'action=paths 用于**推导并写入路径映射**：读仓库里每个会话头记的源机器工作目录，',
      '对照本机真实目录算出「用户根 → 用户根」的映射并落盘。跨系统还原会话时必须有它，',
      '用户问「历史里项目路径对不上 / 会话找不到工作目录」时用它，不要让用户手填。',
      'action=scope 用于**看与改同步范围**：列出本机可选的群与 Bot，并可同时写入保留期（retentionDays，天；0 = 不限）',
      '与所选群 / Bot（groups / bots 传 id 数组）。仓库传不上去、越攒越大时，先用 action=scope 缩小范围或缩短保留期。',
      'action=rebuild 用于**把仓库历史压成一次提交**：会话是追加写的，每同步一次就多一份全量快照，',
      '历史攒大了既传得慢又占空间；重建会强推远端（默认先在远端留一个 archive/ 备份分支）。',
      '用户说「同步一下 dsbot / 把历史和配置同步到另一台 / 拉一下远端历史」时用它。',
      '只是看看状态就用 action=status，不要为了看一眼就跑 run。',
    ].join(''),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'run', 'pull', 'push', 'export', 'apply', 'paths', 'scope', 'rebuild'],
          description: '要做什么。默认 status（只看不动）。',
        },
        retentionDays: {
          type: 'number',
          description: '历史保留期（天）：只同步最近这么多天的历史，0 = 不限。只在 action=scope 时生效。',
        },
        groups: {
          type: 'array',
          items: { type: 'string' },
          description: '只同步这些群（id 形如 session-<uuid>）；空数组 = 全部。只在 action=scope 时生效。',
        },
        bots: {
          type: 'array',
          items: { type: 'string' },
          description: '只同步这些 Bot（id 形如 session-<uuid>）；空数组 = 全部。只在 action=scope 时生效。',
        },
        backupRemote: {
          type: 'boolean',
          description: 'action=rebuild 时是否在远端留一个 archive/ 备份分支（默认 true）。',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
        },
      },
      render(_args, value) {
        const payload = value !== null && typeof value === 'object' ? value : {};
        return [{ type: 'text', text: typeof payload.text === 'string' ? payload.text : JSON.stringify(payload, null, 2) }];
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const input = args !== null && typeof args === 'object' ? args : {};
      const action = typeof input.action === 'string' ? input.action : 'status';
      // 工具是从会话里调用的：当前会话的文件正被 Host 开着，还原绝不能碰它。
      const currentSessionId = typeof exec?.agent?.session?.id === 'string' ? exec.agent.session.id : '';
      if (action === 'status') {
        const overview = await ops.status();
        return { ok: true, text: describeStatus(overview) };
      }

      if (action === 'paths') {
        const analysis = await ops.analyzePaths();
        if (analysis.ok !== true) return { ok: false, error: analysis.error, text: `路径分析失败：${analysis.error}` };
        if (analysis.rules.length === 0 && analysis.unmatched.length === 0) {
          return { ok: true, text: `分析完 ${analysis.sourceCount} 个会话：本机路径已经对得上，不需要映射。` };
        }
        await ops.applyPathMap(analysis.merged);
        return { ok: true, text: describePaths(analysis) };
      }

      if (action === 'scope') {
        const patch = {};
        if (typeof input.retentionDays === 'number') patch.retentionDays = input.retentionDays;
        if (Array.isArray(input.groups)) patch.groups = input.groups;
        if (Array.isArray(input.bots)) patch.bots = input.bots;
        if (Object.keys(patch).length > 0) await ops.saveSettings(patch);
        const options = await ops.scopeOptions();
        return { ok: true, text: describeScope(options) };
      }

      const started = await ops.start(action, {
        currentSessionId: currentSessionId,
        backupRemote: input.backupRemote !== false,
      });
      if (started.ok !== true) return { ok: false, error: started.error, text: `同步没能开始：${started.error}` };

      const finished = await waitForJob(ops);
      return {
        ok: finished.running !== true && finished.error === '',
        text: describeJob(finished, action),
      };
    },
  };
}

/**
 * 等任务结束（或有上限地等）。
 *
 * @param {object} ops 门面。
 * @returns {Promise<object>} 任务快照。
 */
async function waitForJob(ops) {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  for (;;) {
    const current = ops.job();
    if (current === null || current.running !== true) return current ?? { action: '', stages: [], error: '' };
    if (Date.now() >= deadline) return current;
    await new Promise((resolve) => {
      setTimeout(resolve, POLL_INTERVAL_MS);
    });
  }
}

/**
 * 把任务结果说成人话。
 *
 * @param {object} job 任务快照。
 * @param {string} action 动作。
 * @returns {string} 回执。
 */
function describeJob(job, action) {
  const label = ACTION_LABEL[action] ?? action;
  const lines = [];
  if (job.running === true) {
    lines.push(`${label}还在进行中（当前阶段：${job.stage}），稍后再问一次状态即可。`);
  } else if (job.error !== '' && job.error !== undefined) {
    lines.push(`${label}失败：${job.error}`);
  } else {
    lines.push(`${label}完成。`);
  }
  for (const stage of Array.isArray(job.stages) ? job.stages : []) {
    const mark = stage.ok === true ? '✓' : '✗';
    lines.push(`  ${mark} ${stage.stage}：${stage.detail}`);
  }
  if (action === 'run' || action === 'apply') {
    lines.push('还原到本机的历史需要重启 DSH 才会在会话列表里刷新。');
  }
  if (action === 'run' || action === 'pull') {
    lines.push('团队配置（state.json）按设计只导出不还原；要拉另一台机器的配置，等 DSH 停止后再执行一次 apply。');
  }
  return lines.join('\n');
}

/**
 * 把路径分析结果说成人话。
 *
 * @param {object} analysis ops.analyzePaths() 的结果。
 * @returns {string} 回执。
 */
function describePaths(analysis) {
  const lines = [];
  lines.push(`扫了 ${analysis.sourceCount} 个会话，推导出 ${analysis.rules.length} 条映射，已写入设置。`);
  for (const rule of analysis.rules) {
    const effect = rule.affected.length;
    const confidence = rule.confidence === 'exists' ? '目标路径已存在' : '按用户根推导';
    lines.push(`  · ${rule.from} → ${rule.to}（影响 ${effect} 个会话，${confidence}）`);
  }
  if (analysis.local.length > 0) {
    lines.push(`${analysis.local.length} 个会话的工作目录本机已经存在，不需要映射。`);
  }
  if (analysis.unmatched.length > 0) {
    lines.push(`${analysis.unmatched.length} 个会话的工作目录推断不出本机路径，会按原路径写入：`);
    for (const item of analysis.unmatched.slice(0, 5)) lines.push(`  · ${item}`);
    lines.push('这类路径需要用户确认目标目录后再补一条映射。');
  }
  lines.push('映射已落盘；下一次 apply（或一键同步）就会按它改写会话的工作目录。');
  return lines.join('\n');
}

/**
 * 把范围清单说成人话。
 *
 * @param {object} options ops.scopeOptions() 的结果。
 * @returns {string} 回执。
 */
function describeScope(options) {
  const lines = [];
  const days = typeof options.retentionDays === 'number' ? options.retentionDays : 0;
  lines.push(`历史保留期：${days > 0 ? `最近 ${days} 天` : '不限'}`);
  const rooms = Array.isArray(options.rooms) ? options.rooms : [];
  const bots = Array.isArray(options.bots) ? options.bots : [];
  const pickedGroups = new Set(Array.isArray(options.selectedGroups) ? options.selectedGroups : []);
  const pickedBots = new Set(Array.isArray(options.selectedBots) ? options.selectedBots : []);
  const all = pickedGroups.size === 0 && pickedBots.size === 0;
  lines.push(`群（${rooms.length} 个可选）：${all ? '全部同步' : `已选 ${pickedGroups.size} 个`}`);
  for (const room of rooms.slice(0, 20)) {
    const mark = all || pickedGroups.has(room.id) ? '✓' : '·';
    lines.push(`  ${mark} ${room.name}（${room.id}）· ${room.files} 个文件`);
  }
  lines.push(`Bot（${bots.length} 个可选）：${all ? '全部同步' : `已选 ${pickedBots.size} 个`}`);
  for (const bot of bots.slice(0, 20)) {
    const mark = all || pickedBots.has(bot.id) ? '✓' : '·';
    lines.push(`  ${mark} ${bot.name}（${bot.id}）· ${bot.files} 个文件`);
  }
  lines.push('范围与保留期只影响**导出的内容**；不勾选任何群 / Bot 就是全量同步。');
  return lines.join('\n');
}

/**
 * 把概览说成人话。
 *
 * @param {object} overview ops.status() 的结果。
 * @returns {string} 回执。
 */
function describeStatus(overview) {
  const lines = [];
  lines.push(overview.enabled === true ? '同步：已开启' : '同步：已关闭（先去设置里打开）');
  lines.push(`仓库：${overview.settings.repo === '' ? '（还没填远端地址）' : overview.settings.repo}`);
  lines.push(`工作副本：${overview.repoPath}${overview.exists === true ? '' : '（还没克隆）'}`);
  if (overview.exists === true) {
    lines.push(`分支：${overview.branch === '' ? '（游离头）' : overview.branch} · 与远端相比 领先 ${overview.ahead} / 落后 ${overview.behind}`);
    lines.push(`最近提交：${overview.head.sha === '' ? '（无）' : `${overview.head.sha} ${overview.head.subject}`}`);
    lines.push(`未提交改动：${overview.changeCount ?? 0} 项`);
    const size = overview.repoSize;
    if (size !== null && size !== undefined && typeof size.bytes === 'number' && size.bytes > 0) {
      lines.push(`仓库历史体积：${formatBytes(size.bytes)}（松散 ${formatBytes(size.loose)} / 已打包 ${formatBytes(size.packed)}）`);
      if (size.bytes > 200 * 1024 * 1024) {
        lines.push('历史已经很大：会话是追加写的，每同步一次就多一份全量快照。用 action=rebuild 压成一次提交能立刻瘦身。');
      }
    }
  }
  const history = overview.settings.history;
  const on = Object.keys(history).filter((key) => history[key] === true);
  lines.push(`同步范围：${on.length === 0 ? '（全关，导不出东西）' : on.join('、')}`);
  const days = typeof overview.settings.retentionDays === 'number' ? overview.settings.retentionDays : 0;
  lines.push(`保留期：${days > 0 ? `最近 ${days} 天` : '不限'}`);
  const groups = Array.isArray(overview.settings.groups) ? overview.settings.groups : [];
  const bots = Array.isArray(overview.settings.bots) ? overview.settings.bots : [];
  lines.push(`群 / Bot：${groups.length === 0 && bots.length === 0 ? '全部' : `群 ${groups.length} 个、Bot ${bots.length} 个`}`);
  if (Array.isArray(overview.settings.pathMap) && overview.settings.pathMap.length > 0) {
    lines.push(`路径映射：${overview.settings.pathMap.length} 条`);
  } else {
    lines.push('路径映射：未配置（跨系统还原会话时，工作目录会保持源机器的原路径）');
  }
  const lastRun = overview.lastRun;
  if (lastRun !== null && lastRun !== undefined) {
    lines.push(`上次同步：${lastRun.at}（${ACTION_LABEL[lastRun.action] ?? lastRun.action}）`);
  }
  const done = overview.job;
  if (done !== null && done !== undefined && done.running === true) {
    lines.push(`进行中：${ACTION_LABEL[done.action] ?? done.action} · ${done.stage}`);
  }
  return lines.join('\n');
}

/**
 * 把字节数说成人话（与 Host 侧 ops.formatBytes 同一套口径）。
 *
 * @param {number} bytes 字节数。
 * @returns {string} 例如「40.1 MiB」。
 */
function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}