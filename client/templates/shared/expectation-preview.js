(function () {
  'use strict';
  const node = (tag, className, text) => {
    const value = document.createElement(tag); if (className) value.className = className;
    if (text !== undefined) value.textContent = text; return value;
  };
  const format = value => value === undefined ? '-' : JSON.stringify(value, null, 2);
  function fieldTable(fields, text, { maxLength = Infinity, structured = false, tinted = false } = {}) {
    const table = node('table', tinted ? 'field-comparison field-comparison-tinted' : 'field-comparison');
    const head = node('thead'), headings = node('tr'), body = node('tbody');
    for (const title of [text.field || text.fields, text.before, text.after]) {
      const heading = node('th', '', title);
      heading.scope = 'col';
      headings.append(heading);
    }
    head.append(headings);
    table.append(head, body);
    for (const field of fields) {
      const row = node('tr'), name = node('th', '', field.field);
      name.scope = 'row';
      row.append(name);
      for (const key of ['before', 'after']) {
        const missing = structured ? field[key + 'Missing'] : field[key] === '<missing>';
        const value = missing ? text.missingField || '<missing>' : structured ? format(field[key]) : field[key];
        const clipped = value.length > maxLength;
        const cell = node('td', 'field-' + key + (missing ? ' field-missing' : ''), clipped ? value.slice(0, maxLength) + '…' : value);
        if (clipped && !structured) cell.title = value;
        row.append(cell);
      }
      body.append(row);
    }
    return table;
  }
  const icon=kind=>{
    const span=node('span','expectation-icon');span.setAttribute('aria-hidden','true');
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg'),shape=document.createElementNS('http://www.w3.org/2000/svg','path');
    svg.setAttribute('viewBox','0 0 16 16');svg.setAttribute('focusable','false');
    shape.setAttribute('d',kind==='folder'?'M1 13V3h5l2 2h7v8z':kind==='normalization'?'M5 3 1 8l4 5m6-10 4 5-4 5M9 2 7 14':kind==='correlation'?'M1 1h5v5H1zm9 9h5v5h-5zM6 3h6v7M3 6v6h7':'M3 1h7l3 3v11H3zM9 1v4h4M5 8h6m-6 3h4');
    svg.append(shape);span.append(svg);return span;
  };
  const contentKind=change=>change.contentKind||(/(?:^|[\\/])normalization_formulas[\\/]/i.test(change.file)?'normalization':/(?:^|[\\/])correlation_rules[\\/]/i.test(change.file)?'correlation':/(?:^|[\\/])enrichment_rules[\\/]/i.test(change.file)?'enrichment':/(?:^|[\\/])aggregation_rules[\\/]/i.test(change.file)?'aggregation':'other');
  function render(change, text, options) {
    const section = node('details', 'change expectation-change'), summary = node('summary');
    const check = node('input'); check.type = 'checkbox'; check.checked = options.checked; check.disabled = options.busy||!!options.blocked;check.dataset.blocked=String(!!options.blocked);
    check.setAttribute('aria-label', `${text.select}: ${change.file}`);
    check.addEventListener('click', event => event.stopPropagation());
    check.addEventListener('change', () => options.select(check.checked));
    const path = String(change.file).replace(/\\/g, '/').split('/'), name = path.pop();
    const heading = node('span', 'change-heading');
    heading.append(node('strong', '', name), node('span', 'muted change-path', path.join('/')));
    section.dataset.changeId=String(change.id);
    summary.append(check,icon(contentKind(change)),heading,node('span', 'muted change-count', `${text.fields}: ${(change.fields || []).length}`));
    section.append(summary);
    let built = false, reveal = () => {};
    const build = () => {
      if (built || !section.open) return; built = true;
      const toolbar = node('div', 'change-toolbar'), open = node('button', '', text.openDiff);
      open.dataset.readOnly='true';
      open.type = 'button'; open.addEventListener('click', options.openDiff); toolbar.append(open);
      if(options.openFullTest){
        const fullTest=node('button','',options.fullTestLabel);fullTest.type='button';fullTest.dataset.readOnly='true';
        fullTest.addEventListener('click',options.openFullTest);toolbar.append(fullTest);
      }
      if(options.blocked)section.append(node('p','preview-limit',options.blocked));
      section.append(toolbar);
      const ru=document.documentElement.lang==='ru',all=node('button','show-all-changes'),raw=node('details','raw-patch');
      all.dataset.readOnly='true';
      let full=false,drawFields=()=>{},rawBuilt=false,limitNote,patchLines;
      const drawRaw=()=>{
        if(!raw.open)return;rawBuilt=true;let pre=raw.querySelector('pre');if(!pre){pre=node('pre','diff');raw.append(pre);}pre.replaceChildren();
        patchLines??=String(change.diff||'').split(/\r?\n/);
        if(patchLines.length>10000){if(!limitNote){limitNote=node('p','muted preview-limit',text.truncatedDiff);section.append(limitNote);}limitNote.hidden=full;}
        for(const line of full?patchLines:patchLines.slice(0,10000)){
          const kind=/^(?:@@|\+\+\+|---|diff |index |Index:|===)/.test(line)?'header':line.startsWith('+')?'added':line.startsWith('-')?'removed':'context';
          pre.append(node('span',`diff-line diff-${kind}`,line||' '));
        }
      };
      all.type='button';toolbar.append(all);
      reveal=value=>{full=value;all.textContent=ru?(full?'Свернуть изменения':'Показать все изменения'):(full?'Collapse changes':'Show all changes');all.setAttribute('aria-pressed',String(full));section.classList.toggle('expectation-unlimited',full);drawFields();if(limitNote)limitNote.hidden=full;if(rawBuilt)drawRaw();};
      all.addEventListener('click',()=>reveal(!full));
      if (change.fieldChanges?.length) {
        const scroll = node('div', 'expectation-fields');
        drawFields = () => {
          scroll.replaceChildren(fieldTable(full ? change.fieldChanges : change.fieldChanges.slice(0, 200), text,
            { structured: true, maxLength: full ? Infinity : 4000, tinted: options.tintedFields }));
        };
        section.append(scroll);
        if (change.fieldChanges.length > 200 || change.fieldChanges.some(field => [field.before, field.after].some(value => format(value).length > 4000))){
          limitNote=node('p', 'muted preview-limit', text.truncatedDiff);section.append(limitNote);
        }
      }
      raw.append(node('summary', '', text.rawDiff));
      raw.addEventListener('toggle', () => {
        if (!raw.open || rawBuilt) return; drawRaw();
      });
      section.append(raw);
      reveal(false);
    };
    section.addEventListener('expectation-show-all',event=>{section.open=true;build();reveal(event.detail!==false);});
    section.addEventListener('toggle', () => { if(section.isConnected!==false)options.expanded?.(section.open); build(); });
    section.open = !!options.open; build(); return section;
  }
  /** Shared by folder/rule results, MR, uncommitted and affected-test panels. */
  function collection(entries,options={}){
    const ru=document.documentElement.lang==='ru',words=ru?{view:'Вид',list:'Список',tree:'Дерево',open:'Развернуть все',close:'Свернуть все',kind:'Тип контента',all:'Все',normalization:'Нормализации',correlation:'Корреляции',enrichment:'Обогащения',aggregation:'Агрегации',other:'Другие',operation:'Изменения в тесте',add:'Добавление полей',remove:'Удаление полей',modify:'Изменение значений',note:'Фильтры отбирают тесты. Все показанные изменения выбранной карточки применяются вместе.'}:
      {view:'View',list:'List',tree:'Tree',open:'Open all',close:'Close all',kind:'Content type',all:'All',normalization:'Normalizations',correlation:'Correlations',enrichment:'Enrichments',aggregation:'Aggregations',other:'Other',operation:'Changes in test',add:'Add fields',remove:'Remove fields',modify:'Change values',note:'Filters select tests. All displayed changes in a selected card are applied together.'};
    const root=node('div','expectation-collection'),toolbar=node('div','expectation-tools'),body=node('div','expectation-items'),count=node('span','muted expectation-count');
    const select=(caption,values,value)=>{const label=node('label','expectation-filter'),input=node('select');label.append(node('span','',caption),input);for(const key of values){const option=node('option','',words[key]||words.all);option.value=key;input.append(option);}input.value=values.includes(value)?value:values[0];toolbar.append(label);return input;};
    const view=select(words.view,['list','tree'],options.view),kind=select(words.kind,['',...new Set(entries.map(({change})=>contentKind(change)))],options.kind),operation=select(words.operation,['','add','remove','modify'],options.operation);
    const bulk=(caption,open)=>{const button=node('button','',caption);button.type='button';button.dataset.readOnly='true';button.addEventListener('click',()=>{for(const {element} of entries)if(body.contains(element))element.open=open;for(const folder of body.querySelectorAll('.expectation-folder'))folder.open=open;});toolbar.append(button);};
    bulk(words.open,true);bulk(words.close,false);toolbar.append(count);root.append(toolbar,node('p','muted expectation-filter-note',words.note),body);
    const showAll=node('button','show-all-changes',ru?'Показать все изменения':'Show all changes');showAll.type='button';
    showAll.dataset.readOnly='true';
    showAll.addEventListener('click',()=>{for(const {element} of entries)if(body.contains(element))element.dispatchEvent(new CustomEvent('expectation-show-all',{detail:true}));});toolbar.insertBefore(showAll,count);
    const operationMatches=change=>!operation.value||(change.fieldChanges||[]).some(field=>operation.value==='add'?field.beforeMissing===true:operation.value==='remove'?field.afterMissing===true:!field.beforeMissing&&!field.afterMissing);
    const draw=()=>{
      const visible=entries.filter(({change})=>(!kind.value||contentKind(change)===kind.value)&&operationMatches(change));
      body.replaceChildren();const folders=new Map();
      for(const {change,element} of visible){
        element.hidden=false;let parent=body;
        if(view.value==='tree'){
          const parts=String(change.file).replace(/\\/g,'/').split('/');
          const safe=parts.length<=64&&!/^(?:[a-z]:|\/)/i.test(String(change.file))&&!parts.some(part=>part==='.'||part==='..');
          for(const [index,name] of (safe?parts.slice(0,-1):[]).entries()){
            const key=parts.slice(0,index+1).join('/');let folder=folders.get(key);
            if(!folder){folder=node('details','expectation-folder');folder.open=true;const title=node('summary');title.append(icon('folder'),node('span','',name));folder.append(title);parent.append(folder);folders.set(key,folder);}parent=folder;
          }
        }
        parent.append(element);
      }
      count.textContent=`${visible.length} / ${entries.length}`;
      options.visible?.(visible.map(({change})=>change.id));options.preferences?.({view:view.value,kind:kind.value,operation:operation.value});
    };
    for(const control of [view,kind,operation])control.addEventListener('change',draw);
    draw();return root;
  }
  function highlight(target, source) {
    if (window.XpTestOutput) window.XpTestOutput.highlight(target, source, 'test');
    else target.textContent = source;
  }
  window.XpExpectationPreview = { render,collection,highlight,fieldTable };
})();
