// src/client/features/expert/settings.js
//
// 聚合设置页里的「持久专家」页签：创建与管理专家。
//
// 三块：
//   左侧列表    —— 全部专家（名称 / 标识 / 记忆条数 / 是否启用）
//   右侧详情    —— 编辑表单 + 记忆列表
//   底部动作    —— 新建 / 保存 / 解雇
//
// 语义上的两个约定（与 ADR 0006 一致）：
//   · 标识创建后不可改 —— 它出现在工具参数与路由里；
//   · 专家必须有身体 —— 新建时 Host 会顺手建它的会话，建不出来就整个失败，
//     界面上直接显示失败原因，不留下「配置写了但没有会话」的假成功。

import { h, useEffect, useState } from '../../runtime.js';
import {
  createExpert,
  forget,
  getState,
  refresh,
  refreshLedger,
  refreshPresets,
  refreshProviders,
  remember,
  removeExpert,
  setState,
  updateExpert,
  useExpertState,
} from './store.js';
import { api } from './api.js';
import { Styles } from './styles.js';

/** 空的表单草稿。 */
function emptyDraft() {
  return {
    id: '',
    name: '',
    duty: '',
    preset: 'cordis',
    workdir: '',
    modelProvider: '',
    modelName: '',
    modelEffort: '',
    allowWrite: false,
    enabled: true,
    reviewMode: 'gate',
    trigger: 'manual',
  };
}

/**
 * 把专家记录翻成表单草稿。
 *
 * @param {object} expert 专家记录。
 * @returns {object} 草稿。
 */
function draftOf(expert) {
  return {
    id: expert.id,
    name: expert.name,
    duty: expert.duty,
    preset: expert.preset,
    workdir: expert.workdir,
    modelProvider: expert.model !== null ? expert.model.provider : '',
    modelName: expert.model !== null ? expert.model.model : '',
    modelEffort: expert.model !== null && typeof expert.model.reasoningEffort === 'string' ? expert.model.reasoningEffort : '',
    allowWrite: expert.allowWrite === true,
    enabled: expert.enabled !== false,
    reviewMode: expert.reviewMode === 'async' ? 'async' : 'gate',
    trigger: Array.isArray(expert.trigger) && expert.trigger.length > 0 ? expert.trigger[0] : 'manual',
  };
}

/**
 * 一个带说明的输入行。
 *
 * @param {{label: string, hint?: string, children: object}} props 属性。
 * @returns {object} React 元素。
 */
function Field(props) {
  return h(
    'div',
    { className: 'dsh-ex-field' },
    h('span', { className: 'dsh-ex-label' }, props.label),
    props.children,
    props.hint === undefined ? null : h('span', { className: 'dsh-ex-hint' }, props.hint),
  );
}

/**
 * 开关行。
 *
 * @param {{label: string, hint: string, checked: boolean, onChange: Function, disabled: boolean}} props 属性。
 * @returns {object} React 元素。
 */
function Toggle(props) {
  return h(
    'div',
    { className: 'dsh-ex-switch' },
    h('button', {
      type: 'button',
      role: 'switch',
      'aria-checked': props.checked ? 'true' : 'false',
      'aria-label': props.label,
      className: 'dsh-ex-knob' + (props.checked ? ' is-on' : ''),
      disabled: props.disabled === true,
      onClick: function () { props.onChange(!props.checked); },
    }),
    h(
      'div',
      { className: 'dsh-ex-field', style: { gap: '2px' } },
      h('span', { className: 'dsh-ex-label' }, props.label),
      h('span', { className: 'dsh-ex-hint' }, props.hint),
    ),
  );
}

/**
 * 持久专家的设置页。
 *
 * @param {{t: Function, ctx: object}} props 属性。
 * @returns {object} React 元素。
 */
