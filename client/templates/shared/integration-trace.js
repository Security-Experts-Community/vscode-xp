/* Shared entry button and read-only viewer for a single captured test run. */
(function () {
  'use strict';
  const strings = {
    en: {
      title: 'Execution path', open: 'Open execution path', passed: 'Passed', failed: 'Failed', error: 'Execution error', cancelled: 'Cancelled', warning: 'Warning',
      normalization: 'Normalization', enrichment: 'Enrichment', correlation: 'Correlation',
      events: 'Events', event: 'Event', rules: 'Rules and filters', owner: 'Tested rule', filters: 'Filters',
      copy: 'Copy event', copied: 'Copied', copyHelp: 'Clipboard unavailable. Select the text to copy it.', loading: 'Loading event…',
      missing: 'No data for this stage.', empty: 'No events at this stage.', unknown: 'No data',
      unrecognized: 'Unrecognized', errors: 'Errors', unavailable: 'No execution details for this run.',
      partial: 'Partial results', limited: 'Only part of the data is available.', metadata: 'Show service IDs',
      absent: 'No events observed', statistics: 'Statistics only', filterRules: 'Filter rules and filters',
      noRules: 'No matching rules or filters', noFilters: 'No filters recorded'
    },
    ru: {
      title: 'Ход выполнения', open: 'Открыть ход выполнения', passed: 'Пройден', failed: 'Не пройден', error: 'Ошибка выполнения', cancelled: 'Отменен', warning: 'Предупреждение',
      normalization: 'Нормализация', enrichment: 'Обогащение', correlation: 'Корреляция',
      events: 'События', event: 'Событие', rules: 'Правила и фильтры', owner: 'Проверяемое правило', filters: 'Фильтры',
      copy: 'Копировать событие', copied: 'Скопировано', copyHelp: 'Буфер обмена недоступен. Выделите текст для копирования.', loading: 'Загрузка события…',
      missing: 'Нет данных об этом этапе.', empty: 'На этом этапе событий нет.', unknown: 'Нет данных',
      unrecognized: 'Не распознано', errors: 'Ошибки', unavailable: 'Нет подробностей для этого запуска.',
      partial: 'Неполные результаты', limited: 'Доступна только часть данных.', metadata: 'Показать служебные ID',
      absent: 'Событий нет', statistics: 'Только статистика', filterRules: 'Фильтр по правилам и фильтрам',
      noRules: 'Нет подходящих правил или фильтров', noFilters: 'Фильтры не зафиксированы'
    }
  };
  const labels = language => /^ru(?:-|$)/i.test(language || document.documentElement.lang) ? strings.ru : strings.en;
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  const node = (tag, text, cls) => {
    const out = document.createElement(tag);
    if (text !== undefined) out.textContent = text;
    if (cls) out.className = cls;
    return out;
  };
  const button = (text, cls, click) => {
    const out = node('button', text, cls);
    out.type = 'button';
    out.addEventListener('click', click);
    return out;
  };
  const outcomes = ['passed', 'failed', 'warning', 'error', 'cancelled'];
  const valid = trace => trace?.version === 1 && outcomes.includes(trace.outcome);
  const eventName = value => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value) ? '' : (value || '');
  const badge = (text, outcome) => node('span', text[outcome], 'xp-trace-badge xp-trace-' + outcome);
  const subscriptions = new WeakMap();

  function render(target, handle, language, open) {
    if (!target) return;
    target.hidden = true;
    target.replaceChildren();
    if (!valid(handle) || !handle.token || !open) return;
    const text = labels(language);
    const action = button(text.open, 'xp-trace-trigger xp-trace-' + handle.outcome, () => open(handle.token));
    if (['failed', 'error', 'warning'].includes(handle.outcome)) action.append(badge(text, handle.outcome));
    const symbol = node('span', '↗', 'xp-trace-launch');
    symbol.setAttribute('aria-hidden', 'true'); action.append(symbol);
    const status = `${text.open} · ${text[handle.outcome]}`;
    action.setAttribute('aria-label', status);
    action.title = text[handle.outcome];
    target.append(action);
    if (typeof handle.reasonText === 'string' && handle.reasonText) {
      const reason = node('span', handle.reasonText, 'xp-trace-reason');
      reason.id = 'xp-trace-reason-' + handle.token;
      action.setAttribute('aria-describedby', reason.id);
      target.append(reason);
    }
    target.hidden = false;
  }

  function navigateButtons(nav, signal) {
    nav.addEventListener('keydown', event => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const buttons = [...nav.children];
      const index = buttons.indexOf(document.activeElement);
      if (index < 0) return;
      const next = { ArrowRight: index + 1, ArrowDown: index + 1, ArrowLeft: index - 1, ArrowUp: index - 1,
        Home: 0, End: buttons.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      const target = buttons[(next + buttons.length) % buttons.length];
      target.focus();
      target.click();
    }, { signal });
  }

  function rulesPanel(rules, text, signal) {
    const pane = node('section', undefined, 'xp-trace-rules');
    const search = node('input', undefined, 'xp-trace-rule-search');
    search.type = 'search'; search.placeholder = text.filterRules;
    search.setAttribute('aria-label', text.filterRules);
    const deck = node('div', undefined, 'xp-trace-layout xp-trace-rule-layout');
    const list = node('nav', undefined, 'xp-trace-list'); list.setAttribute('aria-label', text.rules);
    const detail = node('article', undefined, 'xp-trace-rule-detail');
    deck.append(list, detail); pane.append(search, deck);
    const describe = rule => rule.observation === 'not-observed' ? text.absent : rule.observation === 'statistics-only'
      ? text.statistics : text.events + ' ' + count(rule.count);
    let active = rules.find(rule => rule.role === 'owner') || rules[0];
    const show = (rule, visible, query) => {
      active = rule;
      [...list.children].forEach((item, index) => item.setAttribute('aria-pressed', String(visible[index] === rule)));
      detail.replaceChildren();
      if (!rule) { detail.append(node('p', text.noRules, 'xp-trace-hint')); return; }
      const heading = node('header', undefined, 'xp-trace-rule-header');
      heading.append(node('h2', rule.name));
      heading.append(node('span', [rule.role === 'owner' && text.owner, describe(rule)].filter(Boolean).join(' · '), 'xp-trace-hint'));
      detail.append(heading);
      const filters = rule.filters || [];
      if (!filters.length) { detail.append(node('p', text.noFilters, 'xp-trace-hint')); return; }
      detail.append(node('h3', text.filters + ' · ' + filters.length));
      const entries = node('ul', undefined, 'xp-trace-filter-list');
      for (const filter of filters) {
        const row = node('li');
        if (query && filter.name.toLowerCase().includes(query)) row.classList.add('xp-trace-filter-match');
        row.append(node('code', filter.name), node('span', String(count(filter.count)), 'xp-trace-count'));
        entries.append(row);
      }
      detail.append(entries);
    };
    const renderList = () => {
      const query = search.value.trim().toLowerCase();
      const visible = rules.filter(rule => rule.name.toLowerCase().includes(query) || rule.filters?.some(item => item.name.toLowerCase().includes(query)));
      list.replaceChildren(); list.hidden = !visible.length;
      for (const rule of visible) {
        const row = button(rule.name, 'xp-trace-item xp-trace-rule-item', () => show(rule, visible, query));
        list.append(row);
      }
      show(visible.includes(active) ? active : visible[0], visible, query);
    };
    search.addEventListener('input', renderList, { signal });
    navigateButtons(list, signal);
    renderList();
    return pane;
  }

  function display(root, data, api) {
    const { trace, title, token, warning } = data;
    if (!valid(trace)) return;
    subscriptions.get(root)?.abort();
    const subscription = new AbortController();
    subscriptions.set(root, subscription);
    const { signal } = subscription;
    const text = labels();
    const outcome = warning ? 'warning' : trace.outcome;
    const stages = trace.stages.filter(stage => ['normalization', 'enrichment', 'correlation'].includes(stage.id));
    const owners = new Set(trace.rules.filter(rule => rule.role === 'owner').map(rule => rule.name));
    const header = node('header', undefined, 'xp-trace-heading');
    header.append(node('h1', title), badge(text, outcome));
    if (trace.availability === 'partial') header.append(node('span', text.partial, 'xp-trace-hint'));
    root.replaceChildren(header);
    if (data.reasonText) root.append(node('p', data.reasonText, 'xp-trace-outcome xp-trace-' + outcome));
    if (trace.errors.length) {
      const errors = node('details', undefined, 'xp-trace-errors');
      errors.open = outcome === 'error' || outcome === 'failed';
      const diagnostics = node('pre', trace.errors.join('\n'));
      diagnostics.tabIndex = 0;
      errors.append(node('summary', text.errors + ' · ' + trace.errors.length), diagnostics);
      root.append(errors);
    }
    if (trace.availability === 'unavailable') {
      root.append(node('p', text.unavailable, 'xp-trace-hint'));
      return;
    }

    const layout = node('div', undefined, 'xp-trace-layout');
    const flow = node('nav', undefined, 'xp-trace-flow');
    flow.setAttribute('aria-label', text.title);
    const list = node('nav', undefined, 'xp-trace-list');
    list.setAttribute('aria-label', text.events);
    const detail = node('section', undefined, 'xp-trace-detail');
    layout.append(list, detail);
    const strip = node('div', undefined, 'xp-trace-strip');
    strip.append(flow);
    root.append(strip, layout);
    const last = new Map();
    const select = (parent, index) => [...parent.children].forEach((item, i) => item.setAttribute('aria-pressed', String(i === index)));
    let selected, feedback, request = 0;
    const showEvent = (stage, index) => {
      if (!stage.events[index]) return;
      last.set(stage.id, index);
      select(list, index);
      selected = { token, stage: stage.id, index, request: ++request };
      feedback = undefined;
      detail.replaceChildren(node('p', text.loading, 'xp-trace-loading xp-trace-hint'));
      detail.setAttribute('aria-busy', 'true');
      api.postMessage({ type: 'event', ...selected });
    };
    const showCode = event => {
      const { index } = selected;
      const tools = node('div', undefined, 'xp-trace-tools');
      tools.append(node('strong', text.event + ' ' + (index + 1)));
      const pre = node('pre');
      pre.tabIndex = 0;
      pre.setAttribute('aria-label', text.event + ' ' + (index + 1));
      const code = node('code', undefined, 'language-json');
      pre.append(code);
      const paint = content => {
        if (window.hljs?.getLanguage('json')) code.innerHTML = window.hljs.highlight(content, { language: 'json', ignoreIllegals: true }).value;
        else code.textContent = content;
      };
      paint(event.preview ?? event.json);
      if (event.preview !== undefined) {
        const toggle = node('input');
        toggle.type = 'checkbox';
        const label = node('label');
        label.append(toggle, text.metadata);
        toggle.addEventListener('change', () => paint(toggle.checked ? event.json : event.preview));
        tools.append(label);
      }
      feedback = node('span', '', 'xp-trace-hint');
      feedback.setAttribute('role', 'status');
      tools.append(feedback);
      if (event.truncated) tools.append(node('span', text.limited, 'xp-trace-hint'));
      else tools.append(button(text.copy, 'xp-trace-copy', () => api.postMessage({ type: 'copy', ...selected })));
      detail.replaceChildren(tools, pre);
      detail.removeAttribute('aria-busy');
    };
    window.addEventListener('message', ({ data: reply }) => {
      if (!selected || !reply || reply.token !== token || selected.stage !== reply.stage ||
          selected.index !== reply.index || selected.request !== reply.request) return;
      if (reply.type === 'event' && typeof reply.event?.json === 'string') showCode(reply.event);
      if (reply.type === 'copied' && feedback) feedback.textContent = reply.copied ? text.copied : text.copyHelp;
    }, { signal });
    let ruleView, rulesTab;
    const showStage = stage => {
      select(flow, stages.indexOf(stage));
      layout.hidden = false;
      rulesTab?.setAttribute('aria-pressed', 'false');
      if (ruleView) ruleView.hidden = true;
      list.replaceChildren();
      list.hidden = !stage.events.length;
      selected = undefined;
      detail.removeAttribute('aria-busy');
      if (!stage.events.length) {
        detail.replaceChildren(node('p', stage.status === 'not-reported' || stage.count ? text.missing : text.empty, 'xp-trace-hint'));
        return;
      }
      const preferred = stage.events.findIndex(event => {
        if (stage.id === 'correlation') return owners.has(event.name);
        return stage.id === 'normalization' && event.unrecognized;
      });
      stage.events.forEach((event, index) => {
        const row = button(undefined, 'xp-trace-item', () => showEvent(stage, index));
        const name = eventName(event.name);
        const caption = node('span', undefined, 'xp-trace-item-name');
        for (const [partIndex, part] of (name || text.event).split('_').entries()) {
          if (partIndex) caption.append('_', node('wbr'));
          caption.append(part);
        }
        row.append(node('span', String(index + 1), 'xp-trace-number'), caption);
        row.setAttribute('aria-label', text.event + ' ' + (index + 1) + (name ? ' · ' + name : ''));
        if (name) row.title = name;
        list.append(row);
      });
      showEvent(stage, last.get(stage.id) ?? Math.max(0, preferred));
      list.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' });
    };
    for (const stage of stages) {
      const tab = button(text[stage.id], 'xp-trace-stage', () => showStage(stage));
      tab.append(node('span', stage.status === 'not-reported' ? text.unknown : String(count(stage.count)), 'xp-trace-count'));
      tab.setAttribute('aria-label', text[stage.id] + ' · ' + (stage.status === 'not-reported' ? text.unknown : text.events + ' ' + count(stage.count)));
      if (stage.unrecognizedCount) tab.append(node('span', text.unrecognized + ' ' + count(stage.unrecognizedCount), 'xp-trace-attention'));
      flow.append(tab);
    }
    if (trace.rules.length) {
      const toggleRules = () => {
        select(flow, -1);
        rulesTab.setAttribute('aria-pressed', 'true');
        selected = undefined;
        layout.hidden = true;
        if (!ruleView) { ruleView = rulesPanel(trace.rules, text, signal); layout.after(ruleView); }
        ruleView.hidden = false;
      };
      rulesTab = button(text.rules, 'xp-trace-rules-tab', toggleRules);
      rulesTab.setAttribute('aria-pressed', 'false');
      rulesTab.append(node('span', String(trace.rules.length), 'xp-trace-count'));
      strip.append(rulesTab);
      if (!stages.length) toggleRules();
    }
    for (const nav of [flow, list]) navigateButtons(nav, signal);
    const failure = outcome === 'failed' || outcome === 'error';
    const observed = stages.filter(stage => stage.events.length);
    const correlation = observed.find(stage => stage.id === 'correlation');
    const initial = ((warning || trace.reason === 'expectation-differences') && correlation) ||
      (failure && (stages.find(stage => stage.unrecognizedCount) || correlation || observed.at(-1))) ||
      observed[0] || stages[0];
    if (initial) showStage(initial);
    if (trace.truncated) root.append(node('p', text.limited, 'xp-trace-hint'));
    root.addEventListener('keydown', event => {
      const pre = event.target.closest('pre');
      if (!pre || event.code !== 'KeyA' || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      event.preventDefault();
      event.stopPropagation();
      window.getSelection().selectAllChildren(pre);
    }, { signal });
  }

  window.XpIntegrationTrace = { render, display };
  const data = document.getElementById('execution-data');
  if (data) display(document.getElementById('execution-path'), JSON.parse(data.textContent), acquireVsCodeApi());
})();
