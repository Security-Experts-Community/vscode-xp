import * as vscode from 'vscode';
import * as path from 'path';
import { Configuration } from '../../models/configuration';
import { buildContentRelationsIndex, inventoryContentRelationItems } from '../../models/contentRelations';
import { createOutputPathFilter } from '../../helpers/outputPathFilter';
import { ExplorerBackend, ExplorerEntry, ExplorerFilter, ExplorerRelations, ExplorerSelection, ExplorerProgress } from './contentExplorerUi';

export class ExplorerInventoryChangedError extends Error {
  constructor(){super('Content changed while listing it. Retry the request.');}
}

export function filterExplorerFolders(folders: readonly string[], query: string): string[] {
  const term=query.trim().toLocaleLowerCase();
  return [...new Set(folders)].filter(folder=>path.basename(folder).toLocaleLowerCase().includes(term))
    .sort((a,b)=>path.basename(a).localeCompare(path.basename(b),undefined,{numeric:true}) || a.localeCompare(b));
}

export function filterExplorerEntries(entries: readonly ExplorerEntry[], filter: ExplorerFilter, root?: string): ExplorerEntry[] {
  const query = filter.query.trim().replace(/\\/g,'/').toLocaleLowerCase();
  // A saved test belongs to its rule directory; no test inventory or SDK index is needed.
  const testOwner=/^(.*)\/tests\/[^/]+$/i.exec(query)?.[1];
  const types = new Set(filter.types);
  const seen = new Set<string>();
  return entries.filter(entry => {
    const searchable = root && !path.isAbsolute(filter.query.trim()) ? path.relative(root, entry.path) : entry.path;
    const source=searchable.replace(/\\/g,'/').toLocaleLowerCase(),directory=source.slice(0,source.lastIndexOf('/'));
    return types.has(entry.kind) && (!query || `${entry.name}\n${entry.id}\n${source}`.toLocaleLowerCase().includes(query)||
      testOwner&&(directory===testOwner||directory.endsWith('/'+testOwner)));
  })
    .filter(entry => { const key=path.dirname(entry.path).toLowerCase(); if(seen.has(key))return false;seen.add(key);return true; })
    .sort((a,b) => a.name.localeCompare(b.name, undefined, {numeric:true}) || a.path.localeCompare(b.path));
}

