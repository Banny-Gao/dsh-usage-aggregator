// src/host/features/effort/decide.js
//
// 「推理档位」的纯判定函数。
//
// 三条判定，刻意做成**全函数**（不抛错）：它们跑在提示词装配与请求路径上，
// 这里抛错会把整个会话带下去。
//
//   · 会话是谁       —— 一个装配上下文属于哪个会话
//   · 档位是哪一档   —— 这个会话当前生效的推理档位
//   · 要不要注入     —— 深度模式开着，且档位仍是开启时的那一档
//
// 最后一条就是「还在最高档」的全部含义：客户端**只在最高档时**才让用户开
// 深度模式，所以 Host 不必再知道哪个 id 算最高档 —— 它只要守住「开的时候是
// 哪一档，现在还是不是那一档」。换模型、换档位都会让它自然失效。

/**
 * 会话身份。
 *
 * @param {object} agent 装配上下文里的 agent。
 * @returns {string|null} 会话 id；认不出时是 null。
 */
export function sessionIdOf(agent) {
  if (agent === null || agent === undefined) return null;
  try {
    const direct = agent.session !== undefined && agent.session !== null ? agent.session.id : undefined;
    if (typeof direct === 'string' && direct.length > 0) return direct;
  } catch {
    /* 没有 session 就退到 agent.id */
  }
  if (typeof agent.id === 'string' && agent.id.length > 0) return agent.id;
  return null;
}

/**
 * 这个会话当前生效的推理档位。
 *
 * 先读 agent.model.current()：那是**持久化在会话日志里的选择**（pending 优先，
 * 其后是上一次请求用过的），也就是下一次请求真正会用的那一档。
 * 再退到 agent.options.reasoningEffort —— 那是「还没记录过选择时」的活路由兜底。
 *
 * @param {object} agent 装配上下文里的 agent。
 * @returns {string|null} 档位 id；没选时是 null。
 */
export function effortOfAgent(agent) {
  if (agent === null || agent === undefined) return null;
  try {
    const current = typeof agent.model?.current === 'function' ? agent.model.current() : undefined;
    if (current !== null && current !== undefined && typeof current === 'object') {
      // 记下了选择就是记下了：它没带 effort 说明走的是适配器默认档 —— 这时
      // **不能**退到 options（那是「还没记过选择时」的活路由兜底，早过期了）。
      return typeof current.reasoningEffort === 'string' && current.reasoningEffort.length > 0 ? current.reasoningEffort : null;
    }
  } catch {
    /* 取不到就往下一个来源找 */
  }
  try {
    const fallback = agent.options !== undefined && agent.options !== null ? agent.options.reasoningEffort : undefined;
    if (typeof fallback === 'string' && fallback.length > 0) return fallback;
  } catch {
    /* 没有就当没选过 */
  }
  return null;
}

/**
 * 要不要注入深度模式的那段提示词。
 *
 * @param {object|null} record 这个会话存着的深度模式记录。
 * @param {string|null} effort 当前生效的档位。
 * @returns {boolean} 该注入时是 true。
 */
export function isDeepModeActive(record, effort) {
  if (record === null || record === undefined || typeof record !== 'object') return false;
  if (record.deep !== true) return false;
  const wanted = record.effort;
  if (typeof wanted !== 'string' || wanted.length === 0) return false;
  return typeof effort === 'string' && effort === wanted;
}

/**
 * 这个档位是不是「自动」。
 *
 * Auto 是模型自己提供的一档（由模型决定用多深），不是人手选的一档 —— 所以它
 * 既不是最高档，也不能被记住成「开启深度模式时的那一档」。
 *
 * @param {object} effort 档位条目（{id, name}）。
 * @returns {boolean} 是自动档时是 true。
 */
export function isAutoEffort(effort) {
  if (effort === null || effort === undefined || typeof effort !== 'object') return false;
  const id = typeof effort.id === 'string' ? effort.id.trim().toLowerCase() : '';
  const name = typeof effort.name === 'string' ? effort.name.trim().toLowerCase() : '';
  return id === 'auto' || name === 'auto';
}

/**
 * 档位清单里最高的那一档**手动**档。
 *
 * 档位清单是从弱到强排的（模型的 efforts 就是这么给的），所以最高的手动档
 * 就是最后一个不是 Auto 的条目。
 *
 * @param {Array<object>} efforts 档位清单。
 * @returns {object|null} 最高手动档；没有手动档时是 null。
 */
export function topManualEffort(efforts) {
  if (!Array.isArray(efforts)) return null;
  const manual = efforts.filter((entry) => !isAutoEffort(entry));
  if (manual.length === 0) return null;
  return manual[manual.length - 1];
}
