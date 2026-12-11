// src/client/features/sync/panel.js
//
// 同步页签：看一眼状态、改设置、点一键同步。
//
// 渲染是**哑的**：git、快照、还原全在 Host 侧（src/host/features/sync/），
// 这里只画和发请求。Host 那边加了阶段，这里除了多加一条文案不用改逻辑。
//
// 一键同步会**先保存再启动**：面板上的输入框是草稿，如果直接 run，跑的是
// 上一次保存的仓库地址 —— 用户刚把地址改对、点同步、结果同步的还是旧地址，
// 这种错一次就很难查。

import { h, useCallback, useEffect, useRef, useState } from '../../runtime.js';
import { callApi } from '../../shared/api.js';
import { SYNC_ENDPOINT } from '../../shared/constants.js';
import { Styles } from './styles.js';

/** 历史范围的勾选项顺序（与 Host 侧 DEFAULT_HISTORY 的键一一对应）。 */
const HISTORY_KEYS = ['sessions', 'ledger', 'memory', 'attachments', 'promptLibrary', 'profileConfig'];

/** 阶段 → 文案键。 */
const STAGE_LABEL = {
  repo: 'stageRepo',
  pull: 'stagePull',
  export: 'stageExport',
  push: 'stagePush',
  rebuild: 'stageRebuild',
  apply: 'stageApply',
  done: 'stageDone',
};

/** 轮询间隔（毫秒）。 */
const POLL_MS = 1500;

const api = {
  status: () => callApi('GET', `${SYNC_ENDPOINT}/status`),
  settings: () => callApi('GET', `${SYNC_ENDPOINT}/settings`),
  save: (patch) => callApi('POST', `${SYNC_ENDPOINT}/settings/save`, patch),
  run: (action, options) => callApi('POST', `${SYNC_ENDPOINT}/run`, { action: action, ...(options ?? {}) }),
  scope: () => callApi('GET', `${SYNC_ENDPOINT}/scope`),
  analyzePaths: () => callApi('POST', `${SYNC_ENDPOINT}/paths/analyze`, {}),
  applyPaths: (pathMap) => callApi('POST', `${SYNC_ENDPOINT}/paths/apply`, { pathMap: pathMap }),
};

/**
 * 把设置里的这几项抄成可编辑的草稿。
 *
 * @param {object} settings Host 给的设置。
 * @returns {object} 草稿。
 */
function draftOf(settings) {
  const source = settings !== null && typeof settings === 'object' ? settings : {};
  const history = source.history !== null && typeof source.history === 'object' ? source.history : {};
  const draft = {
    enabled: source.enabled !== false,
    repo: typeof source.repo === 'string' ? source.repo : '',
    localPath: typeof source.localPath === 'string' ? source.localPath : '',
    branch: typeof source.branch === 'string' ? source.branch : 'main',
    machine: typeof source.machine === 'string' ? source.machine : '',
    history: {},
    retentionDays: typeof source.retentionDays === 'number' ? source.retentionDays : 30,
    groups: [],
    bots: [],
    pushTimeout: source.pushTimeout === 'fixed' ? 'fixed' : 'adaptive',
    pathMap: [],
  };
  for (const key of HISTORY_KEYS) draft.history[key] = history[key] !== false;
  if (Array.isArray(source.groups)) {
    for (const id of source.groups) {
      if (typeof id === 'string' && id !== '') draft.groups.push(id);
    }
  }
  if (Array.isArray(source.bots)) {
    for (const id of source.bots) {
      if (typeof id === 'string' && id !== '') draft.bots.push(id);
    }
  }
  if (Array.isArray(source.pathMap)) {
    for (const rule of source.pathMap) {
      if (rule === null || typeof rule !== 'object') continue;
      draft.pathMap.push({
        from: typeof rule.from === 'string' ? rule.from : '',
        to: typeof rule.to === 'string' ? rule.to : '',
      });
    }
  }
  return draft;
}

