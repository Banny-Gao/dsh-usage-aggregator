#!/usr/bin/env node
/**
 * scripts/sync-check.mjs
 *
 * 「DS Bot 同步」的纯函数自检：不碰网络、不碰用户真实的 $DSH_HOME。
 *
 * 这里守的是四条最容易悄悄坏掉、且坏了以后**看起来正常**的规则：
 *   · 脱敏：state.json 里的 IM token 必须被清空，用量计数（tokens）必须留着；
 *   · 扫凭证：历史正文里的 Key 形状必须被认出来（认不出就等于把 Key 推上去了）；
 *   · 路径映射：最长前缀 + 未命中保留原路径（映射错位会把会话塞进不存在的目录）；
 *   · 会话 cwd：解压 → 改首行 cwd → 重压，必须能原样读回（跨系统还原的唯一手段）。
 *
 * 用法：node scripts/sync-check.mjs
 */

import { readFileSync } from 'node:fs';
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
const { readSessionCwd, patchSessionCwd, projectSlug } = await load('session-file.js');
const { normalizeSettings, DEFAULT_SETTINGS } = await load('settings.js');
const { derivePathMap, mergePathMap } = await load('analyze.js');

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
  check('expandHome 展开 ~', expandHome('~/x', '/home/u') === '/home/u/x');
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

  check('mac 路径的项目目录名', projectSlug('/Users/gaozhipeng/Desktop/Yu') === '--Users-gaozhipeng-Desktop-Yu--');
  check('Windows 路径的项目目录名', projectSlug('C:\\Users\\bob\\Desktop\\Yu') === '--C-Users-bob-Desktop-Yu--');
  check('空路径兜底 root', projectSlug('') === '--root--');
}

/* ── 路径映射推导（不手填，从会话头算） ── */
{
  const existsSet = new Set(['/Users/me/Desktop/work', '/Users/me/Desktop/Yu', '/Users/me/work']);
  const exists = (p) => existsSet.has(p);
  const result = derivePathMap({
    sources: [
      'C:/Users/bob/Desktop/work',
      'C:/Users/bob/Desktop/Yu',
      'C:/Users/bob/Desktop/newproj',
      '/Users/me/Desktop/work',
      '/opt/nowhere/thing',
      '/mnt/data/work',
    ],
    localHome: '/Users/me',
    exists: exists,
  });
  const byFrom = new Map(result.rules.map((rule) => [rule.from, rule]));
  check('Windows 用户根被映射到家目录', byFrom.has('C:/Users/bob'), result.rules.map((r) => r.from).join(','));
  check('同一条规则合并多个会话', byFrom.get('C:/Users/bob')?.affected.length === 3, byFrom.get('C:/Users/bob')?.affected.length);
  check('目标存在时置信度升级', byFrom.get('C:/Users/bob')?.confidence === 'exists');
  check('本机已存在的路径不产生规则', result.local.includes('/Users/me/Desktop/work'));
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

if (failed === 0) {
  console.log('✓ 同步功能纯函数自检通过');
  process.exit(0);
}
console.log(`✗ 同步功能自检有 ${failed} 项未通过`);
process.exit(1);