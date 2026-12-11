#!/usr/bin/env node
/**
 * scripts/sync-check.mjs
 *
 * 「DS Bot 同步」的纯函数自检：不碰网络、不碰用户真实的 $DSH_HOME。
 *
 * 这里守的是五条最容易悄悄坏掉、且坏了以后**看起来正常**的规则：
 *   · 脱敏：state.json 里的 IM token 必须被清空，用量计数（tokens）必须留着；
 *   · 扫凭证：历史正文里的 Key 形状必须被认出来（认不出就等于把 Key 推上去了）；
 *   · 路径映射：最长前缀 + 未命中保留原路径（映射错位会把会话塞进不存在的目录）；
 *   · 会话 cwd：解压 → 改首行 cwd → 重压，必须能原样读回（跨系统还原的唯一手段）；
 *   · 还原的幂等：同一个会话 id 在 sessions/ 下只能留一份，多一份 Host 就报 duplicate。
 *
 * 用法：node scripts/sync-check.mjs
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { zstdCompressSync } from 'node:zlib';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SYNC = join(ROOT, 'src', 'host', 'features', 'sync');

const load = (name) => import(pathToFileURL(join(SYNC, name)).href);

let failed = 0;

/**
 * 一条断言。
 *
 * @param {string} label 说明。
 * @param {boolean} ok 是否成立。
 * @param {unknown} [detail] 失败时打印的细节。
 * @returns {void}
 */
function check(label, ok, detail) {
  if (ok) {
    console.log(`  ✓ ${label}`);
    return;
  }
  failed += 1;
  console.log(`  ✗ ${label}${detail === undefined ? '' : `（${String(detail)}）`}`);
}

const { redactStateText } = await load('redact.js');
const { scanText } = await load('scan.js');
const { isExcluded, isRestorable, includesFor } = await load('manifest.js');
const { mapPath, normalize, expandHome } = await load('paths.js');
const { readSessionCwd, patchSessionCwd, projectSlug, decodeAllFrames, readSessionLog, compareSessionLogs } = await load('session-file.js');
const { normalizeSettings, DEFAULT_SETTINGS } = await load('settings.js');
const { derivePathMap, mergePathMap } = await load('analyze.js');
const { restoreSnapshot } = await load('restore.js');
const { exportSnapshot } = await load('snapshot.js');
const { createSyncTool } = await load('tool.js');
const { extractTeam, digest, mergeTeam, applyTeamToState } = await load('team.js');
const { applyPendingTeam, mergeTeamFromRepo } = await load('team-runtime.js');
const { compareAppendLog, isAppendLog, mergeAppendLog } = await load('append-log.js');
const { buildFilter, inScope, ownerOf, parseLedgerName, pruneAppendLog, sessionCreatedAt } = await load('scope.js');
const { pushTimeoutMs } = await load('git.js');

/* ── 脱敏 ── */
{
  const state = {
    bots: { a: { tokens: 1234 } },
    im: { connections: { im_1: { token: 'should-not-leak-0123456789', secrets: { token: 'secret-value' } } } },
  };
  const result = redactStateText(JSON.stringify(state));
  const parsed = JSON.parse(result.text);
  check('state.json 的 secrets.token 被清空', parsed.im.connections.im_1.secrets.token === '');
  check('脱敏不碰用量计数 tokens', parsed.bots.a.tokens === 1234);
  check('脱敏不碰 secrets 之外的 token 字段', parsed.im.connections.im_1.token === 'should-not-leak-0123456789');
  check('脱敏字段清单里记了路径', result.fields.includes('im.connections.im_1.secrets.token'), result.fields.join(','));
  check('脱敏后的文本里没有原值', !result.text.includes('secret-value'));
  const broken = redactStateText('not json');
  check('坏 JSON 原样返回，不抛异常', broken.text === 'not json' && broken.fields.length === 0);
}

/* ── 扫凭证 ── */
{
  const cases = [
    ['历史里贴了 GitHub PAT', 'token: ghp_' + 'a'.repeat(36)],
    ['历史里贴了 sk- Key', 'key = sk-' + 'b'.repeat(24)],
    ['历史里贴了私钥', `-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA${'A'.repeat(48)}`],
    ['JSON 里的长 token 字段', '{"accessToken":"' + 'c'.repeat(30) + '"}'],
  ];
  for (const [label, text] of cases) {
    const hits = [];
    scanText(text, 'x.jsonl', hits);
    check(`扫得出：${label}`, hits.length > 0);
  }
  const clean = [];
  scanText('这里只是一段正常的中文，带一个 32 位的哈希 0123456789abcdef0123456789abcdef', 'ok.md', clean);
  check('正常文本不误报', clean.length === 0, clean.map((h) => h.label).join(','));
}

/* ── 扫描器不能把「规则源码」判成凭证 ── */
{
  // 真机踩过：导出时把正在开发的这个会话判成「含私钥」，整次同步中止 ——
  // 因为会话日志里有 scan.js / git.js 的源码，而源码里有私钥正则的字面量。
  for (const name of ['scan.js', 'git.js', 'session-file.js', 'redact.js', 'manifest.js']) {
    const text = readFileSync(join(SYNC, name), 'utf8');
    const hits = [];
    scanText(text, name, hits);
    check(`不把自己的源码判成凭证：${name}`, hits.length === 0, hits.map((hit) => hit.label).join(','));
  }
  const realKey = [];
  scanText(`-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA${'A'.repeat(40)}`, 'k.pem', realKey);
  check('真 PEM 私钥仍能命中', realKey.length > 0);
  const docMarker = [];
  scanText('文档里的占位写法 -----BEGIN PRIVATE KEY----- 不应触发', 'doc.md', docMarker);
  check('只有标记、没有密钥体不算', docMarker.length === 0, docMarker.map((hit) => hit.label).join(','));
}

/* ── 排除 / 还原边界 ── */
{
  check('secrets.json 被排除', isExcluded('bot/secrets.json'));
  check('.credentials.yaml 被排除', isExcluded('profiles/web/.credentials.yaml'));
  check('MCP 连接器被排除', isExcluded('storages/mcp_connector.json'));
  check('sqlite 被排除', isExcluded('bot/chat-index.sqlite'));
  check('state.lock 被排除', isExcluded('bot/state.lock'));
  check('ledger 不被排除', !isExcluded('bot/ledger/group-session-1.jsonl'));
  check('ledger 可还原', isRestorable('bot/ledger/group-session-1.jsonl'));
  check('sessions 可还原', isRestorable('sessions/--x--/session-1/session.v4.jsonl.zstd'));
  check('state.json 不可还原（只导出）', !isRestorable('bot/state.json'));
  check('profiles 配置不可还原', !isRestorable('profiles/web/cordis.patch.yml'));

  const all = includesFor({ sessions: true, ledger: true, memory: true, attachments: true, promptLibrary: true, profileConfig: true }, 'web');
  check('全开时含 profiles 的具体文件', all.includes('profiles/web/cordis.patch.yml'), all.join(','));
  check('全开时含 state.json', all.includes('bot/state.json'));
  check('learning 是运行时状态，不进导出清单', !all.includes('bot/learning'), all.join(','));
  check('learning 也不在可还原清单', !isRestorable('bot/learning/state.json'));
  check('bot/im 是运行时游标，不进导出清单', !all.includes('bot/im'), all.join(','));

  const historyOnly = includesFor({ sessions: true, ledger: true, memory: true, attachments: true, promptLibrary: true, profileConfig: true }, 'web', { restorableOnly: true });
  check('一键同步的清单不含 state.json', !historyOnly.includes('bot/state.json'), historyOnly.join(','));
  check('一键同步的清单不含 workspace.json', !historyOnly.includes('storages/workspace.json'), historyOnly.join(','));
  check('一键同步的清单不含插件清单', !historyOnly.some((item) => item.startsWith('profiles/')), historyOnly.join(','));
  check('一键同步仍带全部历史类别',
    ['sessions', 'bot/ledger', 'bot/memory', 'bot/segment-notes', 'attachments', 'prompt-library'].every((item) => historyOnly.includes(item)),
    historyOnly.join(','));

  const minimal = includesFor({ sessions: false, ledger: false, memory: false, attachments: false, promptLibrary: false, profileConfig: false }, 'web');
  check('全关时只剩 state.json 与 workspace.json',
    minimal.length === 2 && minimal.includes('bot/state.json') && minimal.includes('storages/workspace.json'),
    minimal.join(','));
}