/**
 * 同步页签。
 *
 * @param {{t: Function, ctx: object}} props 属性。
 * @returns {object} React 元素。
 */
export function SyncPanel(props) {
  const t = props.t;
  // initialState 只给离线渲染自检用（scripts/ui-check-sync.mjs）；真页面上是 null，
  // 数据由下面的 useEffect 去 Host 拉。
  const [status, setStatus] = useState(props.initialState ?? null);
  // 草稿一开始就用**默认值**，不等 Host 返回。
  //
  // 为什么不是 null：读状态失败时（Host 侧路由还没重启起来、请求超时、网络抖动）
  // 如果草稿是 null，整个表单跟着不渲染 —— 页面上只剩一条红字，用户连「仓库地址
  // 填哪儿」都找不到。默认值先画出来，能填、能保存；真实设置到了再覆盖。
  const [draft, setDraft] = useState(function () {
    if (props.initialState === undefined || props.initialState === null) return draftOf(null);
    return draftOf(props.initialState.settings);
  });
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  // 草稿是否已经被用户改过：改过就别在轮询时把服务器版本盖回来。
  const touchedRef = useRef(false);

  const load = useCallback(function () {
    return api.status().then(function (next) {
      setStatus(next);
      setError('');
      if (!touchedRef.current && next !== null && next !== undefined && next.settings !== undefined) {
        setDraft(draftOf(next.settings));
      }
      return next;
    }).catch(function (failure) {
      setError(t('loadFailed', { error: String(failure.message || failure) }));
      return null;
    });
  }, [t]);

  // 打开这一页读一次。
  useEffect(function () {
    void load();
  }, [load]);

  const running = status !== null && status !== undefined
    && status.job !== null && status.job !== undefined
    && status.job.running === true;

  // 有任务在跑时轮询，直到它结束（Host 侧不会主动推）。
  useEffect(function () {
    if (running !== true) return undefined;
    const timer = window.setInterval(function () { void load(); }, POLL_MS);
    return function () { window.clearInterval(timer); };
  }, [running, load]);

  /**
   * 改一项顶层字段。
   *
   * @param {string} key 字段名。
   * @param {unknown} value 值。
   * @returns {void}
   */
  function setField(key, value) {
    touchedRef.current = true;
    setDraft(function (current) {
      if (current === null) return current;
      return { ...current, [key]: value };
    });
  }

  /**
   * 开关一类历史范围。
   *
   * @param {string} key 范围键。
   * @param {boolean} value 是否勾选。
   * @returns {void}
   */
  function setHistory(key, value) {
    touchedRef.current = true;
    setDraft(function (current) {
      if (current === null) return current;
      return { ...current, history: { ...current.history, [key]: value } };
    });
  }

  /**
   * 改一类 id 的勾选（群 / Bot）。
   *
   * @param {'groups'|'bots'} kind 哪一类。
   * @param {string} id id。
   * @param {boolean} checked 是否勾上。
   * @returns {void}
   */
  function setPicked(kind, id, checked) {
    touchedRef.current = true;
    setDraft(function (current) {
      if (current === null) return current;
      const next = current[kind].filter((item) => item !== id);
      if (checked === true) next.push(id);
      return { ...current, [kind]: next };
    });
  }

  /**
   * 改一条路径映射。
   *
   * @param {number} index 行号。
   * @param {'from'|'to'} side 哪一侧。
   * @param {string} value 值。
   * @returns {void}
   */
  function setRule(index, side, value) {
    touchedRef.current = true;
    setDraft(function (current) {
      if (current === null) return current;
      const next = current.pathMap.slice();
      next[index] = { ...next[index], [side]: value };
      return { ...current, pathMap: next };
    });
  }

  /**
   * 加一条空映射。
   *
   * @returns {void}
   */
  function addRule() {
    touchedRef.current = true;
    setDraft(function (current) {
      if (current === null) return current;
      return { ...current, pathMap: [...current.pathMap, { from: '', to: '' }] };
    });
  }

  /**
   * 删一条映射。
   *
   * @param {number} index 行号。
   * @returns {void}
   */
  function removeRule(index) {
    touchedRef.current = true;
    setDraft(function (current) {
      if (current === null) return current;
      return { ...current, pathMap: current.pathMap.filter(function (_item, at) { return at !== index; }) };
    });
  }

  /**
   * 保存草稿。
   *
   * @returns {Promise<boolean>} 是否成功。
   */
  function save() {
    if (draft === null || busy) return Promise.resolve(false);
    setBusy(true);
    const patch = {
      enabled: draft.enabled,
      repo: draft.repo.trim(),
      localPath: draft.localPath.trim(),
      branch: draft.branch.trim() === '' ? 'main' : draft.branch.trim(),
      machine: draft.machine.trim(),
      history: draft.history,
      retentionDays: draft.retentionDays,
      groups: draft.groups,
      bots: draft.bots,
      pushTimeout: draft.pushTimeout,
      pathMap: draft.pathMap.filter(function (rule) {
        return rule.from.trim() !== '' && rule.to.trim() !== '';
      }),
    };
    return api.save(patch).then(function () {
      setBusy(false);
      touchedRef.current = false;
      setNotice(t('saved'));
      setError('');
      return load().then(function () { return true; });
    }).catch(function (failure) {
      setBusy(false);
      setError(t('saveFailed', { error: String(failure.message || failure) }));
      return false;
    });
  }

  /**
   * 起一次同步。
   *
   * @param {string} action 动作。
   * @returns {void}
   */
  function start(action) {
    if (busy || running) return;
    setNotice('');
    setError('');
    setBusy(true);
    save().then(function (saved) {
      if (saved !== true) return null;
      return api.run(action).then(function () {
        setBusy(false);
        return load();
      });
    }).catch(function (failure) {
      setBusy(false);
      setError(t('startFailed', { error: String(failure.message || failure) }));
    });
  }

  /**
   * 重建仓库历史（会强推远端，所以走「先保存 → 再确认」的流程）。
   *
   * @param {boolean} backup 是否在远端留备份分支。
   * @returns {void}
   */
  function rebuild(backup) {
    if (busy || running) return;
    setNotice('');
    setError('');
    setBusy(true);
    save().then(function (saved) {
      if (saved !== true) return null;
      return api.run('rebuild', { backupRemote: backup }).then(function () {
        setBusy(false);
        return load();
      });
    }).catch(function (failure) {
      setBusy(false);
      setError(t('startFailed', { error: String(failure.message || failure) }));
    });
  }

  const current = draft;
  const job = status !== null && status !== undefined ? status.job : null;
  const disabled = busy || running || current === null || current.enabled !== true;

  return h('div', { className: 'dps-root' },
    h(Styles, null),
    h('div', { className: 'dps-head' },
      h('div', { className: 'dps-headtext' },
        h('h3', { className: 'dps-title' }, t('title')),
        h('p', { className: 'dps-sub' }, t('intro'))
      ),
      h('div', { className: 'dps-head-actions' },
        h('button', {
          type: 'button',
          className: 'dps-btn is-primary',
          disabled: disabled,
          title: t('runHint'),
          onClick: function () { start('run'); }
        }, running ? t('running') : t('run')),
        h('button', {
          type: 'button',
          className: 'dps-btn',
          disabled: busy || current === null,
          onClick: function () { void save(); }
        }, t('save'))
      )
    ),

    error === '' ? null : h('div', { className: 'dps-banner is-error' }, h('span', { className: 'dps-banner-text' }, error)),
    notice === '' ? null : h('div', { className: 'dps-banner is-ok' }, h('span', { className: 'dps-banner-text' }, notice)),
    current !== null && current.enabled !== true
      ? h('div', { className: 'dps-banner is-warn' }, h('span', { className: 'dps-banner-text' }, t('notEnabled')))
      : null,

    h(StatusCard, { t: t, status: status }),
    h(StageList, { t: t, job: job }),
    h(SettingsCard, { t: t, draft: current, setField: setField, disabled: busy }),
    h(HistoryCard, { t: t, draft: current, setHistory: setHistory }),
    h(ScopeCard, { t: t, draft: current, setField: setField, setPicked: setPicked }),
    h(MaintenanceCard, { t: t, status: status, onRebuild: rebuild, disabled: busy || running }),
    h(PathCard, {
      t: t,
      draft: current,
      setRule: setRule,
      addRule: addRule,
      removeRule: removeRule,
      onApplied: function () {
        touchedRef.current = false;
        setNotice(t('pathApplied'));
        void load();
      }
    }),
    h('p', { className: 'dps-card-hint' }, t('configHint'))
  );
}

