// src/host/features/dingtalk/auth.js
//
// 「一键授权」的纯函数：认出设备码、验证链接、结果 JSON，以及该用哪个 profile。
//
// 为什么单独放一个文件：这里全是**纯解析** —— 给定一段 dws 的输出，回答
// 「设备码是多少」「验证链接是哪个」「这次授权成没成」「该带哪个 profile」。
// 把它们从操作层里拆出来，离线自检就能直接喂一段文本断言，不必真的拉起进程；
// 操作层只负责「把 dws 拉起来 + 把状态记下来」。
//
// ⚠️ 认不出来就返回空 / null，**不猜**：设备码猜错了用户扫的是另一个码，
// profile 猜错了就换了一个身份。

import { parseJsonLoose } from './dws.js';

/** 授权阶段：还没开始。 */
export const AUTH_PHASE_IDLE = 'idle';

/** 授权阶段：流程在跑，等用户扫码。 */
export const AUTH_PHASE_WAITING = 'waiting';

/** 授权阶段：授权成功。 */
export const AUTH_PHASE_DONE = 'done';

/** 授权阶段：授权失败。 */
export const AUTH_PHASE_FAILED = 'failed';

/** 设备码在输出里的样子：「authorization code: TRFP-DDXS」。 */
const USER_CODE_PATTERN = /authorization\s+code:\s*([A-Za-z0-9-]+)/i;

/** 输出里的链接。 */
const URL_PATTERN = /https:\/\/[^\s"'<>]+/g;

/** 「带码的链接」那一行的标签。 */
const LINK_LABEL = 'Authorization link (code included):';

/**
 * 造一份空授权状态。
 *
 * @returns {{running: boolean, phase: string, userCode: string, verifyUrl: string, profile: string, ok: boolean, error: string, startedAt: number, finishedAt: number}} 状态。
 */
export function createAuthState() {
  return {
    running: false,
    phase: AUTH_PHASE_IDLE,
    userCode: '',
    verifyUrl: '',
    profile: '',
    ok: false,
    error: '',
    startedAt: 0,
    finishedAt: 0,
  };
}

/**
 * 从一段输出里认出设备码与验证链接。
 *
 * @param {string} text dws 的输出（多少段都行）。
 * @returns {{userCode: string, verifyUrl: string}} 认出来就是值，认不出来就是空串。
 */
export function parseAuthProgress(text) {
  const source = String(text ?? '');
  const matched = USER_CODE_PATTERN.exec(source);
  const userCode = matched === null ? '' : matched[1].trim();

  const urls = source.match(URL_PATTERN) ?? [];
  // 带 user_code 的那个才是「扫一下就能授权」的链接；手动输码那条没有 user_code，
  // 拿来扫码只会扫出一个「请手动输入验证码」的页面。
  const withCode = urls.find((url) => url.includes('user_code='));
  if (withCode !== undefined) return { userCode, verifyUrl: withCode };

  // 没有 user_code 的链接时，退到「带码的链接」那一行后面跟的那个。
  const label = source.indexOf(LINK_LABEL);
  if (label >= 0) {
    const tail = source.slice(label).match(URL_PATTERN) ?? [];
    if (tail.length > 0) return { userCode, verifyUrl: tail[0] };
  }
  return { userCode, verifyUrl: '' };
}

/**
 * 从输出尾部里找出授权结果那份 JSON。
 *
 * @param {string} text dws 的输出。
 * @returns {Array<object>} 认出来的 JSON 对象（按出现顺序）。
 */
function extractJsonObjects(text) {
  const source = String(text ?? '');
  const found = [];
  for (let start = 0; start < source.length; start += 1) {
    if (source[start] !== '{') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let index = start; index < source.length; index += 1) {
      const char = source[index];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === '\\') {
        escaped = true;
        continue;
      }
      if (char === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (char === '{') depth += 1;
      else if (char === '}') {
        depth -= 1;
        if (depth === 0) {
          end = index;
          break;
        }
      }
    }
    if (end < 0) continue;
    const parsed = parseJsonLoose(source.slice(start, end + 1));
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) found.push(parsed);
    start = end;
  }
  return found;
}

/**
 * 取输出末尾最后一行有内容的文本（失败时用来当原因）。
 *
 * @param {string} text 原始输出。
 * @returns {string} 末尾一行；没有就是空串。
 */
function tailLine(text) {
  const lines = String(text ?? '').split('\n').filter((line) => line.trim() !== '');
  if (lines.length === 0) return '';
  return lines[lines.length - 1].trim().slice(0, 300);
}