/* ── 路径映射 ── */
{
  const rules = [
    { from: '/Users/gaozhipeng/Desktop', to: 'C:/Users/bob/Desktop' },
    { from: '/Users/gaozhipeng/Desktop/work', to: 'D:/work' },
  ];
  check('最长前缀优先', mapPath('/Users/gaozhipeng/Desktop/work/REQ-1', rules, 'linux') === 'D:/work/REQ-1');
  check('短前缀兜底', mapPath('/Users/gaozhipeng/Desktop/Yu', rules, 'linux') === 'C:/Users/bob/Desktop/Yu');
  check('win32 用反斜杠', mapPath('/Users/gaozhipeng/Desktop/work/a', rules, 'win32') === 'D:\\work\\a');
  const unmatched = new Set();
  check('未命中保留原路径', mapPath('/opt/other', rules, 'linux', unmatched) === '/opt/other');
  check('未命中被记下来', unmatched.has('/opt/other'));
  check('前缀边界按整段算', mapPath('/Users/gaozhipeng/DesktopX', rules, 'linux') === '/Users/gaozhipeng/DesktopX');
  check('normalize 统一斜杠', normalize('C:\\Users\\bob\\') === 'C:/Users/bob');
  // 期望值用 join 造：实现内部就是 join，写死 '/home/u/x' 在 Windows 上必红。
  check('expandHome 展开 ~', expandHome('~/x', '/home/u') === join('/home/u', 'x'));
}

/* ── 会话 cwd ── */
{
  const head = JSON.stringify({ type: 'session', version: 4, id: 'session-1', cwd: '/Users/gaozhipeng/Desktop/work' });
  const raw = Buffer.from(`${head}\n{"type":"message","seq":1}\n`, 'utf8');
  const packed = zstdCompressSync(raw);
  check('读得出会话 cwd', readSessionCwd(packed, 'session.v4.jsonl.zstd') === '/Users/gaozhipeng/Desktop/work');

  const patched = patchSessionCwd(packed, 'session.v4.jsonl.zstd', 'C:\\work');
  check('改写得到新内容', patched !== null);
  check('改写后 cwd 是新值', readSessionCwd(patched, 'session.v4.jsonl.zstd') === 'C:\\work');

  const text = (await import('node:zlib')).zstdDecompressSync(patched).toString('utf8');
  check('改写只动首行，其余行原样', text.split('\n')[1] === '{"type":"message","seq":1}');
  check('cwd 相同则不重写', patchSessionCwd(packed, 'session.v4.jsonl.zstd', '/Users/gaozhipeng/Desktop/work') === null);

  check('非 session 首行返回 null', readSessionCwd(Buffer.from('{"type":"message"}', 'utf8'), 'x.jsonl') === null);
  check('坏内容返回 null', readSessionCwd(Buffer.from('not json', 'utf8'), 'x.jsonl') === null);

  // 多帧 zstd：DSH 每追加一批就压一帧。只解第一帧会把后面的内容全丢掉（真机上踩过：
  // 还原出来的会话只剩一行头，历史全空）。
  const frameA = zstdCompressSync(Buffer.from(head + '\n', 'utf8'));
  const frameB = zstdCompressSync(Buffer.from('{"type":"message","seq":1}\n', 'utf8'));
  const frameC = zstdCompressSync(Buffer.from('{"type":"message","seq":2}\n', 'utf8'));
  const multi = Buffer.concat([frameA, frameB, frameC]);
  const decoded = decodeAllFrames(multi).toString('utf8');
  check('多帧文件能逐帧解出全文', decoded.split('\n').filter((line) => line !== '').length === 3, decoded.length);
  check('多帧文件首行仍是会话头', JSON.parse(decoded.split('\n')[0]).type === 'session');
  check('多帧文件读得出 cwd', readSessionCwd(multi, 'session.v4.jsonl.zstd') === '/Users/gaozhipeng/Desktop/work');

  const repatched = patchSessionCwd(multi, 'session.v4.jsonl.zstd', 'C:\\work');
  check('多帧改写只换首行', repatched !== null);
  const redecoded = decodeAllFrames(repatched).toString('utf8');
  check('多帧改写后 cwd 已换', readSessionCwd(repatched, 'session.v4.jsonl.zstd') === 'C:\\work');
  check('多帧改写不丢后面的帧',
    redecoded.split('\n').filter((line) => line !== '').length === 3
      && redecoded.includes('"seq":1') && redecoded.includes('"seq":2'));

  check('mac 路径的项目目录名', projectSlug('/Users/gaozhipeng/Desktop/Yu') === '--Users-gaozhipeng-Desktop-Yu--');
  check('Windows 路径的项目目录名', projectSlug('C:\\Users\\bob\\Desktop\\Yu') === '--C-Users-bob-Desktop-Yu--');
  check('空路径兜底 root', projectSlug('') === '--root--');
}

/* ── 会话日志比较：谁新、谁坏、谁分叉 ── */
{
  const header = (cwd) => JSON.stringify({ type: 'session', version: 4, id: 'session-cmp', cwd: cwd });
  const event = (seq, text) => JSON.stringify({ type: 'message', seq: seq, text: text });
  const log = (...events) => zstdCompressSync(Buffer.from(`${header('/x')}\n${events.join('\n')}\n`, 'utf8'));

  const two = log(event(0, 'a'), event(1, 'b'));
  const one = log(event(0, 'a'));
  const other = log(event(0, 'a'), event(1, 'c'));
  const tailDifferent = log(event(0, 'z'), event(1, 'b'));

  const parsed = readSessionLog(two, 'session.v4.jsonl.zstd');
  check('读得出最后 seq', parsed.lastSeq === 1 && parsed.events.length === 2, JSON.stringify(parsed));
  check('完整日志不判损坏', parsed.damaged === false && parsed.tailPartial === false);

  check('同一份日志判 same', compareSessionLogs(two, 'x.zstd', two, 'x.zstd').kind === 'same');
  check('本机更长判 local-newer', compareSessionLogs(two, 'x.zstd', one, 'x.zstd').kind === 'local-newer');
  check('仓库更长判 remote-newer', compareSessionLogs(one, 'x.zstd', two, 'x.zstd').kind === 'remote-newer');
  check('同 seq 不同内容判 diverged', compareSessionLogs(two, 'x.zstd', other, 'x.zstd').kind === 'diverged');
  check('同长但第一事件不同判 diverged', compareSessionLogs(two, 'x.zstd', tailDifferent, 'x.zstd').kind === 'diverged');

  // 头里的 cwd 可以不同：同一份历史在两台机器上落在不同项目目录。
  const sameOtherCwd = zstdCompressSync(Buffer.from(`${header('/y')}\n${event(0, 'a')}\n${event(1, 'b')}\n`, 'utf8'));
  check('cwd 不同但事件相同仍判 same', compareSessionLogs(two, 'x.zstd', sameOtherCwd, 'x.zstd').kind === 'same');

  // 断层：完整帧之间少了一个 seq。这是真机上被覆盖后留下的形状。
  const gap = log(event(0, 'a'), event(2, 'b'));
  const gapParsed = readSessionLog(gap, 'session.v4.jsonl.zstd');
  check('seq 断层判损坏', gapParsed.damaged === true && gapParsed.reason === 'gap', gapParsed.reason);
  check('损坏的本机日志判 local-damaged', compareSessionLogs(gap, 'x.zstd', two, 'x.zstd').kind === 'local-damaged');

  // 只有一行头（多帧 bug 的产物）：没有事件，不能当作一份完整会话。
  const headerOnly = zstdCompressSync(Buffer.from(`${header('/x')}\n`, 'utf8'));
  check('只有一行头判损坏', readSessionLog(headerOnly, 'session.v4.jsonl.zstd').damaged === true);

  // Host 正在追加：最后一帧只写了一半。前面的完整帧照读，但不能拿它做覆盖判断。
  const frameA = zstdCompressSync(Buffer.from(`${header('/x')}\n${event(0, 'a')}\n`, 'utf8'));
  const frameB = zstdCompressSync(Buffer.from(`${event(1, 'b')}\n`, 'utf8'));
  const full = Buffer.concat([frameA, frameB]);
  const partial = full.subarray(0, full.length - 2);
  const busy = readSessionLog(partial, 'session.v4.jsonl.zstd');
  check('半个尾帧不算损坏', busy.damaged === false && busy.tailPartial === true, JSON.stringify(busy));
  check('半个尾帧只读完整帧', busy.lastSeq === 0 && busy.events.length === 1, JSON.stringify(busy.events));
  check('正在追加的日志判 local-busy', compareSessionLogs(partial, 'x.zstd', full, 'x.zstd').kind === 'local-busy');
}