/**
 * 状态卡：仓库在哪、跟远端差多少、上次同步什么时候。
 *
 * @param {{t: Function, status: object|null}} props 属性。
 * @returns {object|null} React 元素。
 */
function StatusCard(props) {
  const t = props.t;
  const status = props.status;
  if (status === null || status === undefined) return null;
  const settings = status.settings ?? {};
  const rows = [];

  rows.push(h('span', { key: 'repo' }, t('repo') + ' ', h('code', null,
    settings.repo === '' ? t('notCloned') : settings.repo)));
  rows.push(h('span', { key: 'path' }, t('repoPath') + ' ', h('code', null, status.repoPath ?? '')));
  if (status.exists === true) {
    rows.push(h('span', { key: 'branch' }, t('branchLabel') + ' ', h('b', null, status.branch === '' ? '—' : status.branch)));
    rows.push(h('span', { key: 'div' }, t('divergence', { ahead: status.ahead ?? 0, behind: status.behind ?? 0 })));
    rows.push(h('span', { key: 'changes' }, (status.changeCount ?? 0) > 0
      ? t('changes', { count: status.changeCount })
      : t('noChanges')));
    if (status.head !== undefined && status.head !== null && status.head.sha !== '') {
      rows.push(h('span', { key: 'head' }, t('headLabel') + ' ', h('code', null, status.head.sha + ' ' + status.head.subject)));
    }
  } else {
    rows.push(h('span', { key: 'missing' }, t('notCloned')));
  }
  const last = status.lastRun;
  rows.push(h('span', { key: 'last' }, last !== null && last !== undefined && typeof last.at === 'string'
    ? t('lastRun', { at: last.at })
    : t('neverRun')));

  return h('div', { className: 'dps-card' },
    h('h4', { className: 'dps-card-title' }, t('syncState')),
    h('div', { className: 'dps-kv' }, rows)
  );
}