/** Share the production-only source index between search and relations, not with test replay. */
export function createExplorerBackend(root: string, config: Configuration): ExplorerBackend {
  if (!root) return {
    entries: async () => ({items: [], folders: [], completed: true, warnings: []}),
    relations: async () => ({results: [], completed: true, warnings: ['Open a knowledgebase first.']})
  };
  root = path.resolve(root);
  const inOutput = createOutputPathFilter(config);
  let sourceRevision = 0;
  let disposed = false;
  let cached: Awaited<ReturnType<typeof buildContentRelationsIndex>> | undefined;
  let cacheKey = '';
  let inventory: Awaited<ReturnType<typeof inventoryContentRelationItems>> | undefined;
  let inventoryRevision = -1;
  let inventoryEpoch = 0;
  type Index = Awaited<ReturnType<typeof buildContentRelationsIndex>>;
  type IndexJob = {key:string;promise:Promise<Index>;cancel:vscode.CancellationTokenSource;users:number;progress:Set<(value:ExplorerProgress)=>void>;last?:ExplorerProgress};
  const jobs = new Set<IndexJob>();
  let pending: IndexJob | undefined;
  const isSource = (uri: vscode.Uri) => {
    const relative=path.relative(root,uri.fsPath);
    return uri.scheme === 'file' && !inOutput(uri.fsPath) &&
      !relative.split(path.sep).some(segment => segment.startsWith('.')) && !path.isAbsolute(relative) &&
      (/\.(xp|co|en|agr|flt|tl)$/i.test(uri.fsPath) || path.basename(uri.fsPath).toLowerCase() === 'metainfo.yaml');
  };
  const snapshot = () => {
    const dirty = vscode.workspace.textDocuments.filter(d=>d.isDirty && isSource(d.uri));
    const revision=config.getContentRevision(),sourceEpoch=sourceRevision;
    return {dirty,revision,sourceEpoch,key:JSON.stringify([revision,sourceEpoch,
      dirty.map(d=>[d.uri.fsPath,d.version]).sort((a,b)=>String(a[0]).localeCompare(String(b[0])))])};
  };
  const isCurrent = (key: string) => !disposed && key === snapshot().key;
  const invalidateSource = (uri: vscode.Uri) => {
    if(disposed || !isSource(uri))return;
    sourceRevision++; cached = undefined;
    inventoryEpoch++; inventory = undefined;
    for (const job of jobs) job.cancel.cancel();
  };
  // Source and dirty-buffer changes invalidate immediately, independently of the
  // tree's refresh/log debounce and the ordering of its shared revision watcher.
  const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, '**/*.{xp,co,en,agr,flt,tl,yaml}'));
  watcher.onDidChange(invalidateSource); watcher.onDidCreate(invalidateSource); watcher.onDidDelete(invalidateSource);
  const invalidateDocument = (document: vscode.TextDocument) => {
    if(disposed || !isSource(document.uri))return;
    const key=snapshot().key;
    // Opening/closing an unchanged clean editor is not a source change. Saving
    // or discarding a dirty document still changes every old dirty snapshot.
    if(document.isDirty || [...jobs].some(job=>job.key!==key) || cached && cacheKey!==key)invalidateSource(document.uri);
  };
  const documentListeners = [
    vscode.workspace.onDidChangeTextDocument(event=>invalidateDocument(event.document)),
    vscode.workspace.onDidOpenTextDocument(invalidateDocument),
    vscode.workspace.onDidCloseTextDocument(invalidateDocument),
    vscode.workspace.onDidSaveTextDocument(invalidateDocument)
  ];
  async function index(token: vscode.CancellationToken, progress?:(value:ExplorerProgress)=>void): Promise<{value:Index;key:string}> {
    if (disposed || token.isCancellationRequested) throw new vscode.CancellationError();
    const {dirty,key,revision,sourceEpoch} = snapshot();
    for(const job of jobs)if(job.key!==key)job.cancel.cancel();
    if (cached && key === cacheKey) return {value:cached,key};
    if (token.isCancellationRequested) throw new vscode.CancellationError();
    if (!pending || pending.key !== key || pending.cancel.token.isCancellationRequested) {
      const cancel = new vscode.CancellationTokenSource();
      const job = {key,cancel,users:0,promise:undefined as Promise<Index>,progress:new Set<(value:ExplorerProgress)=>void>(),last:undefined as ExplorerProgress};
      jobs.add(job);
      // A config revision may also change without a workspace event. Let normal
      // reader cancellation checkpoints observe that drift during the build.
      const buildToken: vscode.CancellationToken = {
        get isCancellationRequested() {
          if(disposed || revision!==config.getContentRevision() || sourceEpoch!==sourceRevision)cancel.cancel();
          return cancel.token.isCancellationRequested;
        },
        onCancellationRequested:cancel.token.onCancellationRequested
      };
      job.promise = buildContentRelationsIndex(root,buildToken,{sourceOverrides:new Map(dirty.map(d=>[d.uri.fsPath,d.getText()])),
        onProgress:value=>{
          if(!isCurrent(key))cancel.cancel();
          if(buildToken.isCancellationRequested)return;
          job.last=value;for(const callback of job.progress)callback(value);
        }})
        .then(value=>{
          if(!isCurrent(key) || buildToken.isCancellationRequested){cancel.cancel();throw new vscode.CancellationError();}
          if(pending===job && value.completed){cached=value;cacheKey=key;}
          return value;
        })
        .finally(()=>{jobs.delete(job);if(pending===job)pending=undefined;cancel.dispose();});
      pending = job;
    }
    const job = pending; job.users++;
    if(progress){job.progress.add(progress);if(job.last)progress(job.last);}
    return new Promise<{value:Index;key:string}>((resolve,reject)=>{
      let done=false;
      let listener: vscode.Disposable | undefined;
      const finish=(callback:()=>void)=>{if(done)return;done=true;listener?.dispose();if(progress)job.progress.delete(progress);if(--job.users===0)job.cancel.cancel();callback();};
      listener=token.onCancellationRequested(()=>finish(()=>reject(new vscode.CancellationError())));
      job.promise.then(value=>{
        const current=!token.isCancellationRequested && !job.cancel.token.isCancellationRequested && isCurrent(key);
        finish(()=>current ? resolve({value,key}) : reject(new vscode.CancellationError()));
      },error=>finish(()=>reject(error)));
      if(token.isCancellationRequested) finish(()=>reject(new vscode.CancellationError()));
    });
  }
  return {
    invalidateEntries() { inventoryEpoch++; inventory = undefined; },
    dispose() {
      if(disposed)return;
      disposed=true;watcher.dispose();documentListeners.forEach(listener=>listener.dispose());for(const job of jobs)job.cancel.cancel();
      cached = undefined; inventory = undefined;
    },
    async entries(token) {
      const stopped=()=>disposed||token.isCancellationRequested;
      // One checkout can deliver file events and a shared revision update in
      // separate turns. Retry only invalidated reads, with no delay on a hit.
      for(let attempt=0;attempt<3;attempt++){
        if(stopped())throw new vscode.CancellationError();
        const revision=config.getContentRevision(),epoch=inventoryEpoch;
        const current=()=>epoch===inventoryEpoch&&revision===config.getContentRevision();
        const readToken:vscode.CancellationToken={
          get isCancellationRequested(){return stopped()||!current();},
          onCancellationRequested:token.onCancellationRequested
        };
        const value=await (inventory&&inventoryRevision===revision?inventory:inventoryContentRelationItems(root,readToken));
        if(stopped())throw new vscode.CancellationError();
        if(!current())continue;
        if(value.completed){
          inventory=value;inventoryRevision=revision;
        }
        return value;
      }
      throw new ExplorerInventoryChangedError();
    },
    async relations(selection: ExplorerSelection, token, progress): Promise<ExplorerRelations> {
      const {value,key} = await index(token,progress);
      // Even a cache hit crosses an await boundary; never publish an old graph
      // merely because no second Relations request has superseded this one.
      if(token.isCancellationRequested || !isCurrent(key))throw new vscode.CancellationError();
      const found = value.findConsumers(selection,token);
      if(token.isCancellationRequested || !isCurrent(key))throw new vscode.CancellationError();
      const warnings = found.warnings.filter(message=>!message.startsWith('Normalization consumers are a static approximation:')).map(message=>{
        if(!vscode.env.language.startsWith('ru'))return message;
        if(message==='Selected content was not found in the index.')return 'Выбранный объект не найден в индексе.';
        if(message==='Selection is ambiguous; choose a source path to distinguish duplicate identifiers.')return 'ID неоднозначен. Откройте связи из дерева, чтобы выбрать конкретный файл.';
        return message.replace(/^Ambiguous /,'Неоднозначная ссылка: ').replace(/^Unresolved /,'Не найдена ссылка: ');
      });
      return {completed:found.completed, warnings, results:found.correlations.map(match => ({
        path:match.item.path, name:match.item.name, id:match.item.id, confidence:match.confidence, origin:match.origin,
        chains:[match.chain.map(item=>item.id || item.name).join(' → ')], evidence:match.evidence
      }))};
    }
  };
}