/* ── 路径映射推导（不手填，从会话头算） ── */
{
  // 路径一律用 join 拼：derivePathMap 内部也走 join，写死 '/' 字面量在 Windows 上会红。
  const localHome = join('/Users/me');
  const localWork = join(localHome, 'Desktop/work');
  const existsSet = new Set([localWork, join(localHome, 'Desktop/Yu'), join(localHome, 'work')]);
  const exists = (p) => existsSet.has(p);
  const result = derivePathMap({
    sources: [
      'C:/Users/bob/Desktop/work',
      'C:/Users/bob/Desktop/Yu',
      'C:/Users/bob/Desktop/newproj',
      localWork,
      '/opt/nowhere/thing',
      '/mnt/data/work',
    ],
    localHome: localHome,
    exists: exists,
  });
  const byFrom = new Map(result.rules.map((rule) => [rule.from, rule]));
  check('Windows 用户根被映射到家目录', byFrom.has('C:/Users/bob'), result.rules.map((r) => r.from).join(','));
  check('同一条规则合并多个会话', byFrom.get('C:/Users/bob')?.affected.length === 3, byFrom.get('C:/Users/bob')?.affected.length);
  check('目标存在时置信度升级', byFrom.get('C:/Users/bob')?.confidence === 'exists');
  check('本机已存在的路径不产生规则', result.local.includes(localWork));
  check('推不出的路径进 unmatched', result.unmatched.includes('/opt/nowhere/thing'));
  check('后缀能对上时退而用后缀规则', byFrom.get('/mnt/data') !== undefined, result.rules.map((r) => r.from).join(','));

  const linux = derivePathMap({ sources: ['/home/bob/proj'], localHome: '/Users/me', exists: () => false });
  check('Linux 用户根被映射', linux.rules.length === 1 && linux.rules[0].from === '/home/bob' && linux.rules[0].to === '/Users/me');
  check('目标不存在也算推导成功', linux.rules[0]?.confidence === 'derived');

  const merged = mergePathMap([{ from: '/keep/me', to: '/local/me' }, { from: 'C:/Users/bob', to: '/old' }], [
    { from: 'C:/Users/bob', to: '/Users/me' },
    { from: '/new/one', to: '/Users/me/x' },
  ]);
  check('已有映射里没冲突的原样保留', merged.pathMap.some((rule) => rule.from === '/keep/me'));
  check('同一 from 以新推导为准', merged.pathMap.find((rule) => rule.from === 'C:/Users/bob')?.to === '/Users/me');
  check('新增与被替换分别计数', merged.added === 1 && merged.replaced === 1, `${merged.added}/${merged.replaced}`);
}

/* ── 设置归一化 ── */
{
  const settings = normalizeSettings({ repo: '  git@x:y/z.git  ', branch: '', history: { sessions: false }, pathMap: [{ from: 'a', to: 'b' }, { from: '', to: 'x' }, 'junk'] }, DEFAULT_SETTINGS);
  check('仓库地址去空白', settings.repo === 'git@x:y/z.git');
  check('空分支回落到 main', settings.branch === 'main');
  check('history 单键覆盖不影响其它键', settings.history.sessions === false && settings.history.ledger === true);
  check('坏映射项被丢掉', settings.pathMap.length === 1 && settings.pathMap[0].from === 'a');
  const junk = normalizeSettings('nonsense', DEFAULT_SETTINGS);
  check('整份垃圾输入回落到默认值', junk.branch === 'main' && junk.enabled === true);
}

/* ── 客户端契约（常量与 Host 路由前缀一致） ── */
{
  const constants = readFileSync(join(ROOT, 'src', 'client', 'shared', 'constants.js'), 'utf8');
  check('客户端有 SYNC_ENDPOINT', /SYNC_ENDPOINT\s*=\s*ENDPOINT_BASE \+ '\/sync'/.test(constants));
  const server = readFileSync(join(SYNC, 'server.js'), 'utf8');
  check('Host 侧 routePrefix 是 sync', /routePrefix = 'sync'/.test(readFileSync(join(SYNC, 'index.js'), 'utf8')));
  check('Host 路由挂了六个入口', ['/status', '/settings', '/settings/save', '/run', '/paths/analyze', '/paths/apply'].every((path) => server.includes(path)));
}

/* ── 团队定义的三方合并 ── */
{
  const state = {
    bots: {
      'session-a': { id: 'session-a', name: '甲', instructions: 'A0', segments: 7, failures: 2 },
      'session-b': { id: 'session-b', name: '乙', instructions: 'B0' },
    },
    rooms: {
      'session-r': { id: 'session-r', name: '群一', members: ['session-a'], log: [{ seq: 1 }], seq: 9, seen: { a: 1 } },
    },
    sections: [{ id: 'sec-1', name: '一组' }],
  };
  const mine = extractTeam(state);
  check('只搬 Bot 的定义字段', mine.bots['session-a'].segments === undefined && mine.bots['session-a'].name === '甲');
  check('只搬群的定义字段', mine.rooms['session-r'].log === undefined && mine.rooms['session-r'].seq === undefined);
  check('摘要与键序无关', digest({ a: 1, b: 2 }) === digest({ b: 2, a: 1 }));
  check('内容不同摘要就不同', digest({ a: 1 }) !== digest({ a: 2 }));

  const base = mine;
  const renamed = { bots: { ...mine.bots, 'session-c': { id: 'session-c', name: '丙' } }, rooms: mine.rooms, sections: mine.sections };
  const added = mergeTeam({ base, mine, theirs: renamed, mode: 'apply' });
  check('远端新增的 Bot 被收下', added.team.bots['session-c']?.name === '丙' && added.stats.added === 1);

  const localOnly = mergeTeam({ base, mine: renamed, theirs: mine, mode: 'apply' });
  check('本机独有的 Bot 保留', localOnly.team.bots['session-c']?.name === '丙' && localOnly.stats.keptLocal === 1);

  const mineEdited = { bots: { ...mine.bots, 'session-a': { ...mine.bots['session-a'], instructions: 'A1' } }, rooms: mine.rooms, sections: mine.sections };
  const localEdit = mergeTeam({ base, mine: mineEdited, theirs: mine, mode: 'apply' });
  check('只有本机改过，保留本机', localEdit.team.bots['session-a'].instructions === 'A1');

  const theirsEdited = { bots: { ...mine.bots, 'session-b': { ...mine.bots['session-b'], instructions: 'B1' } }, rooms: mine.rooms, sections: mine.sections };
  const remoteEdit = mergeTeam({ base, mine, theirs: theirsEdited, mode: 'apply' });
  check('只有远端改过，取远端', remoteEdit.team.bots['session-b'].instructions === 'B1' && remoteEdit.stats.updated === 1);

  const bothEdited = mergeTeam({
    base,
    mine: mineEdited,
    theirs: { bots: { ...mine.bots, 'session-a': { ...mine.bots['session-a'], instructions: 'A2' } }, rooms: mine.rooms, sections: mine.sections },
    mode: 'apply',
  });
  check('两边都改过：冲突保留本机并报出', bothEdited.team.bots['session-a'].instructions === 'A1' && bothEdited.stats.conflicts.length === 1);

  const deletedMine = { bots: { 'session-b': mine.bots['session-b'] }, rooms: mine.rooms, sections: mine.sections };
  const keptDeleted = mergeTeam({ base, mine: deletedMine, theirs: mine, mode: 'apply' });
  check('本机删过的不会被同步回来', keptDeleted.team.bots['session-a'] === undefined && keptDeleted.stats.skippedDeleted === 1);
  const exportedDeleted = mergeTeam({ base, mine: deletedMine, theirs: mine, mode: 'export' });
  check('导出时删除不回写仓库', exportedDeleted.team.bots['session-a'] !== undefined && exportedDeleted.stats.keptTheirDeleted === 1);

  const patched = applyTeamToState(state, added.team);
  check('套回 state 时保留运行时字段', patched.state.bots['session-a'].segments === 7);
  check('套回 state 时补上远端新增', patched.state.bots['session-c']?.name === '丙');
  check('套回 state 从不删本机条目', patched.state.bots['session-b'] !== undefined);
  check('套回 state 保住了群日志', patched.state.rooms['session-r'].log.length === 1);
}

