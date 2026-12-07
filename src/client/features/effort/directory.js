// src/client/features/effort/directory.js
//
// 模型目录的访问层：读当前档位、切档位。
//
// 为什么不能「抓一次揣着用」：
//   · directoryFor(sessionId) 在会话作用域 / 绑定还没就绪时**按设计抛错**
//     —— 那不是异常情况，是「还没好」；
//   · 目录实例会被重建（换模型代、连接重置），旧实例的 store 不再更新。
// 所以每次读写都重新解析，解析失败就退避重试；订阅在一次成功解析后建立。
//
// 为什么要主动 load：不 load 的话 store 停在 idle，**档位清单是空的** ——
// 徽标会一直显示「默认」，面板里一档都没有。

/** 退避重试的间隔（毫秒）。 */
const RETRY_DELAYS = [200, 600, 1500, 4000];

/**
 * 造一个目录访问器。
 *
 * @param {object} ctx 插件上下文（要有 modelDirectories 服务）。
 * @param {string} sessionId 会话 id。
 * @returns {object} 访问器。
 */
export function createDirectoryAccess(ctx, sessionId) {
  let directory = null;
  let unsubscribe = null;
  let retryIndex = 0;
  let timer = null;
  let closed = false;
  const listeners = new Set();

  /**
   * 通知订阅者。
   */
  function notify() {
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch {
        /* 一个订阅者坏了不能连累别人 */
      }
    }
  }

  /**
   * 重新解析一次目录；实例变了就重挂订阅。
   *
   * @returns {object|null} 当前目录；还没就绪时是 null。
   */
  function resolve() {
    if (closed) return null;
    let fresh = null;
    try {
      fresh = ctx.modelDirectories.directoryFor(sessionId);
    } catch {
      fresh = null;
    }
    if (!fresh || !fresh.store || typeof fresh.store.getSnapshot !== 'function') fresh = null;
    if (fresh === directory) return directory;
    if (unsubscribe !== null) {
      try {
        unsubscribe();
      } catch {
        /* 退订失败不影响新订阅 */
      }
      unsubscribe = null;
    }
    directory = fresh;
    if (directory !== null) {
      retryIndex = 0;
      try {
        unsubscribe = typeof directory.store.subscribe === 'function' ? directory.store.subscribe(notify) : null;
      } catch {
        unsubscribe = null;
      }
      // 不 load 的话 store 停在 idle，档位清单是空的。
      try {
        if (typeof directory.load === 'function') void directory.load();
      } catch {
        /* 目录自己会把错误报在 store 上 */
      }
    }
    return directory;
  }

  /**
   * 退避重试：解析失败不是终局，等一等再来。
   */
  function scheduleRetry() {
    if (closed || timer !== null || retryIndex >= RETRY_DELAYS.length) return;
    const delay = RETRY_DELAYS[retryIndex];
    retryIndex += 1;
    timer = setTimeout(function () {
      timer = null;
      if (resolve() !== null) {
        notify();
        return;
      }
      scheduleRetry();
    }, delay);
  }

  return {
    /**
     * 读当前快照。
     *
     * @returns {object|null} 目录快照；还没就绪时是 null。
     */
    snapshot() {
      if (directory === null) resolve();
      if (directory === null) return null;
      try {
        return directory.store.getSnapshot();
      } catch {
        return null;
      }
    },

    /**
     * 订阅变化。
     *
     * @param {Function} listener 回调。
     * @returns {Function} 退订函数。
     */
    subscribe(listener) {
      listeners.add(listener);
      if (directory === null) {
        resolve();
        scheduleRetry();
      }
      return function () {
        listeners.delete(listener);
      };
    },

    /**
     * 切档位。
     *
     * @param {{provider: string, model: string, reasoningEffort?: string}} selection 目标选择。
     * @returns {Promise<{ok: boolean, error?: string}>} 结果。
     */
    async select(selection) {
      const target = resolve();
      if (target === null) return { ok: false, error: '模型目录尚未就绪' };
      try {
        const result = await target.select(selection);
        if (result !== null && result !== undefined && result.ok === false) {
          const message = result.error !== null && result.error !== undefined ? result.error.message : '切换失败';
          return { ok: false, error: String(message) };
        }
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error?.message ?? String(error) };
      }
    },

    /**
     * 收摊：退订、撤掉重试定时器。
     */
    close() {
      closed = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (unsubscribe !== null) {
        try {
          unsubscribe();
        } catch {
          /* 已经失效 */
        }
        unsubscribe = null;
      }
      listeners.clear();
    },
  };
}