/**
 * 阶段列表：这次同步走到了哪一步。
 *
 * @param {{t: Function, job: object|null}} props 属性。
 * @returns {object|null} React 元素。
 */
function StageList(props) {
  const t = props.t;
  const job = props.job;
  if (job === null || job === undefined) return null;
  const stages = Array.isArray(job.stages) ? job.stages : [];
  if (stages.length === 0 && job.running !== true) return null;

  const rows = stages.map(function (item, index) {
    const label = STAGE_LABEL[item.stage] !== undefined ? t(STAGE_LABEL[item.stage]) : item.stage;
    return h('div', { key: item.stage + ':' + index, className: 'dps-stage ' + (item.ok === true ? 'is-ok' : 'is-fail') },
      h('span', { className: 'dps-stage-mark' }, item.ok === true ? '✓' : '✗'),
      h('span', { className: 'dps-stage-text' },
        h('span', { className: 'dps-stage-name' }, label),
        item.detail === '' || item.detail === undefined ? null : h('span', { className: 'dps-stage-detail' }, ' · ' + item.detail)
      )
    );
  });

  if (job.running === true) {
    const label = STAGE_LABEL[job.stage] !== undefined ? t(STAGE_LABEL[job.stage]) : job.stage;
    rows.push(h('div', { key: 'current', className: 'dps-stage is-idle' },
      h('span', { className: 'dps-stage-mark' }, '…'),
      h('span', { className: 'dps-stage-text' },
        h('span', { className: 'dps-stage-name' }, t('running')),
        h('span', { className: 'dps-stage-detail' }, ' · ' + label))
    ));
  }

  return h('div', { className: 'dps-card' },
    h('div', { className: 'dps-stages' }, rows),
    job.error === undefined || job.error === '' ? null
      : h('div', { className: 'dps-banner is-error' }, h('span', { className: 'dps-banner-text' }, t('doneFail', { error: job.error }))),
    job.running === true ? null : h('p', { className: 'dps-card-hint' }, t('needRestart'))
  );
}

