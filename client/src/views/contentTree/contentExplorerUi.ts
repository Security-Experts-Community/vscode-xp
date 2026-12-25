import * as vscode from 'vscode';
import * as path from 'path';
import * as crypto from 'crypto';
import type { SearchLayout } from './contentSearchTree';
import { ContentEditorSelection } from '../contentEditorSelection';

export const explorerTypes = ['normalization', 'correlation', 'enrichment', 'aggregation', 'macro', 'table'] as const;
export type ExplorerType = typeof explorerTypes[number];
export interface ExplorerSelection { kind: ExplorerType; id: string; path?: string; }
export interface ExplorerEntry extends ExplorerSelection { path: string; name: string; }
export interface ExplorerResult {
  path: string; name: string; id: string; confidence: string;
  origin?: 'metadata' | 'code';
  chains: string[]; evidence: { path: string; line: number; text: string; kind?: string }[];
}
export interface ExplorerRelations { results: ExplorerResult[]; warnings: string[]; completed: boolean; }
export interface ExplorerProgress {phase:'inventory'|'sources'|'graph';completedFiles:number;totalFiles:number;}
export interface ExplorerBackend {
  dispose?(): void;
  invalidateEntries?(): void;
  entries(token: vscode.CancellationToken): Promise<{items:ExplorerEntry[];folders?:string[];completed:boolean;warnings:string[]}>;
  relations(selection: ExplorerSelection, token: vscode.CancellationToken, progress?:(value:ExplorerProgress)=>void): Promise<ExplorerRelations>;
}
export interface ExplorerFilter { query: string; types: ExplorerType[]; layout?: SearchLayout; target?: 'rules' | 'folders'; }

const ru = () => vscode.env.language.toLowerCase().startsWith('ru');
const t = (en: string, russian: string) => ru() ? russian : en;
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const json = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');
const typeLabels = (language = vscode.env.language) => language.toLowerCase().startsWith('ru')
  ? ['Нормализация', 'Корреляция', 'Обогащение', 'Агрегация', 'Макрос', 'Табличный список']
  : ['Normalization', 'Correlation', 'Enrichment', 'Aggregation', 'Macro', 'Table list'];
const typeLetters: Record<ExplorerType, string> = {
  normalization: 'N', correlation: 'C', enrichment: 'E', aggregation: 'A', macro: 'M', table: 'T'
};

/** Search stays in the native tree; preserve its status/error icon and object identity. */
export function decorateExplorerSearchResult(item: vscode.TreeItem, entry: ExplorerEntry, language = vscode.env.language): void {
  const type = typeLabels(language)[explorerTypes.indexOf(entry.kind)];
  const prefix = `[${typeLetters[entry.kind]}] `;
  const label = typeof item.label === 'object' ? item.label.label : item.label ?? entry.name;
  item.label = typeof item.label === 'object'
    ? { ...item.label, label: prefix + label,
      highlights: item.label.highlights?.map(([start, end]) => [start + prefix.length, end + prefix.length]) }
    : prefix + label;
  if (typeof item.tooltip === 'object') {
    const original = item.tooltip;
    const tooltip = new vscode.MarkdownString(`${type}\n\n${original.value}`, original.supportThemeIcons);
    tooltip.isTrusted = original.isTrusted;
    tooltip.supportHtml = original.supportHtml;
    tooltip.baseUri = original.baseUri;
    item.tooltip = tooltip;
  } else {
    item.tooltip = item.tooltip ? `${type}\n${item.tooltip}` : type;
  }
  item.accessibilityInformation = { ...item.accessibilityInformation,
    label: `${type}: ${item.accessibilityInformation?.label ?? label}` };
}

