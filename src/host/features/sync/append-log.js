// src/host/features/sync/append-log.js
//
// 追加式日志（群聊账本、记忆流水）的「谁更长谁新」比较。
//
// 为什么单独一套：会话日志是 zstd 分帧的（见 session-file.js），而 bot/ledger 与
// bot/memory 下的 .jsonl 是**每行一条记录、只追加不改写**的纯文本。两类文件的
// 「新」判定原理相同（长的那个包含短的那个），但解析方式完全不同，套用会误判。
//
// 为什么必须有这道判定：本机少写了几轮，导出时就会拿短副本盖掉对方的完整账本。
// 真机上已经发生过一次 —— 远端 1426 行的群聊账本被本机 1037 行盖掉，丢了 389 条
// 2026-12-08 的记录（本机那份是对方的严格前缀）。这和 bot/state.json 那次是同一类
// 错误：把「本机现状」当成「最新」。
//
// 判定口径：
//   · 两边逐行相同            → same
//   · 短的是长的严格前缀      → local-newer / remote-newer
//   · 互不为前缀              → diverged（两台机器各自追加过，两边都保留）
//   · 中间行不是合法 JSON     → 视为损坏，不拿它做判断
//   · 末行没有换行 / 不是合法 JSON → 正在追加途中，跳过（下次再说）

/**
 * 记录型日志的路径特征。
 *
 * 只认 bot/ledger 与 bot/memory 下的 .jsonl：bot/memory 里的 MEMORY.md 是
 * 原地改写的（短的可能是新的），不能按「长的新」判。
 *
 * @param {string} rel 相对 $DSH_HOME 的路径（用 / 分隔）。
 * @returns {boolean} 是否追加式日志。
 */
export function isAppendLog(rel) {
  if (!rel.endsWith('.jsonl')) return false;
  return rel.startsWith('bot/ledger/') || rel.startsWith('bot/memory/');
}

/**
 * 把内容切成记录行。
 *
 * 行尾的 \r 一律去掉：同一份账本在 mac 上是 LF、经 Windows 上的编辑器过一遍
 * 就可能变成 CRLF，不归一化会把它判成分叉。
 *
 * @param {Buffer|string} buf 内容。
 * @returns {{lines: string[], endClean: boolean}} 记录行与「末尾是否完整」。
 */
function readRows(buf) {
  const text = typeof buf === 'string' ? buf : buf.toString('utf8');
  if (text === '') return { lines: [], endClean: true };
  const parts = text.split('\n');
  // 末尾是换行 = 最后一条记录已经完整；否则最后一段是写了一半的尾巴，不算记录。
  const endClean = parts[parts.length - 1] === '';
  parts.pop();
  const lines = parts.map((row) => (row.endsWith('\r') ? row.slice(0, -1) : row));
  return { lines: lines, endClean: endClean };
}

/**
 * 一行是不是一条合法记录。
 *
 * @param {string} row 行。
 * @returns {boolean} 是否为对象型 JSON。
 */
function isRecord(row) {
  try {
    const value = JSON.parse(row);
    return value !== null && typeof value === 'object';
  } catch {
    return false;
  }
}

/**
 * 短的是不是长的严格前缀。
 *
 * @param {string[]} short 短。
 * @param {string[]} long 长。
 * @returns {boolean} 是否前缀。
 */
function isPrefix(short, long) {
  if (short.length >= long.length) return false;
  for (let index = 0; index < short.length; index += 1) {
    if (short[index] !== long[index]) return false;
  }
  return true;
}

/**
 * 比较本机与仓库的追加式日志。
 *
 * @param {Buffer|string} localBuf 本机内容。
 * @param {Buffer|string} remoteBuf 仓库内容。
 * @returns {{kind: string, local: number, remote: number, reason: string}} 比较结果。
 */