/* ── 跨机团队里的 workDir 要落成本机真实目录 ── */
{
  const root = mkdtempSync(join(tmpdir(), 'dsh-team-workdir-'));
  const home = join(root, 'dsh');
  const repoDir = join(root, 'repo');
  const realDir = join(root, 'real-proj');
  mkdirSync(realDir, { recursive: true });
  mkdirSync(join(home, 'bot'), { recursive: true });
  mkdirSync(join(home, 'dsh-usage-aggregator', 'sync'), { recursive: true });
  mkdirSync(join(repoDir, 'home', 'bot'), { recursive: true });
  writeFileSync(join(home, 'bot', 'state.json'), JSON.stringify({
    bots: { a: { id: 'a', name: '甲', workDir: '/opt/old' } },
    rooms: { r: { id: 'r', name: '群', workDir: '/opt/old' } },
    sections: [],
  }));
  writeFileSync(join(repoDir, 'home', 'bot', 'team.json'), JSON.stringify({
    bots: { a: { id: 'a', name: '甲' } }, rooms: {}, sections: [],
  }));
  writeFileSync(join(home, 'dsh-usage-aggregator', 'sync', 'team-base.json'), JSON.stringify({
    bots: { a: { id: 'a', name: '甲' } }, rooms: { r: { id: 'r', name: '群' } }, sections: [],
  }));
  // platform 必须跟着**当前系统**走：mapPath 在 win32 分支会把分隔符换成反斜杠，
  // 而这里的 realDir 是 join() 出来的本机路径。写死 'win32' 只会在 Windows 上绿，
  // 在任何 POSIX 机器上必红 —— 这条断言要验的是「映射到本机真实目录」，不是分隔符。
  const out = mergeTeamFromRepo({
    home: home,
    repoDir: repoDir,
    pathMap: [{ from: '/opt/old', to: realDir }],
    platform: process.platform,
  });
  const after = JSON.parse(readFileSync(join(home, 'bot', 'state.json'), 'utf8'));
  check('Bot 的 workDir 映射到本机存在的目录', after.bots.a.workDir === realDir, after.bots.a.workDir);
  check('群的 workDir 同样被修正', after.rooms.r.workDir === realDir, after.rooms.r.workDir);
  check('回执里报出修正条数', String(out.detail).includes('workDir'), out.detail);
  rmSync(root, { recursive: true, force: true });
}

/* ── 暂存的团队合并结果：只有 Host 冷的时候才落盘 ── */
{
  const root = mkdtempSync(join(tmpdir(), 'dsh-team-pending-'));
  const home = join(root, 'dsh');
  mkdirSync(join(home, 'bot'), { recursive: true });
  writeFileSync(join(home, 'bot', 'state.json'), JSON.stringify({ bots: { a: { id: 'a', name: '甲' } }, rooms: {}, sections: [] }));
  const pendingPath = join(home, 'dsh-usage-aggregator', 'sync', 'team-pending.json');
  mkdirSync(dirname(pendingPath), { recursive: true });
  writeFileSync(pendingPath, JSON.stringify({ bots: { a: { id: 'a', name: '甲' }, b: { id: 'b', name: '乙' } }, rooms: {}, sections: [] }));

  writeFileSync(join(home, 'bot', 'state.lock'), '{}');
  const hot = applyPendingTeam(home);
  check('Host 还热着就不动 state.json', hot.applied === 0 && existsSync(pendingPath));

  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(join(home, 'bot', 'state.lock'), old, old);
  const cold = applyPendingTeam(home);
  const after = JSON.parse(readFileSync(join(home, 'bot', 'state.json'), 'utf8'));
  check('Host 冷下来后应用暂存并吃掉文件', cold.applied === 1 && after.bots.b?.name === '乙' && !existsSync(pendingPath));
  check('应用时保留了本机原有条目', after.bots.a?.name === '甲');

  rmSync(root, { recursive: true, force: true });
}

/* ── 暂存文件带两份视图：应用用 team，基线用 base（并集） ── */
{
  const root = mkdtempSync(join(tmpdir(), 'dsh-team-pending2-'));
  const home = join(root, 'dsh');
  mkdirSync(join(home, 'bot'), { recursive: true });
  writeFileSync(join(home, 'bot', 'state.json'), JSON.stringify({ bots: { a: { id: 'a', name: '甲' } }, rooms: {}, sections: [] }));
  const pendingPath = join(home, 'dsh-usage-aggregator', 'sync', 'team-pending.json');
  mkdirSync(dirname(pendingPath), { recursive: true });
  writeFileSync(pendingPath, JSON.stringify({
    version: 2,
    team: { bots: { a: { id: 'a', name: '甲' }, b: { id: 'b', name: '乙' } }, rooms: {}, sections: [] },
    base: { bots: { a: { id: 'a', name: '甲' }, b: { id: 'b', name: '乙' }, c: { id: 'c', name: '丙' } }, rooms: {}, sections: [] },
  }));
  const cold = applyPendingTeam(home);
  const after = JSON.parse(readFileSync(join(home, 'bot', 'state.json'), 'utf8'));
  const baseFile = JSON.parse(readFileSync(join(home, 'dsh-usage-aggregator', 'sync', 'team-base.json'), 'utf8'));
  check('应用只写 team 视图', cold.applied === 1 && after.bots.c === undefined);
  check('基线记的是并集（不抹掉本机删过的）', Object.keys(baseFile.bots).length === 3, Object.keys(baseFile.bots).join(','));
  rmSync(root, { recursive: true, force: true });
}

