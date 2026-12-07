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
// 会话日志是 zstd 压缩的 JSONL（可能多帧），改写要解压 → 改首行 → 重压。

import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

/** 一行 JSONL 的结束符。 */
const LF = 0x0a;

/** 会话文件是否 zstd 压缩。 */
function isZstd(file) {
  return file.endsWith('.zstd');
}

/**
 * 解压（若需要）。
 *
 * @param {Buffer} buf 文件内容。
 * @param {string} file 文件名（决定是否解压）。
 * @returns {Buffer} JSONL 原文。
 */
function decode(buf, file) {
  return isZstd(file) ? zstdDecompressSync(buf) : buf;
}

/**
 * 压缩（若需要）。
 *
 * @param {Buffer} raw JSONL 原文。
 * @param {string} file 文件名。
 * @returns {Buffer} 可落盘的内容。
 */
function encode(raw, file) {
  return isZstd(file) ? zstdCompressSync(raw) : raw;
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
    head = splitHead(decode(buf, file)).head.toString('utf8');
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
  let raw;
  try {
    raw = decode(buf, file);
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
  return encode(Buffer.concat([head, parts.rest]), file);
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
    return decode(buf, file).toString('utf8');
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