/**
 * 设置卡：仓库地址、分支、控制点、机器标识、总开关。
 *
 * @param {object} props 属性。
 * @returns {object|null} React 元素。
 */
function SettingsCard(props) {
  const t = props.t;
  const draft = props.draft;
  if (draft === null) return null;
  const setField = props.setField;
  const disabled = props.disabled === true;

  /**
   * 一个输入项。
   *
   * @param {string} key 字段。
   * @param {string} labelKey 标签文案键。
   * @param {string} hintKey 提示文案键。
   * @returns {object} React 元素。
   */
  function field(key, labelKey, hintKey) {
    const hint = hintKey === null ? '' : t(hintKey);
    return h('label', { key: key, className: 'dps-field' },
      h('span', { className: 'dps-label' }, t(labelKey)),
      h('input', {
        type: 'text',
        className: 'dps-input',
        value: draft[key],
        disabled: disabled,
        spellCheck: false,
        onChange: function (event) { setField(key, event.target.value); }
      }),
      hint === '' ? null : h('span', { className: 'dps-label' }, hint)
    );
  }

  return h('div', { className: 'dps-card' },
    h('h4', { className: 'dps-card-title' }, t('formTitle')),
    h('div', { className: 'dps-grid' },
      field('repo', 'repoUrlLabel', 'repoUrlHint'),
      field('branch', 'branchInput', null),
      field('localPath', 'localPathLabel', 'localPathHint'),
      field('machine', 'machineLabel', 'machineHint')
    ),
    h('label', { className: 'dps-check' },
      h('input', {
        type: 'checkbox',
        checked: draft.enabled === true,
        disabled: disabled,
        onChange: function (event) { setField('enabled', event.target.checked); }
      }),
      t('enabledLabel')
    )
  );
}

/**
 * 范围卡：勾选要同步哪几类。
 *
 * @param {object} props 属性。
 * @returns {object|null} React 元素。
 */
function HistoryCard(props) {
  const t = props.t;
  const draft = props.draft;
  if (draft === null) return null;
  const labelOf = {
    sessions: 'historySessions',
    ledger: 'historyLedger',
    memory: 'historyMemory',
    attachments: 'historyAttachments',
    promptLibrary: 'historyPromptLibrary',
    profileConfig: 'historyProfileConfig',
  };
  const items = HISTORY_KEYS.map(function (key) {
    return h('label', { key: key, className: 'dps-check' },
      h('input', {
        type: 'checkbox',
        checked: draft.history[key] === true,
        onChange: function (event) { props.setHistory(key, event.target.checked); }
      }),
      t(labelOf[key])
    );
  });
  return h('div', { className: 'dps-card' },
    h('h4', { className: 'dps-card-title' }, t('historyTitle')),
    h('div', { className: 'dps-checks' }, items),
    h('p', { className: 'dps-card-hint' }, t('historyHint'))
  );
}

/**
 * 范围卡：保留期 + 群 / Bot 勾选。
 *
 * 为什么要有这两样：同步范围以前只有「按类别全开 / 全关」，而会话历史是仓库
 * 体积的大头（一周就 95 MB），全开就传不上去。按群 / Bot 挑、按时间截，是把
 * 体积压下来的两个正交旋钮。
 *
 * @param {object} props 属性。
 * @returns {object|null} React 元素。
 */
