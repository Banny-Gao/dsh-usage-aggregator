// src/client/features/effort/decide.js
//
// 「推理档位」的纯判定函数（客户端这一半）。
//
// ⚠️ 与 Host 半边 src/host/features/effort/decide.js 里的同名函数**各写一份**：
//   两个半边是两套独立加载的代码（浏览器里的 IIFE 与 Node 里的插件），共享
//   一份源码就得把它挪出 src/host —— 那样 Host 的产物会多带一段客户端代码。
//   这几个函数只有几行，两份比挪目录便宜。
//
// 这里的判定全是「读目录快照」得出的：档位清单来自模型自己的元数据，不是
// 一张写死的表 —— 不同模型提供的档位不一样（有的只到 high，有的到 max）。

/**
 * 这个档位是不是「自动」。
 *
 * Auto 由模型提供（模型自己决定用多深），不是人手选的一档 —— 它既不是最高
 * 档，也不能被记住成「开启深度模式时的那一档」。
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
 * 清单是从弱到强排的（模型的 efforts 就是这么给的），所以最高的手动档就是
 * 最后一个不是 Auto 的条目。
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

/**
 * 从目录快照里取出当前模型提供的档位清单。
 *
 * @param {object} snapshot 模型目录的快照。
 * @returns {Array<{id: string, name: string, description: string}>} 档位清单；取不到时是空数组。
 */
export function effortsOf(snapshot) {
  const current = snapshot !== null && snapshot !== undefined && typeof snapshot === 'object' ? snapshot.current : null;
  if (current === null || current === undefined) return [];
  const groups = Array.isArray(snapshot.groups) ? snapshot.groups : [];
  for (const group of groups) {
    if (group === null || group === undefined || group.id !== current.provider) continue;
    const models = Array.isArray(group.models) ? group.models : [];
    for (const model of models) {
      if (model === null || model === undefined || model.id !== current.model) continue;
      const reasoning = model.reasoning;
      if (reasoning === null || reasoning === undefined || !Array.isArray(reasoning.efforts)) return [];
      return reasoning.efforts
        .filter((entry) => entry !== null && entry !== undefined && typeof entry === 'object' && typeof entry.id === 'string' && entry.id.length > 0)
        .map((entry) => ({
          id: entry.id,
          name: typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : entry.id,
          description: typeof entry.description === 'string' ? entry.description : '',
        }));
    }
  }
  return [];
}

/**
 * 当前生效的档位 id。
 *
 * @param {object} snapshot 模型目录的快照。
 * @returns {string|null} 档位 id；走模型默认档时是 null。
 */
export function currentEffort(snapshot) {
  const current = snapshot !== null && snapshot !== undefined && typeof snapshot === 'object' ? snapshot.current : null;
  if (current === null || current === undefined) return null;
  return typeof current.reasoningEffort === 'string' && current.reasoningEffort.length > 0 ? current.reasoningEffort : null;
}

/**
 * 一个档位的显示名。
 *
 * @param {Array<object>} efforts 档位清单。
 * @param {string|null} id 档位 id。
 * @param {string} fallback 没有这一档时的显示文本。
 * @returns {string} 显示名。
 */
export function effortName(efforts, id, fallback) {
  if (typeof id !== 'string' || id.length === 0) return fallback;
  const found = (Array.isArray(efforts) ? efforts : []).find((entry) => entry !== null && entry !== undefined && entry.id === id);
  return found !== undefined && typeof found.name === 'string' && found.name.length > 0 ? found.name : id;
}
