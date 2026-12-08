// src/host/features/sync/session-file.js
//
// 会话日志的 cwd：读出来、按映射改写。
//
// 为什么需要这一步
// ----------------
// DSH 把会话按**工作目录**分目录存放，目录名是 cwd 编码出来的：
//   /Users/gaozhipeng/Desktop/work  →  sessions/--Users-gaozhipeng-Desktop-work--/
//   C:\Users\bob\Desktop\work       →  sessions/--C-Users-bob-Desktop-work--/
// 两台机器的 cwd 永远不同，所以**直接拷目录等于丢历史**：Host 按自己的 cwd
// 去找项目目录，找不到就当没有。
//
// 做法：从会话日志第一行（type=session）里读出真实 cwd → 按 pathMap 映射成
// 本机路径 → 改写这一行 → 按本机规则重算项目目录名。目录名只是索引，cwd 才是
// 事实来源。
//
// 会话日志是 zstd 压缩的 JSONL，而且**是多帧的**：DSH 每追加一批事件就压一帧接在后面。
// Node 的 zstdDecompressSync 只解**第一帧**，直接对它「解压 → 改 → 重压」会把后面
// 所有帧丢掉 —— 还原出来的会话就只剩一行头，历史全空（真机上踩过）。
//
// 所以这里自己走帧：第一帧里是会话头（type=session 那一行），改写只重压第一帧，
// 后面的帧**原样接回去**，一个字节都不动。要读全文（扫凭证用）就逐帧解压再拼接。

import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

/** 一行 JSONL 的结束符。 */
const LF = 0x0a;

/** 会话文件是否 zstd 压缩。 */
function isZstd(file) {
  return file.endsWith('.zstd');
}

/** zstd 帧的魔数（小端读出来是 0xFD2FB528）。 */
const ZSTD_MAGIC = 0xfd2fb528;

/**
 * 一帧 zstd 占多少字节。
 *
 * 按 RFC 8878 的帧格式走：魔数 → 帧头描述符（FHD）→ 可选的窗口描述 / 字典 id /
 * 原始大小 → 若干个块，直到最后一块（header 的最低位）为止。
 *
 * @param {Buffer} buf 文件内容。
 * @param {number} [offset] 起始偏移。
 * @returns {number} 这一帧的字节数；不是合法帧时返回 -1。
 */
function frameLength(buf, offset = 0) {
  if (buf.length - offset < 6) return -1;
  if (buf.readUInt32LE(offset) !== ZSTD_MAGIC) return -1;
  let pos = offset + 4;
  const descriptor = buf[pos];
  pos += 1;
  const contentSizeFlag = descriptor >> 6;
  const singleSegment = (descriptor >> 5) & 1;
  const dictionaryFlag = descriptor & 3;
  if (singleSegment !== 1) pos += 1; // 窗口描述符
  pos += [0, 1, 2, 4][dictionaryFlag]; // 字典 id
  pos += [singleSegment === 1 ? 1 : 0, 2, 4, 8][contentSizeFlag]; // 原始大小
  for (;;) {
    if (pos + 3 > buf.length) return -1;
    const header = buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16);
    const last = header & 1;
    const type = (header >> 1) & 3;
    const size = header >> 3;
    pos += 3 + (type === 1 ? 1 : size); // RLE 块只占 1 字节
    if (last === 1) break;
    if (pos > buf.length) return -1;
  }
  // 最后一块也要在缓冲区内：Host 正在追加时，尾帧可能正好缺最后几个字节。
  // 不查这一下，截断的帧会被当成完整帧，解出来的半行 JSON 会被误判成「事件解析失败」。
  if (pos > buf.length) return -1;
  // 帧尾可能还有 4 字节校验和（FHD 的 bit2 说了算），漏掉它下一帧就错位、扫到一半就停。
  if ((descriptor & 4) !== 0) {
    pos += 4;
    if (pos > buf.length) return -1;
  }
  return pos - offset;
}