function ScopeCard(props) {
  const t = props.t;
  const draft = props.draft;
  const [options, setOptions] = useState(null);
  const [error, setError] = useState('');

  useEffect(function () {
    let alive = true;
    api.scope().then(function (result) {
      if (alive !== true) return;
      setOptions(result);
    }).catch(function (failure) {
      if (alive !== true) return;
      setError(String(failure.message || failure));
    });
    return function () { alive = false; };
  }, []);

  if (draft === null) return null;

  const rooms = options !== null && options !== undefined && Array.isArray(options.rooms) ? options.rooms : [];
  const bots = options !== null && options !== undefined && Array.isArray(options.bots) ? options.bots : [];
  const all = draft.groups.length === 0 && draft.bots.length === 0;

  const retentionOptions = [
    { value: '7', label: t('retention7') },
    { value: '30', label: t('retention30') },
    { value: '90', label: t('retention90') },
    { value: '0', label: t('retentionAll') },
  ];

  const roomChecks = rooms.map(function (room) {
    return h('label', { key: 'room:' + room.id, className: 'dps-check' },
      h('input', {
        type: 'checkbox',
        checked: draft.groups.includes(room.id),
        onChange: function (event) { props.setPicked('groups', room.id, event.target.checked); }
      }),
      room.name + ' · ' + room.files + ' 个文件'
    );
  });

  const botChecks = bots.map(function (bot) {
    return h('label', { key: 'bot:' + bot.id, className: 'dps-check' },
      h('input', {
        type: 'checkbox',
        checked: draft.bots.includes(bot.id),
        onChange: function (event) { props.setPicked('bots', bot.id, event.target.checked); }
      }),
      bot.name + ' · ' + bot.files + ' 个文件'
    );
  });

  return h('div', { className: 'dps-card' },
    h('h4', { className: 'dps-card-title' }, t('scopeTitle')),
    h('p', { className: 'dps-card-hint' }, t('scopeHint')),
    error === '' ? null : h('div', { className: 'dps-banner is-error' }, h('span', { className: 'dps-banner-text' }, error)),

    h('label', { className: 'dps-field' },
      h('span', { className: 'dps-label' }, t('retentionLabel')),
      h('select', {
        className: 'dps-input',
        value: String(draft.retentionDays),
        onChange: function (event) { props.setField('retentionDays', Number.parseInt(event.target.value, 10) || 0); }
      }, retentionOptions.map(function (item) {
        return h('option', { key: item.value, value: item.value }, item.label);
      }))
    ),

    h('div', { className: 'dps-field' },
      h('span', { className: 'dps-label' }, t('groupsLabel')),
      rooms.length === 0
        ? h('span', { className: 'dps-card-hint' }, t('scopeEmpty'))
        : h('div', { className: 'dps-checks' }, roomChecks)
    ),
    h('div', { className: 'dps-field' },
      h('span', { className: 'dps-label' }, t('botsLabel')),
      bots.length === 0
        ? h('span', { className: 'dps-card-hint' }, t('scopeEmpty'))
        : h('div', { className: 'dps-checks' }, botChecks)
    ),
    h('p', { className: 'dps-card-hint' }, all === true ? t('scopeAllHint') : t('scopePickedHint'))
  );
}

/**
 * 维护卡：重建仓库历史。
 *
 * 为什么需要单独一个入口：会话是追加写的，每同步一次就在 git 历史里多留一份
 * 全量快照，仓库只会越来越大，而且旧快照删不掉 —— 只有把历史压成一次提交才
 * 能真正瘦身。这个动作会强推远端，所以做成两次点击确认。
 *
 * @param {object} props 属性。
 * @returns {object|null} React 元素。
 */
