// src/client/features/effort/settings.js
//
// 聚合设置页里的「推理档位」页签。
//
// 只做一件事：读写 Host 那边存的设置。设置项自己管（不用配置表单服务）——
// 这个插件的其他页面也都是自己管的：用量查询存自己的 store、主题存
// localStorage，这里存 $DSH_HOME/dsh-usage-aggregator/effort.json。
//
// 设置项只有两个，因为只有这两个真的会变：
//   · 总开关 —— 不想看到徽标就关掉；
//   · 注入文案 —— 想让模型「省」还是「不省」，由用户自己定。

import { h, useEffect, useState } from '../../runtime.js';
import { loadPrefs, savePrefs, usePrefs } from './prefs.js';
import { Styles } from './styles.js';

/**
 * 开关项。
 *
 * @param {{label: string, hint: string, checked: boolean, disabled: boolean, onChange: Function}} props 属性。
 * @returns {object} React 元素。
 */
function ToggleField(props) {
  return h(
    'div',
    { className: 'dsh-ef-field' },
    h(
      'div',
      { className: 'dsh-ef-deep', style: { alignItems: 'center' } },
      h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': props.checked ? 'true' : 'false',
          'aria-label': props.label,
          className: 'dsh-ef-switch' + (props.checked ? ' is-on' : ''),
          disabled: props.disabled === true,
          onClick: function () { props.onChange(!props.checked); },
        },
        h('span', { className: 'dsh-ef-knob' }),
      ),
      h(
        'div',
        { className: 'dsh-ef-deep-text' },
        h('span', { className: 'dsh-ef-deep-name' }, props.label),
        h('span', { className: 'dsh-ef-deep-hint' }, props.hint),
      ),
    ),
  );
}

/**
 * 聚合设置页里的「推理档位」视图。
 *
 * @param {{t: Function}} props 属性。
 * @returns {object} React 元素。
 */
export function EffortSettings(props) {
  const t = props.t;
  const prefs = usePrefs();
  // null = 还没改过（框里显示 Host 给的值）；空串 = 用户清空了 —— 两者要分得开，
  // 否则「清空」会被当成「没改」，框里的字立刻又冒回来。
  const [notice, setNotice] = useState(null);

  useEffect(function () {
    void loadPrefs();
  }, []);

  const settings = prefs.settings;
  if (settings === null) {
    return h(
      'div',
      { className: 'dsh-ef-page' },
      h(Styles, null),
      h('p', null, prefs.error !== '' ? prefs.error : t('panelLoading')),
    );
  }

  const shown = notice !== null ? notice : (typeof settings.notice === 'string' ? settings.notice : '');

  return h(
    'div',
    { className: 'dsh-ef-page' },
    h(Styles, null),
    h('h3', null, t('title')),
    h('p', null, t('intro')),

    h(ToggleField, {
      label: t('enabled'),
      hint: t('enabledHint'),
      checked: settings.enabled === true,
      disabled: prefs.busy,
      onChange: function (next) { void savePrefs({ enabled: next }); },
    }),

    h(
      'div',
      { className: 'dsh-ef-field' },
      h('span', { className: 'dsh-ef-field-label' }, t('notice')),
      h('span', { className: 'dsh-ef-field-hint' }, t('noticeHint')),
      h('textarea', {
        className: 'dsh-ef-textarea',
        rows: 4,
        value: shown,
        placeholder: t('noticePlaceholder'),
        disabled: prefs.busy,
        onChange: function (event) { setNotice(event.target.value); },
      }),
      h('span', { className: 'dsh-ef-field-hint' }, t('variableHint')),
    ),

    h(
      'div',
      { className: 'dsh-ef-actions' },
      h(
        'button',
        {
          type: 'button',
          className: 'dsh-ef-button',
          disabled: prefs.busy,
          onClick: function () { void savePrefs({ notice: shown }); },
        },
        t('save'),
      ),
      prefs.status !== '' ? h('span', { className: 'dsh-ef-status' }, prefs.status) : null,
      prefs.error !== '' ? h('span', { className: 'dsh-ef-status is-error' }, prefs.error) : null,
    ),
  );
}
