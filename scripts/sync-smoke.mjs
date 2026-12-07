#!/usr/bin/env node
/**
 * scripts/sync-smoke.mjs
 *
 * 「DS Bot 同步」的端到端冒烟：临时 $DSH_HOME + 本地裸仓库，把整条链路真跑一遍
 * （node scripts/sync-smoke.mjs）。
 *
 * 为什么纯函数自检不够
 * ------------------
 * `git merge --no-edit --no-rebase` 这条命令写错过一次：`--no-rebase` 是 `git pull`
 * 的参数，`git merge` 不认，真机上直接 `error: unknown option 'no-rebase'`。
 * 当时的自检全是纯函数，一个都没红 —— 因为错误只存在于「命令真的交给 git」那一刻。
 * 所以这里必须有真 git、真文件、真提交。
 *
 * 覆盖：
 *   1. 首次同步：导出 → 提交 → 推送 → 还原，仓库与文件都对；
 *   2. 脱敏：state.json 里的 IM token 出仓库前清空，用量计数留着；
 *   3. 排除：secrets.json 不进仓库；
 *   4. 跨系统还原：会话目录名按映射后的 cwd 重建；
 *   5. 命中凭证：整次导出中止，**仓库一个字节都没被改**（不留待下次提交的雷）。
 *
 * 不碰网络（远端是一个本地裸仓库），不碰用户真实的 $DSH_HOME。
 */

import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';

import { createOps } from '../src/host/features/sync/ops.js';
import { projectSlug } from '../src/host/features/sync/session-file.js';

let passed = 0;
const failures = [];

/**
 * 一条断言。
 *
 * @param {string} label 说明。
 * @param {boolean} ok 是否成立。
 * @param {unknown} [detail] 失败细节。
 * @returns {void}
 */
