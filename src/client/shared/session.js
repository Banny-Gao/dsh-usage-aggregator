// src/client/shared/session.js
//
// 从「会话 scope」上取 conversation 服务（给会话发一句话）。
//
// ⚠️ 只能走 `scope.get('conversation')`，**不能**写 `scope.conversation`。
//
// 为什么：cordis 里 **属性访问是「按 inject 取服务」** —— 只有祖先 fiber
// 声明过（inject）或自己提供过的服务才拿得到，别的 fiber 提供的服务取不到。
// 会话 scope 那个 fiber（sessions 服务建的）没 inject 过 conversation，而
// conversation 是 ui-conversation 插件**另一个 fiber** 提供的，属性访问会直接抛
// `cannot get property "conversation" without inject`。
//
// `get()` 走的是同一棵树的服务仓库（按 isolate 记号取），拿到的是同一个实例；
// DSH 自己也这么取 —— dsh-client-ui-conversation 的 apply.ts 里就是
// `scoped.get('conversation')`。

/**
 * 取会话 scope 上的 conversation 服务。
 *
 * @param {object|null|undefined} scope 会话 scope（`sessions.scope(id)` 的返回值）。
 * @returns {object|null} conversation 服务；取不到时为 null。
 */
export function conversationOf(scope) {
  if (scope === undefined || scope === null) return null;
  if (typeof scope.get !== 'function') return null;
  const conversation = scope.get('conversation');
  return conversation === undefined || conversation === null ? null : conversation;
}