/* ── 还原：同一个会话 id 只留一份 ── */
{
  // 真机踩过：先没配映射跑了一次还原（写进源机器目录），补上映射再跑一次（写进本机
  // 目录）—— 同一个 id 落了两份，Host 打开会话直接报 duplicate JSONL session id。
  const root = mkdtempSync(join(tmpdir(), 'dsh-sync-check-'));
  const dsh = join(root, 'dsh');
  const repo = join(root, 'repo');
  const trash = join(root, 'trash');

  const macCwd = '/Users/gaozhipeng/Desktop/Yu';
  const head = JSON.stringify({ type: 'session', version: 4, id: 'session-1', cwd: macCwd });
  const payload = zstdCompressSync(Buffer.from(`${head}\n{"type":"message","seq":1}\n`, 'utf8'));
  const rel = join('sessions', '--Users-gaozhipeng-Desktop-Yu--', 'session-1', 'session.v4.jsonl.zstd');
  mkdirSync(dirname(join(repo, 'home', rel)), { recursive: true });
  writeFileSync(join(repo, 'home', rel), payload);
  mkdirSync(dirname(join(dsh, rel)), { recursive: true });
  writeFileSync(join(dsh, rel), payload);

  const options = {
    home: dsh,
    repoDir: repo,
    pathMap: [{ from: '/Users/gaozhipeng', to: 'C:/Users/bob' }],
    platform: 'win32',
    trash: trash,
  };
  const target = join(dsh, 'sessions', '--C-Users-bob-Desktop-Yu--', 'session-1', 'session.v4.jsonl.zstd');
  const copies = () => readdirSync(join(dsh, 'sessions')).filter((name) => existsSync(join(dsh, 'sessions', name, 'session-1'))).length;

  const first = await restoreSnapshot(options);
  check('按映射写到本机项目目录', existsSync(target));
  check('会话头 cwd 已改写', readSessionCwd(readFileSync(target), 'session.v4.jsonl.zstd') === 'C:\\Users\\bob\\Desktop\\Yu');
  check('旧位置的同 id 副本被搬走', !existsSync(join(dsh, rel)));
  check('空掉的项目目录一并清掉', !existsSync(join(dsh, 'sessions', '--Users-gaozhipeng-Desktop-Yu--')));
  check('搬迁计入结果', first.evicted === 1 && first.trash !== '', `${first.evicted}/${first.trash}`);
  check('Host 视角只剩一份', copies() === 1, copies());
  const batches = readdirSync(trash);
  check('trash 里保持项目目录 / 会话 id 的原结构',
    batches.length === 1 && existsSync(join(trash, batches[0], '--Users-gaozhipeng-Desktop-Yu--', 'session-1', 'session.v4.jsonl.zstd')),
    batches.join(','));

  const written = readFileSync(target);
  const again = await restoreSnapshot(options);
  check('再跑一次不再搬迁', again.evicted === 0 && again.trash === '');
  check('再跑一次仍只有一份', copies() === 1, copies());
  check('再跑一次不改内容', readFileSync(target).equals(written));

  rmSync(root, { recursive: true, force: true });
}

/* ── 还原：会话写入策略（本机较新 / 仓库较新 / 分叉 / 损坏 / 当前 / 正在写） ── */
{
  const root = mkdtempSync(join(tmpdir(), 'dsh-sync-policy-'));
  const dsh = join(root, 'dsh');
  const repo = join(root, 'repo');
  const trash = join(root, 'trash');
  const cwd = 'C:/Users/bob/work';
  const slug = projectSlug(cwd);
  const header = (id) => JSON.stringify({ type: 'session', version: 4, id: id, cwd: cwd });
  const event = (seq, text, time) => JSON.stringify({ type: 'message', seq: seq, text: text, ...(time === undefined ? {} : { time: time }) });
  const log = (id, ...events) => zstdCompressSync(Buffer.from(`${header(id)}\n${events.join('\n')}\n`, 'utf8'));
  const relOf = (id) => `sessions/${slug}/${id}/session.v4.jsonl.zstd`;
  const put = (base, rel, buf) => {
    mkdirSync(dirname(join(base, rel)), { recursive: true });
    writeFileSync(join(base, rel), buf);
  };
  const options = {
    home: dsh,
    repoDir: repo,
    pathMap: [],
    platform: 'win32',
    trash: trash,
  };
  // 仓库里放着前面所有用例的夹具，每次还原都会重算一遍 —— 断言一律按 rel 收窄。

  // 本机较新：仓库只到 seq 1，本机有 seq 2 —— 还原不能把本机截回去。
  const newerId = 'session-local-newer';
  const newerRel = relOf(newerId);
  const newerLocal = log(newerId, event(0, 'a'), event(1, 'b'), event(2, 'c'));
  put(repo, join('home', newerRel), log(newerId, event(0, 'a'), event(1, 'b')));
  put(dsh, newerRel, newerLocal);
  const localNewer = await restoreSnapshot(options);
  check('本机较新的会话不被覆盖', readFileSync(join(dsh, newerRel)).equals(newerLocal));
  check('回执报出本机较新', localNewer.skippedNewer.includes(newerRel), JSON.stringify(localNewer.skippedNewer));

  // 仓库较新：本机只有 seq 0；还原写仓库的 seq 0-1，并把本机旧文件备份。
  const remoteId = 'session-remote-newer';
  const remoteRel = relOf(remoteId);
  const remoteOld = log(remoteId, event(0, 'a'));
  const remoteNew = log(remoteId, event(0, 'a'), event(1, 'b'));
  put(repo, join('home', remoteRel), remoteNew);
  put(dsh, remoteRel, remoteOld);
  const remoteNewer = await restoreSnapshot(options);
  check('仓库较新的会话被还原', readFileSync(join(dsh, remoteRel)).equals(remoteNew));
  check('覆盖前备份了本机旧文件', remoteNewer.backedUp === 1 && remoteNewer.trash !== '', remoteNewer.trash);
  check('备份落在 trash/backup/<项目>/<会话>/ 下',
    existsSync(join(remoteNewer.trash, 'backup', slug, remoteId, 'session.v4.jsonl.zstd')),
    remoteNewer.trash);
  check('备份内容是本机旧版本',
    readFileSync(join(remoteNewer.trash, 'backup', slug, remoteId, 'session.v4.jsonl.zstd')).equals(remoteOld));

  // 打架：两边各自续写过同一个会话 —— 谁最后发言保留谁的，早的那份先备份再被覆盖。
  const lateId = 'session-last-speaker-remote';
  const lateRel = relOf(lateId);
  const lateLocal = log(lateId, event(0, 'a', 1000), event(1, 'local', 2000));
  const lateRemote = log(lateId, event(0, 'a', 1000), event(1, 'remote', 3000));
  put(repo, join('home', lateRel), lateRemote);
  put(dsh, lateRel, lateLocal);
  const lateWin = await restoreSnapshot(options);
  check('远端最后发言更晚 → 按远端还原', readFileSync(join(dsh, lateRel)).equals(lateRemote));
  check('回执报出按最后发言覆盖', lateWin.latestWins.includes(lateRel), JSON.stringify(lateWin.latestWins));
  check('被覆盖的那份先备份了',
    existsSync(join(lateWin.trash, 'backup', slug, lateId, 'session.v4.jsonl.zstd')),
    lateWin.trash);

  // 反向：本机最后发言更晚，远端那份不能把本机截回去。
  const mineId = 'session-last-speaker-local';
  const mineRel = relOf(mineId);
  const mineLocal = log(mineId, event(0, 'a', 1000), event(1, 'mine', 5000));
  put(repo, join('home', mineRel), log(mineId, event(0, 'a', 1000), event(1, 'theirs', 3000)));
  put(dsh, mineRel, mineLocal);
  const mineWin = await restoreSnapshot(options);
  check('本机最后发言更晚 → 不动本机', readFileSync(join(dsh, mineRel)).equals(mineLocal));
  check('回执报出本机较新', mineWin.skippedNewer.includes(mineRel), JSON.stringify(mineWin.skippedNewer));

  // 最后发言时间完全一样：条数多的那份信息更全。
  const tieId = 'session-last-speaker-tie';
  const tieRel = relOf(tieId);
  const tieLocal = log(tieId, event(0, 'a', 1000), event(1, 'local', 4000));
  const tieRemote = log(tieId, event(0, 'a', 1000), event(1, 'remote', 4000), event(2, 'c', 4000));
  put(repo, join('home', tieRel), tieRemote);
  put(dsh, tieRel, tieLocal);
  const tie = await restoreSnapshot(options);
  check('时间打平时取条数多的那份', readFileSync(join(dsh, tieRel)).equals(tieRemote));

  // 时间和条数都一样、内容不同：分不出先后，不碰本机，报出来。
  const evenId = 'session-last-speaker-even';
  const evenRel = relOf(evenId);
  const evenLocal = log(evenId, event(0, 'a', 1000), event(1, 'local', 4000));
  put(repo, join('home', evenRel), log(evenId, event(0, 'a', 1000), event(1, 'remote', 4000)));
  put(dsh, evenRel, evenLocal);
  const even = await restoreSnapshot(options);
  check('分不出先后时不覆盖本机', readFileSync(join(dsh, evenRel)).equals(evenLocal));
  check('回执报出分不出先后', even.conflicts.includes(evenRel), JSON.stringify(even.conflicts));

  // 本机日志断层：不覆盖，留给用户决定怎么修。
  const damagedId = 'session-local-damaged';
  const damagedRel = relOf(damagedId);
  const damagedLocal = log(damagedId, event(0, 'a'), event(2, 'c'));
  put(repo, join('home', damagedRel), log(damagedId, event(0, 'a'), event(1, 'b'), event(2, 'c')));
  put(dsh, damagedRel, damagedLocal);
  const damaged = await restoreSnapshot(options);
  check('本机日志损坏时不覆盖', readFileSync(join(dsh, damagedRel)).equals(damagedLocal));
  check('回执报出本机日志损坏', damaged.damaged.includes(damagedRel), JSON.stringify(damaged.damaged));

  // 当前正在用的会话：即使仓库更新，也不碰。
  const currentId = 'session-current';
  const currentRel = relOf(currentId);
  const currentLocal = log(currentId, event(0, 'a'));
  put(repo, join('home', currentRel), log(currentId, event(0, 'a'), event(1, 'b')));
  put(dsh, currentRel, currentLocal);
  const current = await restoreSnapshot({ ...options, currentSessionId: currentId });
  check('当前会话永不覆盖', readFileSync(join(dsh, currentRel)).equals(currentLocal));
  check('回执报出跳过当前会话', current.skippedCurrent.includes(currentRel), JSON.stringify(current.skippedCurrent));

  // Host 正在追加尾帧：本机只读到完整帧，不能拿它做覆盖判断。
  const busyId = 'session-busy';
  const busyRel = relOf(busyId);
  const busyFrameA = zstdCompressSync(Buffer.from(`${header(busyId)}\n${event(0, 'a')}\n`, 'utf8'));
  const busyFrameB = zstdCompressSync(Buffer.from(`${event(1, 'b')}\n`, 'utf8'));
  const busyFull = Buffer.concat([busyFrameA, busyFrameB]);
  const busyPartial = busyFull.subarray(0, busyFull.length - 2);
  put(repo, join('home', busyRel), log(busyId, event(0, 'a'), event(1, 'b')));
  put(dsh, busyRel, busyPartial);
  const busy = await restoreSnapshot(options);
  check('正在写入的会话不被覆盖', readFileSync(join(dsh, busyRel)).equals(busyPartial));
  check('回执报出正在写入', busy.skippedBusy.includes(busyRel), JSON.stringify(busy.skippedBusy));

  rmSync(root, { recursive: true, force: true });
}