/**
 * 解压第一帧（会话头在这里）。
 *
 * @param {Buffer} buf 文件内容。
 * @returns {Buffer} 第一帧的 JSONL 原文。
 */
function decodeFirstFrame(buf) {
  const length = frameLength(buf, 0);
  return length > 0 ? zstdDecompressSync(buf.subarray(0, length)) : zstdDecompressSync(buf);
}

/**
 * 逐帧解压，返回完整帧的内容与尾帧状态。
 *
 * 会话文件是追加写的，最后一个帧可能只写了一半。这里只解**完整帧**，把
 * tailPartial 交给调用方判断：半个尾帧说明「正在写」，不是数据损坏。
 *
 * @param {Buffer} buf 文件内容。
 * @returns {{parts: Buffer[], tailPartial: boolean, damaged: boolean}} 解压结果。
 */
function decodeFrames(buf) {
  const parts = [];
  let offset = 0;
  let tailPartial = false;
  let damaged = false;
  while (offset < buf.length) {
    const length = frameLength(buf, offset);
    if (length <= 0) {
      // 帧头还是 zstd 魔数却读不完整：多半是 Host 正在追加的尾帧。
      if (buf.length - offset >= 4 && buf.readUInt32LE(offset) === ZSTD_MAGIC) tailPartial = true;
      else damaged = true;
      break;
    }
    parts.push(zstdDecompressSync(buf.subarray(offset, offset + length)));
    offset += length;
  }
  return { parts: parts, tailPartial: tailPartial, damaged: damaged };
}

/**
 * 逐帧解压并拼接（读全文用）。
 *
 * @param {Buffer} buf 文件内容。
 * @returns {Buffer} 完整的 JSONL 原文。
 */
export function decodeAllFrames(buf) {
  const frames = decodeFrames(buf);
  if (frames.parts.length === 0) return zstdDecompressSync(buf);
  return Buffer.concat(frames.parts);
}

/**
 * 取首行的字节区间。
 *
 * @param {Buffer} raw JSONL 原文。
 * @returns {{head: Buffer, rest: Buffer}} 首行与其余部分（含换行符）。
 */
function splitHead(raw) {
  const index = raw.indexOf(LF);
  if (index === -1) return { head: raw, rest: Buffer.alloc(0) };
  return { head: raw.subarray(0, index), rest: raw.subarray(index) };
}

/**
 * 读出会话的 cwd。
 *
 * 解析失败、首行不是 session、没有 cwd —— 一律返回 null，调用方据此跳过该文件
 * （宁可少迁一个会话，也不要写进一个半截文件）。
 *
 * @param {Buffer} buf 文件内容。
 * @param {string} file 文件名。
 * @returns {string|null} cwd 或 null。
 */
export function readSessionCwd(buf, file) {
  let head;
  try {
    // 会话头在第一帧里，只解这一帧就够（大文件整份解压是白费）。
    head = splitHead(isZstd(file) ? decodeFirstFrame(buf) : buf).head.toString('utf8');
  } catch {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(head);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || parsed.type !== 'session') return null;
  return typeof parsed.cwd === 'string' ? parsed.cwd : null;
}

/**
 * 把会话首行的 cwd 改成指定值。
 *
 * @param {Buffer} buf 文件内容。
 * @param {string} file 文件名。
 * @param {string} nextCwd 目标 cwd。
 * @returns {Buffer|null} 改好的内容；无需改动或无法解析时返回 null。
 */