function MaintenanceCard(props) {
  const t = props.t;
  const status = props.status;
  const [confirming, setConfirming] = useState(false);
  const [backup, setBackup] = useState(true);

  useEffect(function () {
    setConfirming(false);
  }, [status === null || status === undefined ? 0 : (status.head ? status.head.sha : '')]);

  const size = status !== null && status !== undefined ? status.repoSize : null;
  const exists = status !== null && status !== undefined && status.exists === true;

  return h('div', { className: 'dps-card' },
    h('h4', { className: 'dps-card-title' }, t('maintenanceTitle')),
    h('p', { className: 'dps-card-hint' }, t('maintenanceHint')),
    exists === true && size !== null && size !== undefined && typeof size.bytes === 'number'
      ? h('div', { className: 'dps-kv' },
        h('span', { key: 'size' }, t('repoSize', { size: formatBytes(size.bytes) })),
        h('span', { key: 'loose' }, t('repoLoose', { size: formatBytes(size.loose) })))
      : null,
    h('label', { className: 'dps-check' },
      h('input', {
        type: 'checkbox',
        checked: backup === true,
        onChange: function (event) { setBackup(event.target.checked); }
      }),
      t('rebuildBackup')
    ),
    h('div', { className: 'dps-row' },
      h('button', {
        type: 'button',
        className: 'dps-btn' + (confirming === true ? ' is-primary' : ''),
        disabled: props.disabled === true || exists !== true,
        onClick: function () {
          if (confirming !== true) {
            setConfirming(true);
            return;
          }
          setConfirming(false);
          props.onRebuild(backup);
        }
      }, confirming === true ? t('rebuildConfirm') : t('rebuild')),
      confirming === true
        ? h('button', { type: 'button', className: 'dps-btn is-quiet', onClick: function () { setConfirming(false); } }, t('rebuildCancel'))
        : null
    )
  );
}

/**
 * 把字节数说成人话。
 *
 * @param {number} bytes 字节数。
 * @returns {string} 例如「40.1 MiB」。
 */
function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

/**
 * 映射卡：自动分析 + 手工补充。
 *
 * 为什么默认是「自动分析」而不是一排空输入框：映射不是用户该知道的细节，它是
 * 可以从仓库里的会话头**算出来**的（见 host 侧 analyze.js）。人在面板上手填
 * `/Users/x/Desktop/work → C:/Users/y/Desktop/work` 既慢又容易错一个字符，
 * 错了的表现是「会话都在，但打开就报找不到工作目录」——很难事后定位。
 */