/* ── 工具入口：把当前会话 id 交给同步任务 ── */
{
  const captured = [];
  const fakeOps = {
    start: async (action, options) => {
      captured.push({ action: action, options: options });
      return { ok: true, job: { action: action, stages: [], error: '' } };
    },
    job: () => ({ action: 'run', running: false, stages: [], error: '' }),
  };
  const tool = createSyncTool({ ops: fakeOps });
  const result = await tool.execute(
    { action: 'run' },
    { agent: { session: { id: 'session-current' } } },
  );
  check('工具把当前会话 id 交给 ops.start',
    captured.length === 1 && captured[0].options?.currentSessionId === 'session-current',
    JSON.stringify(captured));
  check('工具返回正常回执', result.ok === true && typeof result.text === 'string', JSON.stringify(result));
}

/* ── 追加式日志：群聊账本 / 记忆流水不能被短副本盖掉 ── */
{
  const row = (time, text) => JSON.stringify({ time: time, text: text });
  const a = row(1000, 'a');
  const b = row(2000, 'b');
  const c = row(3000, 'c');
  const d = row(4000, 'd');
  const logOf = (...rows) => Buffer.from(rows.map((item) => item + '\n').join(''), 'utf8');

  check('认得出账本与流水是追加式日志', isAppendLog('bot/ledger/group-x.jsonl') && isAppendLog('bot/memory/journal.jsonl'));
  check('记忆正文不算追加式日志（它是原地改写的）', !isAppendLog('bot/memory/groups/x/MEMORY.md'));
  check('会话日志不走这套判定', !isAppendLog('sessions/p/s/session.v4.jsonl.zstd'));

  check('逐行相同 → same', compareAppendLog(logOf(a, b), logOf(a, b)).kind === 'same');
  check('本机是前缀 → remote-newer', compareAppendLog(logOf(a, b), logOf(a, b, c)).kind === 'remote-newer');
  check('仓库是前缀 → local-newer', compareAppendLog(logOf(a, b, c), logOf(a, b)).kind === 'local-newer');
  check('互不为前缀 → diverged', compareAppendLog(logOf(a, c), logOf(a, b)).kind === 'diverged');
  check('末行没写完时不当成记录', compareAppendLog(logOf(a), Buffer.from(a + '\n{"time":200')).kind === 'remote-busy');
  check('中间行不是合法记录 → 损坏', compareAppendLog(logOf(a, b), logOf(a, 'not-json', c)).kind === 'remote-damaged');

  const prefixed = mergeAppendLog(logOf(a, b), logOf(a, b, c));
  check('前缀合并取完整的那份', prefixed !== null && prefixed.buf.equals(logOf(a, b, c)), prefixed === null ? 'null' : String(prefixed.added));
  const forked = mergeAppendLog(logOf(a, c), logOf(a, b));
  check('分叉合并两边记录都在', forked !== null && forked.buf.equals(logOf(a, b, c)), forked === null ? 'null' : forked.buf.toString());
  const swapped = mergeAppendLog(logOf(a, b), logOf(a, c));
  check('合并结果与调用顺序无关', forked !== null && swapped !== null && forked.buf.equals(swapped.buf));
  check('合并是幂等的', (() => {
    const once = mergeAppendLog(logOf(a, c), logOf(a, b));
    return once !== null && mergeAppendLog(once.buf, logOf(a, b))?.buf.equals(once.buf) === true;
  })());
  check('ISO 字符串时间也认', mergeAppendLog(
    Buffer.from(JSON.stringify({ time: '2026-12-06T00:00:00.000Z', id: '1' }) + '\n', 'utf8'),
    Buffer.from(JSON.stringify({ time: '2026-12-07T00:00:00.000Z', id: '2' }) + '\n', 'utf8'),
  )?.added === 1);

  // 还原侧：仓库那份更长时写过来，本机更长时不动，分叉时并。
  const root = join(tmpdir(), `dsh-sync-append-${process.pid}`);
  rmSync(root, { recursive: true, force: true });
  const repoDir = join(root, 'repo');
  const dsh = join(root, 'dsh');
  const ledgerRel = 'bot/ledger/group-x.jsonl';
  const put = (base, rel, buf) => {
    mkdirSync(dirname(join(base, rel)), { recursive: true });
    writeFileSync(join(base, rel), buf);
  };
  put(repoDir, join('home', ledgerRel), logOf(a, b, c));
  put(dsh, ledgerRel, logOf(a, b));
  const restored = await restoreSnapshot({ home: dsh, repoDir: repoDir, pathMap: [], trash: join(root, 'trash') });
  check('仓库更长的账本会写过来', readFileSync(join(dsh, ledgerRel)).equals(logOf(a, b, c)));
  check('回执报出写入了账本', restored.appendWritten >= 1, JSON.stringify(restored.appendWritten));

  put(dsh, ledgerRel, logOf(a, b, c, d));
  const kept = await restoreSnapshot({ home: dsh, repoDir: repoDir, pathMap: [], trash: join(root, 'trash') });
  check('本机更长的账本不被盖', readFileSync(join(dsh, ledgerRel)).equals(logOf(a, b, c, d)));
  check('回执报出本机更新', kept.appendLocalNewer.includes(ledgerRel), JSON.stringify(kept.appendLocalNewer));

  put(repoDir, join('home', ledgerRel), logOf(a, b, d));
  put(dsh, ledgerRel, logOf(a, b, c));
  const merged = await restoreSnapshot({ home: dsh, repoDir: repoDir, pathMap: [], trash: join(root, 'trash') });
  check('分叉账本按时间并成一份', readFileSync(join(dsh, ledgerRel)).equals(logOf(a, b, c, d)));
  check('回执报出合并了账本', merged.appendMerged === 1, JSON.stringify(merged.appendMerged));
  // trash 下按批次（UTC 时间戳）分目录，这里按「存在任意一个批次里备份了它」来断言。
  const batches = existsSync(join(root, 'trash')) ? readdirSync(join(root, 'trash')) : [];
  check('覆盖前备份了旧账本',
    batches.some((batch) => existsSync(join(root, 'trash', batch, 'append', ledgerRel))),
    batches.join(','));
  rmSync(root, { recursive: true, force: true });
}

