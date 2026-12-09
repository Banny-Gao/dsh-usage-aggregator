// src/host/features/sync/git.js
//
// 跑 git。
//
// 只走 shared/cmd.js 的 runProcess：它负责在 Windows 上解析 PATH / PATHEXT、
// 把 .cmd 垫片交给 cmd.exe、并挡住参数里的 CR/LF 注入。这里再手搓一遍 spawn
// 等于把那几个坑重新踩一次。
//
// 三条约定：
//   · 所有命令都带 `GIT_TERMINAL_PROMPT=0` —— 需要凭据时**立刻失败**，
//     不要让 Host 里的一个 Promise 挂在那里等一个永远不会出现的输入；
//   · 非零退出**不抛异常**，把 stdout/stderr 原样交给上层决定怎么说话；
//   · 永远不用 `git checkout --` / `reset --hard`：那是用户数据的兜底，不能由工具替人决定。

import { unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runProcess } from '../../shared/cmd.js';

/** git 命令默认超时（毫秒）。clone/push 走网络，给得比本地命令宽。 */
const DEFAULT_TIMEOUT_MS = 120000;

/**
 * 跑一条 git 命令。
 *
 * @param {string[]} args 参数。
 * @param {{cwd?: string, timeoutMs?: number}} [options] 选项。
 * @returns {Promise<{ok: boolean, code: number|null, stdout: string, stderr: string, missing: boolean}>} 结果。
 */
export function git(args, options = {}) {
  return runProcess('git', args, {
    cwd: options.cwd,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    env: {
      GIT_TERMINAL_PROMPT: '0',
      // 关掉 pager：Output 要的是文本，不是一屏分页器。
      GIT_PAGER: 'cat',
      LC_ALL: 'C',
    },
  });
}

/**
 * 目录是否是一个 git 工作区。
 *
 * @param {string} dir 目录。
 * @returns {Promise<boolean>} 是否工作区。
 */
export async function isRepo(dir) {
  const result = await git(['rev-parse', '--is-inside-work-tree'], { cwd: dir, timeoutMs: 10000 });
  return result.ok && result.stdout.trim() === 'true';
}

/**
 * 克隆仓库。
 *
 * @param {string} url 远端地址。
 * @param {string} dir 目标目录。
 * @param {string} branch 分支。
 * @returns {Promise<{ok: boolean, error: string}>} 结果。
 */
export async function clone(url, dir, branch) {
  const args = ['clone', '--branch', branch, '--single-branch', url, dir];
  const result = await git(args);
  if (result.ok) return { ok: true, error: '' };
  if (result.missing) return { ok: false, error: '本机找不到 git 命令，请先安装 git' };
  return { ok: false, error: firstLine(result.stderr) || 'git clone 失败' };
}

/**
 * 取远端最新。
 *
 * @param {string} dir 工作区。
 * @param {string} remote 远端名。
 * @param {string} branch 分支。
 * @returns {Promise<{ok: boolean, error: string}>} 结果。
 */
export async function fetch(dir, remote, branch) {
  const result = await git(['fetch', '--prune', remote, branch], { cwd: dir });
  if (result.ok) return { ok: true, error: '' };
  return { ok: false, error: firstLine(result.stderr) || 'git fetch 失败' };
}

/**
 * 把远端分支并进来。
 *
 * 冲突时**不解决**：中止合并、把冲突文件清单交回上层。自动解冲突等于替用户
 * 决定「哪一份历史是真的」，那是不可恢复的决定。
 *
 * @param {string} dir 工作区。
 * @param {string} ref 远端引用（例如 origin/main）。
 * @returns {Promise<{ok: boolean, conflicts: string[], error: string}>} 结果。
 */