export function patchSessionCwd(buf, file, nextCwd) {
  if (!isZstd(file)) {
    const parts = splitHead(buf);
    let parsed;
    try {
      parsed = JSON.parse(parts.head.toString('utf8'));
    } catch {
      return null;
    }
    if (parsed === null || typeof parsed !== 'object' || parsed.type !== 'session') return null;
    if (parsed.cwd === nextCwd) return null;
    parsed.cwd = nextCwd;
    return Buffer.concat([Buffer.from(JSON.stringify(parsed), 'utf8'), parts.rest]);
  }

  // 多帧文件：只重压第一帧，其余帧原样接回去。
  const firstLength = frameLength(buf, 0);
  const first = firstLength > 0 ? buf.subarray(0, firstLength) : buf;
  const tail = firstLength > 0 ? buf.subarray(firstLength) : Buffer.alloc(0);
  let raw;
  try {
    raw = zstdDecompressSync(first);
  } catch {
    return null;
  }
  const parts = splitHead(raw);
  let parsed;
  try {
    parsed = JSON.parse(parts.head.toString('utf8'));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || parsed.type !== 'session') return null;
  if (parsed.cwd === nextCwd) return null;
  parsed.cwd = nextCwd;
  const head = Buffer.from(JSON.stringify(parsed), 'utf8');
  return Buffer.concat([zstdCompressSync(Buffer.concat([head, parts.rest])), tail]);
}

/**
 * 把会话日志的全文交出去（密钥扫描用）。
 *
 * 解压失败返回空串：扫不动不等于干净，但也不该让整个同步卡死在一条坏文件上 ——
 * 上层的扫描会把「解压失败」单独计数并提示。
 *
 * @param {Buffer} buf 文件内容。
 * @param {string} file 文件名。
 * @returns {string} 文本（可能为空串）。
 */
export function decodeText(buf, file) {
  try {
    // 扫凭证要的是**全文**：多帧文件必须逐帧解开再拼，只解第一帧等于漏扫。
    return (isZstd(file) ? decodeAllFrames(buf) : buf).toString('utf8');
  } catch {
    return '';
  }
}

/**
 * cwd → 会话项目目录名，与 DSH 会话持久化同一套规则。
 *
 * 规则：`/`、`\`、`:` 折叠成一个 `-`；字母数字与 `._-` 原样保留；其它字符写成
 * `~XXXX`（四位大写十六进制码位）；整体包在 `--` 里，最长 251 字符。
 *
 * @param {string} cwd 工作目录。
 * @returns {string} 目录名。
 */