function check(label, ok, detail) {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${label}`);
    return;
  }
  failures.push(label);
  console.log(`  ✗ ${label}${detail === undefined ? '' : `（${String(detail)}）`}`);
}

/**
 * 跑一条 git 命令。
 *
 * @param {string} cwd 工作目录。
 * @param {string[]} args 参数。
 * @returns {string} stdout。
 */
function git(cwd, args) {
  return execFileSync('git', args, { cwd: cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/**
 * 建一个假会话文件（zstd 多行 JSONL）。
 *
 * @param {string} cwd 会话记录的 cwd。
 * @returns {Buffer} 文件内容。
 */
function sessionFile(cwd) {
  const head = JSON.stringify({ type: 'session', version: 4, id: 'session-fake', cwd: cwd });
  return zstdCompressSync(Buffer.from(`${head}\n{"type":"message","seq":1,"text":"hello"}\n`, 'utf8'));
}

/**
 * 等一次任务跑完。
 *
 * @param {object} ops 门面。
 * @param {number} [timeoutMs] 上限。
 * @returns {Promise<object>} 任务快照。
 */
async function waitJob(ops, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = ops.job();
    if (job !== null && job.running !== true) return job;
    if (Date.now() > deadline) return job ?? { error: '超时' };
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
  }
}

const root = await mkdtemp(join(tmpdir(), 'dua-sync-smoke-'));

/**
 * 假会话记录的源 cwd：**故意选一个本机不存在的路径**。
 *
 * 为什么不用 ~/Desktop/work 这种真实路径：那样「本机已存在」这条分支会因为
 * 跑在谁的机器上而结果不同，测试就不确定了。选一个必然不存在的路径，才能
 * 稳定地验证「未命中映射 + 原路径不存在 → 报 unmatched」以及「有映射 → 换目录」。
 */
const SOURCE_CWD = '/opt/dua-smoke/Desktop/work';
const SOURCE_SLUG = projectSlug(SOURCE_CWD);
const dshHome = join(root, 'dsh');
const repoDir = join(root, 'work');
const bareDir = join(root, 'bare.git');

/**
 * 按给定设置造一个门面。
 *
 * @param {object} overrides 覆盖的默认设置。
 * @returns {object} 门面。
 */
function opsWith(overrides) {
  return createOps({
    env: { DSH_HOME: dshHome, DSH_PROFILE: 'web' },
    defaults: {
      enabled: true,
      repo: bareDir,
      localPath: repoDir,
      branch: 'main',
      remote: 'origin',
      machine: 'smoke-machine',
      history: { sessions: true, ledger: true, memory: true, attachments: true, promptLibrary: true, profileConfig: true },
      pathMap: [],
      ...overrides,
    },
    hostName: () => 'smoke-machine',
  });
}

try {
  /* ── 造环境 ── */
  console.log('→ 准备临时环境');
  await mkdir(join(dshHome, 'bot', 'ledger'), { recursive: true });
  await mkdir(join(dshHome, 'sessions', SOURCE_SLUG, 'session-fake'), { recursive: true });
  await mkdir(join(dshHome, 'attachments'), { recursive: true });
  await mkdir(join(dshHome, 'prompt-library'), { recursive: true });
  await mkdir(join(dshHome, 'storages'), { recursive: true });
  await mkdir(join(dshHome, 'profiles', 'web'), { recursive: true });

  const state = {
    version: 1,
    bots: { a: { name: '测试', tokens: 5 } },
    im: { connections: { im_1: { secrets: { token: 'REAL-IM-TOKEN-SHOULD-NOT-LEAK' } } } },
  };
  await writeFile(join(dshHome, 'bot', 'state.json'), JSON.stringify(state));
  await writeFile(join(dshHome, 'bot', 'secrets.json'), '{"version":1,"secrets":{}}');
  await writeFile(join(dshHome, 'bot', 'ledger', 'g1.jsonl'), '{"who":"User","text":"hi"}\n');
  await writeFile(
    join(dshHome, 'sessions', SOURCE_SLUG, 'session-fake', 'session.v4.jsonl.zstd'),
    sessionFile(SOURCE_CWD),
  );
  await writeFile(join(dshHome, 'attachments', 'a.txt'), 'attachment');
  await writeFile(join(dshHome, 'prompt-library', 'p.json'), '{"prompts":[]}');
  await writeFile(join(dshHome, 'storages', 'workspace.json'), '{"global":{}}');
  await writeFile(join(dshHome, 'profiles', 'web', 'cordis.patch.yml'), '[]\n');

  // 本地裸仓库 + 一份已有提交的工作副本（source 分支先有一份历史，才够模拟 merge）
  git(root, ['init', '--bare', '-b', 'main', bareDir]);
  await mkdir(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'smoke@example.com']);
  git(repoDir, ['config', 'user.name', 'smoke']);
  await writeFile(join(repoDir, 'README.md'), '# ds-bot-history\n');
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', 'init']);
  git(repoDir, ['remote', 'add', 'origin', bareDir]);
  git(repoDir, ['push', '-u', 'origin', 'main']);
  check('临时仓库准备完成', git(repoDir, ['rev-list', '--count', 'HEAD']) === '1');

  /* ── 第一次同步 ── */
  console.log('→ 一键同步（首次）');
  const ops = opsWith({ pathMap: [] });
  const started = await ops.start('run');
  check('任务能启动', started.ok === true, started.error);
  const job = await waitJob(ops);
  check('同步成功', job.error === '' || job.error === undefined, job.error);
  const stages = (job.stages ?? []).map((item) => `${item.stage}:${item.ok ? 'ok' : 'fail'}`);
  check('四个阶段都过', ['pull', 'export', 'push', 'apply'].every((name) => stages.includes(`${name}:ok`)), stages.join(','));

  const snapshotState = JSON.parse(await readFile(join(repoDir, 'home', 'bot', 'state.json'), 'utf8'));
  check('state.json 的 IM token 被清空', snapshotState.im.connections.im_1.secrets.token === '');
  check('state.json 的用量计数保留', snapshotState.bots.a.tokens === 5);
  check('secrets.json 没进仓库', !existsSync(join(repoDir, 'home', 'bot', 'secrets.json')));
  check('会话进了仓库', existsSync(join(repoDir, 'home', 'sessions', SOURCE_SLUG, 'session-fake', 'session.v4.jsonl.zstd')));
  check('.gitattributes 由插件补上', existsSync(join(repoDir, '.gitattributes')));

  const commit = git(repoDir, ['log', '-1', '--pretty=%s']);
  check('提交信息带机器标识', commit.includes('smoke-machine'), commit);
  check('提交信息的时间带时区偏移', /[+-]\d{2}:\d{2}/.test(commit), commit);
  check('远端拿到了这次提交', git(bareDir, ['rev-list', '--count', 'main']) !== '1');

  const applied = await readFile(join(dshHome, 'sessions', SOURCE_SLUG, 'session-fake', 'session.v4.jsonl.zstd'));
  check('还原回了本机会话目录', applied.length > 0);
  // job.result 是**最后一个阶段的返回值**里的 result 字段（见 ops.js runJob），
  // 对 apply 而言就是 restoreSnapshot 的汇总，unmatched 在它下面一层。
  const identityUnmatched = job.result?.unmatched ?? [];
  check('恒等映射 + 原路径本机不存在 → 明确报出', identityUnmatched.includes(SOURCE_CWD), JSON.stringify(identityUnmatched));

  /* ── 跨系统还原：路径映射 ── */
  console.log('→ 跨系统还原（Windows 路径映射）');
  const remap = opsWith({
    pathMap: [{ from: '/opt/dua-smoke/Desktop', to: 'C:/Users/bob/Desktop' }],
  });
  const applyJob = await (async () => {
    await remap.start('apply');
    return waitJob(remap);
  })();
  check('只还原不报错', applyJob.error === '' || applyJob.error === undefined, applyJob.error);
  const winDir = join(dshHome, 'sessions', projectSlug('C:/Users/bob/Desktop/work'), 'session-fake', 'session.v4.jsonl.zstd');
  check('会话按映射后的 cwd 重建目录', existsSync(winDir), join('sessions', projectSlug('C:/Users/bob/Desktop/work')));
  const remapStage = (applyJob.stages ?? []).filter((item) => item.stage === 'apply')[0];
  check('有映射时不再报未命中', !String(remapStage?.detail ?? '').includes('工作目录本机不存在'), remapStage?.detail);

  /* ── 命中凭证：整次中止且不留痕 ── */
  console.log('→ 命中凭证时中止');
  const before = git(repoDir, ['rev-list', '--count', 'HEAD']);
  const beforeLedger = await readFile(join(repoDir, 'home', 'bot', 'ledger', 'g1.jsonl'), 'utf8');
  await writeFile(join(dshHome, 'bot', 'ledger', 'g2.jsonl'), `{"text":"泄漏了 ghp_${'a'.repeat(36)}"}\n`);
  const blocked = opsWith({ pathMap: [] });
  await blocked.start('export');
  const blockedJob = await waitJob(blocked);
  check('导出被拒', (blockedJob.error ?? '').includes('凭证'), blockedJob.error);
  check('没有产生新提交', git(repoDir, ['rev-list', '--count', 'HEAD']) === before);
  check('仓库里没写进含凭证的文件', !existsSync(join(repoDir, 'home', 'bot', 'ledger', 'g2.jsonl')));
  check('已有快照文件没被改动', (await readFile(join(repoDir, 'home', 'bot', 'ledger', 'g1.jsonl'), 'utf8')) === beforeLedger);

  /* ── 状态概览 ── */
  const overview = await opsWith({}).status();
  check('概览能读到分支', overview.branch === 'main', overview.branch);
  check('概览能读到上次同步', overview.lastRun !== null && overview.lastRun !== undefined);
} finally {
  await rm(root, { recursive: true, force: true });
}

if (failures.length === 0) {
  console.log(`✓ 同步端到端冒烟通过（${passed} 项）`);
  process.exit(0);
}
console.log(`✗ 同步端到端冒烟有 ${failures.length} 项未通过`);
process.exit(1);