/**
 * 从输出尾部认出授权结果。
 *
 * @param {string} text dws 的输出。
 * @returns {{ok: boolean, error: string}} 成没成；失败原因取结果里的 message，没有就取输出最后一行。
 */
export function parseAuthResult(text) {
  const source = String(text ?? '');
  const objects = extractJsonObjects(source);
  const result = objects
    .slice()
    .reverse()
    .find((item) => 'success' in item || 'token_valid' in item || 'message' in item);
  if (result === undefined) {
    // 没有结果 JSON：如实说没成，原因是输出末尾那一行。
    return { ok: false, error: tailLine(source) };
  }
  const success = result.success === true;
  const tokenValid = result.token_valid;
  if (success && tokenValid !== false) return { ok: true, error: '' };
  const message = typeof result.message === 'string' ? result.message.trim() : '';
  return { ok: false, error: message === '' ? tailLine(source) : message };
}

/**
 * 这个 profile 标识是不是「corpId:userId」那种稳定标识。
 *
 * dws 的 profile 有两种键：稳定标识与显示名（corpName-userName）。
 * 显示名会随组织名 / 用户名变，而且同一个人常常**同时**存在两条（不带 --profile
 * 登录就会多出一条显示名的）。授权要认得准，就用稳定标识那条。
 *
 * @param {unknown} value 待判断的标识。
 * @returns {boolean} 是稳定标识就是 true。
 */
function isStableProfileId(value) {
  return typeof value === 'string' && value.includes(':');
}

/**
 * 造一条 profile 的挑选结果。
 *
 * @param {object} entry 选中的 profile 条目。
 * @param {Array<object>} profiles 全部条目（用来在显示名与稳定标识之间取稳定那个）。
 * @returns {{id: string, corpName: string, userName: string}} 结果。
 */
function profileResult(entry, profiles) {
  const id = String(entry?.profile ?? '');
  let chosen = id;
  if (isStableProfileId(id) === false) {
    // 选中的那条是显示名：同一个身份往往还有一条稳定标识的，改用它。
    // ⚠️ 显示名那条**没有 userId 字段**（真机输出就是这样），所以身份对得上
    // 靠 corpId + userName；entry 带 userId 时再拿它收紧一层。
    const sibling = profiles.find((item) => (
      item !== null
      && typeof item === 'object'
      && isStableProfileId(item.profile)
      && item.corpId === entry.corpId
      && item.userName === entry.userName
      && (typeof entry.userId !== 'string' || item.userId === entry.userId)
    ));
    if (sibling !== undefined) chosen = String(sibling.profile);
  }
  return {
    id: chosen,
    corpName: typeof entry?.corpName === 'string' ? entry.corpName : '',
    userName: typeof entry?.userName === 'string' ? entry.userName : '',
  };
}

/**
 * 挑这次授权要用的 profile。
 *
 * 规则：优先用**过期**的那个（它的令牌已经刷不动了，正是要重新授权的那个）；
 * 没有过期的就用当前的那个；再没有就返回 null（调用方不传 --profile）。
 *
 * 为什么带上 --profile：不带的话 dws 会**新建**一个 profile（按 corpName-userName
 * 命名），用户原来的身份就留在那儿了 —— 那是另一个账号。
 *
 * @param {unknown} profileJson dws profile list --format json 的输出（字符串或已解析的对象）。
 * @returns {{id: string, corpName: string, userName: string}|null} 挑中的 profile；挑不出来就是 null。
 */
export function pickAuthProfile(profileJson) {
  const data = typeof profileJson === 'string' ? parseJsonLoose(profileJson) : profileJson;
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
  const profiles = Array.isArray(data.profiles) ? data.profiles : [];
  const hasId = (item) => (
    item !== null && typeof item === 'object' && typeof item.profile === 'string' && item.profile !== ''
  );

  // 过期的优先 —— 它的令牌刷不动了，正是要重新授权的那个。
  const expired = profiles.filter((item) => hasId(item) && item.status === 'expired');
  if (expired.length > 0) {
    const chosen = expired.find((item) => item.isCurrent === true) ?? expired[0];
    return profileResult(chosen, profiles);
  }

  // 其次当前的：isCurrent 为真的那条。
  const current = profiles.find((item) => hasId(item) && item.isCurrent === true);
  if (current !== undefined) return profileResult(current, profiles);

  // 再其次 currentProfile 指的那条 —— 认不出来就返回 null，**不猜**。
  const name = typeof data.currentProfile === 'string' ? data.currentProfile : '';
  if (name === '') return null;
  const matched = profiles.find((item) => hasId(item) && item.profile === name);
  if (matched === undefined) return null;
  return profileResult(matched, profiles);
}