export function projectSlug(cwd) {
  let readable = '';
  let separatorRun = false;
  for (let index = 0; index < cwd.length; index += 1) {
    const code = cwd.charCodeAt(index);
    const char = String.fromCharCode(code);
    if (char === '/' || char === '\\' || char === ':') {
      if (!separatorRun) readable += '-';
      separatorRun = true;
    } else if (char !== '~' && /^[A-Za-z0-9._-]$/.test(char)) {
      readable += char;
      separatorRun = false;
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`;
      separatorRun = false;
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root';
  return `--${slug.slice(0, 251)}--`;
}

/**
 * 读一份会话日志的完整事件流。
 *
 * 判「坏」的标准只有两个：完整的帧之间出现 seq 断层/重复，或者 JSON 解析失败。
 * 半个尾帧不算坏 —— 那是 Host 正在追加，调用方按「忙」跳过即可。
 *
 * @param {Buffer} buf 文件内容。
 * @param {string} file 文件名。
 * @returns {{header: object|null, events: object[], lines: string[], lastSeq: number|null, tailPartial: boolean, damaged: boolean, reason: string}} 日志。
 */
export function readSessionLog(buf, file) {
  const result = {
    header: null,
    events: [],
    lines: [],
    lastSeq: null,
    tailPartial: false,
    damaged: false,
    reason: '',
  };

  let raw;
  if (isZstd(file)) {
    let frames;
    try {
      frames = decodeFrames(buf);
    } catch {
      result.damaged = true;
      result.reason = 'zstd';
      return result;
    }
    if (frames.damaged) {
      result.damaged = true;
      result.reason = 'frame';
      return result;
    }
    result.tailPartial = frames.tailPartial;
    if (frames.parts.length === 0) {
      result.damaged = true;
      result.reason = 'empty';
      return result;
    }
    raw = Buffer.concat(frames.parts);
  } else {
    raw = buf;
  }

  const lines = raw.toString('utf8').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (lines.length === 0) {
    result.damaged = true;
    result.reason = 'empty';
    return result;
  }

  let header;
  try {
    header = JSON.parse(lines[0]);
  } catch {
    result.damaged = true;
    result.reason = 'header';
    return result;
  }
  if (header === null || typeof header !== 'object' || header.type !== 'session') {
    result.damaged = true;
    result.reason = 'header';
    return result;
  }
  result.header = header;

  let previous = null;
  for (let index = 1; index < lines.length; index += 1) {
    let event;
    try {
      event = JSON.parse(lines[index]);
    } catch {
      result.damaged = true;
      result.reason = 'event';
      return result;
    }
    if (event === null || typeof event !== 'object' || !Number.isInteger(event.seq)) {
      result.damaged = true;
      result.reason = 'seq';
      return result;
    }
    if (previous !== null && event.seq !== previous + 1) {
      result.damaged = true;
      result.reason = 'gap';
      return result;
    }
    previous = event.seq;
    result.events.push(event);
    result.lines.push(lines[index]);
  }
  if (result.events.length === 0) {
    result.damaged = true;
    result.reason = 'no-events';
    return result;
  }
  result.lastSeq = previous;
  return result;
}

/**
 * 两个字符串数组是否逐项相同。
 *
 * @param {string[]} left 左。
 * @param {string[]} right 右。
 * @returns {boolean} 是否相同。
 */
function sameLines(left, right) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/**
 * 短的那个数组是不是长的那个的前缀。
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
 * 比较本机会话与仓库会话。
 *
 * 会话是追加写的，正常情况下短的那份是长的那份的前缀：
 *   · 本机更长  → local-newer（导出时写本机，还原时不要覆盖本机）
 *   · 仓库更长  → remote-newer（还原时写仓库，导出时不要覆盖仓库）
 *   · 等长但事件不同 / 互不为前缀 → diverged（分叉，两边都保留）
 *   · 任一份损坏 / 正在追加尾帧 → 跳过，不拿它做判断
 *
 * 比较只比**事件行**，不比头里的 cwd：同一份历史在两台机器上可以落在不同目录。
 *
 * @param {Buffer} localBuf 本机文件内容。
 * @param {string} localFile 本机文件名。
 * @param {Buffer} remoteBuf 仓库文件内容。
 * @param {string} remoteFile 仓库文件名。
 * @returns {{kind: string, local: object, remote: object, reason: string}} 比较结果。
 */
export function compareSessionLogs(localBuf, localFile, remoteBuf, remoteFile) {
  const local = readSessionLog(localBuf, localFile);
  const remote = readSessionLog(remoteBuf, remoteFile);
  const summary = (log) => ({
    lastSeq: log.lastSeq,
    count: log.events.length,
    tailPartial: log.tailPartial,
    damaged: log.damaged,
    reason: log.reason,
  });
  const result = { kind: '', local: summary(local), remote: summary(remote), reason: '' };

  if (local.damaged && remote.damaged) return { ...result, kind: 'both-damaged', reason: local.reason };
  if (local.damaged) return { ...result, kind: 'local-damaged', reason: local.reason };
  if (remote.damaged) return { ...result, kind: 'remote-damaged', reason: remote.reason };
  if (local.tailPartial && remote.tailPartial) return { ...result, kind: 'both-busy' };
  if (local.tailPartial) return { ...result, kind: 'local-busy' };
  if (remote.tailPartial) return { ...result, kind: 'remote-busy' };

  const localId = typeof local.header.id === 'string' ? local.header.id : '';
  const remoteId = typeof remote.header.id === 'string' ? remote.header.id : '';
  if (localId !== '' && remoteId !== '' && localId !== remoteId) {
    return { ...result, kind: 'diverged', reason: 'session-id' };
  }
  if (sameLines(local.lines, remote.lines)) return { ...result, kind: 'same' };
  if (isPrefix(remote.lines, local.lines)) return { ...result, kind: 'local-newer' };
  if (isPrefix(local.lines, remote.lines)) return { ...result, kind: 'remote-newer' };
  return { ...result, kind: 'diverged' };
}
