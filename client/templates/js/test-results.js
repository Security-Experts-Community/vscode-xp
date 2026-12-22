(function () {
  'use strict';
  const vscode = acquireVsCodeApi(), bootstrap = window.XpTestResultsBootstrap, text = bootstrap.text;
  let state = bootstrap;
  let detailRequestedId;
  let detailRoot;
  let previewKey='';
  let passedOpen=false;
  let rowsKey,previewRenderKey;
  const defaultResultChoices=new Set();let previewVisible=new Set(),previewRequested=false;
  const expandedChanges=new Set();
  const categories = ['differences', 'warning', 'no-event', 'assertion', 'error', 'cancelled', 'passed'];
  const category = record => record.presentation?.kind || (record.status === 'failed' ? 'assertion' : record.status);
  const rootKey=value=>{const source=String(value||''),key=source.replace(/\\/g,'/').replace(/\/+/g,'/').replace(/\/$/,'');return /^[a-z]:/i.test(source)||/^(?:\\\\|\/\/)/.test(source)?key.toLowerCase():key;};
  const saved = vscode.getState() || {}, selected = new Set(saved.selected || []), updates = new Set();
  let unlimitedLists=saved.unlimitedLists===true;
  let previewPreferences=saved.previewPreferences||{view:'list'};
  let selectionContext=saved.selectionContext??rootKey(saved.root??bootstrap.root??'');
  const byId = id => document.getElementById(id), send = (type, extra = {}) => vscode.postMessage({ type, ...extra });
  const label = (id, value) => { byId(id).textContent = value; };
  const describeAction = (control, ...parts) => {
    const description = parts.filter(Boolean).join(' ');
    control.title = description;
    control.setAttribute('aria-description', description);
  };
  const save = () => vscode.setState({ root: byId('root').value, status: byId('status').value,
    search: byId('search').value, selected: [...selected],selectionContext,unlimitedLists,previewPreferences });
  const replaceable=record=>(!state.root||rootKey(record.root)===rootKey(state.root))&&!record.accepted&&record.canUpdate&&(['differences','warning'].includes(category(record))||record.status==='failed'&&!record.presentation);
  const selectedResultIds=()=>state.records.filter(record=>replaceable(record)&&selected.has(record.id)).map(record=>record.id);
  const selectedUpdateIds=()=>[...updates].filter(id=>previewVisible.has(id));
  for (const [id, value] of Object.entries({ title: text.title, run: text.run, retry: text.rerun,
    'retry-selected': text.rerunSelected, prepare: text.preview, 'run-group': text.runGroup,
    'update-group': text.updateGroup, 'test-title': text.test, 'status-title': text.status,
    'source-title': text.source, 'close-details': text.close, 'actual-title': text.snapshot,
    'expected-title': text.expected, 'output-title': text.output, 'details-help': text.detailsHelp,clear:text.clear,'scope-caption':text.scoped,'show-all':text.showAll })) label(id, value);
  document.documentElement.lang = text.title === 'Test results' ? 'en' : 'ru';
  label('results-unlimited-label',document.documentElement.lang==='ru'?'Показывать списки целиком':'Show full lists');
  byId('results-unlimited').checked=unlimitedLists;
  const updateLayout=()=>document.body.classList.toggle('unlimited-lists',unlimitedLists);
  byId('results-unlimited').addEventListener('change',()=>{unlimitedLists=byId('results-unlimited').checked;updateLayout();save();});updateLayout();
  byId('root').setAttribute('aria-label', text.allRoots); byId('status').setAttribute('aria-label', text.status);
  byId('search').placeholder = text.search; byId('search').setAttribute('aria-label', text.search);
  byId('select-visible').setAttribute('aria-label', text.selectVisible);
  label('select-visible-label', text.selectVisible);
  byId('actions-title').setAttribute('aria-label', text.details);
  describeAction(byId('retry-selected'), text.integrationRetryHelp);
  byId('status').replaceChildren(...[['failed', text.failedOnly], ['', text.all], ['passed', text.passed],
    ['differences', text.differences], ['warning', text.warning], ['no-event', text['no-event']], ['assertion', text.assertion],
    ['error', text.error], ['cancelled', text.cancelled]].map(([value, title]) => new Option(title, value)));
  byId('status').value = saved.status ?? ''; byId('search').value = saved.search ?? '';
  // Filtering by Warning must show passed NF rows whose only issue is a missing/invalid status.
  const statusWarningFilter = () => byId('status').value === 'warning';
  const visible = () => state.records.filter(record=>category(record)!=='passed'||passedOpen||statusWarningFilter());
  const request = page => { send('filter', { root: byId('root').value, status: byId('status').value,
    search: byId('search').value, page: page || 0 }); save(); };
  function button(caption, action, className) {
    const result = document.createElement('button'); result.textContent = caption;
    if (className) result.className = className; result.addEventListener('click', action); return result;
  }
  function readButton(caption,action,className){const control=button(caption,action,className);control.dataset.readOnly='true';return control;}
  function tableNode(tag, role) {
    const element = document.createElement(tag);
    element.setAttribute('role', role);
    return element;
  }
  function resultCell(rowGroup, heading, className = '') {
    const cell = tableNode('td', 'cell');
    if (rowGroup.id !== 'passed-rows') cell.setAttribute('headers', heading);
    cell.className = className;
    return cell;
  }
  const scrollToPreview=()=>{if(!state.preview)return;const preview=byId('preview');preview.tabIndex=-1;preview.scrollIntoView({behavior:'smooth',block:'start'});preview.focus({preventScroll:true});};
  const previewReady=button('',scrollToPreview,'preview-ready');previewReady.hidden=true;byId('prepare').parentElement.append(previewReady);byId('prepare').classList.add('primary');
  function showDetails(record) { detailRequestedId = record.id; send('details', { id: record.id }); }
  function render() {
    const context=state.selectionContext??rootKey(state.root??'');
    if(context!==selectionContext){selected.clear();updates.clear();selectionContext=context;}
    for(const record of state.records)if(replaceable(record)&&!defaultResultChoices.has(record.id)){selected.add(record.id);defaultResultChoices.add(record.id);}
    if(state.filters){byId('status').value=state.filters.status;if(document.activeElement!==byId('search'))byId('search').value=state.filters.search;}
    byId('scope-note').hidden=!state.scoped;
    const previousRoot = state.root ?? byId('root').value ?? saved.root ?? '';
    const roots = state.roots || [...new Set(state.records.map(record => record.root))];
    byId('root').replaceChildren(new Option(text.allRoots, ''), ...roots.map(root => new Option(root, root)));
    byId('root').value = roots.find(root=>rootKey(root)===rootKey(previousRoot))||'';
    const records = [...state.records].sort((a,b)=>categories.indexOf(category(a))-categories.indexOf(category(b)));
    const nextRows=JSON.stringify([context,state.root,state.records,state.categories,state.filters,state.page]);
    if(rowsKey!==nextRows){rowsKey=nextRows;
    byId('rows').replaceChildren();
    const categoryContainer = byId('categories'); categoryContainer.replaceChildren(); categoryContainer.setAttribute('aria-label', text.status);
    for (const kind of categories) if (state.categories?.[kind]) {
      const control = button(`${text[kind]}: ${state.categories[kind]}`, () => { byId('status').value = kind; request(0); }, 'category-filter');
      control.setAttribute('aria-pressed', String(byId('status').value === kind)); categoryContainer.append(control);
    }
    let owner, previousCategory, rows=byId('rows');
    for (const record of records) {
      const kind = category(record);
      if (kind !== previousCategory) {
        const row = tableNode('tr', 'row'), cell = tableNode('td', 'cell'); row.className = 'category'; cell.colSpan = 5;
        rows=byId('rows');
        if(kind==='passed'){
          const section=document.createElement('details'),summary=document.createElement('summary'),table=tableNode('table', 'table');
          section.id='passed-section';section.open=passedOpen||statusWarningFilter();
          summary.textContent=`${text.passed}: ${records.filter(record=>category(record)==='passed').length}`;
          table.setAttribute('aria-label', summary.textContent);
          rows=tableNode('tbody', 'rowgroup');rows.id='passed-rows';table.append(rows);section.append(summary,table);cell.append(section);
          section.addEventListener('toggle',()=>{if(section.isConnected){passedOpen=section.open;updateButtons();}});
        }else cell.textContent = text[kind] || text.failed;
        row.append(cell); byId('rows').append(row); previousCategory = kind; owner = undefined;
      }
      if (owner !== `${record.root}|${record.rule}`) {
        owner = `${record.root}|${record.rule}`;
        const row = tableNode('tr', 'row'), cell = tableNode('td', 'cell'); row.className = 'rule'; cell.colSpan = 5;
        cell.append(readButton(record.rule, () => send('open', { id: record.id, rule: true }), 'link'));
        cell.title = record.root; row.append(cell); rows.append(row);
      }
      const row = tableNode('tr', 'row'); row.dataset.resultId = record.id;
      const choice = resultCell(rows, 'selection-title', 'select'), check = document.createElement('input');
      check.type = 'checkbox'; check.checked = selected.has(record.id); check.disabled = state.busy;
      check.setAttribute('aria-label', `${text.select}: ${record.rule} #${record.number}`);
      check.addEventListener('change', () => { check.checked ? selected.add(record.id) : selected.delete(record.id); save(); updateButtons(); }); choice.append(check);
      const test = resultCell(rows, 'test-title');
      const openTest = readButton(`${text[record.kind]} #${record.number}`, () => send('open', { id: record.id }), 'link');
      if (record.testPath) openTest.setAttribute('aria-description', record.testPath);
      test.append(openTest);
      const status = resultCell(rows, 'status-title', 'result-status');
      status.classList.add(record.accepted ? 'cancelled' : kind === 'warning' ? 'warning' : record.status);
      status.classList.toggle('aggregate-hash-warning', record.aggregateWarning === true);
      const statusLabel = document.createElement('div'); statusLabel.className = 'result-label';
      statusLabel.textContent = record.accepted ? text.accepted : text[kind]; status.append(statusLabel);
      const presentation = record.presentation;
      const fields = presentation?.fields?.slice(0, 3);
      if (fields?.length) status.append(window.XpExpectationPreview.fieldTable(fields, text, { maxLength: 300 }));
      if (presentation?.fieldCount > 3) status.append(readButton(text.moreFields.replace('{0}', presentation.fieldCount), () => showDetails(record), 'link'));
      if (presentation?.reason) { const note = document.createElement('div'); note.className = 'result-note muted'; note.textContent = presentation.reason; status.append(note); }
      status.title = record.error || (!record.canUpdate && record.status === 'failed' ? text.browseOnly : '');
      const source = resultCell(rows, 'source-title', 'result-source'); source.textContent = text[record.source] || record.source;
      source.title = record.updatedAt;
      const details = resultCell(rows, 'actions-title', 'result-open'); details.append(readButton(text.details, () => showDetails(record), 'link'));
      if (['differences','warning'].includes(kind) && record.canUpdate && !record.accepted) {
        const actions = document.createElement('div'); actions.className = 'result-actions';
        const preview = button(text.previewOne, () => { updates.clear(); send('preview', { ids: [record.id] }); }, 'link'); preview.disabled = state.busy;
        actions.append(preview); details.append(actions);
      }
      row.append(choice, test, status, source, details); rows.append(row);
    }
    }
    byId('empty').hidden = !!records.length; label('empty', state.total ? text.noMatching : text.empty);
    byId('table').hidden = !records.length;
    const hasResults = (state.total ?? records.length) > 0;
    byId('result-filters').hidden = !hasResults;
    byId('results-toolbar').hidden = !hasResults;
    byId('result-layout').hidden = !records.length;
    byId('result-pages').hidden = !records.length;
    label('progress', state.message || text.ready);
    label('summary', `${text.summary}: ${records.length} / ${state.records.length} · ${text.selected}: ${selected.size}`);
    renderPreview(); updateButtons(); save();
    label('page', `${state.pageCount ? state.page + 1 : 0} / ${state.pageCount || 0}`);
    byId('previous').disabled = state.busy || !state.page;
    byId('next').disabled = state.busy || state.page + 1 >= state.pageCount;
  }
  function updateButtons() {
    for(const row of byId('rows').querySelectorAll('[data-result-id]')){
      const check=row.querySelector('input');if(check){check.checked=selected.has(row.dataset.resultId);check.disabled=state.busy;}
      for(const control of row.querySelectorAll('button'))control.disabled=state.busy&&control.dataset.readOnly!=='true';
    }
    for(const control of byId('preview').querySelectorAll('input,button'))control.disabled=state.busy&&control.dataset.readOnly!=='true';
    byId('root').disabled = state.busy;
    byId('clear').disabled=state.busy || !(state.clearCount??state.total);
    byId('clear').hidden=!(state.clearCount??state.total??state.records.length);
    byId('show-all').disabled=state.busy;
    for (const id of ['run', 'retry', 'retry-selected', 'prepare']) byId(id).disabled = state.busy;
    byId('retry-selected').disabled ||= !selected.size; byId('prepare').disabled ||= !selectedResultIds().length;
    byId('prepare').title=document.documentElement.lang==='ru'?'Предпросмотр ожидаемых/фактических полей. Файлы не изменяются.':'Preview expected/actual field replacements. No files are changed.';
    previewReady.hidden=!state.preview?.changes?.length;previewReady.textContent=document.documentElement.lang==='ru'?`Замены готовы: ${state.preview?.changes?.length||0} ↓`:`Replacements ready: ${state.preview?.changes?.length||0} ↓`;
    byId('retry').disabled ||= !state.total;
    const pendingRetry = state.records.some(record => record.accepted || record.status === 'pending');
    byId('retry').textContent = pendingRetry ? text.rerunPending : text.rerun;
    describeAction(byId('retry'), pendingRetry ? text.rerunPendingHelp : '', text.integrationRetryHelp);
    const shown = visible(), count = shown.filter(record => selected.has(record.id)).length;
    byId('select-visible').checked = !!shown.length && count === shown.length;
    byId('select-visible').indeterminate = !!count && count !== shown.length;
    byId('select-visible').disabled = state.busy || !shown.length;
    if (byId('apply')) byId('apply').disabled = state.busy || !selectedUpdateIds().length;
    if (byId('apply-check')) byId('apply-check').disabled = state.busy || !selectedUpdateIds().length;
    const available=(state.preview?.changes||[]).filter(change=>previewVisible.has(change.id)),countUpdates=available.filter(change=>updates.has(change.id)).length;
    if(byId('select-updates')){
      byId('select-updates').checked=!!available.length&&countUpdates===available.length;
      byId('select-updates').indeterminate=!!countUpdates&&countUpdates!==available.length;
      byId('select-updates').disabled=state.busy||!available.length;
      byId('select-updates-count').textContent=`${text.selected}: ${countUpdates} / ${available.length}`;
    }
    for (const control of byId('detail-actions').querySelectorAll('button')) control.disabled = state.busy;
    label('summary', `${text.summary}: ${state.matched ?? shown.length} / ${state.total ?? state.records.length} · ${text.selected}: ${selected.size}`);
  }
  function renderPreview() {
    const next=JSON.stringify([state.root,state.selectionContext,state.preview]);
    if(previewRenderKey===next)return;previewRenderKey=next;
    const container = byId('preview'); container.replaceChildren();
    if (!state.preview) { updates.clear(); expandedChanges.clear(); previewKey=''; return; }
    const key=JSON.stringify(state.preview.changes.map(change=>[change.id,change.diff]));
    if(previewKey!==key){updates.clear();expandedChanges.clear();for(const change of state.preview.changes){expandedChanges.add(change.id);updates.add(change.id);}previewKey=key;}
    const head = document.createElement('div'); head.className = 'preview-section-head';
    const title = document.createElement('h2'); title.textContent = text.previewTitle;
    const apply = button(text.apply, () => send('apply', { ids: selectedUpdateIds() }), 'primary'); apply.id = 'apply';
    describeAction(apply, text.applyHelp, text.preserveInputsHelp);
    const applyCheck = button(text.applyAndCheck, () => send('apply-and-check', { ids: selectedUpdateIds() })); applyCheck.id = 'apply-check';
    describeAction(applyCheck, text.applyAndCheckHelp, text.integrationRetryHelp, text.preserveInputsHelp);
    const actions = document.createElement('div'); actions.className = 'actions'; actions.append(apply, applyCheck);
    head.append(title, actions); container.append(head);
    const selection=document.createElement('label');selection.className='preview-selection';
    const selectAll=document.createElement('input');selectAll.type='checkbox';selectAll.id='select-updates';
    const count=document.createElement('span');count.id='select-updates-count';count.className='muted';
    selectAll.addEventListener('change',()=>{
      for(const change of state.preview.changes.filter(change=>previewVisible.has(change.id)))selectAll.checked?updates.add(change.id):updates.delete(change.id);
      for(const card of container.querySelectorAll('.change'))card.querySelector('summary input').checked=updates.has(card.dataset.changeId);
      updateButtons();
    });
    selection.append(selectAll,document.createTextNode(text.selectChanges),count);container.append(selection);
    const entries=state.preview.changes.map(change=>({change,element:window.XpExpectationPreview.render(change,text,{checked:updates.has(change.id),busy:state.busy,
        open:expandedChanges.has(change.id),
        expanded:open=>open?expandedChanges.add(change.id):expandedChanges.delete(change.id),
        select:checked=>{checked?updates.add(change.id):updates.delete(change.id);updateButtons();},
        openDiff:()=>send('diff',{id:change.id})})}));
    container.append(window.XpExpectationPreview.collection(entries,{...previewPreferences,visible:ids=>{previewVisible=new Set(ids);updateButtons();},preferences:value=>{previewPreferences=value;save();}}));
    if(previewRequested){previewRequested=false;requestAnimationFrame(scrollToPreview);}
    if (state.preview.rejections.length) {
      const title = document.createElement('h3'); title.textContent = text.rejected; container.append(title);
      for (const item of state.preview.rejections) {
        const paragraph = document.createElement('p'); paragraph.className = 'rejection muted';
        paragraph.textContent = `${item.file}: ${item.message}`; container.append(paragraph);
      }
    }
  }
  let searchTimer;
  byId('status').addEventListener('change', () => request(0));
  byId('search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => request(0), 150); });
  byId('root').addEventListener('change', () => { selected.clear(); request(0); });
  byId('previous').addEventListener('click', () => request(state.page - 1));
  byId('next').addEventListener('click', () => request(state.page + 1));
  byId('select-visible').addEventListener('change', () => {
    for (const record of visible()) byId('select-visible').checked ? selected.add(record.id) : selected.delete(record.id);
    updateButtons();save();
  });
  byId('run').addEventListener('click', () => send('run'));
  byId('clear').addEventListener('click',()=>send('clear'));
  byId('show-all').addEventListener('click',()=>send('show-all'));
  byId('retry').addEventListener('click', () => send('retry'));
  byId('retry-selected').addEventListener('click', () => send('retry', { ids: [...selected] }));
  byId('prepare').addEventListener('click', () => {if(state.busy)return;previewRequested=true;send('preview', { ids: selectedResultIds() });});
  byId('close-details').addEventListener('click', () => { byId('details').hidden = true; detailRequestedId = undefined; });
  const codeSources = new Map();
  for (const id of ['expected', 'actual', 'output']) byId(id + '-block').addEventListener('toggle', () => {
    if (!byId(id + '-block').open || !codeSources.has(id)) return;
    const source = codeSources.get(id); codeSources.delete(id);
    if (id === 'output') {
      if (window.XpTestOutput) window.XpTestOutput.highlight(byId(id), source);
      else label(id, source);
    } else window.XpExpectationPreview.highlight(byId(id), source);
  });
  window.addEventListener('message', event => {
    if(event.data.type==='cleared'){selected.clear();updates.clear();byId('details').hidden=true;save();}
    if (event.data.type === 'state') {
      if (detailRoot !== event.data.root || event.data.detail && event.data.detail.id === detailRequestedId && !event.data.detail.current) byId('details').hidden = true;
      state = event.data; render();
    }
    else if (event.data.type === 'details') {
      if (event.data.forceOpen) detailRequestedId = event.data.id;
      if (event.data.id && event.data.id !== detailRequestedId) return;
      detailRoot = state.root;
      byId('details').hidden = false; label('detail-title', event.data.title);
      const presentation = event.data.presentation || { kind: 'assertion', fields: [] };
      label('detail-status', event.data.accepted ? text.accepted : text[presentation.kind]);
      byId('detail-status').classList.toggle('warning', presentation.kind === 'warning' && !event.data.accepted);
      label('detail-description', [presentation.reason, event.data.error, presentation.kind === 'differences' ? '' :
        presentation.kind === 'assertion' ? text.assertionHelp : ['no-event', 'error'].includes(presentation.kind) ? text.failureHelp : ''].filter(Boolean).join('\n'));
      let trace=byId('detail-execution-trace');
      if(!trace){trace=document.createElement('section');trace.id='detail-execution-trace';byId('detail-description').after(trace);}
      window.XpIntegrationTrace?.render(trace, event.data.executionTrace, document.documentElement.lang,
        token => send('openExecutionPath', { id: event.data.id, token }));
      const container = byId('detail-fields'); container.replaceChildren();
      container.classList.toggle('aggregate-hash-warning', event.data.aggregateWarning === true);
      if (presentation.fields?.length) {
        container.append(window.XpExpectationPreview.fieldTable(presentation.fields, text));
        if (presentation.fieldCount > presentation.fields.length) { const note = document.createElement('p'); note.className = 'muted'; note.textContent = text.shownFields.replace('{0}', presentation.fields.length).replace('{1}', presentation.fieldCount); container.append(note); }
        if(presentation.truncated||presentation.fieldCount>presentation.fields.length)container.append(readButton(document.documentElement.lang==='ru'?'Показать все изменения':'Show all changes',()=>send('details',{id:event.data.id,allFields:true}),'show-all-changes'));
      }
      byId('detail-actions').replaceChildren();
      if (['differences','warning'].includes(presentation.kind) && event.data.canUpdate && event.data.id) {
        const control = button(text.previewOne, () => { updates.clear(); send('preview', { ids: [event.data.id] }); }, 'primary');
        control.disabled = state.busy; byId('detail-actions').append(control);
      }
      for (const id of ['expected', 'actual', 'output']) {
        const block = byId(id + '-block'), source = event.data[id] || '';
        block.open = false;
        block.hidden = !source.trim();
        label(id, '');
        codeSources.set(id, source);
      }
      byId('details').scrollIntoView({ block: 'start', behavior: 'smooth' });
    }
  });
  render(); send('ready');
})();