export function compareAppendLog(localBuf, remoteBuf) {
  const local = readRows(localBuf);
  const remote = readRows(remoteBuf);
  const result = { kind: '', local: local.lines.length, remote: remote.lines.length, reason: '' };

  // 已经写完整的行里有一条不是合法记录 = 文件坏了，不比长短。
  const localDamage = local.lines.findIndex((row) => !isRecord(row));
  const remoteDamage = remote.lines.findIndex((row) => !isRecord(row));
  if (localDamage !== -1 && remoteDamage !== -1) return { ...result, kind: 'both-damaged', reason: `第 ${localDamage + 1} 行起不是合法记录` };
  if (localDamage !== -1) return { ...result, kind: 'local-damaged', reason: `第 ${localDamage + 1} 行不是合法记录` };
  if (remoteDamage !== -1) return { ...result, kind: 'remote-damaged', reason: `第 ${remoteDamage + 1} 行不是合法记录` };

  // 末行没写完：谁在写就跳过谁，别拿半条记录去覆盖对方。
  if (!local.endClean) return { ...result, kind: 'local-busy', reason: '末行还没写完' };
  if (!remote.endClean) return { ...result, kind: 'remote-busy', reason: '仓库那份末行还没写完' };

  if (local.lines.length === remote.lines.length) {
    const same = local.lines.every((row, index) => row === remote.lines[index]);
    return { ...result, kind: same ? 'same' : 'diverged', reason: same ? '' : '等长但内容不同' };
  }
  if (isPrefix(remote.lines, local.lines)) return { ...result, kind: 'local-newer' };
  if (isPrefix(local.lines, remote.lines)) return { ...result, kind: 'remote-newer' };
  return { ...result, kind: 'diverged', reason: '两边各自追加过，互不为前缀' };
}
/**
 * 一条记录的绝对时刻。
 *
 * 群聊账本用 epoch 毫秒（number），记忆流水用 ISO 字符串 —— 两种都要认。
 *
 * @param {object} record 记录。
 * @returns {number} 毫秒；认不出来时返回 NaN。
 */
function timeOf(record) {
  const value = record === null || record === undefined ? undefined : record.time;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Number.NaN;
}

/**
 * 两边各自追加过时，把两份记录按时间并成一份。
 *
 * 为什么可以这么并：账本与记忆流水都是「只追加、且各自按时间递增」的整体
 * （实测 45 份账本与 2 份流水无一倒序）。两条各自有序的序列按时间归并，
 * 结果保留各自原有的先后，只是把对方那段插进来 —— 谁都不会丢记录。
 *
 * 合并结果与调用顺序无关（同一时刻的两条按内容定序），所以两台机器各跑一次
 * 会得到逐字节相同的结果，不会来回打架。
 *
 * @param {Buffer|string} localBuf 本机内容。
 * @param {Buffer|string} remoteBuf 仓库内容。
 * @returns {{buf: Buffer, added: number}|null} 合并结果；不可合并时返回 null。
 */
export function mergeAppendLog(localBuf, remoteBuf) {
  const local = readRows(localBuf);
  const remote = readRows(remoteBuf);
  if (!local.endClean || !remote.endClean) return null;

  const rows = [];
  for (const row of local.lines) rows.push({ row: row, side: 0 });
  for (const row of remote.lines) rows.push({ row: row, side: 1 });
  const times = rows.map((item) => {
    try {
      return timeOf(JSON.parse(item.row));
    } catch {
      return Number.NaN;
    }
  });
  if (times.some((value) => Number.isNaN(value))) return null;
  for (let index = 0; index < rows.length; index += 1) rows[index].time = times[index];

  const localRows = rows.filter((item) => item.side === 0);
  const remoteRows = rows.filter((item) => item.side === 1);
  const localSet = new Set(localRows.map((item) => item.row));
  const seen = new Set();
  const merged = [];
  let left = 0;
  let right = 0;
  let added = 0;
  while (left < localRows.length || right < remoteRows.length) {
    let take;
    if (left >= localRows.length) take = remoteRows[right++];
    else if (right >= remoteRows.length) take = localRows[left++];
    else if (localRows[left].time !== remoteRows[right].time) {
      take = localRows[left].time < remoteRows[right].time ? localRows[left++] : remoteRows[right++];
    } else {
      // 同一时刻的两条记录按内容定序：这样两台机器各并一次得到同一份结果。
      take = localRows[left].row <= remoteRows[right].row ? localRows[left++] : remoteRows[right++];
    }
    // 同一条记录两边都有（公共前缀那种）：只留一份。
    if (seen.has(take.row)) continue;
    seen.add(take.row);
    merged.push(take.row);
    if (!localSet.has(take.row)) added += 1;
  }
  return { buf: Buffer.from(merged.length === 0 ? '' : merged.join('\n') + '\n', 'utf8'), added: added };
}