export async function merge(dir, ref) {
  // ⚠️ 只传 merge 认识的开关：`--no-rebase` 是 git pull 的，merge 会直接
  //    `error: unknown option 'no-rebase'`。曾经这么写过一次，纯函数自检抓不到，
  //    只有真在 git 上跑一遍才暴露（见 scripts/sync-smoke.mjs）。
  const result = await git(['merge', '--no-edit', ref], { cwd: dir });
  if (result.ok) return { ok: true, conflicts: [], error: '' };
  const listed = await git(['diff', '--name-only', '--diff-filter=U'], { cwd: dir, timeoutMs: 20000 });
  const conflicts = listed.ok
    ? listed.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '')
    : [];
  return { ok: false, conflicts: conflicts, error: firstLine(result.stderr) || 'git merge 失败' };
}

/**
 * 中止一次合并（冲突后把工作区还原到合并前）。
 *
 * @param {string} dir 工作区。
 * @returns {Promise<void>} 完成。
 */
export async function abortMerge(dir) {
  await git(['merge', '--abort'], { cwd: dir, timeoutMs: 20000 });
}

/**
 * 工作区里有哪些改动（已跟踪 + 未跟踪）。
 *
 * @param {string} dir 工作区。
 * @returns {Promise<{ok: boolean, files: string[], error: string}>} 结果。
 */
export async function status(dir) {
  const result = await git(['status', '--porcelain'], { cwd: dir, timeoutMs: 30000 });
  if (!result.ok) return { ok: false, files: [], error: firstLine(result.stderr) || 'git status 失败' };
  const files = result.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  return { ok: true, files: files, error: '' };
}

/**
 * 与远端分支的差距。
 *
 * @param {string} dir 工作区。
 * @param {string} ref 远端引用。
 * @returns {Promise<{ahead: number, behind: number}>} 本地领先 / 落后的提交数。
 */
export async function divergence(dir, ref) {
  const result = await git(['rev-list', '--count', '--left-right', `${ref}...HEAD`], { cwd: dir, timeoutMs: 20000 });
  if (!result.ok) return { ahead: 0, behind: 0 };
  const parts = result.stdout.trim().split(/\s+/);
  const behind = Number.parseInt(parts[0] ?? '0', 10);
  const ahead = Number.parseInt(parts[1] ?? '0', 10);
  return {
    ahead: Number.isFinite(ahead) ? ahead : 0,
    behind: Number.isFinite(behind) ? behind : 0,
  };
}

/**
 * 暂存全部改动。
 *
 * @param {string} dir 工作区。
 * @returns {Promise<{ok: boolean, error: string}>} 结果。
 */
export async function addAll(dir) {
  const result = await git(['add', '-A'], { cwd: dir, timeoutMs: 60000 });
  return result.ok ? { ok: true, error: '' } : { ok: false, error: firstLine(result.stderr) || 'git add 失败' };
}

/**
 * 提交。
 *
 * @param {string} dir 工作区。
 * @param {string} message 提交信息。
 * @returns {Promise<{ok: boolean, error: string}>} 结果。
 */
export async function commit(dir, message) {
  const result = await git(['commit', '-m', message], { cwd: dir, timeoutMs: 60000 });
  return result.ok ? { ok: true, error: '' } : { ok: false, error: firstLine(result.stderr) || 'git commit 失败' };
}

/**
 * 把一个 blob 直接写进对象库，返回它的 sha。
 *
 * 用在哪里：本次导出里清洗过的快照文件。它们已经在内存里变成干净的了，但磁盘上
 * 那份还要等写回成功才算 —— 这里绕开工作区，让提交里的内容一定是清洗后的版本。
 *
 * 走临时文件而不是 stdin：runProcess 没有给子进程喂输入的通道，而快照里可能有几个
 * MB 的会话日志，不适合塞进命令行。
 *
 * @param {string} dir 仓库。
 * @param {Buffer} content 内容。
 * @returns {Promise<{ok: boolean, sha: string, error: string}>} 结果。
 */