/* ── 导出：两边各自续写过时，按最后发言的那台覆盖仓库 ── */
{
  const root = mkdtempSync(join(tmpdir(), 'dsh-sync-export-last-'));
  const dsh = join(root, 'dsh');
  const repoDir = join(root, 'repo');
  const cwd = 'C:/Users/bob/work';
  const slug = projectSlug(cwd);
  const header = (id) => JSON.stringify({ type: 'session', version: 4, id: id, cwd: cwd });
  const event = (seq, text, time) => JSON.stringify({ type: 'message', seq: seq, text: text, time: time });
  const log = (id, ...events) => zstdCompressSync(Buffer.from(`${header(id)}\n${events.join('\n')}\n`, 'utf8'));
  const relOf = (id) => `sessions/${slug}/${id}/session.v4.jsonl.zstd`;
  const put = (base, r, buf) => {
    mkdirSync(dirname(join(base, r)), { recursive: true });
    writeFileSync(join(base, r), buf);
  };
  const history = { sessions: true, ledger: false, memory: false, attachments: false, promptLibrary: false, profileConfig: false };

  // 本机最后发言更晚：本机这份成为仓库的主线。
  const mineId = 'session-export-mine';
  const mineRel = relOf(mineId);
  const mineBuf = log(mineId, event(0, 'a', 1000), event(1, 'mine', 5000));
  put(dsh, mineRel, mineBuf);
  put(repoDir, join('home', mineRel), log(mineId, event(0, 'a', 1000), event(1, 'theirs', 3000)));
  const first = await exportSnapshot({ home: dsh, repoDir: repoDir, profile: 'web', history: history, restorableOnly: true });
  check('本机最后发言更晚 → 导出覆盖仓库', readFileSync(join(repoDir, 'home', mineRel)).equals(mineBuf));
  check('回执报出按最后发言覆盖', first.latestWins >= 1, JSON.stringify(first.latestWins));

  // 仓库最后发言更晚：不拿本机那份去盖。
  const theirsId = 'session-export-theirs';
  const theirsRel = relOf(theirsId);
  const theirsBuf = log(theirsId, event(0, 'a', 1000), event(1, 'theirs', 9000));
  put(repoDir, join('home', theirsRel), theirsBuf);
  put(dsh, theirsRel, log(theirsId, event(0, 'a', 1000), event(1, 'mine', 2000)));
  const second = await exportSnapshot({ home: dsh, repoDir: repoDir, profile: 'web', history: history, restorableOnly: true });
  check('仓库最后发言更晚 → 不覆盖仓库', readFileSync(join(repoDir, 'home', theirsRel)).equals(theirsBuf));
  check('回执报出仓库更新', second.skippedRemoteNewer >= 1, JSON.stringify(second.skippedRemoteNewer));

  // 两边一起导出后，换台空机器还原就是同一份（可收敛）。
  const fresh = join(root, 'fresh');
  const applied = await restoreSnapshot({ home: fresh, repoDir: repoDir, pathMap: [], trash: join(root, 'trash') });
  check('还原到空机器时没有冲突', applied.conflicts.length === 0, JSON.stringify(applied.conflicts));
  check('还原出的主线就是最后发言那份',
    readFileSync(join(fresh, mineRel)).equals(mineBuf) && readFileSync(join(fresh, theirsRel)).equals(theirsBuf));

  // 已经推送过的凭证：导出时应改成脱敏，而不是永远中止（否则那台机器再也同步不了）。
  const pushedId = 'session-pushed-secret';
  const pushedRel = relOf(pushedId);
  const secret = 'github_pat_' + '11AF4GMYA0htyvZiOwq4p8_bGOkPkCTagLM0RFP5AzVwTQFX2aIh1dACHjDTA3miMVHNCWD36JH9GaukFS';
  const secretLog = (() => {
    const head = JSON.stringify({ type: 'session', cwd: '/tmp/x' }) + '\n';
    const ev = JSON.stringify({ type: 'user/message', seq: 1, data: { text: 'echo ' + secret } }) + '\n';
    return Buffer.concat([zstdCompressSync(Buffer.from(head, 'utf8')), zstdCompressSync(Buffer.from(ev, 'utf8'))]);
  })();
  put(dsh, pushedRel, secretLog);
  put(repoDir, join('home', pushedRel), secretLog);
  const cleaned = await exportSnapshot({ home: dsh, repoDir: repoDir, profile: 'web', history: history, restorableOnly: true });
  check('仓库里已推送过的凭证：导出不再中止', cleaned.aborted === false && cleaned.hits.length === 0, JSON.stringify(cleaned.hits));
  const { decodeText: decodeSession } = await import(pathToFileURL(join(SYNC, 'session-file.js')).href);
  const localText = decodeSession(readFileSync(join(dsh, pushedRel)), pushedRel);
  const repoText = decodeSession(readFileSync(join(repoDir, 'home', pushedRel)), pushedRel);
  check('本机那份被写成脱敏版', !localText.includes('github_pat_') && localText.includes('[已脱敏]'));
  check('仓库快照也是一份脱敏版', !repoText.includes('github_pat_') && repoText.includes('[已脱敏]'));
  check('脱敏没有把事件吃掉', localText.includes('user/message') && repoText.includes('user/message'));

  // 反向：仓库里还没有的文件仍然中止（凭证不该第一次就进仓库）。
  const freshId = 'session-new-secret';
  const freshRel = relOf(freshId);
  put(dsh, freshRel, secretLog);
  const refused = await exportSnapshot({ home: dsh, repoDir: repoDir, profile: 'web', history: history, restorableOnly: true });
  check('仓库里没有的凭证仍然中止导出', refused.aborted === true && refused.hits.length > 0, JSON.stringify(refused.hits));

  rmSync(root, { recursive: true, force: true });
}