function PathCard(props) {
  const t = props.t;
  const draft = props.draft;
  const [analysis, setAnalysis] = useState(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [error, setError] = useState('');

  if (draft === null) return null;

  /**
   * 跑一次分析（只读，不动设置）。
   *
   * @returns {void}
   */
  function analyze() {
    if (analyzing === true) return;
    setAnalyzing(true);
    setError('');
    api.analyzePaths().then(function (result) {
      setAnalyzing(false);
      setAnalysis(result);
    }).catch(function (failure) {
      setAnalyzing(false);
      setError(t('pathAnalyzeFailed', { error: String(failure.message || failure) }));
    });
  }

  /**
   * 把分析结果写进设置。
   *
   * @returns {void}
   */
  function apply() {
    if (analysis === null || analyzing === true) return;
    setAnalyzing(true);
    api.applyPaths(Array.isArray(analysis.merged) ? analysis.merged : []).then(function () {
      setAnalyzing(false);
      setAnalysis(null);
      if (typeof props.onApplied === 'function') props.onApplied();
    }).catch(function (failure) {
      setAnalyzing(false);
      setError(t('pathAnalyzeFailed', { error: String(failure.message || failure) }));
    });
  }

  const rows = draft.pathMap.map(function (rule, index) {
    return h('div', { key: 'rule:' + index, className: 'dps-row' },
      h('input', {
        type: 'text',
        className: 'dps-input dps-mono',
        value: rule.from,
        spellCheck: false,
        placeholder: t('pathFrom'),
        onChange: function (event) { props.setRule(index, 'from', event.target.value); }
      }),
      h('span', { className: 'dps-label' }, '→'),
      h('input', {
        type: 'text',
        className: 'dps-input dps-mono',
        value: rule.to,
        spellCheck: false,
        placeholder: t('pathTo'),
        onChange: function (event) { props.setRule(index, 'to', event.target.value); }
      }),
      h('button', {
        type: 'button',
        className: 'dps-btn is-quiet',
        onClick: function () { props.removeRule(index); }
      }, t('pathRemove'))
    );
  });

  return h('div', { className: 'dps-card' },
    h('div', { className: 'dps-head' },
      h('div', { className: 'dps-headtext' },
        h('h4', { className: 'dps-card-title' }, t('pathTitle')),
        h('p', { className: 'dps-card-hint' }, t('pathHint'))
      ),
      h('div', { className: 'dps-head-actions' },
        h('button', {
          type: 'button',
          className: 'dps-btn' + (analysis === null ? ' is-primary' : ''),
          disabled: analyzing === true,
          onClick: analyze
        }, analyzing === true ? t('pathAnalyzing') : t('pathAnalyze')),
        analysis === null ? null : h('button', {
          type: 'button',
          className: 'dps-btn is-primary',
          disabled: analyzing === true || (Array.isArray(analysis.merged) && analysis.merged.length === 0),
          onClick: apply
        }, t('pathApply'))
      )
    ),

    error === '' ? null : h('div', { className: 'dps-banner is-error' }, h('span', { className: 'dps-banner-text' }, error)),

    analysis === null ? null : h(ProposalBlock, { t: t, analysis: analysis }),

    h('p', { className: 'dps-card-hint' }, t('pathManual')),
    rows.length === 0
      ? h('p', { className: 'dps-card-hint' }, t('pathEmpty'))
      : h('div', { className: 'dps-rows' }, rows),
    h('div', { className: 'dps-row' },
      h('button', { type: 'button', className: 'dps-btn', onClick: function () { props.addRule(); } }, t('pathAdd'))
    )
  );
}

/**
 * 分析结果预览：每条规则影响多少会话、推断依据是什么、哪些没推出来。
 *
 * @param {{t: Function, analysis: object}} props 属性。
 * @returns {object} React 元素。
 */
function ProposalBlock(props) {
  const t = props.t;
  const analysis = props.analysis;
  const rules = Array.isArray(analysis.rules) ? analysis.rules : [];
  const unmatched = Array.isArray(analysis.unmatched) ? analysis.unmatched : [];
  const local = Array.isArray(analysis.local) ? analysis.local : [];

  const body = [];
  if (rules.length === 0 && unmatched.length === 0) {
    body.push(h('p', { key: 'none', className: 'dps-card-hint' }, t('pathNoNeed')));
  }
  for (const rule of rules) {
    body.push(h('div', { key: 'r:' + rule.from, className: 'dps-row' },
      h('code', { className: 'dps-mono' }, rule.from),
      h('span', { className: 'dps-label' }, '→'),
      h('code', { className: 'dps-mono' }, rule.to),
      h('span', { className: 'dps-label' },
        t('pathRuleEffect', { count: Array.isArray(rule.affected) ? rule.affected.length : 0 })
        + ' · '
        + (rule.confidence === 'exists' ? t('pathConfidenceExists') : t('pathConfidenceDerived')))
    ));
  }
  if (local.length > 0) {
    body.push(h('p', { key: 'local', className: 'dps-card-hint' }, t('pathLocal', { count: local.length })));
  }
  if (unmatched.length > 0) {
    body.push(h('p', { key: 'unmatched', className: 'dps-card-hint' }, t('pathUnmatched', { count: unmatched.length })));
    for (const item of unmatched.slice(0, 5)) {
      body.push(h('code', { key: 'u:' + item, className: 'dps-mono' }, item));
    }
  }

  return h('div', { className: 'dps-card' },
    h('h4', { className: 'dps-card-title' }, t('pathProposal')),
    h('p', { className: 'dps-card-hint' }, t('pathProposalHint')),
    body
  );
}