export async function hashObjectWrite(dir, content) {
  let temp;
  try {
    temp = join(tmpdir(), 'dsh-sync-blob-' + randomUUID());
    writeFileSync(temp, content, { mode: 0o600 });
  } catch (error) {
    return { ok: false, sha: '', error: String(error?.message ?? error) };
  }
  let result;
  try {
    result = await git(['hash-object', '-w', temp], { cwd: dir, timeoutMs: 60000 });
  } finally {
    try { unlinkSync(temp); } catch { /* 临时文件清不掉不影响结果 */ }
  }
  const sha = result.stdout.trim();
  if (!result.ok || sha === '') return { ok: false, sha: '', error: result.stderr || 'git hash-object 失败' };
  return { ok: true, sha: sha, error: '' };
}

/**
 * 索引里某个路径的文件模式（100644 / 100755）。
 *
 * 拿不到时按普通文件处理：快照里的内容本来就都是普通文件。
 *
 * @param {string} dir 仓库。
 * @param {string} rel 相对路径。
 * @returns {Promise<string>} 模式。
 */
export async function fileMode(dir, rel) {
  const result = await git(['ls-files', '--stage', '--', rel], { cwd: dir, timeoutMs: 20000 });
  const mode = result.ok ? (result.stdout.split(' ')[0] ?? '') : '';
  return /^[0-9]{6}$/.test(mode) ? mode : '100644';
}

/**
 * 把（模式, blob sha）写进索引，不动工作区。
 *
 * @param {string} dir 仓库。
 * @param {string} mode 模式。
 * @param {string} sha blob sha。
 * @param {string} rel 相对路径。
 * @returns {Promise<{ok: boolean, error: string}>} 结果。
 */
export async function updateIndex(dir, mode, sha, rel) {
  const result = await git(['update-index', '--add', '--cacheinfo', `${mode},${sha},${rel}`], { cwd: dir, timeoutMs: 20000 });
  return { ok: result.ok, error: result.ok ? '' : result.stderr };
}

/**
 * 推送。
 *
 * @param {string} dir 工作区。
 * @param {string} remote 远端名。
 * @param {string} branch 分支。
 * @returns {Promise<{ok: boolean, error: string}>} 结果。
 */
export async function push(dir, remote, branch) {
  const result = await git(['push', '-u', remote, branch], { cwd: dir });
  if (result.ok) return { ok: true, error: '' };
  return { ok: false, error: firstLine(result.stderr) || 'git push 失败' };
}

/**
 * 当前 HEAD 的短提交号与标题。
 *
 * @param {string} dir 工作区。
 * @returns {Promise<{sha: string, subject: string}>} 提交信息。
 */
export async function head(dir) {
  const result = await git(['log', '-1', '--pretty=%h%x09%s'], { cwd: dir, timeoutMs: 20000 });
  if (!result.ok) return { sha: '', subject: '' };
  const [sha, subject = ''] = result.stdout.trim().split('\t');
  return { sha: sha ?? '', subject: subject };
}

/**
 * 当前分支名。
 *
 * @param {string} dir 工作区。
 * @returns {Promise<string>} 分支名（游离头时返回空串）。
 */
export async function currentBranch(dir) {
  const result = await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir, timeoutMs: 10000 });
  if (!result.ok) return '';
  const name = result.stdout.trim();
  return name === 'HEAD' ? '' : name;
}

/**
 * 远端地址。
 *
 * @param {string} dir 工作区。
 * @param {string} remote 远端名。
 * @returns {Promise<string>} 地址（没有就空串）。
 */
export async function remoteUrl(dir, remote) {
  const result = await git(['remote', 'get-url', remote], { cwd: dir, timeoutMs: 10000 });
  return result.ok ? result.stdout.trim() : '';
}

/**
 * 取 stderr 的第一行 —— 面板上一行话就够，全文进日志。
 *
 * @param {string} text 原始输出。
 * @returns {string} 第一行。
 */
function firstLine(text) {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (trimmed === '') return '';
  return trimmed.split('\n')[0].trim();
}