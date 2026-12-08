// src/host/features/sync/manifest.js
//
// 同步清单：哪些路径进快照、哪些路径能从快照还原。
//
// 分成「导出清单」与「可还原清单」两套，是因为两者的安全边界不同：
//   · 导出是从本机读，读多了只是仓库变大；
//   · 还原是往本机写，写错一个文件就可能让正在运行的 Host 状态错乱。
// 所以导出清单宽（含 bot/state.json、profiles 配置），可还原清单窄（只有历史）。
//
// 为什么 bot/state.json 只出不进：
//   Host 运行期间，state.json 是内存里的副本，Bot 一动就会被整份重写覆盖。
//   插件在运行中把它改回仓库版本，等于白改，还可能让内存与磁盘短时间不一致。
//   拉取团队配置必须等 Host 停止后由外部执行 —— 面板与工具都会把这件事说清楚。

/**
 * 永不进仓库的路径。
 *
 * 每一条都是「要么是秘密，要么是派生物，要么会骗到下一次启动」：
 *   secrets.json / .credentials.yaml / phone.json       明文凭证
 *   storages/mcp_connector.json                          MCP 连接器内含 API Key
 *   *.sqlite(-wal/-shm)                                  可重建的索引
 *   state.lock / session.lock                            host 存活凭据，跨机复制会让另一方误判
 *   node_modules                                         平台相关，重装即可
 *   logs                                                 噪声
 */
export const EXCLUDES = Object.freeze([
  '**/state.lock',
  '**/session.lock',
  '**/secrets.json',
  '**/.credentials.yaml',
  '**/phone.json',
  '**/mcp_connector.json',
  '**/*.sqlite',
  '**/*.sqlite-wal',
  '**/*.sqlite-shm',
  '**/*.db-wal',
  '**/*.db-shm',
  '**/node_modules/**',
  '**/logs/**',
  '**/.DS_Store',
  '**/Thumbs.db',
  '**/journal.torn',
]);

/**
 * 历史范围 → 导出的相对路径前缀。
 *
 * 值是相对 $DSH_HOME 的路径（{profile} 会被展开成真实 profile 名）。
 */
const GROUP_INCLUDES = Object.freeze({
  sessions: ['sessions'],
  ledger: ['bot/ledger'],
  // 不含 bot/learning/state.json：它在 Host 运行期间被整份读改写（ds-bot 的
  // src/host/learning.js 里 read→改→临时文件→rename），和 bot/state.json 同一类。
  // 收进来只会在远端留一份永远还原不回去、还会被内存副本覆盖的副本。
  // 同理不含 bot/im/*.json：那是 IM 的运行时轮询游标，跨机复制会让对方跳过消息。
  memory: ['bot/memory', 'bot/segment-notes'],
  attachments: ['attachments'],
  promptLibrary: ['prompt-library'],
  profileConfig: [
    'profiles/{profile}/package.json',
    'profiles/{profile}/pnpm-lock.yaml',
    'profiles/{profile}/pnpm-workspace.yaml',
    'profiles/{profile}/cordis.patch.yml',
    'profiles/{profile}/cordis.yml',
  ],
});

/**
 * 只有历史能在运行中的 Host 上安全还原。
 *
 * 这里的每一项都是「追加写」或「只被读取」的文件；写进去最坏只是下次读到时
 * 多几条记录。bot/state.json、profiles 配置、storages 都不在这个名单里。
 */
const RESTORABLE = Object.freeze([
  'sessions',
  'bot/ledger',
  'bot/memory',
  'bot/segment-notes',
  'attachments',
  'prompt-library',
]);

/**
 * 总是导出、与历史范围无关的两项。
 *
 * state.json 是团队配置（只出不进），workspace.json 是工作区清单（没有它，
 * 新机器上的会话列表会归到默认工作区）。
 */
const ALWAYS_INCLUDE = Object.freeze(['bot/state.json', 'storages/workspace.json']);

/**
 * 简易 glob → 正则，支持 ** 与 *。
 *
 * 只处理本文件里实际用到的两种通配：`**` 跨目录、`*` 单段。
 *
 * @param {string} glob 模式。
 * @returns {RegExp} 正则。
 */
export function globToRegExp(glob) {
  let source = '';
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === '*') {
      if (glob[index + 1] === '*') {
        source += '.*';
        index += 1;
        if (glob[index + 1] === '/') index += 1;
      } else {
        source += '[^/]*';
      }
    } else if ('\\^$.|?+()[]{}'.includes(char)) {
      source += `\\${char}`;
    } else {
      source += char;
    }
  }
  return new RegExp(`^${source}$`);
}

/** 预先编译好的排除规则。 */
const EXCLUDE_RES = EXCLUDES.map((glob) => globToRegExp(glob));

/**
 * 某个相对路径是否被排除。
 *
 * @param {string} rel 相对 $DSH_HOME 的路径（用 / 分隔）。
 * @returns {boolean} 是否排除。
 */
export function isExcluded(rel) {
  for (const re of EXCLUDE_RES) {
    if (re.test(rel)) return true;
  }
  return false;
}

/**
 * 按历史范围生成导出清单。
 *
 * @param {object} history 归一化后的历史范围。
 * @param {string} profile 当前 profile 名（展开 profiles/{profile}）。
 * @param {{restorableOnly?: boolean}} [options] 选项。
 * @returns {string[]} 相对路径清单（目录或文件）。
 */
export function includesFor(history, profile, options) {
  const list = [...ALWAYS_INCLUDE];
  for (const key of Object.keys(GROUP_INCLUDES)) {
    if (history[key] !== true) continue;
    for (const item of GROUP_INCLUDES[key]) list.push(item.replaceAll('{profile}', profile));
  }
  // 只列可还原的：一键同步推上去的东西，下次必须还能还回来。配置类推上去还原不了，
  // 只会在远端把另一台机器的版本覆盖掉（见文件头「为什么 bot/state.json 只出不进」）。
  if (options !== null && options !== undefined && options.restorableOnly === true) {
    return list.filter((item) => isRestorable(item));
  }
  return list;
}

/**
 * 某个相对路径能不能在运行中的 Host 上还原。
 *
 * @param {string} rel 相对 $DSH_HOME 的路径（用 / 分隔）。
 * @returns {boolean} 是否可还原。
 */
export function isRestorable(rel) {
  for (const prefix of RESTORABLE) {
    if (rel === prefix || rel.startsWith(`${prefix}/`)) return true;
  }
  return false;
}