/** Native tree stays native; the webview only supplies compact search controls. */
export class ContentExplorerUi implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private focusRequested = false;
  private status = '';
  private filter: ExplorerFilter = {query: '', types: [...explorerTypes], layout: 'tree', target: 'rules'};
  private disposables: vscode.Disposable[] = [];
  private panels = new Map<string, vscode.WebviewPanel>();

  constructor(private root: string, private backend: ExplorerBackend,
    private onFilter: (filter: ExplorerFilter) => void, private state?: vscode.Memento) {
    const saved = root ? state?.get<ExplorerFilter>(`xp.contentSearch:${path.resolve(root)}`) : undefined;
    if (saved) this.filter = {
      query: typeof saved.query === 'string' ? saved.query.slice(0, 500) : '',
      types: Array.isArray(saved.types) ? explorerTypes.filter(type => saved.types.includes(type)) : [...explorerTypes],
      layout: saved.layout === 'list' ? 'list' : 'tree', target: saved.target === 'folders' ? 'folders' : 'rules'
    };
  }

  getFilter(): ExplorerFilter { return {...this.filter, types: [...this.filter.types]}; }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = {enableScripts: true, localResourceRoots: []};
    view.webview.html = this.searchHtml(view.webview);
    this.disposables.push(view.webview.onDidReceiveMessage(message => {
      if (message?.command === 'ready') { this.postSearchState(); if(this.focusRequested){this.focusRequested=false;void view.webview.postMessage({command:'focus'});} }
      if (message?.command === 'reset') {
        this.filter = {query: '', types: [...explorerTypes], layout: 'tree', target: 'rules'};
        if (this.root) void this.state?.update(`xp.contentSearch:${path.resolve(this.root)}`, this.getFilter());
        this.onFilter(this.getFilter());
        this.postSearchState();
        return;
      }
      if (message?.command !== 'filter' || typeof message.query !== 'string' || !Array.isArray(message.types)) return;
      this.filter = {query: message.query.slice(0, 500), types: explorerTypes.filter(type => message.types.includes(type)),
        layout: message.layout === 'list' ? 'list' : message.layout === 'tree' ? 'tree' : this.filter.layout,
        target: message.target === 'folders' ? 'folders' : message.target === 'rules' ? 'rules' : this.filter.target};
      if (this.root) void this.state?.update(`xp.contentSearch:${path.resolve(this.root)}`, this.getFilter()).then(undefined, error => console.warn(error));
      this.onFilter(this.filter);
    }));
  }

  private postSearchState(): void {
    void this.view?.webview.postMessage({command:'state', ...this.filter});
    void this.view?.webview.postMessage({command:'status', text:this.status});
  }
  setStatus(status: string): void { this.status = status; void this.view?.webview.postMessage({command:'status', text:status}); }
  focusSearch(): void {
    this.focusRequested = true;
    // View focus can wait for container activation. Do not hold the originating
    // command open while the workbench is still resolving its view provider.
    void vscode.commands.executeCommand('xp.contentSearch.focus').then(undefined,error=>vscode.window.showWarningMessage(String(error.message??error)));
    void this.view?.webview.postMessage({command:'focus'});
  }

  openRelations(selection: ExplorerSelection): void {
    // Same object reveals its existing tab; another object has an independent selection and result set.
    const key = `${selection.kind}:${selection.path ?? ''}:${selection.id}`;
    const existing = this.panels.get(key);
    if (existing) { existing.reveal(); return; }
    const panel = vscode.window.createWebviewPanel('xp.contentRelations',
      `${t('Relations', 'Связи')}: ${selection.id}`, vscode.ViewColumn.Active,
      {enableScripts:true, retainContextWhenHidden:true, localResourceRoots:[]});
    this.panels.set(key, panel);
    ContentEditorSelection.bind(panel, () => selection.path);
    let cancellation: vscode.CancellationTokenSource | undefined;
    let generation = 0;
    let links: {path:string;line:number}[] = [];
    panel.webview.html = this.relationsHtml(panel.webview, selection);
    const listener = panel.webview.onDidReceiveMessage(async message => {
      if (message?.command === 'cancel') { cancellation?.cancel(); return; }
      if (message?.command === 'open' && Number.isInteger(message.index)) {
        const link = links[message.index];
        if (!link) return;
        await vscode.window.showTextDocument(vscode.Uri.file(link.path), {
          selection: new vscode.Range(Math.max(0, link.line - 1), 0, Math.max(0, link.line - 1), 0), preview:true
        });
        return;
      }
      if (message?.command !== 'start' || !explorerTypes.includes(message.kind) || typeof message.id !== 'string' || !message.id.trim()) return;
      cancellation?.cancel(); cancellation?.dispose();
      cancellation = new vscode.CancellationTokenSource();
      const token = cancellation.token, current = ++generation;
      links = [];
      await panel.webview.postMessage({command:'busy'});
      try {
        const query: ExplorerSelection = {kind:message.kind, id:message.id.trim(),
          path: message.kind === selection.kind && message.id.trim() === selection.id ? selection.path : undefined};
        const found = await this.backend.relations(query, token, value=>{
          if(current===generation && !token.isCancellationRequested)
            void panel.webview.postMessage({command:'progress',...value});
        });
        if (current !== generation) return;
        // Backends may return a partial snapshot rather than reject on cancellation.
        // Never turn a late successful return into clickable results after Cancel.
        if (token.isCancellationRequested) {
          await panel.webview.postMessage({command:'results',results:[],warnings:[],completed:false});
          return;
        }
        const addLink = (file: string, line: number) => { links.push({path:file,line}); return links.length - 1; };
        const results = found.results.map(result => ({...result,
          relative: path.relative(this.root, result.path), link:addLink(result.path,1),
          evidence:result.evidence.map(e => ({...e, relative:path.relative(this.root,e.path), link:addLink(e.path,e.line)}))}));
        await panel.webview.postMessage({command:'results', ...found, results});
      } catch(error) {
        if (current === generation) await panel.webview.postMessage(token.isCancellationRequested
          ? {command:'results',results:[],warnings:[],completed:false}
          : {command:'failure', text:String(error.message ?? error)});
      }
    });
    panel.onDidDispose(() => { ++generation; cancellation?.cancel(); cancellation?.dispose(); listener.dispose(); this.panels.delete(key); });
  }

  private shell(webview: vscode.Webview, body: string, script: string, extraStyle = ''): string {
    const nonce = crypto.randomBytes(18).toString('hex');
    if (body.includes('id="reset-search"')) script += `
document.getElementById('reset-search').onclick=()=>{clearTimeout(timer);vscode.postMessage({command:'reset'})};`;
    return `<!DOCTYPE html><html lang="${ru()?'ru':'en'}"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<style nonce="${nonce}">*{box-sizing:border-box}body{color:var(--vscode-foreground);background:var(--vscode-editor-background);font:var(--vscode-font-size)/1.45 var(--vscode-font-family);margin:0;padding:12px}button,input,select{font:inherit;color:inherit}button{cursor:pointer;background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);border:1px solid transparent;padding:5px 10px;border-radius:2px}button:hover{background:var(--vscode-button-secondaryHoverBackground)}button:focus-visible,input:focus-visible,select:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:1px}button:disabled{opacity:.55;cursor:default}input,select{background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,transparent);padding:5px;min-width:0}input::placeholder{color:var(--vscode-input-placeholderForeground)}.primary{background:var(--vscode-button-background);color:var(--vscode-button-foreground)}.primary:hover{background:var(--vscode-button-hoverBackground)}.muted{color:var(--vscode-descriptionForeground)}[hidden]{display:none!important}.error{color:var(--vscode-errorForeground)}${extraStyle}</style></head><body>${body}<script nonce="${nonce}">${script}</script></body></html>`;
  }

  private searchHtml(webview: vscode.Webview): string {
    const labels = typeLabels(), search=t('Name or path','Имя или путь'), types=t('Content types','Типы контента');
    return this.shell(webview, `<div class="search-row"><input id="query" type="search" placeholder="${search}" aria-label="${search}" autocomplete="off"><button id="types" aria-haspopup="true" aria-expanded="false" title="${types}">${t('Types','Типы')} <span id="count">6</span> ▾</button></div>
<div id="popup" hidden role="group" aria-label="${types}">${explorerTypes.map((type,index)=>`<label data-type="${type}" title="${t('Left-click to toggle a type, right-click to select only that type','Левая клавиша мыши меняет выбор, правая оставляет один тип')}"><input type="checkbox" value="${type}" checked> ${labels[index]}</label>`).join('')}<button id="all">${t('Select all types','Выбрать все типы')}</button></div>
<div class="search-options"><label for="target">${t('Find','Искать')}<select id="target" aria-label="${t('Search target','Что искать')}" title="${t('Find rules or folders. Matching folders can be expanded','Поиск правил или папок. Найденные папки можно раскрыть')}" ><option value="rules">${t('Rules','Правила')}</option><option value="folders">${t('Folders','Папки')}</option></select></label>
<label for="layout">${t('View','Вид')}<select id="layout" aria-label="${t('Search result layout','Вид результатов поиска')}" title="${t('Show results in a folder tree or a list','Показать результаты в дереве папок или списке')}"><option value="tree">${t('Tree','Дерево')}</option><option value="list">${t('List','Список')}</option></select></label><button id="reset-search" aria-label="${t('Reset search and filters','Сбросить поиск и фильтры')}" title="${t('Reset search and filters, keeping the active rule selected','Сбросить поиск и фильтры, сохранив выбор активного правила')}">↺</button></div>
<div id="status" class="muted" role="status"></div>`, `
const vscode=acquireVsCodeApi();
const query=document.getElementById('query'),popup=document.getElementById('popup'),button=document.getElementById('types'),layout=document.getElementById('layout'),target=document.getElementById('target');
const words=${json({rules:search,folders:t('Folder name','Название папки'),types,typesHelp:t('Content types apply to rule searches.','Типы контента применяются к поиску правил.')})};
let timer;
const boxes=()=>Array.from(popup.querySelectorAll('input'));
function close(){popup.hidden=true;button.setAttribute('aria-expanded','false')}
function updateTarget(){const folders=target.value==='folders';button.disabled=folders;button.title=folders?words.typesHelp:words.types;query.placeholder=folders?words.folders:words.rules;query.setAttribute('aria-label',query.placeholder);if(folders)close()}
function send(){clearTimeout(timer);document.getElementById('count').textContent=boxes().filter(b=>b.checked).length;vscode.postMessage({command:'filter',query:query.value,types:boxes().filter(b=>b.checked).map(b=>b.value),layout:layout.value,target:target.value})}
button.onclick=()=>{popup.hidden=!popup.hidden;button.setAttribute('aria-expanded',String(!popup.hidden))};
query.oninput=()=>{clearTimeout(timer);timer=setTimeout(send,180)};
target.onchange=()=>{updateTarget();send()};layout.onchange=send;popup.onchange=send;
popup.oncontextmenu=e=>{const label=e.target.closest('label[data-type]');if(!label)return;e.preventDefault();boxes().forEach(b=>b.checked=b.value===label.dataset.type);send()};
document.getElementById('all').onclick=()=>{boxes().forEach(b=>b.checked=true);send()};
document.addEventListener('click',e=>{if(!popup.contains(e.target)&&!button.contains(e.target))close()});
document.addEventListener('keydown',e=>{if(e.key==='Escape'){close();(button.disabled?query:button).focus()}});
window.addEventListener('message',e=>{const m=e.data;if(m.command==='state'){query.value=m.query;layout.value=m.layout==='list'?'list':'tree';target.value=m.target==='folders'?'folders':'rules';updateTarget();boxes().forEach(b=>b.checked=m.types.includes(b.value));document.getElementById('count').textContent=m.types.length}if(m.command==='status')document.getElementById('status').textContent=m.text;if(m.command==='focus')query.focus()});
vscode.postMessage({command:'ready'});`, `body{padding:6px 10px}.search-row{display:flex;gap:6px}.search-row input{flex:1;width:60px}.search-row input::placeholder{color:var(--vscode-input-foreground,var(--vscode-foreground));opacity:1;font-style:italic}.search-row button{white-space:nowrap}.search-options{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr) auto;gap:6px;align-items:end;margin-top:6px}.search-options label{display:flex;flex-direction:column;align-items:stretch;gap:3px;padding:0}.search-options select{width:100%}#status{font-size:11px;margin-top:5px;overflow-wrap:anywhere}#popup{position:fixed;z-index:10;top:40px;left:10px;right:10px;max-height:calc(100vh - 46px);overflow:auto;display:grid;grid-template-columns:1fr 1fr;border:1px solid var(--vscode-widget-border,var(--vscode-focusBorder));background:var(--vscode-dropdown-background);box-shadow:0 2px 8px var(--vscode-widget-shadow);margin-top:6px;padding:6px}label{display:flex;align-items:center;gap:4px;padding:2px;cursor:pointer;font-size:11px;min-width:0}#popup label:hover{background:var(--vscode-list-hoverBackground)}input[type=checkbox]{accent-color:var(--vscode-focusBorder)}`);
  }

  private relationsHtml(webview: vscode.Webview, selection: ExplorerSelection): string {
    const labels = typeLabels();
    const words = {exact:t('Literal code reference','Точная ссылка в коде'),candidate:t('Candidate, conditions need checking','Кандидат, требуется проверка условий'),
      declared:t('Declared in metainfo','Объявлено в metainfo'), inferred:t('Additional relations from code','Дополнительные связи по коду'),
      none:t('No results match the filters','Нет результатов по выбранным фильтрам'),
      reasons:{metadata:t('Declared in metainfo','Указано в metainfo'),producer:t('Literal producer ID','Точный ID источника события'),macro:t('Macro call','Вызов макроса'),table:t('Table reference','Обращение к табличному списку'),pattern:t('ID pattern','Шаблон ID'),'normalization-fields':t('Matching event discriminator fields','Совпадение полей, определяющих источник события')},
      count:t('Correlations found','Найдено корреляций'),empty:t('No dependent correlations found','Зависимые корреляции не найдены'),
      busy:t('Building dependency index…','Построение индекса связей…'), inventory:t('Scanning content','Обход контента'), sources:t('Reading sources','Чтение исходников'), graph:t('Resolving relations','Анализ связей'),cancelled:t('Search incomplete or cancelled','Поиск не завершен или отменен'),
      details:t('Evidence','Основания')};
    const filter = t('Filter results','Поиск в результатах');
    return this.shell(webview, `<main><h2>${t('Dependent correlations','Зависимые корреляции')}</h2><form id="selection"><label>${t('Type','Тип')}<select id="kind">${explorerTypes.map((type,i)=>`<option value="${type}" ${type===selection.kind?'selected':''}>${labels[i]}</option>`).join('')}</select></label><label class="identity">${t('Object ID','ID объекта')}<input id="identity" value="${escapeHtml(selection.id)}" required autocomplete="off"></label><div class="actions"><button class="primary" id="start" type="submit">${t('Find','Найти')}</button><button id="cancel" type="button" hidden>${t('Cancel','Отмена')}</button></div></form>
<p id="normalization-note" class="muted scope" hidden>${t('For normalization candidates, check event fields and filter conditions.','Для кандидатов по нормализации проверьте поля события и условия фильтра.')}</p>
<div id="status" role="status"></div><details id="warnings" hidden><summary>${t('Index warnings','Предупреждения индекса')}</summary><pre></pre></details>
<section id="output" hidden><div class="filters"><input id="result-search" type="search" placeholder="${filter}" aria-label="${filter}"><select id="origin" aria-label="${t('Source of relation','Источник связи')}"><option value="">${t('All relations','Все связи')}</option><option value="metadata">${words.declared}</option><option value="code">${words.inferred}</option></select></div><div id="results"></div></section></main>`, `
const vscode=acquireVsCodeApi(),w=${json(words)};let results=[],completed=true,searchedKind;
const expanded=new Set();
const byId=id=>document.getElementById(id);
function busy(value){
  byId('start').disabled=value;byId('cancel').hidden=!value;byId('kind').disabled=value;byId('identity').disabled=value;
  byId('selection').setAttribute('aria-busy',String(value));
}
byId('selection').oninput=()=>{byId('output').hidden=true;byId('warnings').hidden=true;byId('normalization-note').hidden=true;byId('status').textContent=''};
byId('selection').onsubmit=e=>{
  e.preventDefault();busy(true);byId('result-search').value='';byId('origin').value='';expanded.clear();
  byId('output').hidden=true;byId('warnings').hidden=true;byId('normalization-note').hidden=true;byId('status').className='';byId('cancel').focus();
  searchedKind=byId('kind').value;
  vscode.postMessage({command:'start',kind:searchedKind,id:byId('identity').value});
};
byId('cancel').onclick=()=>vscode.postMessage({command:'cancel'});
function node(tag,text,parent){const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(parent)parent.append(n);return n}
function link(text,index,parent){const b=node('button',text,parent);b.type='button';b.className='link';b.onclick=()=>vscode.postMessage({command:'open',index});return b}
function render(){
  const container=byId('results');container.replaceChildren();
  const q=byId('result-search').value.trim().toLowerCase(),origin=byId('origin').value;
  const filtered=results.filter(r=>(!origin || (r.origin==='metadata'?'metadata':'code')===origin) &&
    (!q || [r.name,r.id,r.relative,...r.chains,...r.evidence.map(e=>e.text)].some(value=>value.toLowerCase().includes(q))));
  byId('normalization-note').hidden=searchedKind!=='normalization'||!filtered.some(r=>r.origin!=='metadata'&&r.confidence==='candidate');
  const status=results.length ? w.count+': '+(filtered.length===results.length?results.length:filtered.length+' / '+results.length)
    : completed ? w.empty : '';
  byId('status').textContent=[status,!completed&&w.cancelled].filter(Boolean).join(' - ');
  if (!filtered.length && results.length) node('p',w.none,container).className='muted';
  for(const declared of [true,false]){
    const entries=filtered.filter(r=>(r.origin==='metadata')===declared);
    if(!entries.length)continue;
    const section=node('section',undefined,container);section.id=declared?'declared-relations':'inferred-relations';
    node('h3',(declared?w.declared:w.inferred)+' · '+entries.length,section);
    for(const r of entries){
      const card=node('article',undefined,section),header=node('header',undefined,card);
      link(r.name,r.link,header).classList.add('result-link');
      if(!declared)node('span',r.confidence==='exact'?w.exact:w.candidate,header).className='badge '+(r.confidence==='exact'?'':'candidate');
      node('div',r.relative,card).className='muted path';
      const details=node('details',undefined,card);node('summary',w.details+(r.evidence.length?' · '+r.evidence.length:''),details);
      details.open=expanded.has(r.link);
      details.ontoggle=()=>{if(details.isConnected)details.open?expanded.add(r.link):expanded.delete(r.link)};
      const evidence=node('div',undefined,details);evidence.className='evidence';
      for(const chain of r.chains)node('p',chain,evidence).className='path chain';
      for(const e of r.evidence){
        const line=node('div',undefined,evidence);line.className='evidence-line';
        const head=node('header',undefined,line);link(e.relative+':'+e.line,e.link,head);
        if(w.reasons[e.kind])node('span',w.reasons[e.kind],head).className='muted';
        node('pre',e.text,line);
      }
    }
  }
}
byId('result-search').oninput=render;
byId('origin').onchange=render;
byId('result-search').onkeydown=event=>{
  if(event.key==='Escape'&&byId('result-search').value){event.preventDefault();byId('result-search').value='';render()}
};
window.addEventListener('message',e=>{const m=e.data;
  if(m.command==='busy'){busy(true);byId('status').textContent=w.busy}
  if(m.command==='progress')byId('status').textContent=w[m.phase]+(m.totalFiles?' · '+m.completedFiles+' / '+m.totalFiles:'');
  if(m.command==='failure'){
    const restore=document.activeElement===byId('cancel');busy(false);
    byId('status').textContent=m.text;byId('status').className='error';if(restore)byId('start').focus();
  }
  if(m.command==='results'){
    const restore=document.activeElement===byId('cancel');busy(false);byId('status').className='';
    results=m.results;completed=m.completed;byId('output').hidden=!results.length;
    byId('warnings').hidden=!m.warnings.length;byId('warnings').querySelector('pre').textContent=m.warnings.join('\\n');
    render();if(restore)(results.length?byId('result-search'):byId('start')).focus();
  }
});`, `
main{max-width:62rem;margin:auto}
h2{margin:0 0 14px;font-size:1.55em}h3{margin:18px 0 6px;font-size:1.12em}
form,.filters{display:flex;gap:8px 12px;align-items:flex-end;flex-wrap:wrap}
label{display:flex;flex-direction:column;gap:4px;min-width:0}.identity{flex:1 1 16rem}.actions{display:flex;gap:6px}
.scope,#status{overflow-wrap:anywhere;margin:8px 0}.scope{font-size:.92em}#status{font-weight:600;min-height:1.45em}
#result-search{flex:1 1 15rem}#origin{max-width:100%}
article{padding:8px 10px;border:1px solid var(--vscode-panel-border);border-radius:3px;margin:5px 0;min-width:0}
article header{display:flex;align-items:baseline;gap:4px 10px;flex-wrap:wrap}
.link{padding:0;background:none!important;color:var(--vscode-textLink-foreground);text-align:start;overflow-wrap:anywhere;max-width:100%}
.link:hover{text-decoration:underline}.result-link{font-weight:600;font-size:1.05em}
.badge{font-size:.86em;color:var(--vscode-descriptionForeground);overflow-wrap:anywhere}
.candidate{color:var(--vscode-editorWarning-foreground,var(--vscode-foreground))}
.path,pre{overflow-wrap:anywhere;white-space:pre-wrap;font-family:var(--vscode-editor-font-family,monospace);font-size:.92em}
summary{cursor:pointer;width:fit-content;max-width:100%}summary:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:2px}
article details{margin-top:6px}.evidence{border-inline-start:2px solid var(--vscode-panel-border);padding-inline-start:10px}
.chain{margin:6px 0}.evidence-line{margin:8px 0}.evidence-line pre{background:var(--vscode-textCodeBlock-background,var(--vscode-editor-background));padding:6px 8px;margin:4px 0}
#warnings{margin:10px 0}#warnings pre{max-height:180px;overflow:auto}
@media(max-width:500px){form>label,.filters>*{width:100%;flex-basis:auto}body{padding:9px}}
`);
  }

  dispose(): void { this.disposables.forEach(d=>d.dispose()); for(const panel of this.panels.values()) panel.dispose(); this.backend.dispose?.(); }
}
