// src/client/features/theme/bt-bridge.js
//
// 把 DS Bot 的外观变量接到本插件的主题上（「Aggregator 主题最高」的第二层）。
//
// 为什么要这一层
// --------------
// DSH 的 `ctx.theme.overrideTokens` 只影响 `--dsw-*` 这一套 token。而 ds-bot 的界面
// 是它自己的一套私有变量（`--bt-*`，共 144 个：bubble / main / card / sidebar / line /
// ink / accent …），由它自己的主题表算出来、写在 `html body` 选择器上。
// 所以只覆盖 `--dsw-*` 时，ds-bot 的侧栏、气泡、卡片仍然按它自己的配色画 ——
// 看起来就是「Aggregator 主题没生效」。
//
// 做法：给这些私有变量重新赋值 —— **不是写死颜色，而是指向 DSH 的 token**：
//     --bt-main: var(--dsw-alias-bg-base)
// 这样深浅色切换、强调色变化都会自动跟随，不需要在这里维护第二套色盘。
//
// 写在 `document.documentElement` 的**行内样式**上、并带 `important`：
// 行内 + important 优先于任何样式表规则，ds-bot 之后再怎么重写 `html body { … }`
// 也压不过这一层。卸载时逐个 removeProperty，恢复原样。
//
// 保守起见只接管「有明确语义对应」的一组；ds-bot 那 144 个里的
// `--bt-wash` / `--bt-skin-*` / `--bt-r`（圆角）等与配色无关或语义不明的不动。

/** 变量映射：ds-bot 私有变量 → DSH token 引用。 */
const MAP = Object.freeze({
  // 表面
  '--bt-main': 'var(--dsw-alias-bg-base)',
  '--bt-bubble': 'var(--dsw-alias-bg-layer-1)',
  '--bt-card': 'var(--dsw-alias-bg-layer-1)',
  '--bt-sidebar': 'var(--dsw-specific-sidebar-fill)',
  // 描边
  '--bt-line': 'var(--dsw-alias-border-l1)',
  '--bt-line-2': 'var(--dsw-alias-border-l2)',
  // 文字
  '--bt-ink': 'var(--dsw-alias-label-primary)',
  '--bt-ink-2': 'var(--dsw-alias-label-secondary)',
  '--bt-ink-3': 'var(--dsw-alias-label-tertiary)',
  // 强调色
  '--bt-accent': 'var(--dsw-alias-brand-primary)',

  // 表面层：ds-bot 这几项是**半透明**的（rgba(bg,0.94) / rgba(bg,α)），
  // 它自己的背景图/渐变透出来正好看；但本插件主题有自己的装饰性渐变，
  // 从这层半透明底下透上来就会变成一块青绿色的脏底（实测：Agent 外观正常、
  // Bot 外观发绿）。所以把它们按成不透明，让 Bot 的界面统一落在我们的 token 上。
  '--bt-pane': 'transparent',
  '--bt-wash': 'transparent',
  '--bt-skin-main': 'var(--dsw-alias-bg-base)',
  '--bt-skin-card': 'var(--dsw-alias-bg-layer-1)',
  '--bt-skin-sidebar': 'var(--dsw-specific-sidebar-fill)',
});

/** 已接管的变量名（卸载时只清理自己写过的）。 */
const applied = new Set();

/**
 * 接上 DS Bot 的配色变量。
 *
 * @param {object} [doc] document（测试时可注入）。
 * @returns {number} 实际接管的变量个数。
 */
export function applyBtBridge(doc = typeof document === 'undefined' ? undefined : document) {
  if (doc === undefined || doc.documentElement === undefined) return 0;
  // ⚠️ 一定要写 **body**，不能只写 html。
  // ds-bot 的变量是声明在样式表规则 `html body { --bt-… }` 里的 ——
  // body 自己声明的值会压过从 html 继承下来的值，所以只写 documentElement
  // 时 `.bt-bubble` 一点变化都没有（实测：DevTools 里 background 仍是 var(--bt-bubble) 的旧值）。
  // 两边都写：body 覆盖 ds-bot 的声明，html 兜住不在 body 里的元素。
  const targets = [doc.body, doc.documentElement].filter((el) => el !== undefined && el !== null && el.style !== undefined);
  let count = 0;
  for (const [name, value] of Object.entries(MAP)) {
    let written = false;
    for (const el of targets) {
      try {
        el.style.setProperty(name, value, 'important');
        written = true;
      } catch {
        // 个别环境不支持 important 参数时忽略这一条。
      }
    }
    if (written) {
      applied.add(name);
      count += 1;
    }
  }
  return count;
}

/**
 * 撤掉接管，恢复 ds-bot 自己的配色。
 *
 * @param {object} [doc] document。
 * @returns {void}
 */
export function releaseBtBridge(doc = typeof document === 'undefined' ? undefined : document) {
  if (doc === undefined || doc.documentElement === undefined) return;
  const targets = [doc.body, doc.documentElement].filter((el) => el !== undefined && el !== null && el.style !== undefined);
  for (const name of applied) {
    for (const el of targets) {
      try {
        el.style.removeProperty(name);
      } catch {
        // 已经没了。
      }
    }
  }
  applied.clear();
}

/** 映射表（供自检断言用）。 */
export const BT_BRIDGE_MAP = MAP;