/* ── 范围（群 / Bot）与保留期 ── */
{
  const group = parseLedgerName('group-session-g1.jsonl');
  check('群账本文件名解析出群 id', group.kind === 'group' && group.roomId === 'session-g1', JSON.stringify(group));
  const pair = parseLedgerName('pair-session-b0b-session-s9.jsonl');
  check('私聊账本解析出 bot id 与会话 id', pair.kind === 'pair' && pair.botId === 'session-b0b' && pair.sessionId === 'session-s9', JSON.stringify(pair));
  const mentions = parseLedgerName('mentions-session-s9.jsonl');
  check('@ 记录解析出会话 id', mentions.kind === 'mentions' && mentions.sessionId === 'session-s9', JSON.stringify(mentions));
  check('不认识的文件名不硬猜', parseLedgerName('random.jsonl').kind === '');

  check('群记忆目录归到群', ownerOf('bot/memory/groups/session-g1/MEMORY.md').roomId === 'session-g1');
  check('Bot 记忆目录归到 Bot', ownerOf('bot/memory/bots/session-b0b/MEMORY.md').botId === 'session-b0b');
  check('会话目录归到会话', ownerOf('sessions/proj/session-dead/session.v4.jsonl.zstd').sessionId === 'session-dead');
  check('认不出来的路径不乱归', ownerOf('prompt-library/a.md').kind === '');

  const filter = buildFilter({ groups: ['session-g1'], bots: ['session-b0b'] });
  check('白名单非空才生效', filter.active === true && buildFilter({}).active === false);
  check('选中的群在范围内', inScope(filter, 'bot/ledger/group-session-g1.jsonl') === true);
  check('没选中的群不在范围内', inScope(filter, 'bot/ledger/group-session-g2.jsonl') === false);
  check('选中的 Bot 在范围内', inScope(filter, 'bot/ledger/pair-session-b0b-session-s9.jsonl') === true);
  check('没选中的 Bot 不在范围内', inScope(filter, 'bot/ledger/pair-session-b0b2-session-s9.jsonl') === false);
  check('选中群的会话在范围内', inScope(filter, 'sessions/p/session-g1/session.v4.jsonl.zstd') === true);
  check('白名单模式下普通会话不同步', inScope(filter, 'sessions/p/session-dead/session.v4.jsonl.zstd') === false);
  check('提示词库不受范围限制', inScope(filter, 'prompt-library/a.md') === true);
  check('空白名单 = 全部', inScope(buildFilter({}), 'bot/ledger/group-session-g2.jsonl') === true);

  const rows = [
    { time: 1000, scope: 'group:session-g1' },
    { time: 5000, scope: 'group:session-g1' },
    { time: 9000, scope: 'group:session-g2' },
    { time: 9500, scope: 'team' },
  ];
  const text = rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
  const pruned = pruneAppendLog(Buffer.from(text, 'utf8'), buildFilter({ groups: ['session-g1'] }), 4000);
  const kept = pruned.buf.toString('utf8').trim().split('\n').map((line) => JSON.parse(line));
  check('范围外的行被裁掉', kept.every((row) => row.scope !== 'group:session-g2'), JSON.stringify(kept));
  check('保留期前的行被裁掉', kept.every((row) => row.time >= 4000), JSON.stringify(kept));
  check('团队级记录留着', kept.some((row) => row.scope === 'team'), JSON.stringify(kept));
  check('裁剪后末尾仍是完整行', pruned.buf.toString('utf8').endsWith('\n'));
  check('裁掉的行数对得上', pruned.dropped === 2, String(pruned.dropped));

  const head = JSON.stringify({ type: 'session', version: 4, id: 'session-x', cwd: '/tmp/x', createdAt: 1700000000000 });
  const packed = zstdCompressSync(Buffer.from(`${head}\n`, 'utf8'));
  check('读得出会话创建时刻', sessionCreatedAt(packed, 'session.v4.jsonl.zstd') === 1700000000000);
  check('读不出时返回 NaN', Number.isNaN(sessionCreatedAt(Buffer.from('x'), 'x.bin')));

  check('小体积推送给 5 分钟', pushTimeoutMs(1024, 'adaptive') === 5 * 60 * 1000);
  check('中体积推送给 15 分钟', pushTimeoutMs(30 * 1024 * 1024, 'adaptive') === 15 * 60 * 1000);
  check('大体积推送给 30 分钟', pushTimeoutMs(200 * 1024 * 1024, 'adaptive') === 30 * 60 * 1000);
  check('固定档一律 30 分钟', pushTimeoutMs(1024, 'fixed') === 30 * 60 * 1000);
}

/* ── 导出：范围过滤 / 保留期 / 仓库瘦身 ── */
{
  const root = mkdtempSync(join(tmpdir(), 'dsh-sync-scope-'));
  const dsh = join(root, 'dsh');
  const repoKeep = join(root, 'repo-keep');
  const repoScope = join(root, 'repo-scope');
  const slug = projectSlug('/tmp/work');
  const put = (base, r, buf) => {
    mkdirSync(dirname(join(base, r)), { recursive: true });
    writeFileSync(join(base, r), buf);
  };
  const history = { sessions: true, ledger: true, memory: false, attachments: false, promptLibrary: false, profileConfig: false };
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const old = now - 90 * day;
  const recent = now - 2 * day;
  const log = (id, createdAt) => zstdCompressSync(Buffer.from(
    `${JSON.stringify({ type: 'session', version: 4, id: id, cwd: '/tmp/work', createdAt: createdAt })}\n`, 'utf8',
  ));
  const groupId = 'session-a1a1a1a1-1111-2222-3333-444455556666';
  const otherId = 'session-b2b2b2b2-1111-2222-3333-444455556666';
  const keepRel = `sessions/${slug}/session-keep/session.v4.jsonl.zstd`;
  const dropRel = `sessions/${slug}/session-drop/session.v4.jsonl.zstd`;
  const groupRel = `sessions/${slug}/${groupId}/session.v4.jsonl.zstd`;
  const groupLedger = `bot/ledger/group-${groupId}.jsonl`;
  const otherLedger = `bot/ledger/group-${otherId}.jsonl`;

  put(dsh, keepRel, log('session-keep', recent));
  put(dsh, dropRel, log('session-drop', old));
  put(dsh, groupRel, log(groupId, recent));
  put(dsh, groupLedger, Buffer.from(`${JSON.stringify({ time: recent, who: 'User' })}\n`, 'utf8'));
  put(dsh, otherLedger, Buffer.from(`${JSON.stringify({ time: recent, who: 'User' })}\n`, 'utf8'));

  // 一、保留期：不设白名单，只看时间。
  const kept = await exportSnapshot({
    home: dsh,
    repoDir: repoKeep,
    profile: 'web',
    history: history,
    scope: buildFilter({}),
    cutoffMs: now - 30 * day,
    previousFiles: [],
    restorableOnly: true,
  });
  check('保留期内的会话导出了', existsSync(join(repoKeep, 'home', keepRel)));
  check('超期的会话没导出', !existsSync(join(repoKeep, 'home', dropRel)));
  check('超期的会话被计数', kept.expired === 1, String(kept.expired));

  // 二、范围：只同步一个群。
  const scoped = await exportSnapshot({
    home: dsh,
    repoDir: repoScope,
    profile: 'web',
    history: history,
    scope: buildFilter({ groups: [groupId] }),
    cutoffMs: now - 30 * day,
    previousFiles: [],
    restorableOnly: true,
  });
  check('选中的群账本导出了', existsSync(join(repoScope, 'home', groupLedger)));
  check('没选中的群账本没导出', !existsSync(join(repoScope, 'home', otherLedger)));
  check('选中群的会话在范围内', existsSync(join(repoScope, 'home', groupRel)));
  check('范围外的普通会话不同步', !existsSync(join(repoScope, 'home', keepRel)));
  check('范围外的文件被计数', scoped.skippedScope >= 2, String(scoped.skippedScope));

  // 三、仓库瘦身：把会话这一类关掉后，仓库里已有的会话文件要删掉。
  put(repoScope, join('home', keepRel), log('session-keep', recent));
  put(repoScope, join('home', dropRel), log('session-drop', old));
  const slim = await exportSnapshot({
    home: dsh,
    repoDir: repoScope,
    profile: 'web',
    history: { ...history, sessions: false },
    scope: buildFilter({ groups: [groupId] }),
    cutoffMs: now - 30 * day,
    previousFiles: [keepRel, dropRel, groupRel],
    restorableOnly: true,
  });
  check('关掉会话后仓库里的会话文件被删掉',
    !existsSync(join(repoScope, 'home', keepRel))
    && !existsSync(join(repoScope, 'home', dropRel))
    && !existsSync(join(repoScope, 'home', groupRel)));
  check('删了几个文件被报出来', slim.removedFiles === 3, String(slim.removedFiles));
  check('基线里不再有被删的文件',
    slim.managedFiles.every((rel) => rel !== keepRel && rel !== dropRel && rel !== groupRel), JSON.stringify(slim.managedFiles));
  check('群账本还在', existsSync(join(repoScope, 'home', groupLedger)));

  rmSync(root, { recursive: true, force: true });
}

if (failed === 0) {
  console.log('✓ 同步功能纯函数自检通过');
  process.exit(0);
}
console.log(`✗ 同步功能自检有 ${failed} 项未通过`);
process.exit(1);