export function ExpertSettings(props) {
  const t = typeof props?.t === 'function' ? props.t : (key) => key;
  const ctx = props?.ctx ?? null;
  const state = useExpertState();
  const [draft, setDraft] = useState(emptyDraft);
  const [editing, setEditing] = useState(false);
  const [memoryText, setMemoryText] = useState('');
  const [effortOptions, setEffortOptions] = useState([]);
  const [effortsLoading, setEffortsLoading] = useState(false);

  const providersList = Array.isArray(state.providers) ? state.providers : [];
  const presetList = Array.isArray(state.presets) && state.presets.length > 0 ? state.presets : null;
  const modelOptions = (function () {
    const group = providersList.find(function (entry) { return entry.id === draft.modelProvider; });
    return group !== undefined && Array.isArray(group.models) ? group.models : [];
  })();

  // ⚠️ 不要在这里碰 ctx.remote：cordis 的 ctx 是按 inject 放行属性的代理，
  //   设置页的 ctx 没 inject 过 remote，一读就抛
  //   `cannot get property "remote" without inject`，整个 settings.section 崩掉。
  //   预设清单因此改由 Host 路由拿（和模型清单同一条路）。

  // 进页签拉一次；之后只在动作完成后由 store 自己刷。
  useEffect(function () {
    if (getState().experts.length === 0 && getState().loading !== true) void refresh();
    if (getState().providers.length === 0) void refreshProviders();
    if (getState().presets.length === 0) void refreshPresets();
    return undefined;
  }, []);

  // 选中模型后按它的元数据取可选档位；换模型就重新拉。
  useEffect(function () {
    const provider = draft.modelProvider.trim();
    const model = draft.modelName.trim();
    if (editing !== true || provider === '' || model === '') {
      setEffortOptions([]);
      setEffortsLoading(false);
      return undefined;
    }
    let stale = false;
    setEffortsLoading(true);
    void api.efforts(provider, model).then(function (result) {
      if (stale) return;
      setEffortOptions(result !== null && result !== undefined && result.ok === true && Array.isArray(result.efforts) ? result.efforts : []);
      setEffortsLoading(false);
    }).catch(function () {
      if (stale) return;
      setEffortOptions([]);
      setEffortsLoading(false);
    });
    return function () { stale = true; };
  }, [editing, draft.modelProvider, draft.modelName]);

  const selected = state.experts.find((expert) => expert.id === state.selected) ?? null;
  const busy = state.busy === true;
  const saving = busy;

  /**
   * 进入编辑。
   *
   * @param {object|null} expert 要编辑的专家；null 表示新建。
   */
  function startEdit(expert) {
    setDraft(expert === null ? emptyDraft() : draftOf(expert));
    setEditing(true);
  }

  /**
   * 退出编辑。
   */
  function cancelEdit() {
    setEditing(false);
    setDraft(emptyDraft());
  }

  /**
   * 提交表单（新建或保存）。
   */
  function submit() {
    const provider = draft.modelProvider.trim();
    const modelName = draft.modelName.trim();
    const effort = draft.modelEffort.trim();
    const model = provider !== '' && modelName !== ''
      ? {
        provider: provider,
        model: modelName,
        ...effort === '' ? {} : { reasoningEffort: effort },
      }
      : null;
    const payload = {
      name: draft.name,
      duty: draft.duty,
      preset: draft.preset,
      workdir: draft.workdir,
      model: model,
      allowWrite: draft.allowWrite === true,
      enabled: draft.enabled !== false,
      reviewMode: draft.reviewMode,
      trigger: [draft.trigger],
    };
    void (async function () {
      const isNew = draft.id === '';
      const ok = isNew
        ? await createExpert({ ...payload, ...draft.id.trim() === '' ? {} : { id: draft.id.trim() } })
        : await updateExpert(draft.id, payload);
      if (ok) cancelEdit();
    }());
  }

  /**
   * 解雇当前专家。
   */
  function dismissCurrent() {
    if (selected === null) return;
    if (typeof window !== 'undefined' && typeof window.confirm === 'function' && window.confirm(t('confirmRemove')) !== true) return;
    void removeExpert(selected.id);
  }

  /**
   * 重新分析职责（把已存的原文重新拆成职责 + 判据 + 人设）。
   */
  async function reanalyze() {
    if (selected === null) return;
    const source = typeof selected.rawDuty === 'string' && selected.rawDuty !== '' ? selected.rawDuty : selected.duty;
    await updateExpert(selected.id, { duty: source, reanalyze: true });
  }

  /**
   * 复制预设片段到剪贴板。
   */
  async function exportPreset() {
    if (selected === null) return;
    try {
      const result = await api.exportPreset(selected.id);
      if (result === null || result.ok !== true || typeof result.yaml !== 'string') {
        setState({ error: (result !== null && result !== undefined && result.error) !== undefined ? String(result.error) : '导出失败' });
        return;
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(result.yaml);
        setState({ notice: 'exported', error: '' });
      } else {
        setState({ notice: '', error: t('exportFailed') });
      }
    } catch (error) {
      setState({ notice: '', error: String(error?.message ?? error) });
    }
  }

  /**
   * 记一条记忆。
   */
  function addMemory() {
    if (selected === null || memoryText.trim() === '') return;
    void remember(selected.id, memoryText.trim(), 'lesson').then(function () { setMemoryText(''); });
  }

  const notice = state.notice === '' ? null : t(state.notice);

  return h(
    'div',
    { className: 'dsh-ex' },
    h(Styles, null),
    h(
      'div',
      { className: 'dsh-ex-head' },
      h(
        'button',
        {
          type: 'button',
          className: 'dsh-ex-btn' + (state.view === 'experts' ? ' is-primary' : ''),
          onClick: function () { setState({ view: 'experts' }); },
        },
        t('listTitle'),
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'dsh-ex-btn' + (state.view === 'ledger' ? ' is-primary' : ''),
          onClick: function () { setState({ view: 'ledger' }); void refreshLedger(); },
        },
        t('ledgerTitle'),
      ),
      state.view === 'experts'
        ? h(
          'button',
          { type: 'button', className: 'dsh-ex-btn is-primary', disabled: busy, onClick: function () { startEdit(null); } },
          t('create'),
        )
        : h(
          'button',
          { type: 'button', className: 'dsh-ex-btn', disabled: state.ledgerLoading === true, onClick: function () { void refreshLedger(); } },
          t('ledgerRefresh'),
        ),
      state.loading ? h('span', { className: 'dsh-ex-hint' }, t('working')) : null,
    ),
    state.error === '' ? null : h('div', { className: 'dsh-ex-err' }, t('loadFailed', { error: state.error })),
    notice === null ? null : h('div', { className: 'dsh-ex-ok' }, notice),
    state.view === 'ledger'
      ? renderLedger()
      : h(
      'div',
      { className: 'dsh-ex-body' },
      h(
        'div',
        { className: 'dsh-ex-list' },
        state.experts.length === 0
          ? h('div', { className: 'dsh-ex-empty' }, t('listEmpty'))
          : state.experts.map(function (expert) {
            const isOn = expert.id === state.selected && editing !== true;
            return h(
              'button',
              {
                key: expert.id,
                type: 'button',
                className: 'dsh-ex-item' + (isOn ? ' is-on' : ''),
                onClick: function () { setEditing(false); setState({ selected: expert.id, notice: '' }); },
              },
              h('span', { className: 'dsh-ex-item-name' }, expert.name),
              h(
                'span',
                { className: 'dsh-ex-item-meta' },
                expert.id + ' · ' + expert.memory.length + (expert.enabled === false ? ' · 停用' : ''),
              ),
            );
          }),
      ),
      h(
        'div',
        { className: 'dsh-ex-detail' },
        editing ? renderForm() : renderDetail(),
      ),
    ),
  );

  /** 渲染审阅台。 */
  function renderLedger() {
    if (state.ledgerError !== '') {
      return h('div', { className: 'dsh-ex-err' }, t('loadFailed', { error: state.ledgerError }));
    }
    if (state.ledger.length === 0) {
      return h('div', { className: 'dsh-ex-empty' }, t('ledgerEmpty'));
    }
    return h(
      'div',
      { className: 'dsh-ex-detail' },
      h('span', { className: 'dsh-ex-hint' }, t('ledgerHint')),
      h(
        'div',
        { className: 'dsh-ex-memory' },
        state.ledger.map(function (entry, index) {
          return h(
            'div',
            { key: String(index), className: 'dsh-ex-memory-item' },
            h(
              'span',
              { className: 'dsh-ex-memory-kind' },
              (entry.expertName || entry.expertId) + ' · ' + (entry.kind === 'error' ? t('ledgerError') : t('ledgerNormal')),
            ),
            h('span', { className: 'dsh-ex-memory-text' }, entry.text),
          );
        }),
      ),
    );
  }

  /** 渲染表单（新建 / 编辑共用）。 */
  function renderForm() {
    const isNew = draft.id === '';
    return h(
      'div',
      { className: 'dsh-ex-detail' },
      h('span', { className: 'dsh-ex-title' }, isNew ? t('formTitleCreate') : t('formTitleEdit')),
      h(
        Field,
        { label: t('fieldName'), hint: t('fieldNameHint') },
        h('input', {
          className: 'dsh-ex-input',
          value: draft.name,
          maxLength: 24,
          onChange: function (event) { setDraft({ ...draft, name: event.target.value }); },
        }),
      ),
      h(
        Field,
        { label: t('fieldId'), hint: t('fieldIdHint') },
        h('input', {
          className: 'dsh-ex-input',
          value: draft.id,
          placeholder: 'reviewer',
          disabled: !isNew,
          onChange: function (event) { setDraft({ ...draft, id: event.target.value }); },
        }),
      ),
      h(
        Field,
        { label: t('fieldDuty'), hint: t('fieldDutyHint') },
        h('textarea', {
          className: 'dsh-ex-textarea',
          value: draft.duty,
          onChange: function (event) { setDraft({ ...draft, duty: event.target.value }); },
        }),
      ),
      h(
        Field,
        { label: t('fieldModel'), hint: t('fieldModelHint') },
        h(
          'div',
          { className: 'dsh-ex-row' },
          h(
            'select',
            {
              className: 'dsh-ex-select',
              style: { flex: '1', minWidth: '140px' },
              value: draft.modelProvider,
              onChange: function (event) {
                // 换 provider 时模型清空，逼用户重选 —— 免得贴着一个别的 provider 的模型 id
                setDraft({ ...draft, modelProvider: event.target.value, modelName: '', modelEffort: '' });
              },
            },
            h('option', { value: '' }, t('modelFollowCaller')),
            providersList.map(function (entry) {
              return h('option', { key: entry.id, value: entry.id }, entry.name + '（' + entry.id + '）');
            }),
          ),
          h(
            'select',
            {
              className: 'dsh-ex-select',
              style: { flex: '1', minWidth: '160px' },
              value: draft.modelName,
              disabled: draft.modelProvider === '',
              onChange: function (event) { setDraft({ ...draft, modelName: event.target.value, modelEffort: '' }); },
            },
            h('option', { value: '' }, t('modelPickPlaceholder')),
            modelOptions.map(function (entry) {
              return h('option', { key: entry.id, value: entry.id }, entry.name);
            }),
          ),
        ),
        providersList.length === 0
          ? h('span', { className: 'dsh-ex-hint' }, t('modelEmptyHint', { error: state.providersError ?? '' }))
          : null,
      ),
      h(
        Field,
        {
          label: t('fieldEffort'),
          hint: effortsLoading
            ? t('effortLoading')
            : (draft.modelName !== '' && effortOptions.length === 0 ? t('fieldEffortEmpty') : t('fieldEffortHint')),
        },
        h(
          'select',
          {
            className: 'dsh-ex-select',
            value: draft.modelEffort,
            disabled: draft.modelProvider === '' || draft.modelName === '' || effortsLoading,
            onChange: function (event) { setDraft({ ...draft, modelEffort: event.target.value }); },
          },
          h('option', { value: '' }, t('effortDefault')),
          effortOptions.map(function (entry) {
            return h('option', { key: entry.id, value: entry.id, title: entry.description ?? undefined }, entry.name);
          }),
          draft.modelEffort !== '' && !effortOptions.some(function (entry) { return entry.id === draft.modelEffort; })
            ? h('option', { key: 'saved:' + draft.modelEffort, value: draft.modelEffort }, draft.modelEffort)
            : null,
        ),
      ),
      h(
        Field,
        { label: t('fieldPreset'), hint: t('fieldPresetHint') },
        h(
          'select',
          {
            className: 'dsh-ex-select',
            value: draft.preset,
            onChange: function (event) { setDraft({ ...draft, preset: event.target.value }); },
          },
          (presetList !== null ? presetList : [
            { id: 'cordis', name: 'cordis', description: '定制 DSH 本身（带 dsh-doc 技能）' },
            { id: 'standard', name: 'standard', description: '通用编码（读写文件、跑命令、网页）' },
            { id: 'ptc', name: 'ptc', description: '通用编码 + 程序化工具调用' },
            { id: 'minimal', name: 'minimal', description: '最精简（只有文件读写）' },
            { id: 'chat', name: 'chat', description: '纯聊天（不带编码工具）' },
          ])
            .map(function (entry) {
              const label = entry.description !== undefined && entry.description !== ''
                ? entry.id + ' · ' + entry.description
                : (entry.name !== undefined && entry.name !== entry.id ? entry.id + '（' + entry.name + '）' : entry.id);
              return h('option', { key: entry.id, value: entry.id }, label);
            }),
        ),
      ),
      h(
        Field,
        { label: t('fieldReviewMode'), hint: t('fieldReviewModeHint') },
        h(
          'select',
          {
            className: 'dsh-ex-select',
            value: draft.reviewMode,
            onChange: function (event) { setDraft({ ...draft, reviewMode: event.target.value }); },
          },
          h('option', { value: 'gate' }, t('reviewModeGate')),
          h('option', { value: 'async' }, t('reviewModeAsync')),
        ),
      ),
      h(
        Field,
        { label: t('fieldTrigger'), hint: t('fieldTriggerHint') },
        h(
          'select',
          {
            className: 'dsh-ex-select',
            value: draft.trigger,
            onChange: function (event) { setDraft({ ...draft, trigger: event.target.value }); },
          },
          h('option', { value: 'manual' }, t('triggerManual')),
          h('option', { value: 'idle' }, t('triggerIdle')),
          h('option', { value: 'whitelist' }, t('triggerWhitelist')),
        ),
      ),
      h(
        Field,
        { label: t('fieldWorkdir'), hint: t('fieldWorkdirHint') },
        h('input', {
          className: 'dsh-ex-input',
          value: draft.workdir,
          onChange: function (event) { setDraft({ ...draft, workdir: event.target.value }); },
        }),
      ),
      h(Toggle, {
        label: t('fieldAllowWrite'),
        hint: t('fieldAllowWriteHint'),
        checked: draft.allowWrite,
        onChange: function (next) { setDraft({ ...draft, allowWrite: next }); },
      }),
      h(Toggle, {
        label: t('fieldEnabled'),
        hint: t('fieldEnabledHint'),
        checked: draft.enabled,
        onChange: function (next) { setDraft({ ...draft, enabled: next }); },
      }),
      h(
        'div',
        { className: 'dsh-ex-actions' },
        h('button', { type: 'button', className: 'dsh-ex-btn', onClick: cancelEdit, disabled: saving }, t('cancel')),
        h('button', { type: 'button', className: 'dsh-ex-btn is-primary', onClick: submit, disabled: saving || draft.name.trim() === '' || draft.duty.trim() === '' }, saving ? t('saving') : t('save')),
      ),
    );
  }

  /** 渲染详情（只读 + 记忆管理）。 */
  function renderDetail() {
    if (selected === null) return h('div', { className: 'dsh-ex-empty' }, t('listEmpty'));
    return h(
      'div',
      { className: 'dsh-ex-detail' },
      h('span', { className: 'dsh-ex-title' }, selected.name),
      h('span', { className: 'dsh-ex-hint' }, selected.duty),
      Array.isArray(selected.criteria) && selected.criteria.length > 0
        ? h(
          'div',
          { className: 'dsh-ex-detail' },
          h('span', { className: 'dsh-ex-label' }, t('criteriaTitle') + '（' + selected.criteria.length + '）'),
          h(
            'div',
            { className: 'dsh-ex-memory' },
            selected.criteria.map(function (item, index) {
              return h(
                'div',
                { key: String(index), className: 'dsh-ex-memory-item' },
                h('span', { className: 'dsh-ex-memory-kind' }, String(index + 1)),
                h('span', { className: 'dsh-ex-memory-text' }, item),
              );
            }),
          ),
        )
        : h('span', { className: 'dsh-ex-hint' }, t('criteriaEmpty')),
      typeof selected.rawDuty === 'string' && selected.rawDuty !== ''
        ? h('span', { className: 'dsh-ex-hint' }, t('rawDutyHint', { count: selected.rawDuty.length }))
        : null,
      h(
        'div',
        { className: 'dsh-ex-hint' },
        t('sessionLabel') + '：' + (selected.sessionId === '' ? t('sessionNone') : selected.sessionId) + ' —— ' + t('sessionHint'),
      ),
      h(
        'div',
        { className: 'dsh-ex-row', style: { justifyContent: 'flex-end' } },
        h('button', { type: 'button', className: 'dsh-ex-btn', disabled: busy, onClick: function () { void reanalyze(); } }, t('reanalyze')),
        h('button', { type: 'button', className: 'dsh-ex-btn', disabled: busy, onClick: function () { void exportPreset(); } }, t('exportPreset')),
        h('button', { type: 'button', className: 'dsh-ex-btn', disabled: busy, onClick: function () { startEdit(selected); } }, t('edit')),
        h('button', { type: 'button', className: 'dsh-ex-btn is-danger', disabled: busy, onClick: dismissCurrent }, t('remove')),
      ),
      h('span', { className: 'dsh-ex-title' }, t('memoryTitle')),
      selected.memory.length === 0
        ? h('div', { className: 'dsh-ex-empty' }, t('memoryEmpty'))
        : h(
          'div',
          { className: 'dsh-ex-memory' },
          selected.memory.map(function (entry, index) {
            return h(
              'div',
              { key: String(index), className: 'dsh-ex-memory-item' },
              h('span', { className: 'dsh-ex-memory-kind' }, entry.kind),
              h('span', { className: 'dsh-ex-memory-text' }, entry.text),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-ex-btn',
                  disabled: busy,
                  onClick: function () { void forget(selected.id, index); },
                },
                t('memoryForget'),
              ),
            );
          }),
        ),
      h(
        'div',
        { className: 'dsh-ex-row' },
        h('input', {
          className: 'dsh-ex-input',
          placeholder: t('memoryPlaceholder'),
          value: memoryText,
          onChange: function (event) { setMemoryText(event.target.value); },
        }),
        h('button', { type: 'button', className: 'dsh-ex-btn', disabled: busy || memoryText.trim() === '', onClick: addMemory }, t('memoryAdd')),
      ),
    );
  }
}
