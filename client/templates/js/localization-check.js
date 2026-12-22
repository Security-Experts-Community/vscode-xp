/* Text/criteria inspection is distinct from saving and from SDK coverage. */
(function () {
  'use strict';
  const node = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = String(text);
    if (className) element.className = className;
    return element;
  };
  const renderFields = (container, fields) => {
    const list = node('ul', undefined, 'loc-fields');
    for (const field of fields) {
      const item = node('li');
      item.append(node('code', field));
      list.append(item);
    }
    container.append(list);
  };
  window.XpLocalizationChecks = { create(sync, readDraft) {
    const panel = document.getElementById('localization-check-results');
    if (!panel) return;
    const captions = panel.dataset;
    const buttons = [...document.querySelectorAll('#save_loc,#build_loc')];
    const save = document.getElementById('save_loc');
    let request, disposed = false;
    const header = node('h2', captions.title), status = node('p', '', 'localization-check-status');
    status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
    const staticSection = node('section'), runtimeSection = node('section');
    panel.append(header, status, staticSection, runtimeSection);
    const matches = () => request && !request.invalidated && JSON.stringify(readDraft()) === request.draft;
    const stale = () => {
      if (!request || panel.hidden) return;
      request.invalidated = true;
      if (request.busy && save) save.disabled = false;
      header.textContent = captions.title;
      status.textContent = captions.stale;
      staticSection.hidden = runtimeSection.hidden = true;
      const examples = document.getElementById('localization-examples');
      if (examples) examples.hidden = true;
    };
    const inspectChanged = () => { if (request && !matches()) stale(); };
    const setBusy = value => { for (const button of buttons) button.disabled = value; };
    const targetFor = issue => {
      if (issue.target === 'description') return document.getElementById(issue.language === 'ru' ? 'ruDescription' : 'enDescription');
      if (!Number.isSafeInteger(issue.index) || issue.index < 0) return;
      const entry = document.querySelectorAll('#localizations [data-localization-entry]')[issue.index];
      return entry?.querySelector(issue.target === 'criteria' ? '[name="criteria"]' : issue.target === 'ru' ? '[name="ruLocalization"]' : '[name="enLocalization"]');
    };
    const renderIssues = () => {
      const issues = [...new Map([...request.staticIssues, ...request.runtimeIssues].map(issue => [
        JSON.stringify([issue.index, issue.localizationId, issue.code, issue.severity, issue.target,
          issue.language, issue.message, issue.field, issue.missingFields, issue.placeholderDifference]), issue
      ])).values()];
      const focus = staticSection.contains(document.activeElement) ? document.activeElement.dataset.issueLink : undefined;
      let focusAfterRender;
      staticSection.replaceChildren();
      staticSection.hidden = false;
      const errors = issues.filter(issue => issue.severity === 'error').length;
      const counts = captions.counts.replace('{0}', String(errors)).replace('{1}', String(issues.length - errors));
      header.textContent = issues.length ? counts : captions.title;
      if (request.complete === false) {
        const incomplete = node('p', captions.incomplete, 'localization-check-note');
        incomplete.setAttribute('role', 'status');
        staticSection.append(incomplete);
      }
      if (!issues.length) {
        if (request.staticReceived && request.complete !== false)
          staticSection.append(node('p', captions.empty, 'localization-check-success'));
        return;
      }

      // Entry positions belong to this exact draft. Identical ids on different rows are distinct.
      const groups = new Map();
      for (const issue of issues) {
        const key = Number.isSafeInteger(issue.index) ? issue.index : issue.target === 'description' ? 'description'
          : issue.localizationId ? 'id:' + issue.localizationId : 'general';
        if (!groups.has(key)) groups.set(key, { key, id: issue.localizationId, errors: 0, messages: new Map() });
        const group = groups.get(key);
        if (issue.severity === 'error') group.errors++;
        const unknown = ['placeholder-unknown-field', 'criteria-unknown-field'].includes(issue.code) && issue.field;
        const keyText = JSON.stringify([issue.severity, issue.code, unknown || issue.missingFields?.length ? issue.target : issue.message]);
        let line = group.messages.get(keyText);
        if (!line) {
          line = { code: issue.code, severity: issue.severity, message: issue.message, unknownFields: new Set(),
            missingFields: new Set(), targets: new Map(), difference: issue.placeholderDifference };
          group.messages.set(keyText, line);
        }
        if (unknown) line.unknownFields.add(issue.field);
        for (const field of issue.missingFields || []) line.missingFields.add(field);
        const language = issue.language || issue.target;
        const name = language === 'ru' || language === 'en' ? language.toUpperCase()
          : issue.target === 'criteria' ? captions.criterion : '';
        if (name && !line.targets.has(name)) line.targets.set(name, issue);
        if (issue.relatedTarget) line.targets.set(issue.relatedTarget.toUpperCase(), { ...issue, target: issue.relatedTarget });
      }

      const list = node('ul', undefined, 'localization-check-list');
      const severityOrder = value => value.severity === 'error' ? 0 : 1;
      let messageIndex = 0;
      for (const group of [...groups.values()].sort((a, b) => Number(!a.errors) - Number(!b.errors))) {
        const item = node('li', undefined, 'loc-check-card ' +
          (group.errors ? 'localization-check-error' : 'localization-check-warning'));
        const label = typeof group.key === 'number' ? '#' + (group.key + 1)
          : group.key === 'description' ? captions.description : captions.static;
        const title = node('h3', undefined, 'loc-entry-name');
        if (group.id && typeof group.key === 'number') {
          title.append(node('span', label, 'loc-entry-position'), ' ', node('span', group.id));
        } else {
          title.textContent = group.id || label;
        }
        const rows = node('ul', undefined, 'loc-issues');
        item.append(title, rows);
        // Merge identical language findings and identical sets of unknown fields, retaining both jumps.
        const lines = new Map();
        for (const line of group.messages.values()) {
          const unknownFields = [...line.unknownFields].sort(), missingFields = [...line.missingFields].sort();
          const message = unknownFields.length ? captions.unknown : line.message;
          const key = JSON.stringify([line.code, line.severity, message, unknownFields, missingFields, line.difference]);
          const previous = lines.get(key);
          if (!previous) lines.set(key, { ...line, unknownFields, missingFields, message });
          else for (const [name, issue] of line.targets) previous.targets.set(name, issue);
        }
        for (const line of [...lines.values()].sort((a, b) => severityOrder(a) - severityOrder(b))) {
          const severity = line.severity === 'error' ? captions.error : captions.warning;
          const row = node('li', undefined, 'loc-issue loc-issue-' + line.severity);
          const symbol = node('span', line.severity === 'error' ? '×' : '!', 'loc-severity');
          symbol.title = severity;
          symbol.setAttribute('role', 'img');
          symbol.setAttribute('aria-label', severity);
          const message = node('span', String(line.message || '').slice(0, 8192), 'loc-issue-message');
          message.id = 'loc-issue-message-' + (++messageIndex);
          const links = node('div', undefined, 'loc-issue-targets');
          for (const [name, issue] of line.targets) {
            if (!targetFor(issue)) { links.append(node('span', name)); continue; }
            const link = node('button', name);
            link.type = 'button';
            link.dataset.issueLink = JSON.stringify([group.key, line.code, line.message, name]);
            if (link.dataset.issueLink === focus) focusAfterRender = link;
            link.setAttribute('aria-label', [name, label, severity].join(' · '));
            link.setAttribute('aria-describedby', message.id);
            link.addEventListener('click', () => {
              if (!matches()) { stale(); return; }
              const target = targetFor(issue);
              target?.focus({ preventScroll: true });
              target?.scrollIntoView({ block: 'center' });
            });
            links.append(link);
          }
          const details = node('div', undefined, 'loc-issue-details');
          if (line.unknownFields.length) renderFields(details, line.unknownFields);
          if (line.missingFields.length) renderFields(details, line.missingFields);
          if (line.difference) {
            const columns = node('div', undefined, 'loc-placeholder-difference');
            for (const [locale, fields] of [['ru', line.difference.ruOnly], ['en', line.difference.enOnly]]) {
              if (!fields?.length) continue;
              const column = node('div');
              column.append(node('strong', captions[locale + 'Only']));
              renderFields(column, fields);
              columns.append(column);
            }
            if (columns.childElementCount) details.append(columns);
          }
          row.append(symbol, message);
          if (links.childElementCount) row.append(links);
          if (details.childElementCount) row.append(details);
          rows.append(row);
        }
        list.append(item);
      }
      staticSection.append(list);
      focusAfterRender?.focus({ preventScroll: true });
    };
    for (const button of buttons) button.addEventListener('click', () => {
      if (disposed) return;
      const data = readDraft(), draft = JSON.stringify(data), busy = request?.busy === true;
      if (busy && (button.id !== 'save_loc' || !request.invalidated && draft === request.draft)) return;
      request = { id: crypto.randomUUID(), draft, busy: true, invalidated: false, staticIssues: [], runtimeIssues: [] };
      header.textContent = captions.title;
      panel.hidden = false;
      panel.scrollTop = 0;
      staticSection.replaceChildren();
      runtimeSection.replaceChildren();
      staticSection.hidden = runtimeSection.hidden = true; status.textContent = busy ? captions.queued : captions.running; setBusy(true);
      const examples = document.getElementById('localization-examples');
      if (examples) examples.hidden = true;
      sync.postMessage({ command: button.id === 'build_loc' ? 'buildLocalizations' : 'saveLocalizations',
        requestId: request.id, localizations: data });
    });
    const receive = ({ data: message }) => {
      if (disposed || !request?.busy || message.requestId !== request.id) return;
      if (message.command === 'LocalizationCheck.finished') {
        request.busy = false; setBusy(false);
        if (message.stale || !matches()) stale(); else status.textContent = '';
        return;
      }
      if (!matches()) { stale(); return; }
      if (message.command === 'LocalizationCheck.started') {
        status.textContent = captions.running;
      } else if (message.command === 'LocalizationCheck.result') {
        request.staticReceived = true;
        request.staticIssues = Array.isArray(message.issues) ? message.issues : [];
        request.complete = message.complete;
        renderIssues();
      }
      else if (message.command === 'LocalizationCheck.error') {
        runtimeSection.replaceChildren(node('h3', captions.error), node('p', String(message.text || '').slice(0, 8192)));
        runtimeSection.hidden = false;
      } else if (message.command === 'LocalizationCheck.examples') {
        const target = document.getElementById('localization-examples');
        if (!target) return;
        const examples = Array.isArray(message.examples) ? message.examples.slice(0, 256) : [];
        target.replaceChildren(); target.hidden = examples.length === 0;
        if (!examples.length) return;
        const table = node('div', undefined, 'loc-example');
        const heading = node('div', undefined, 'loc-example__row');
        heading.append(node('h3', target.dataset.count, 'loc-example__row__h3 loc-example__row__count'),
          node('h3', 'RU', 'loc-example__row__h3'), node('h3', 'EN', 'loc-example__row__h3'));
        table.append(heading); target.append(node('h2', target.dataset.title));
        for (const example of examples) {
          const row = node('div', undefined, 'loc-example__row');
          row.append(node('p', Number.isSafeInteger(example.eventsCount) ? example.eventsCount : '', 'loc-example__row__count'));
          for (const parts of [example.ruTextParts, example.enTextParts]) {
            const text = node('p', undefined, 'loc-example__row__p');
            for (const part of (Array.isArray(parts) ? parts : []).slice(0, 512))
              text.append(node(part.isProblem ? 'mark' : 'span', String(part.text || '').slice(0, 65536), part.isProblem ? 'loc-problem' : undefined));
            row.append(text);
          }
          table.append(row);
        }
        target.append(table);
      } else if (message.command === 'LocalizationCheck.runtime') {
        const previousIssues = request.runtimeIssues;
        request.runtimeIssues = Array.isArray(message.issues) ? message.issues : [];
        if (request.runtimeIssues.length || previousIssues.length) renderIssues();
        const caption = { passed: captions.runtimePassed, warning: captions.runtimeWarning, failed: captions.runtimeFailed,
          unavailable: captions.runtimeUnavailable, cancelled: captions.runtimeCancelled }[message.status] || captions.runtimeUnavailable;
        const statusClass = { passed: 'localization-runtime-passed', warning: 'localization-runtime-warning',
          failed: 'localization-runtime-failed' }[message.status];
        runtimeSection.replaceChildren(node('h3', captions.runtime), node('p', caption, statusClass));
        const warnings = new Set(Array.isArray(message.warnings) ? message.warnings.map(String) : []);
        const notes = new Set(Array.isArray(message.notes) ? message.notes.map(String) : []);
        const texts = [...new Set((Array.isArray(message.messages) ? message.messages : []).map(String))]
          .filter(text => text !== caption);
        // Failed/warning runs list their reasons like the quick checks: a red or yellow mark per line.
        const marked = message.status === 'failed' || message.status === 'warning';
        const list = node('ul', undefined, 'localization-check-list localization-runtime-list');
        for (const text of texts.slice(0, 256)) {
          if (notes.has(text)) { runtimeSection.append(node('p', text.slice(0, 8192), 'localization-check-note')); continue; }
          if (!marked) { runtimeSection.append(node('p', text.slice(0, 8192))); continue; }
          const error = message.status === 'failed' && !warnings.has(text);
          const item = node('li', undefined, error ? 'localization-check-error' : 'localization-check-warning');
          item.append(node('span', error ? captions.error : captions.warning, 'localization-check-severity'), node('p', text.slice(0, 8192)));
          list.append(item);
        }
        if (list.childElementCount) runtimeSection.insertBefore(list, runtimeSection.querySelector('.localization-check-note'));
        if (texts.length > 256) runtimeSection.append(node('p', captions.runtimeOmitted, 'localization-check-note'));
        runtimeSection.hidden = false;
      }
    };
    const changed = event => { if (event.target.closest?.('#main-body')) inspectChanged(); };
    const clicked = event => { if (event.target.matches?.('#add,.delete_value')) queueMicrotask(inspectChanged); };
    document.addEventListener('input', changed); document.addEventListener('change', changed);
    document.addEventListener('click', clicked); window.addEventListener('message', receive);
    window.addEventListener('unload', () => {
      disposed = true; document.removeEventListener('input', changed); document.removeEventListener('change', changed);
      document.removeEventListener('click', clicked); window.removeEventListener('message', receive);
    }, { once: true });
  } };
})();
