import { reportedStatus, isAggregateWarning } from '../../models/tests/aggregateHash';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { Configuration } from '../../models/configuration';
import { changedContentItems, ChangedContentItem } from '../../models/diagnostics/changedContent';
import { readGitChangeSnapshot, assertGitChangeSnapshotCurrent, GitChangeSnapshot, GitInventoryChangedError, readGitChanges } from '../../models/diagnostics/gitChanges';
import { readGitBranchComparison, assertGitBranchComparisonCurrent, listGitBranchRefs, fetchGitBranchRefs, writableSourceBranch,
  readGitBranchTree, readGitComparisonSource, readGitComparisonSources, materializeGitBranchSource, BranchComparisonSnapshot } from '../../models/diagnostics/gitBranchComparison';
import { readGitLocalComparison, assertGitLocalComparisonCurrent, assertGitLocalComparisonUnchangedExcept, GitLocalComparisonSnapshot } from '../../models/diagnostics/gitLocalComparison';
import { inventoryBranchPreviewOwners, scopeReviewChanges } from '../../models/diagnostics/branchReviewInventory';
import { attachContentChangeReview, buildContentChangeFileDiff, ReviewedContentItem } from '../../models/diagnostics/contentChangeReview';
import { createOutputRuntime } from '../../models/runtime/configurationRuntime';
import { OwnedRuntimeLease } from '../../models/runtime/ownedRuntime';
import { inventoryRepository, RepositoryInventory, IndexedTestKind, RepositoryInventoryOptions } from '../../models/diagnostics/repositoryIndex';
import { inventoryContentPreviewOwners } from '../../models/diagnostics/changedContentPreview';
import { runContentChangeTests, ChangeRunProgress, ContentChangeRunResult } from '../../models/diagnostics/contentChangeTestRun';
import { previewMrExpectationUpdates } from '../../models/diagnostics/mrExpectationPreview';
import { BatchExpectationPlan, previewBatchExpectationUpdates, applyBatchExpectationUpdates } from '../../models/tests/batchExpectationUpdates';
import { runSavedTestResults } from '../../models/tests/testResultsRunner';
import { TestResultsStore, TestResultRecord } from '../../models/tests/testResultsStore';
import { serializeJsonForInlineScript } from '../../helpers/inlineScriptJson';
import { diagnosticsText, localizeDiagnosticFindingMessage, localizeDiagnosticProgress } from './diagnosticsTexts';
import { inspectLocalization } from '../../models/diagnostics/sdkLocalizationDiagnostics';
import { localizationOwnerInputs } from '../../models/diagnostics/localizationOwnerInputs';
import { LocalizationProblem, noOwnerLocalizationProblem, summarizeLocalizationProblems } from './localizationProblemSummary';
import { DiagnosticRunOptions, isMissingEtwTestContext, RepositoryDiagnosticFinding, RepositoryDiagnosticReport, RepositoryDiagnostics } from '../../models/diagnostics/repositoryDiagnostics';
import { withTestReceiverContextFromFile } from '../../models/tests/testReceiverContext';
import { createDiagnosticConfiguration, diagnosticOutputDirectory, isWithinDirectory } from '../../models/diagnostics/diagnosticsConfiguration';
import { declaredRuleName } from '../../helpers/affectedTestsIndex';
import { compactTestResultFields, normalizationStatusWarning, testResultNotes, testResultsTexts } from '../testResults/testResultsTexts';
import { categoriesFromLegacyOptions, diagnosticCategoryOptions, DiagnosticCheckCategory, parseDiagnosticCheckCategories } from '../../models/diagnostics/diagnosticCategories';
import { OperationCanceledException } from '../../models/operationCanceledException';
import { readReviewWorkingText } from '../../models/diagnostics/reviewFileText';
import { ContentChangeDisplayCache } from '../../models/diagnostics/contentChangeDisplayCache';
import { readGitHeadReviewSources } from '../../models/diagnostics/gitHeadReviewSources';
import { ReadOnlyDocuments, reviewDocumentLanguage } from '../../helpers/readOnlyDocuments';
import { resolveContentCheckPaths, contentCheckPathKey, readManualContentScope, ManualContentScope, hasUnlistedContent } from '../../models/diagnostics/contentCheckPaths';
import { ConflictPlan } from '../../models/diagnostics/conflictPlan';
import { ConflictValidationResult } from '../../models/diagnostics/conflictTransaction';
import { contentCheckFindings, visibleRepositoryFindings } from './repositoryCheckResults';
import { ContentTreeProvider } from '../contentTree/contentTreeProvider';
import { ContentCheckFreshness, isContentCheckInput } from './contentCheckFreshness';

const canonical = contentCheckPathKey;
const contentCheckScopes = ['repository', 'uncommitted', 'mr', 'affected'] as const;
type ContentCheckScope = typeof contentCheckScopes[number];
const resultActions=new Set(['diff','open','open-localization','details','raw-result','open-finding','full-test','preview','apply','apply-and-check',
  'retry','repository-diff','repository-export','repository-preview','repository-apply','repository-results']);

interface ContentCheckMessage {
  type: string;
  scope?: ContentCheckScope;
  scopeRevision?: number;
  runId?: number;
  requestId?: number;
  id?: string;
  ids?: string[];
  itemId?: string;
  fileId?: string;
  index?: number;
  paths?: string;
  mode?: 'own' | 'using';
  checks?: unknown;
  localizations?: boolean;
  sourceMode?: 'local' | 'branch';
  sourceRef?: string;
  targetRef?: string;
  side?: 'source' | 'target';
  refsOnly?: boolean;
  rule?: boolean;
  tests?: boolean;
  preview?: boolean;
  target?: 'source' | 'test' | 'criteria';
}

export interface SavedRepositoryCheck {
  service: RepositoryDiagnostics;
  report: RepositoryDiagnosticReport;
  options: DiagnosticRunOptions;
  records: TestResultRecord[];
}

/** The commands and all four scopes share one panel and one operation lifecycle. */
export class ContentChangeTestsCommands implements vscode.Disposable {
  private readonly sessions = new Map<string, ChangeTestsSession>();
  constructor(private readonly config: Configuration, private readonly defaultRoot: ()=>string) {}
  dispose(): void { for(const session of this.sessions.values())session.dispose(); this.sessions.clear(); }
  async openDefault(): Promise<void> {
    const existing = this.sessions.get('content-checks');
    if (existing) { existing.show(); return; }
    return this.openRepository();
  }
  async openRepository(): Promise<void> { await this.open('repository',this.defaultRoot(),[]); }
  async openUncommitted(): Promise<void> { await this.open('uncommitted',this.defaultRoot(),[]); }
  async openMr(): Promise<void> { await this.open('mr',this.defaultRoot(),[]); }
  async openAffected(item?: unknown): Promise<void> {
    const source=(value:unknown):string|undefined=>{
      if(typeof value==='string')return value;
      const candidate=value as {fsPath?:unknown;getFilePath?:()=>unknown}|undefined;
      if(typeof candidate?.fsPath==='string')return candidate.fsPath;
      if(typeof candidate?.getFilePath==='function'){
        const file=candidate.getFilePath();if(typeof file==='string')return file;
      }
    };
    let files=(Array.isArray(item)?item:[item]).map(source).filter(Boolean);
    const active=vscode.window.activeTextEditor?.document.uri;
    const roots=this.config.getContentRoots?.().map(folder=>path.basename(folder).toLowerCase()==='packages'?path.dirname(folder):folder)
      ??[this.defaultRoot()];
    if(!files.length&&active?.scheme==='file'&&roots.some(root=>isWithinDirectory(root,active.fsPath))&&
      /\.(xp|co|en|agr|flt|tl)$/i.test(active.fsPath))files=[active.fsPath];
    const root=roots.find(candidate=>files.every(file=>isWithinDirectory(candidate,path.resolve(candidate,file))))??this.defaultRoot();
    const sources=new Map<string,string>();
    for(const file of files){
      const resolved=path.resolve(root,file),key=contentCheckPathKey(resolved);
      if(!sources.has(key))sources.set(key,resolved);
    }
    await this.open('affected',root,[...sources.values()],'using');
  }
  async runRepository(root: string, options: DiagnosticRunOptions): Promise<RepositoryDiagnosticReport> {
    const session = await this.open('repository', root, []);
    return session.runRepository(options);
  }
  async repositoryAction(
    type: 'repository-capture' | 'repository-preview' | 'repository-apply',
    sources?: string[],
    saved?: SavedRepositoryCheck
  ): Promise<unknown> {
    const existing = this.sessions.get('content-checks');
    let session=existing;
    if(saved&&!existing?.hasRepositoryReport()){
      session=await this.open('repository',saved.report.root,[]);
      session.installRepositoryCheck(saved);
    }
    session??=await this.open('repository',this.defaultRoot(),[]);
    session.show();
    return session.runRepositoryAction(type,sources);
  }
  private async open(mode:ContentCheckScope,root:string,sources:string[],selectionMode:'own'|'using'='own'):Promise<ChangeTestsSession> {
    const key='content-checks';
    const existing=this.sessions.get(key);
    if(existing){existing.show();await existing.setScope(mode,root,sources,selectionMode);return existing;}
    const session=new ChangeTestsSession(this.config,mode,path.resolve(root),sources,()=>this.sessions.delete(key));
    this.sessions.set(key,session);session.show();
    try { await session.initialize(selectionMode); }
    catch(error) {
      session.show();
      throw error;
    }
    return session;
  }
}

class ChangeTestsSession implements vscode.Disposable {
  private panel?:vscode.WebviewPanel;
  private inventory?:RepositoryInventory;
  private manualScope?:ManualContentScope;
  private gitSnapshot?:GitChangeSnapshot;
  private branchSnapshot?:BranchComparisonSnapshot;
  private localComparison?:GitLocalComparisonSnapshot;
  /** A pinned ref is not yet a completed, semantically reviewed comparison. */
  private comparisonReady=false;
  private comparison?:{sourceMode:'local'|'branch';sourceRef:string;targetRef:string;currentBranch?:string;refs:string[];loaded:boolean;sourceCommit?:string;targetCommit?:string;mergeBase?:string};
  private changeDetails?:unknown;
  private displayCancellation?:vscode.CancellationTokenSource;
  private changeDisplay?:{itemId:string;fileId:string;requestId?:number;busy:boolean;error?:string};
  private displayCache=new ContentChangeDisplayCache();
  private ignoredChanges=0;
  private snapshotLease?:OwnedRuntimeLease;
  private executionRoot?:string;
  private executionConfig?:Configuration;
  private workingPreview?:BatchExpectationPlan;
  private workingPreviewBranch?:string;
  private applyBlocked='';
  private readonly mrAppliedFiles=new Map<string,string>();
  private mrPendingFiles?:Map<string,{before:string;after:string}>;
  private items:ChangedContentItem[]=[];
  private records:TestResultRecord[]=[];
  private run?:ContentChangeRunResult;
  private runId=0;
  private scopeRevision=0;
  private selectionRevision=0;
  private actionPending=false;
  private repositoryService?:RepositoryDiagnostics;
  private repositoryReport?:RepositoryDiagnosticReport;
  private repositoryOptions?:DiagnosticRunOptions;
  private repositoryPreview?:{plan:ConflictPlan;validation:ConflictValidationResult};
  private selectionMode:'own'|'using';
  private checks:DiagnosticCheckCategory[]=['structure','unit','integration'];
  private preview?:BatchExpectationPlan;
  private previewSource?:string;
  private busy=false;
  private error='';
  private progress?:ChangeRunProgress;
  private cancellation?:vscode.CancellationTokenSource;
  private notificationProgress?:vscode.Progress<{message?:string}>;
  private disposed=false;
  private readonly freshness=new ContentCheckFreshness();
  private freshnessSubscriptions:vscode.Disposable[]=[];
  private freshnessTimer?:ReturnType<typeof setTimeout>;
  private readonly ownWrites=new Map<string,string>();
  private readonly pendingChanges=new Set<string>();
  private localizationUnavailable:Record<string,string>={};
  private localizationSkipped:Record<string,string>={};
  private readonly readOnlyDocuments=new ReadOnlyDocuments('xp-reviewed');
  private localizationsRequested=false;
  private localizationProblems:Record<string,LocalizationProblem[]>={};
  private readonly projectStore:TestResultsStore;
  private store:TestResultsStore;
  private readonly ru=/^ru(?:-|$)/i.test(vscode.env.language);
  private tr(ru:string,en:string):string{return this.ru?ru:en;}
  private localizationFailed(id:string):boolean{
    return this.localizationProblems[id]?.some(value=>value.severity==='error')??false;
  }
  constructor(private readonly config:Configuration,private mode:ContentCheckScope,
    private root:string,private sources:string[],private readonly closed:()=>void){
    this.projectStore=TestResultsStore.get(config);this.store=this.projectStore;this.selectionMode=mode==='affected'?'using':'own';
    this.watchFreshness();
  }
  async initialize(selectionMode:'own'|'using'):Promise<void>{
    this.selectionMode=selectionMode;
    if(this.mode==='mr'||this.mode==='uncommitted'||this.sources.length)await this.reload();
    else this.publish();
  }
  async setScope(mode:ContentCheckScope,root:string,sources:string[],selectionMode:'own'|'using',inPanel=false):Promise<void>{
    if(this.busy||this.actionPending&&!inPanel)throw new Error(diagnosticsText(vscode.env.language,'busy'));
    if(this.mode===mode&&canonical(this.root)===canonical(root)&&
      this.sources.length===sources.length&&this.sources.every((file,index)=>canonical(file)===canonical(sources[index]))){
      if(!inPanel){
        this.selectionMode=selectionMode;this.selectionRevision++;this.error='';this.publish();
      }
      return;
    }
    const previousPending=this.actionPending;
    this.actionPending=true;
    try{
      this.invalidateDisplay();this.displayCache.clear();
      await this.releaseSnapshot();
      if(this.disposed)return;
      this.root=path.resolve(root);this.mode=mode;this.sources=sources;this.scopeRevision++;this.selectionRevision++;
      this.watchFreshness();
      this.inventory=undefined;this.manualScope=undefined;this.gitSnapshot=undefined;this.branchSnapshot=undefined;
      this.localComparison=undefined;this.comparisonReady=false;this.comparison=undefined;
      this.ignoredChanges=0;this.items=[];this.workingPreview=undefined;this.applyBlocked='';
      this.mrAppliedFiles.clear();this.mrPendingFiles=undefined;
      this.repositoryService=undefined;this.repositoryReport=undefined;this.repositoryPreview=undefined;this.repositoryOptions=undefined;
      this.resetResults();
      await this.initialize(selectionMode);
    }catch(error){
      this.error=error.message;this.sources=mode==='affected'?[]:this.sources;this.publish();
      throw error;
    }finally{this.actionPending=previousPending;this.publish();}
  }
  private resetResults():void{
    this.records=[];this.run=undefined;this.preview=undefined;this.previewSource=undefined;this.runId++;
    this.error='';this.progress=undefined;this.localizationsRequested=false;this.localizationProblems={};
    this.localizationUnavailable={};this.localizationSkipped={};this.freshness.resetResults();
  }
  dispose():void{if(this.disposed)return;this.disposed=true;this.invalidateDisplay();this.cancellation?.cancel();this.panel?.dispose();this.closed();
    this.readOnlyDocuments.dispose();this.displayCache.clear();this.stopFreshnessWatch();if(!this.busy)void this.releaseSnapshot();}
  private stopFreshnessWatch():void{
    clearTimeout(this.freshnessTimer);
    this.freshnessSubscriptions.forEach(subscription=>subscription.dispose());
    this.freshnessSubscriptions=[];this.pendingChanges.clear();this.ownWrites.clear();
  }
  private watchFreshness():void{
    this.stopFreshnessWatch();this.freshness.reset();
    const root=this.root;
    const inputs=vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root,'**/*.{xp,co,en,agr,flt,tl,csv,yaml,yml,json,js,sc,tc,txt}'));
    const refs=vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root,'.git/{HEAD,index,packed-refs,refs/**}'));
    const inScope=(uri:vscode.Uri)=>uri.scheme==='file'&&isWithinDirectory(root,uri.fsPath)&&
      isContentCheckInput(path.relative(root,uri.fsPath));
    const input=(uri:vscode.Uri)=>{
      if(!inScope(uri))return;
      this.pendingChanges.add(uri.fsPath);this.scheduleFreshness();
    };
    const git=()=>{
      if(!this.gitSnapshot&&!this.branchSnapshot)return;
      this.freshness.referenceChanged();this.scheduleFreshness();
    };
    this.freshnessSubscriptions=[inputs,refs,inputs.onDidChange(input),inputs.onDidCreate(input),inputs.onDidDelete(input),
      refs.onDidChange(git),refs.onDidCreate(git),refs.onDidDelete(git),vscode.workspace.onDidSaveTextDocument(document=>input(document.uri)),
      vscode.workspace.onDidChangeTextDocument(event=>{if(event.contentChanges.length&&inScope(event.document.uri))this.scheduleFreshness();}),
      vscode.workspace.onDidCloseTextDocument(document=>{if(inScope(document.uri))this.scheduleFreshness();}),
      vscode.workspace.onDidChangeConfiguration(event=>{
        const settings=['toolExecutionMode','docker','normalizationUnitAppendix','graphAppendixSource','kbtBaseDirectory','kbtVersionsDirectory'];
        if(settings.some(key=>event.affectsConfiguration('xpConfig.'+key))){
          this.freshness.environmentChanged();this.scheduleFreshness();
        }
      }),this.projectStore.onDidChange(()=>this.scheduleFreshness())];
  }
  private scheduleFreshness():void{
    if(this.disposed)return;
    clearTimeout(this.freshnessTimer);
    this.freshnessTimer=setTimeout(()=>void this.flushFreshness().catch(()=>{
      if(!this.disposed){this.freshness.environmentChanged();this.publish();}
    }),120);
  }
  private async flushFreshness():Promise<void>{
    // Let our own CAS transaction finish before recognizing its exact written bytes.
    if(this.busy||this.actionPending)return;
    const root=this.root,revision=this.scopeRevision;
    const files=[...this.pendingChanges];this.pendingChanges.clear();
    const external=await Promise.all(files.map(async file=>{
      const key=canonical(file),expected=this.ownWrites.get(key);
      if(expected!==undefined){
        if(expected===await this.readReviewWorkingFile(file).catch(()=>undefined))return;
        if(this.ownWrites.get(key)===expected)this.ownWrites.delete(key);
      }
      return file;
    }));
    if(this.disposed||this.root!==root)return;
    if(this.scopeRevision!==revision||this.busy||this.actionPending){
      for(const file of external.filter(Boolean))this.pendingChanges.add(file);
      if(!this.busy&&!this.actionPending)this.scheduleFreshness();
      return;
    }
    const changedFiles=external.filter(Boolean);
    const manual=this.mode==='affected'&&changedFiles.length>0;
    const listed=manual?new Set(this.items.flatMap(item=>item.paths.map(canonical))):undefined;
    for(const file of changedFiles){
      const inList=!manual||listed.has(canonical(file))||
        [...(this.manualScope?.directories??[])].some(directory=>isWithinDirectory(directory,canonical(file)));
      this.freshness.fileChanged(path.relative(root,file),inList);
    }
    const replaced=this.records.some(record=>!record.accepted&&record.binding&&this.store.get(record.id)!==record);
    this.freshness.setReplacedResults(replaced);
    const dirty=this.dirtyDocuments().filter(document=>isContentCheckInput(path.relative(root,document.uri.fsPath)));
    this.freshness.setDirtyFiles(dirty.map(document=>path.relative(root,document.uri.fsPath)));
    this.publish();
  }
  private staleResultsMessage():string{
    return this.tr('Результаты устарели. Запустите проверку снова.','Results are out of date. Run the check again.');
  }
  private resultIsStale(record:TestResultRecord):boolean{
    if(record.accepted)return false;
    if(record.binding&&this.store.get(record.id)!==record)return true;
    if(!this.freshness.mayHaveStaleFiles)return false;
    const owner=path.dirname(record.test.rulePath);
    const files=[record.test.rulePath,record.test.testPath,record.test.expectationPath,record.test.rawPath,
      path.join(owner,'metainfo.yaml'),...Object.keys(record.binding?.files??{}),
      ...['ru','en'].map(language=>path.join(owner,'i18n','i18n_'+language+'.yaml'))];
    return this.freshness.staleForFiles(files.filter(Boolean).map(file=>this.relative(file)));
  }
  private assertVisibleResultsCurrent(records:readonly TestResultRecord[]):void{
    if(records.some(record=>this.resultIsStale(record)))throw new Error(this.staleResultsMessage());
  }
  private reviewRoot():string{return this.executionRoot||this.root;}
  private immutableComparison():boolean{return !!this.branchSnapshot&&!this.localComparison;}
  private manualChanged():Error{
    return new Error(this.tr('Состав выбранного контента изменился. Обновите список.','Selected content changed. Refresh the list.'));
  }
  private async assertReviewCurrent(token?:vscode.CancellationToken):Promise<void>{
    if(this.mode==='affected'){
      const current=await readManualContentScope(this.root,this.sources,this.ru,token);
      if(token?.isCancellationRequested)throw new vscode.CancellationError();
      if(!this.manualScope||current?.fingerprint!==this.manualScope.fingerprint)throw this.manualChanged();
      return;
    }
    if(this.localComparison){await assertGitLocalComparisonCurrent(this.root,this.localComparison);return;}
    if(this.branchSnapshot)await assertGitBranchComparisonCurrent(this.root,this.branchSnapshot);
    if(this.gitSnapshot)await assertGitChangeSnapshotCurrent(this.root,this.gitSnapshot);
  }
  private invalidateDisplay(clearDetails=true):void{
    this.displayCancellation?.cancel();this.displayCancellation?.dispose();this.displayCancellation=undefined;
    this.changeDisplay=undefined;if(clearDetails)this.changeDetails=undefined;
  }
  /** Read-only navigation uses pinned Git blobs, or one current saved file. It never advances run/write admission. */
  private async readDisplayFile(file:string,side:'base'|'source',token:vscode.CancellationToken):Promise<string|undefined>{
    if(!isWithinDirectory(this.root,file))throw new Error('Review file is outside the content root.');
    if(side==='base'||this.immutableComparison()){
      const cached=this.displayCache.get(file,side);if(cached)return cached.value;
      return this.readReviewFile(file,side,token);
    }
    // A save/revert can replace a file while it is being read. Retry once,
    // keeping the bounded UTF-8, ordinary-file and no-links checks intact.
    for(let attempt=0;;attempt++){
      try{return await readReviewWorkingText(this.root,file,token);}
      catch(error){if(!(error instanceof GitInventoryChangedError)||attempt)throw error;}
    }
  }
  private async displayChange(message:ContentCheckMessage):Promise<void>{
    // Browsing neither holds the SDK/write-operation mutex nor cancels it.
    // Only the newest navigation owns publication; refresh/close revoke it.
    this.invalidateDisplay(message.type==='change-detail');
    const cancellation=new vscode.CancellationTokenSource();this.displayCancellation=cancellation;
    const items=this.items,branch=this.branchSnapshot,local=this.localComparison,git=this.gitSnapshot;
    const request={itemId:message.itemId,fileId:message.fileId,
      requestId:Number.isSafeInteger(message.requestId)?message.requestId:undefined};
    this.changeDisplay={...request,busy:true};this.publish();
    const current=()=>{
      if(this.disposed||cancellation.token.isCancellationRequested||this.displayCancellation!==cancellation||
        this.items!==items||this.branchSnapshot!==branch||this.localComparison!==local||this.gitSnapshot!==git)
        throw new vscode.CancellationError();
    };
    try{
      current();
      if(this.mode==='mr'&&!this.comparisonReady||this.mode==='uncommitted'&&!git)
        throw new Error(this.tr('Сначала обновите список.','Refresh the list first.'));
      const item=items.find(item=>item.id===message.itemId) as ReviewedContentItem;
      const file=item?.files?.find(file=>file.id===message.fileId);
      if(!file)throw new Error(this.tr('Изменение вне текущего списка.','Change is outside the current list.'));
      const currentFile=path.join(this.root,file.path),immutable=this.immutableComparison();
      const [before,after]=await Promise.all([
        this.readDisplayFile(path.join(this.root,file.previousPath||file.path),'base',cancellation.token),
        this.readDisplayFile(currentFile,'source',cancellation.token)]);
      current();
      // Cache only immutable blobs. Viewing newer saved bytes never blesses a
      // stale Git inventory, test result or expectation-write fingerprint.
      this.displayCache.remember(path.join(this.root,file.previousPath||file.path),'base',before);
      if(immutable)this.displayCache.remember(currentFile,'source',after);
      const language=reviewDocumentLanguage(file.path);
      if(message.type==='change-open-diff'){
        const [left,right]=await Promise.all([
          this.readOnlyDocuments.open('Baseline/'+(file.previousPath||file.path),before??'',language),
          this.readOnlyDocuments.open((immutable?'Source commit/':'Saved files/')+file.path,after??'',language)]);
        current();
        if(left&&right)await vscode.commands.executeCommand('vscode.diff',left.uri,right.uri,
          file.path+' - '+(immutable?this.tr('снимок коммита','source commit'):this.tr('сохранённые файлы на момент открытия','saved files at open')));
      }else if(message.type==='change-open-file'){
        if(after===undefined&&before===undefined)throw new Error(this.tr('Файл больше недоступен. Обновите список.','The file is no longer available. Refresh the list.'));
        const document=after===undefined?
          await this.readOnlyDocuments.open('Deleted/'+(file.previousPath||file.path),before,language):immutable?
            await this.openCheckedProjectFile(currentFile,after,language):await vscode.workspace.openTextDocument(vscode.Uri.file(currentFile));
        current();if(document)await vscode.window.showTextDocument(document);
      }else this.changeDetails={...request,path:file.path,source:immutable?'commit':'saved',
        sourceRevision:immutable?branch.sourceCommit:undefined,baseRevision:branch?.mergeBase||git?.headRevision,
        ...buildContentChangeFileDiff(before,after)};
    }catch(error){
      if(this.displayCancellation===cancellation&&!this.disposed&&!(error instanceof vscode.CancellationError)&&!(error instanceof OperationCanceledException)){
        this.changeDisplay={...request,busy:false,error:error instanceof GitInventoryChangedError?
          this.tr('Файл меняется во время чтения. После сохранения откройте сравнение изменений повторно.','The file is changing while being read. Save the changes and open the diff again.'):error.message};
      }
    }finally{
      if(this.displayCancellation===cancellation){
        if(this.changeDisplay)this.changeDisplay={...this.changeDisplay,busy:false};
        this.displayCancellation=undefined;this.publish();
      }
      cancellation.dispose();
    }
  }
  private runConfig():Configuration{return this.executionConfig||this.config;}
  private relative(file:string):string{return path.relative(this.reviewRoot(),file);}
  private async releaseSnapshot():Promise<void>{
    const lease=this.snapshotLease;this.snapshotLease=undefined;
    if(this.executionRoot)this.store.clear(this.executionRoot);
    this.executionRoot=undefined;this.executionConfig=undefined;this.store=this.projectStore;
    if(lease)await lease.release(true);
  }
  show():void{
    if(this.panel){this.panel.reveal();this.scheduleFreshness();return;}
    const title=this.tr('Проверка контента','Content checks');
    this.panel=vscode.window.createWebviewPanel('xp.contentChangeTests',title,vscode.ViewColumn.Active,
      {enableScripts:true,retainContextWhenHidden:true,localResourceRoots:[vscode.Uri.file(path.join(this.config.getExtensionPath(),'client/templates'))]});
    this.panel.onDidDispose(()=>{this.panel=undefined;this.dispose();});
    this.panel.onDidChangeViewState(()=>{if(this.panel?.visible)this.scheduleFreshness();});
    this.panel.webview.onDidReceiveMessage(message=>this.receive(message).catch(error=>{
      if(this.disposed)return;
      this.error=error.message;this.publish();
    }));
    const nonce=crypto.randomBytes(20).toString('hex');
    const script=this.panel.webview.asWebviewUri(vscode.Uri.file(path.join(this.config.getExtensionPath(),'client/templates/js/change-tests.js'))).toString();
    const html=fs.readFileSync(path.join(this.config.getExtensionPath(),'client/templates/ChangeTests.html'),'utf8');
    const previewScript=this.panel.webview.asWebviewUri(vscode.Uri.file(path.join(this.config.getExtensionPath(),'client/templates/shared/expectation-preview.js'))).toString();
    const previewStyles=fs.readFileSync(path.join(this.config.getExtensionPath(),'client/templates/styles/expectation-preview.css'),'utf8');
    const testResultStyles=fs.readFileSync(path.join(this.config.getExtensionPath(),'client/templates/styles/test-result-visuals.css'),'utf8');
    const testOutputScript=this.panel.webview.asWebviewUri(vscode.Uri.file(path.join(this.config.getExtensionPath(),'client/templates/shared/test-output-color.js'))).toString();
    this.panel.webview.html=html.replace(/\{\{(nonce|csp|script|bootstrap|previewScript|previewStyles|testResultStyles|testOutputScript)\}\}/g,(_match,name)=>
      ({nonce,csp:this.panel.webview.cspSource,script,previewScript,previewStyles,testResultStyles,testOutputScript,bootstrap:serializeJsonForInlineScript(this.state())})[name]);
  }
  private state(){
    const run=this.run;
    const repository=this.repositoryReport;
    const repositoryFindings=this.repositoryFindings();
    const scopedFindings=run?this.scopedFindings():[];
    const noSavedTests=run
      ? run.testsRequested&&!run.cancelled&&!run.warnings.length&&!run.skipped&&!run.unknown&&
        !!run.testCounts&&Object.values(run.testCounts).every(count=>count===0)
      : repository?.sdkRequested&&repository.selectedTests===0;
    const structure=run&&(run.structureRequested||scopedFindings.length)
      ? {checkedContent:run.structureRequested?run.checkedContent:undefined,completed:run.structureCompleted,
        taxonomyAvailable:run.structureTaxonomyAvailable,
        findings:contentCheckFindings(this.reviewRoot(),this.runId,scopedFindings,vscode.env.language)}
      : repository&&(repository.structureRequested!==false||repositoryFindings.length)?
        {checkedContent:repository.structureRequested===false?undefined:repository.checkedRules,completed:repository.completed,
        taxonomyAvailable:repository.structureTaxonomyAvailable,
        findings:contentCheckFindings(this.root,this.runId,repositoryFindings,vscode.env.language)} : undefined;
    const results=this.records.map(record=>{
      const {presentation}=record;
      const localizationError=!record.accepted&&record.result.status==='passed'&&this.localizationFailed(record.id);
      const aggregateWarning=isAggregateWarning(presentation);
      const compact=record.accepted?{kind:'pending',fields:[],fieldCount:0}:
        localizationError&&presentation?.kind!=='warning'?{kind:'error',fields:[],fieldCount:0,
          statusIssue:presentation?.statusIssue,reason:normalizationStatusWarning(presentation,vscode.env.language)}:
          presentation?{...presentation,fields:compactTestResultFields(presentation.fields),
            reason:testResultNotes(presentation,vscode.env.language,record.test.kind)}:undefined;
      return {id:record.id,rule:this.relative(record.test.rulePath),
        testPath:this.relative(record.test.testPath),number:record.test.number,kind:record.test.kind,
        sdkStatus:record.result.status,accepted:record.accepted,aggregateWarning,canUpdate:!aggregateWarning,stale:this.resultIsStale(record),
        presentation:compact,
        status:record.accepted?'pending':localizationError?'error':reportedStatus(record),
        localizationCount:record.accepted?0:this.localizationProblems[record.id]?.length??0,
        localizationUnavailable:record.accepted?undefined:this.localizationUnavailable[record.id],
        localizationSkipped:record.accepted?undefined:this.localizationSkipped[record.id]??
          (this.localizationsRequested&&this.run?.cancelled?this.tr('Проверка локализации отменена.','The localization check was cancelled.'):undefined),
        error:record.accepted?undefined:record.result.error,
        matchedSources:this.run?.matchedSources[canonical(record.test.testPath)]?.map(file=>this.relative(file))};
    });
    const staleRecords=new Set(this.preview?results.filter(record=>record.stale).map(record=>record.id):[]);
    return {text:{language:this.ru?'ru':'en',missingField:testResultsTexts(vscode.env.language).missingField},mode:this.mode,root:this.root,
      scopeRevision:this.scopeRevision,selectionRevision:this.selectionRevision,
      selectedPaths:this.sources.map(file=>path.relative(this.root,file)),
      scopeReady:this.mode==='uncommitted'?!!this.gitSnapshot:this.mode==='affected'?!!this.manualScope:undefined,
      items:this.mode==='mr'&&!this.comparisonReady?[]:this.items,busy:this.busy||this.actionPending,cancellable:this.busy,error:this.error,
      freshness:this.freshness.state(),
      comparison:this.mode==='mr'?(this.comparison||{sourceMode:'local',sourceRef:'',targetRef:'',refs:[],loaded:false}):undefined,
      changeDetails:this.changeDetails,changeDisplay:this.changeDisplay,ignoredChanges:this.ignoredChanges,applyBlocked:this.applyBlocked,
      dependencyOnly:this.selectionMode==='using'&&this.items.some(item=>!['normalization','correlation'].includes(item.kind)),
      runId:this.runId,selectionMode:this.selectionMode,progress:this.progress,
      checks:this.checks,testCounts:run?.testCounts,testsRequested:run?.testsRequested??repository?.sdkRequested,noSavedTests,
      repository:repository?{complete:repository.completed,checked:repository.completedTests,selected:repository.selectedTests,
        unavailable:repository.sdkRequested?Math.max(0,repository.replays.length-this.records.length):0,
        canPreview:repository.sdkRequested&&repository.completed,
        canExport:!!repository.reportPath,partial:repository.partialSdkSelection,
        deferred:repository.deferredUnknownTests}:undefined,
      repositoryPreview:this.repositoryPreview?{
        pass:this.repositoryPreview.validation.pass,
        messages:this.repositoryPreview.validation.messages,
        changes:this.repositoryPreview.plan.changes.map((change,index)=>({index,file:path.relative(this.root,change.path),diff:change.diff})),
        diagnostics:this.repositoryPreview.plan.diagnostics.map(item=>localizeDiagnosticFindingMessage(item,vscode.env.language))
      }:undefined,
      results,
      summary:this.run?{checked:this.records.length,matched:this.records.length,passed:this.records.filter(record=>!record.accepted&&record.result.status==='passed'&&!this.localizationFailed(record.id)).length,
        fieldWarnings:this.records.filter(record=>!record.accepted&&record.presentation?.kind==='warning').length,
        failed:this.records.filter(record=>!record.accepted&&reportedStatus(record)==='failed').length,
        sdkPassed:this.records.filter(record=>!record.accepted&&record.result.status==='passed').length,
        localizationIssues:this.records.filter(record=>!record.accepted&&this.localizationProblems[record.id]?.some(value=>value.severity!=='info')).length,
        pending:this.records.filter(record=>record.accepted).length,
        skipped:this.run.skipped,unknown:this.run.unknown}:undefined,
      structure,
      preview:this.preview?{applyBlocked:this.applyBlocked,changes:this.preview.changes.map(change=>({id:change.id,file:this.relative(change.filePath),diff:change.diff,
        contentKind:({'.xp':'normalization','.co':'correlation','.en':'enrichment','.agr':'aggregation'} as Record<string,string>)[path.extname(change.test?.rulePath||change.filePath).toLowerCase()]||'other',
        fields:change.fieldChanges.map(field=>field.field),fieldChanges:change.fieldChanges,
        stale:staleRecords.has(change.id)})),rejections:this.preview.rejections.map(item=>({id:item.id,
        file:this.relative(item.test.testPath),message:item.message}))}:undefined};
  }
  private publish():void{if(!this.disposed)void this.panel?.webview.postMessage({type:'state',...this.state()});}
  private updateProgress(value:ChangeRunProgress):void{
    const labels:Record<string,string>={load:this.tr('Загрузка контента','Loading content'),discovery:this.tr('Поиск тестов-кандидатов','Finding candidate tests'),
      inputs:this.tr('Проверка входных событий','Checking input events'),provenance:this.tr('Проверка событий корреляции','Checking upstream correlation events'),
      structure:this.tr('Проверка структуры контента','Checking content structure'),
      localization:this.tr('Проверка локализаций','Checking localizations'),
      tests:this.tr('Запуск выбранных тестов','Running selected tests'),preview:this.tr('Подготовка замен','Preparing replacements'),
      apply:this.tr('Применение замен','Applying replacements'),done:this.tr('Проверка завершена','Check completed')};
      const generic=/^(Resolving candidate|Checking (upstream|test|saved)|Running selected|Completed|Finding|Loading)/.test(value.message);
    const indexed=/^Index: (\d+) directories, (\d+) files$/.exec(value.message);
    const message=indexed?this.tr(`Индекс: папок ${indexed[1]}, файлов ${indexed[2]}`,value.message):value.message;
    this.progress={...value,message:generic?(labels[value.phase]||message):localizeDiagnosticProgress(message,vscode.env.language)};
    const counter=value.total!==undefined&&value.completed!==undefined?` (${value.completed}/${value.total})`:'';
    this.notificationProgress?.report({message:this.progress.message+counter});
    this.publish();
  }
  private async operation<T>(phase:string,action:(token:vscode.CancellationToken)=>Promise<T>):Promise<T>{
    if(this.busy)throw new Error(this.tr('Дождитесь завершения текущей операции','Wait for the current operation to finish'));
    this.busy=true;this.error='';this.cancellation=new vscode.CancellationTokenSource();this.updateProgress({phase,message:'Loading…'});
    try{return await vscode.window.withProgress({location:vscode.ProgressLocation.Notification,title:this.panel?.title||'XP',cancellable:true},
      async(progress,token)=>{
        this.notificationProgress=progress;
        if(this.progress)progress.report({message:this.progress.message});
        const subscription=token.onCancellationRequested(()=>this.cancellation?.cancel());
        try{return await action(this.cancellation.token);}finally{subscription.dispose();}
      });}
    catch(error){
      // Only typed cancellation is quiet. A genuine failure must remain visible
      // even when the user also requested cancellation while it was draining.
      if(error instanceof OperationCanceledException||error instanceof vscode.CancellationError){
        this.cancellation.cancel();return undefined;
      }
      if(error instanceof GitInventoryChangedError)throw new Error(this.tr(
        'HEAD, индекс или список изменений Git изменились во время чтения. Обновите список и повторите проверку.',error.message));
      throw error;
    }
    finally{
      const cancelled=this.cancellation.token.isCancellationRequested;
      this.busy=false;this.notificationProgress=undefined;this.cancellation.dispose();this.cancellation=undefined;
      if(cancelled)this.updateProgress({phase:'cancelled',message:this.tr('Проверка отменена','Check cancelled')});
      else this.publish();
      if(this.disposed)await this.releaseSnapshot();else this.scheduleFreshness();
    }
  }
  private async refresh(token:vscode.CancellationToken,full=false,selection?:{
    ids:ReadonlySet<unknown>;mode:'own'|'using';checkStructure:boolean;testKinds:IndexedTestKind[];
  }):Promise<void>{
    this.invalidateDisplay();
    if(this.mode==='mr'){
      if(!this.branchSnapshot)throw new Error(this.tr('Сначала загрузите сравнение веток.','Load the branch comparison first.'));
      await this.assertReviewCurrent();
      if(!full)return;
      if(this.immutableComparison())await this.ensureBranchExecution(token);
      if(token.isCancellationRequested)return;
      const ownerPaths=selection?this.items.filter(item=>selection.ids.has(item.id)&&item.exists)
        .map(item=>path.join(this.reviewRoot(),item.relativePath)):[];
      const options:RepositoryInventoryOptions|undefined=selection?.mode==='using'&&selection.testKinds.length?{mode:'affected-catalog',ownerPaths}:
        selection?{mode:selection.checkStructure?'owner-content':'owner-tests',ownerPaths,testKinds:selection.testKinds}:undefined;
      this.inventory=await inventoryRepository(this.reviewRoot(),token,message=>this.updateProgress({phase:'load',message}),options);
      if(!this.inventory.completed&&!token.isCancellationRequested)throw new Error(this.inventory.warnings.slice(0,3).join('; '));
      await this.assertReviewCurrent();return;
    }
    this.inventory=undefined;
    if(!full){this.gitSnapshot=undefined;this.displayCache.clear();}
    let snapshot:GitChangeSnapshot;
    if(this.mode==='uncommitted'){
      this.updateProgress({phase:'load',message:this.tr('Чтение Git diff…','Reading Git diff…')});
      if(full){
        snapshot=this.gitSnapshot;
        if(!snapshot)throw new GitInventoryChangedError();
        await assertGitChangeSnapshotCurrent(this.root,snapshot);
      }else snapshot=await readGitChangeSnapshot(this.root);
      if(token.isCancellationRequested)return;
      const preview=await inventoryContentPreviewOwners(this.root,snapshot.changes.map(change=>change.path),token,
        (completed,total,file)=>this.updateProgress({phase:'load',message:file?path.relative(this.root,file):
          this.tr('Поиск изменённого контента…','Finding changed content…'),completed,total}));
      if(token.isCancellationRequested)return;
      if(!preview.completed)throw new Error(this.tr('Список контента не завершён: ','Content list incomplete: ')+preview.warnings.slice(0,3).join('; '));
      await assertGitChangeSnapshotCurrent(this.root,snapshot);
      if(token.isCancellationRequested)return;
      this.gitSnapshot=snapshot;
      const changes=scopeReviewChanges(this.root,snapshot.changes);
      const candidates=changedContentItems(preview,changes,snapshot.headFiles);
      try{
        await this.reviewItems(changes,candidates,full?this.displayCache:undefined);
      }catch(error){
        if(!full)this.gitSnapshot=undefined;
        throw error;
      }
    }else{
      this.updateProgress({phase:'load',message:this.tr('Поиск контента…','Finding content…')});
      const current=await readManualContentScope(this.root,this.sources,this.ru,token);
      if(!current)return;
      if(full){
        if(!this.manualScope||current.fingerprint!==this.manualScope.fingerprint)throw this.manualChanged();
      }else{
        this.manualScope=current;this.items=current.items;
      }
    }
    this.publish();
    if(!full)return;
    const ownerPaths=selection?this.items.filter(item=>selection.ids.has(item.id)&&item.exists).map(item=>item.sourcePath):[];
    const inventoryOptions:RepositoryInventoryOptions|undefined=selection?.mode==='using'&&selection.testKinds.length
      ?{mode:'affected-catalog',ownerPaths}
      :selection?{mode:selection.checkStructure?'owner-content':'owner-tests',ownerPaths,testKinds:selection.testKinds}:undefined;
    this.updateProgress({phase:'load',message:this.tr('Индексирование тестов репозитория…','Indexing repository tests…')});
    this.inventory=await inventoryRepository(this.root,token,message=>this.updateProgress({phase:'load',message}),inventoryOptions);
    if(token.isCancellationRequested)return;
    if(!this.inventory.completed)throw new Error(this.tr('Индекс контента не завершён: ','Content index incomplete: ')+this.inventory.warnings.slice(0,3).join('; '));
    if(this.manualScope&&hasUnlistedContent(this.manualScope,this.inventory.files))throw this.manualChanged();
    await this.assertReviewCurrent(token);
  }
  private async readReviewFile(file:string,side:'source'|'base',token=this.cancellation?.token):Promise<string|undefined>{
    if(!isWithinDirectory(this.root,file))throw new Error('Review file is outside the content root.');
    if(this.branchSnapshot&&(side==='base'||this.immutableComparison()))return readGitComparisonSource(this.root,this.branchSnapshot,file,side);
    if(side==='base'){
      const values=await readGitHeadReviewSources(this.root,this.gitSnapshot?.headRevision,[file],[],token);
      const text=values.get(canonical(file));if(text instanceof Error)throw text;
      return text;
    }
    return readReviewWorkingText(this.root,file,token);
  }
  private async reviewItems(changes:GitChangeSnapshot['changes'],candidates=this.items,expected?:ContentChangeDisplayCache):Promise<void>{
    const token=this.cancellation?.token;
    const displayCache=new ContentChangeDisplayCache();
    let before:Map<string,string|undefined|Error>,after:Map<string,string|undefined|Error>;
    const paths=[...new Set(candidates.flatMap(item=>[...item.paths,
      ...(item.status==='added'?[item.sourcePath,path.join(path.dirname(item.sourcePath),'metainfo.yaml')]:[])]))];
    const previousPaths=new Map(changes.map(change=>[canonical(change.path),change.previousPath||change.path]));
    const previous=paths.map(file=>previousPaths.get(canonical(file))||file);
    if(this.branchSnapshot){
      if(this.immutableComparison())[before,after]=await Promise.all([
        readGitComparisonSources(this.root,this.branchSnapshot,previous,'base',token),
        readGitComparisonSources(this.root,this.branchSnapshot,paths,'source',token)]);
      else before=await readGitComparisonSources(this.root,this.branchSnapshot,previous,'base',token);
    }else if(this.gitSnapshot)before=await readGitHeadReviewSources(this.root,this.gitSnapshot.headRevision,previous,changes,token);
    // The bulk reader already resolved these immutable commit blobs, including
    // absent added-file baselines. Keep a bounded slice for lazy display.
    for(const [file,value] of before||[])if(!(value instanceof Error))displayCache.remember(file,'base',value);
    for(const [file,value] of after||[])if(!(value instanceof Error))displayCache.capture(file,'source',value);
    const reader=(values:Map<string,string|undefined|Error>|undefined,side:'base'|'source')=>async(file:string)=>{
      const value=values?values.get(canonical(file)):await this.readReviewFile(file,side);
      if(value instanceof Error)throw value;
      displayCache.capture(file,side,value);return value;
    };
    let lastProgress=0;
    const review=await attachContentChangeReview(this.root,candidates,changes,
      reader(before,'base'),reader(after,'source'),{isCancelled:()=>token?.isCancellationRequested===true,
        onProgress:(completed,total,file)=>{
          const now=Date.now();if(completed===total||now-lastProgress>100){lastProgress=now;
            this.updateProgress({phase:'load',message:file||this.tr('Разбор изменений…','Reviewing changes…'),completed,total});}
        }});
    if(token?.isCancellationRequested)throw new vscode.CancellationError();
    // Deleted paths are intentionally skipped by semantic review. Pin their
    // actual saved absence/bytes too, so later recreation cannot serve stale detail.
    for(const item of this.immutableComparison()?[]:review.items)for(const file of item.files)if(file.status==='deleted'&&!file.problem){
      if(token?.isCancellationRequested||this.disposed)throw new vscode.CancellationError();
      const absolute=path.join(this.root,file.path);
      try{displayCache.capture(absolute,'source',await this.readReviewFile(absolute,'source'));}catch{/* Unreadable detail remains fail-closed. */}
    }
    if(token?.isCancellationRequested||this.disposed)throw new vscode.CancellationError();
    if(this.mode==='uncommitted')await assertGitChangeSnapshotCurrent(this.root,this.gitSnapshot);
    if(token?.isCancellationRequested||this.disposed)throw new vscode.CancellationError();
    const items=review.items.filter(item=>item.meaningful);
    if(expected&&(!expected.hasSameSavedFiles(displayCache)||this.items.length!==items.length||
      items.some((item,index)=>item.id!==this.items[index].id||item.status!==this.items[index].status)))
      throw new GitInventoryChangedError();
    this.displayCache.clear();this.displayCache=displayCache;
    this.items=items;
    this.ignoredChanges=review.ignoredItems;
    if(review.warnings.length)this.error=review.warnings.slice(0,5).join('\n');
  }
  private async ensureBranchExecution(token:vscode.CancellationToken):Promise<void>{
    if(this.executionRoot)return;
    const lease=await createOutputRuntime(this.config,'git-snapshot',{prefix:'mr-review-'});
    try{
      const destination=path.join(lease.directory,'source');await fs.promises.mkdir(destination);
      this.updateProgress({phase:'load',message:this.tr('Подготовка снимка исходной ветки…','Preparing the source-branch snapshot…')});
      let lastProgress=0;
      await materializeGitBranchSource(this.root,this.branchSnapshot,destination,token,
        value=>{const now=Date.now();if(value.completedFiles===value.totalFiles||now-lastProgress>100){lastProgress=now;
          this.updateProgress({phase:'load',message:this.tr('Подготовка снимка исходной ветки…','Preparing the source-branch snapshot…'),completed:value.completedFiles,total:value.totalFiles});}});
      if(token.isCancellationRequested)throw new vscode.CancellationError();
      await assertGitBranchComparisonCurrent(this.root,this.branchSnapshot);
      this.snapshotLease=lease;this.executionRoot=destination;
      this.executionConfig=createDiagnosticConfiguration(this.config,destination,
        diagnosticOutputDirectory(this.config,this.root,'mr-tests',crypto.randomUUID()),token);
      this.store=TestResultsStore.get(this.executionConfig);
    }catch(error){await lease.release(true);throw error;}
  }
  private async reloadComparisonRefs():Promise<void>{
    const listing=await listGitBranchRefs(this.root);
    const sourceMode=this.comparison?.sourceMode||'local';
    this.comparison={sourceMode,sourceRef:sourceMode==='local'?(listing.currentBranch?'refs/heads/'+listing.currentBranch:listing.headCommit||''):
        this.comparison?.sourceRef||(listing.currentBranch?'refs/heads/'+listing.currentBranch:''),targetRef:this.comparison?.targetRef||'',
      currentBranch:listing.currentBranch,refs:listing.refs.map(ref=>ref.fullName),loaded:this.comparisonReady&&!!this.branchSnapshot&&
        (sourceMode==='local'?!!this.localComparison:this.comparison?.sourceRef===this.branchSnapshot.sourceRef)&&this.comparison?.targetRef===this.branchSnapshot.targetRef,
      ...(this.branchSnapshot?{sourceCommit:this.branchSnapshot.sourceCommit,targetCommit:this.branchSnapshot.targetCommit,mergeBase:this.branchSnapshot.mergeBase}:{})};
  }
  private async loadComparison(sourceRef:string,targetRef:string,sourceMode:'local'|'branch'='branch'):Promise<void>{
    await this.operation('load',async token=>{
      this.invalidateDisplay();this.displayCache.clear();
      this.comparison={...(this.comparison||{refs:[]}),sourceMode,sourceRef,targetRef,loaded:false};
      this.comparisonReady=false;this.branchSnapshot=undefined;this.localComparison=undefined;this.gitSnapshot=undefined;
      this.items=[];this.resetResults();this.workingPreview=undefined;
      this.changeDetails=undefined;this.publish();
      // This stage reads saved bytes only. Unsaved forms still fence Run/Preview/Apply.
      const local=sourceMode==='local'?await readGitLocalComparison(this.root,targetRef,token):undefined;
      const snapshot=local?.branch||await readGitBranchComparison(this.root,sourceRef,targetRef);
      const changes=scopeReviewChanges(this.root,local?.changes||snapshot.changes);
      const preview=local?await inventoryContentPreviewOwners(this.root,changes.map(change=>change.path),token,
        (completed,total,file)=>this.updateProgress({phase:'load',message:file?path.relative(this.root,file):this.tr('Поиск изменённого контента…','Finding changed content…'),completed,total})):
        inventoryBranchPreviewOwners(this.root,await readGitBranchTree(this.root,snapshot,'source'),changes);
      if(!preview.completed&&!token.isCancellationRequested)throw new Error(preview.warnings.slice(0,3).join('; '));
      if(token.isCancellationRequested)return;
      await this.releaseSnapshot();
      this.branchSnapshot=snapshot;this.localComparison=local;this.gitSnapshot=local?.working;this.changeDetails=undefined;this.records=[];this.run=undefined;
      this.preview=undefined;this.workingPreview=undefined;this.applyBlocked='';this.mrAppliedFiles.clear();this.runId++;
      this.items=changedContentItems(preview,changes,snapshot.headFiles);
      await this.reviewItems(changes);await this.assertReviewCurrent();
      if(token.isCancellationRequested)throw new vscode.CancellationError();
      this.comparisonReady=true;this.freshness.refreshInputs();
      await this.reloadComparisonRefs();
      this.updateProgress({phase:'load',message:this.tr('Сравнение загружено. Выберите контент и проверки.','Comparison loaded. Choose content and checks.')});
    });
  }
  async reload(refsOnly=false):Promise<void>{
    if(this.mode==='repository')return;
    if(this.mode==='mr'){
      if(this.branchSnapshot&&this.comparison?.loaded&&!refsOnly)
        return this.loadComparison(this.comparison?.sourceRef||this.branchSnapshot.sourceRef,this.branchSnapshot.targetRef,this.localComparison?'local':'branch');
      await this.operation('load',async()=>{
        await this.reloadComparisonRefs();
        this.updateProgress({phase:'load',message:refsOnly?this.tr('Список веток обновлён.','Branch list refreshed.'):
          this.tr('Выберите источник сравнения и целевую ветку.','Choose the comparison source and target branch.')});
      });
      return;
    }
    this.changeDetails=undefined;
    try{await this.operation('load',async token=>{
      await this.refresh(token);
      if(!token.isCancellationRequested){this.scopeRevision++;this.freshness.refreshInputs();}
      this.updateProgress({phase:'load',message:token.isCancellationRequested?
        this.tr('Загрузка отменена. Обновите список для продолжения.','Loading cancelled. Refresh the list to continue.'):
        this.tr('Список обновлён','List refreshed')});
    });}
    catch(error){this.error=error.message;this.publish();throw error;}
  }
  /** Unsaved editors the SDK would not see: the review reads saved bytes only. */
  private dirtyDocuments(root?:string):vscode.TextDocument[]{
    if(root===undefined){
      if(this.mode==='mr'&&this.comparison?.sourceMode!=='local'&&!this.executionRoot)return [];
      root=this.mode==='mr'&&this.comparison?.sourceMode==='local'?this.root:this.reviewRoot();
    }
    return vscode.workspace.textDocuments.filter(document=>document.uri.scheme==='file'&&document.isDirty&&isWithinDirectory(root,document.uri.fsPath));
  }
  private unsavedMessage(documents:readonly vscode.TextDocument[]):string{
    const names=documents.slice(0,10).map(document=>path.relative(this.root,document.uri.fsPath)||document.uri.fsPath);
    const more=documents.length>10?this.tr(` и ещё ${documents.length-10}`,` and ${documents.length-10} more`):'';
    return this.tr('Перед проверкой сохраните файлы базы знаний: ',
      'Save the knowledgebase files before checking: ')+names.join(', ')+more;
  }
  private assertSaved(root?:string):void{
    const dirty=this.dirtyDocuments(root);
    if(dirty.length)throw new Error(this.unsavedMessage(dirty));
  }
  /** Before Run/Retry/Preview/Apply: list unsaved files and offer to save them instead of only refusing. */
  private async offerSave(writesWorkingTree=false):Promise<void>{
    // A branch review runs on a snapshot; only its Apply writes the working tree (assertMrWritable).
    const dirty=[...new Set([...this.dirtyDocuments(),...(writesWorkingTree&&this.mode==='mr'&&this.branchSnapshot?this.dirtyDocuments(this.root):[])])];
    if(!dirty.length)return;
    const save=this.tr('Сохранить все и продолжить','Save all and continue');
    const answer=await vscode.window.showWarningMessage(this.unsavedMessage(dirty),{modal:true},save);
    if(answer!==save)throw new Error(this.unsavedMessage(dirty));
    const failed=(await Promise.all(dirty.map(async document=>({document,saved:await document.save()})))).filter(item=>!item.saved||item.document.isDirty);
    if(failed.length)throw new Error(this.unsavedMessage(failed.map(item=>item.document)));
    // Saving must not replace the visible uncommitted or manual selection.
    // Their next action revalidates the displayed scope before it can continue.
    if(this.mode==='mr'&&this.comparison?.loaded)await this.reload();
  }
  private selected(ids:unknown):TestResultRecord[]{
    if(!Array.isArray(ids)||!ids.length||ids.some(id=>typeof id!=='string'))throw new Error(this.tr('Выберите тесты','Select tests'));
    const byId=new Map(this.records.map(record=>[record.id,record]));
    return [...new Set(ids)].map(id=>{const record=byId.get(id);if(!record)throw new Error(this.tr('Тест вне текущей проверки','Test is outside the current check'));return record;});
  }
  async runRepository(options:DiagnosticRunOptions):Promise<RepositoryDiagnosticReport>{
    if(this.mode!=='repository')throw new Error(this.tr('Выберите весь репозиторий.','Select the whole repository.'));
    return this.operation('load',async token=>{
      this.assertSaved();
      this.resetResults();this.freshness.refreshInputs();this.pendingChanges.clear();this.repositoryReport=undefined;this.repositoryPreview=undefined;
      this.checks=categoriesFromLegacyOptions(options);this.repositoryOptions=options;
      const service=this.repositoryService??=new RepositoryDiagnostics(this.config,this.root);
      const records:TestResultRecord[]=[];
      const report=await service.scan({...options,onProgress:message=>{
        this.updateProgress({phase:'load',message});
        options.onProgress?.(message);
      }},token,record=>records.push(record));
      if(this.disposed)return report;
      this.bindRepositoryReport(report,records);
      this.freshness.completeRun();
      if(!token.isCancellationRequested)this.updateProgress({phase:'done',message:report.completed?
        this.tr('Проверка завершена','Check completed'):this.tr('Проверка завершена частично','Check incomplete')});
      return report;
    });
  }
  hasRepositoryReport():boolean{return this.mode==='repository'&&!!this.repositoryReport;}
  installRepositoryCheck({service,report,options,records}:SavedRepositoryCheck):void{
    if(this.busy||this.actionPending||this.mode!=='repository'||canonical(report.root)!==canonical(this.root))
      throw new Error(diagnosticsText(vscode.env.language,'busy'));
    this.resetResults();this.repositoryService=service;this.repositoryOptions=options;
    this.checks=categoriesFromLegacyOptions(options);this.bindRepositoryReport(report,records);this.freshness.completeRun();
    this.publish();
  }
  private bindRepositoryReport(report:RepositoryDiagnosticReport,recorded:readonly TestResultRecord[]):void{
    this.repositoryReport=report;
    if(!report.sdkRequested){this.records=[];return;}
    // Keep this scan's entries even if another editor or MCP invocation has
    // since published a different result under the same test ID.
    const replays=new Map(report.replays.map(replay=>[canonical(replay.testPath),replay]));
    const matches=new Map<string,TestResultRecord>();
    for(const record of [...this.projectStore.list(this.root),...recorded]){
      const key=canonical(record.test.testPath),replay=replays.get(key);
      if(replay?.artifactPath&&replay.artifactHash&&record.artifact?.hash===replay.artifactHash&&
        canonical(record.artifact.path)===canonical(replay.artifactPath)&&canonical(record.root)===canonical(report.root)&&
        canonical(record.test.rulePath)===canonical(replay.rulePath)&&record.test.kind===replay.kind&&
        record.result.status===replay.status&&record.result.inputHash===replay.inputHash)matches.set(key,record);
    }
    this.records=[...matches.values()].sort((left,right)=>left.test.rulePath.localeCompare(right.test.rulePath)||
      left.test.kind.localeCompare(right.test.kind)||left.test.number-right.test.number);
  }
  private scopedFindings():RepositoryDiagnosticFinding[]{
    const findings:RepositoryDiagnosticFinding[]=[...(this.run?.findings??[])];
    for(const record of this.records){
      if(record.accepted)continue;
      for(const problem of this.localizationProblems[record.id]??[]){
        const common={code:'localization-'+problem.status,severity:problem.severity,path:record.test.rulePath,
          testPath:record.test.testPath,language:problem.language,localizationId:problem.localizationId,message:problem.message};
        if(!problem.events.length)findings.push(common);
        for(const event of problem.events)findings.push({...common,eventIndex:event.eventIndex,
          renderedText:event.renderedText,missingFields:event.missingFields});
      }
    }
    return findings;
  }
  private repositoryFindings():RepositoryDiagnosticReport['findings']{
    return this.repositoryReport?visibleRepositoryFindings(this.repositoryReport.findings,this.records):[];
  }
  async runRepositoryAction(type:string,sources?:string[]):Promise<unknown>{
    if(this.busy||this.actionPending)throw new Error(diagnosticsText(vscode.env.language,'busy'));
    this.actionPending=true;
    try { return await this.repositoryAction(type,sources); }
    finally { this.actionPending=false;this.publish();this.scheduleFreshness(); }
  }
  async repositoryAction(type:string, sources?:string[], index?:number):Promise<unknown>{
    const report=this.repositoryReport;
    const service=this.repositoryService;
    const preview=this.repositoryPreview;
    if(type==='repository-capture'){
      const selected=sources?.length?sources:this.mode==='affected'?this.items.map(item=>item.sourcePath):undefined;
      const root=this.root;
      return this.operation('preview',async token=>{
        const candidates=selected??(await vscode.window.showOpenDialog({canSelectMany:true,canSelectFiles:true,
          defaultUri:vscode.Uri.file(root),filters:{XP:['xp','co','en','agr','flt','tl']}}))?.map(uri=>uri.fsPath);
        if(!candidates?.length||token.isCancellationRequested)return;
        const files=await resolveContentCheckPaths(root,candidates,this.ru);
        if(files.some(file=>file.directory))throw new Error(this.tr('Выберите файлы правил.','Choose rule files.'));
        this.assertSaved();
        const capture=service??(this.repositoryService??=new RepositoryDiagnostics(this.config,root));
        this.repositoryPreview=undefined;
        const result=await capture.captureBaseline(files.map(file=>file.path),token,message=>this.updateProgress({phase:'preview',message}));
        if(!this.disposed&&!token.isCancellationRequested)
          void vscode.window.showInformationMessage(diagnosticsText(vscode.env.language,'captured',result));
        return result;
      });
    }
    if(type==='repository-export'&&report?.reportPath){
      await vscode.window.showTextDocument(vscode.Uri.file(report.reportPath));return;
    }
    if(type==='repository-results'&&report?.sdkRequested){
      const records=this.records.filter(record=>this.store.get(record.id)===record);
      if(!records.length)return;
      return vscode.commands.executeCommand('xp.tests.results',undefined,{root:this.root,testPaths:records.map(record=>record.test.testPath)});
    }
    if(type==='repository-preview'&&report?.sdkRequested&&report.completed&&service){
      await this.offerSave();
      return this.operation('preview',async token=>{
        this.assertSaved();this.repositoryPreview=undefined;
        const plan=await service.previewConflicts(token);
        if(!this.disposed&&!token.isCancellationRequested)this.repositoryPreview=plan;
        return plan;
      });
    }
    if(type==='repository-diff'&&Number.isInteger(index)&&preview){
      const change=preview.plan.changes[index];
      if(!change)return;
      const proposed=await this.readOnlyDocuments.open(path.basename(change.path),change.after,
        change.kind==='scenario-input'?'test':'json',change.path);
      if(!this.disposed&&this.repositoryPreview===preview&&proposed)
        await vscode.commands.executeCommand('vscode.diff',vscode.Uri.file(change.path),proposed.uri);
      return;
    }
    if(type==='repository-apply'&&service&&preview?.validation.pass&&preview.plan.changes.length){
      const confirm=diagnosticsText(vscode.env.language,'confirm');
      const result=await this.operation('apply',async token=>{
        const answer=await vscode.window.showWarningMessage(
          diagnosticsText(vscode.env.language,'confirmApply',preview.plan.changes.length),{modal:true},confirm);
        if(answer!==confirm||this.disposed||token.isCancellationRequested)return;
        this.assertSaved();
        const applied=await service.apply(preview.plan,token);
        this.repositoryPreview=undefined;
        return applied;
      });
      if(result&&!this.disposed){
        const options=this.repositoryOptions;
        this.repositoryReport=undefined;this.resetResults();
        if(options)await this.runRepository(options);
        void vscode.window.showInformationMessage(diagnosticsText(vscode.env.language,'applied',result.applied,result.journalPath));
      }
      return result;
    }
    throw new Error(diagnosticsText(vscode.env.language,'scanFirst'));
  }
  private async setManualPaths(message:ContentCheckMessage):Promise<void>{
    let paths:string[];
    if(message.type==='scope-pick-files'||message.type==='scope-pick-folders'){
      const folders=message.type==='scope-pick-folders';
      const selected=await vscode.window.showOpenDialog({canSelectMany:true,canSelectFiles:!folders,canSelectFolders:folders,
        defaultUri:vscode.Uri.file(this.root)});
      if(!selected?.length||this.disposed)return;
      paths=[...this.sources,...selected.map(uri=>uri.fsPath)];
    }else if(message.type==='scope-remove-path'){
      if(!Number.isInteger(message.index)||!this.sources[message.index])return;
      paths=this.sources.filter((_,index)=>index!==message.index);
    }else{
      if(typeof message.paths!=='string')return;
      paths=[...this.sources,...message.paths.split(/\r?\n/).map((file:string)=>file.trim()).filter(Boolean)];
    }
    const next=await resolveContentCheckPaths(this.root,paths,this.ru);
    if(this.disposed)return;
    const previous=this.sources;
    const items=this.items;
    const previousScope=this.manualScope;
    const updated=next.map(file=>file.path);
    if(updated.length===previous.length&&updated.every((file,index)=>contentCheckPathKey(file)===contentCheckPathKey(previous[index]))){
      this.error='';return;
    }
    this.sources=updated;
    try {
      if(this.sources.length){
        await this.reload();
        if(this.progress?.phase==='cancelled'){this.sources=previous;this.items=items;this.manualScope=previousScope;return;}
      }else {this.items=[];this.manualScope=undefined;}
    }catch(error){this.sources=previous;this.items=items;this.manualScope=previousScope;throw error;}
    this.scopeRevision++;this.resetResults();
  }
  private async runSelected(message:ContentCheckMessage):Promise<void>{
    if(this.mode==='mr'&&(!this.comparisonReady||!this.comparison?.loaded||!this.branchSnapshot||
      (this.comparison.sourceMode==='local'?!this.localComparison:this.comparison.sourceRef!==this.branchSnapshot.sourceRef)||
      this.comparison.targetRef!==this.branchSnapshot.targetRef))throw new Error(this.tr('Сначала загрузите сравнение веток.','Load the branch comparison first.'));
    if(!Array.isArray(message.ids)||!message.ids.length)throw new Error(this.tr('Выберите контент','Select content'));
    const mode=message.mode==='using'?'using':'own';
    const checks=parseDiagnosticCheckCategories(message.checks);
    if(!checks)throw new Error(this.tr('Выберите хотя бы одну категорию проверки.','Select at least one check category.'));
    const categories=diagnosticCategoryOptions(checks);
    await this.operation('load',async token=>{
      const ids=new Set(message.ids);
      this.assertSaved();this.pendingChanges.clear();await this.refresh(token,true,{ids,mode,checkStructure:categories.checkStructure,testKinds:categories.testKinds});if(token.isCancellationRequested)return;
      const selected=this.items.filter(item=>ids.has(item.id)&&item.exists&&(mode==='own'||item.relatedEligible));
      if(selected.length!==ids.size)throw new Error(this.tr('Выбранный контент изменился. Обновите список.','Selected content changed. Refresh the list.'));
      this.selectionMode=mode;this.checks=checks;this.runId++;this.preview=undefined;this.records=[];this.run=undefined;
      this.localizationProblems={};this.localizationUnavailable={};this.localizationSkipped={};
      this.freshness.resetResults();this.freshness.refreshInputs();
      this.localizationsRequested=categories.runSdk&&message.localizations===true&&
        (mode==='using'||selected.some(item=>item.kind==='normalization'||item.kind==='correlation'));
      const runItems=this.mode==='mr'?selected.map(item=>({...item,sourcePath:path.join(this.reviewRoot(),item.relativePath),
        paths:item.paths.map(file=>path.join(this.reviewRoot(),path.relative(this.root,file))),
        previousPath:item.previousPath?path.join(this.reviewRoot(),path.relative(this.root,item.previousPath)):undefined})):selected;
      const prior=this.mode==='mr'&&mode==='using'?await readGitComparisonSources(this.root,this.branchSnapshot,
        selected.map(item=>item.previousPath||item.sourcePath),'base',token):undefined;
      const options=this.mode==='mr'?{...categories,readPreviousSource:async(current:string,previous?:string)=>{
        const file=path.join(this.root,path.relative(this.reviewRoot(),previous||current)),value=prior?.get(canonical(file));
        if(value instanceof Error)throw value;return value;
      }}:categories;
      const run=await runContentChangeTests(this.runConfig(),this.inventory,runItems,mode,'all',token,value=>this.updateProgress(value),options,
        this.gitSnapshot?.headRevision);
      if(run.cancelled)this.cancellation?.cancel();
      if(!token.isCancellationRequested&&this.localizationsRequested)await this.assertReviewCurrent();
      // Localization emits progress callbacks. Keep its SDK records staged so
      // those callbacks cannot expose PASS before the final revision fence.
      let localizationError:Error;
      try{
        if(this.localizationsRequested&&!token.isCancellationRequested)await this.checkLocalizations(token,run.records);
      }catch(error){localizationError=error;}
      if(this.disposed)return;
      // Even a cancelled localization may retain completed SDK records. Validate
      // them after its children drain; this fence starts Git reads only, not SDK.
      try{
        await this.assertReviewCurrent();
      }
      catch(error){
        const failures=[...run.warnings];
        if(localizationError&&!(localizationError instanceof OperationCanceledException)&&!(localizationError instanceof vscode.CancellationError))
          failures.push(localizationError.message);
        if(failures.length)throw new Error([...failures,error instanceof GitInventoryChangedError?this.tr(
          'HEAD, индекс или список изменений Git изменились во время чтения. Обновите список и повторите проверку.',error.message):error.message].join('\n'));
        throw error;
      }
      this.run=run;
      this.records=this.run.records;this.run.cancelled||=token.isCancellationRequested;this.freshness.completeRun();
      if(this.run.warnings.length)this.error=this.run.warnings.join('\n');
      if(localizationError)throw localizationError;
    });
  }
  private async checkLocalizations(token:vscode.CancellationToken,selected=this.records):Promise<void>{
    const groups=new Map<string,TestResultRecord[]>();
    for(const record of selected){
      delete this.localizationProblems[record.id];
      delete this.localizationSkipped[record.id];delete this.localizationUnavailable[record.id];
      if(!/\.(xp|co)$/i.test(record.test.rulePath)){
        this.localizationUnavailable[record.id]=this.tr('Этот тип контента не формирует локализуемых событий.','This content type has no event localization.');
        continue;
      }
      if(!['passed','failed'].includes(record.result.status)){
        this.localizationSkipped[record.id]=this.tr('Тест не вернул результат для локализации.','The test returned no result for localization.');
        continue;
      }
      groups.set(record.test.rulePath,[...groups.get(record.test.rulePath)||[],record]);
      this.localizationSkipped[record.id]=this.tr('Проверка локализации не завершена.','The localization check did not finish.');
    }
    if(!groups.size)return;
    const output=diagnosticOutputDirectory(this.runConfig(),this.reviewRoot(),'change-tests','localizations',String(Date.now()));
    const scoped=createDiagnosticConfiguration(this.runConfig(),this.reviewRoot(),output,token);
    let completed=0;
    for(const [rule,records]of groups){
      if(token.isCancellationRequested)break;
      this.updateProgress({phase:'localization',message:this.relative(rule),completed,total:groups.size});
      let inputs:Awaited<ReturnType<typeof localizationOwnerInputs>>;
      let inspection:Awaited<ReturnType<typeof inspectLocalization>>;
      try{
        const name=declaredRuleName(await fs.promises.readFile(rule,'utf8'));
        // Localize only the selected owner's events. Unit inputs may supply the
        // receiver the SDK envelope would normally provide.
        inputs=(await Promise.all(records.map(async record=>localizationOwnerInputs(rule,name,record.test.testPath,
          record.test.kind==='normalization'?(await withTestReceiverContextFromFile(record.result.actualEvents,record.test.rawPath)).events
            :record.result.actualEvents)))).flat();
        inspection=inputs.length?await inspectLocalization(scoped,path.dirname(rule),inputs,token):{diagnostics:[],issues:[],coverage:[]};
      }catch(error){
        if(token.isCancellationRequested||error instanceof OperationCanceledException||error instanceof vscode.CancellationError){
          this.cancellation?.cancel();
          break;
        }
        for(const record of records){
          delete this.localizationSkipped[record.id];
          this.localizationProblems[record.id]=[{status:'sdk-error',severity:'error',eventIndexes:[],events:[],
            message:localizeDiagnosticFindingMessage({code:'localization-sdk-error',message:error.message},vscode.env.language)}];
        }
        completed++;
        continue;
      }
      if(token.isCancellationRequested){
        for(const record of records)this.localizationSkipped[record.id]=this.tr('Проверка локализации отменена.','The localization check was cancelled.');
        break;
      }
      for(const record of records){
        if(!inputs.some(input=>canonical(input.testPath)===canonical(record.test.testPath))){
          const note=noOwnerLocalizationProblem(vscode.env.language);
          this.localizationSkipped[record.id]=note.message;continue;
        }
        const diagnostics=inspection.diagnostics.filter(value=>canonical(value.testPath)===canonical(record.test.testPath));
        const contextualEvents=new Set<number>();
        if(record.test.kind==='normalization'&&record.test.rawPath&&diagnostics.some(value=>value.status==='selected'&&value.missingFields?.length)){
          let raw:string|undefined;try{raw=await fs.promises.readFile(record.test.rawPath,'utf8');}catch{}
          if(raw!==undefined)for(const value of diagnostics){
            const actual=record.result.actualEvents[value.eventIndex];
            if(actual&&isMissingEtwTestContext(value.missingFields,actual,{kind:record.test.kind,inputHash:record.result.inputHash},raw))
              contextualEvents.add(value.eventIndex);
          }
        }
        if(token.isCancellationRequested){
          this.localizationSkipped[record.id]=this.tr('Проверка локализации отменена.','The localization check was cancelled.');
          break;
        }
        const details=summarizeLocalizationProblems(diagnostics,inspection.issues,vscode.env.language,contextualEvents);
        delete this.localizationSkipped[record.id];
        if(details.length)this.localizationProblems[record.id]=details;
      }
      completed++;
      if(!token.isCancellationRequested)this.updateProgress({phase:'localization',message:this.relative(rule),completed,total:groups.size});
    }
  }
  private async prepare(ids:unknown):Promise<void>{
    const records=this.selected(ids);
    if(records.some(record=>isAggregateWarning(record.presentation)))throw new Error(this.tr(
      'Если отсутствует только составной хеш, замена ожиданий недоступна.',
      'Expectations cannot be replaced when only the combined hash is missing.'));
    if(records.some(record=>record.result.status!=='failed'&&record.presentation?.kind!=='warning'))throw new Error(this.tr(
      'Выберите несовпадения ожиданий или новые поля','Select expectation mismatches or new fields'));
    await this.operation('preview',async token=>{
      this.assertVisibleResultsCurrent(records);this.assertSaved();this.preview=undefined;
      await this.assertReviewCurrent();
      this.updateProgress({phase:'preview',message:this.tr('Проверка актуальности результатов…','Checking result freshness…')});
      const source=await this.store.currentSource(this.reviewRoot());
      if(token.isCancellationRequested)return;
      const candidates=await Promise.all(records.map(async record=>({id:record.id,test:record.test,result:await this.store.loadResult(record),
        assertFresh:async()=>{if(token.isCancellationRequested)throw new vscode.CancellationError();await this.store.assertFresh(record,source);}})));
      const plan=await previewBatchExpectationUpdates(candidates,{repositoryRoot:this.reviewRoot()});
      if(source!==await this.store.currentSource(this.reviewRoot()))throw new Error(this.tr('Исходные файлы изменились после запуска тестов','Source files changed after the test run'));
      await this.assertReviewCurrent();
      this.preview=plan;this.previewSource=source;this.workingPreview=undefined;this.workingPreviewBranch=undefined;this.applyBlocked='';
      if(this.immutableComparison()){
        try{
          this.workingPreviewBranch=await this.assertMrWritable();
          this.workingPreview=await previewMrExpectationUpdates(plan,candidates,this.root,candidate=>{
            const map=(file:string)=>file?path.join(this.root,path.relative(this.reviewRoot(),file)):undefined;
            const test={...candidate.test,rulePath:map(candidate.test.rulePath),testPath:map(candidate.test.testPath),
              expectationPath:map(candidate.test.expectationPath),rawPath:map(candidate.test.rawPath)};
            return{...candidate,test,result:{...candidate.result,rulePath:test.rulePath,testPath:test.testPath},
              assertFresh:async()=>{
                await candidate.assertFresh();await this.assertMrWritable();
                for(const file of [test.rulePath,test.rawPath,test.expectationPath].filter(Boolean)){
                  const expected=this.mrAppliedFiles.get(canonical(file))??await readGitComparisonSource(this.root,this.branchSnapshot,file,'source');
                  const actual=await this.readReviewWorkingFile(file);
                  if(expected?.replace(/\r\n/g,'\n')!==actual?.replace(/\r\n/g,'\n'))throw new Error(this.tr(
                    'Рабочий файл отличается от проверенного снимка: ','Working file differs from the checked snapshot: ')+path.relative(this.root,file));
                }
              }};
          });
        }catch(error){this.applyBlocked=error.message;}
      }
    });
  }
  private async readReviewWorkingFile(file:string):Promise<string|undefined>{
    try{
      const stat=await fs.promises.lstat(file);
      if(!stat.isFile()||stat.isSymbolicLink()||stat.size>16*1024*1024)throw new Error('Working file is linked, non-regular or too large.');
      const bytes=await fs.promises.readFile(file),text=bytes.toString('utf8');
      if(!Buffer.from(text,'utf8').equals(bytes))throw new Error(this.tr(
        'Рабочий файл содержит некорректный UTF-8. Проверьте его исходные байты перед заменой ожиданий.',
        'Working file is not valid UTF-8. Review its original bytes before replacing expectations.'));
      return text;
    }catch(error){if(error.code==='ENOENT')return undefined;throw error;}
  }
  /** A checked version is a named read-only document, never a new unsaved source file. */
  private async openReviewedFile(file:string,language:string):Promise<vscode.TextDocument|undefined>{
    if(this.disposed)return;
    const revision=this.scopeRevision,root=this.reviewRoot();
    if(!isWithinDirectory(root,file))throw new Error('File is outside this review.');
    const openProject=async(source:string)=>{
      await resolveContentCheckPaths(root,[source],this.ru);
      if(this.disposed||this.scopeRevision!==revision)return;
      const document=await vscode.workspace.openTextDocument(vscode.Uri.file(source));
      return this.disposed||this.scopeRevision!==revision?undefined:document;
    };
    if(!this.immutableComparison())return openProject(file);
    const working=path.join(this.root,path.relative(this.reviewRoot(),file));
    const checked=await this.readReviewWorkingFile(file);
    if(this.disposed||this.scopeRevision!==revision)return;
    if(checked===undefined)throw new Error(this.tr('Проверенный файл больше недоступен. Повторите проверку.','The checked file is no longer available. Run the check again.'));
    return this.openCheckedProjectFile(working,checked,language);
  }
  private async openCheckedProjectFile(working:string,checked:string,language:string):Promise<vscode.TextDocument|undefined>{
    const openProject=async()=>{const document=await vscode.workspace.openTextDocument(vscode.Uri.file(working));return this.disposed?undefined:document;};
    const current=await this.readReviewWorkingFile(working);
    if(this.disposed)return;
    const dirty=vscode.workspace.textDocuments.find(document=>document.uri.scheme==='file'&&canonical(document.uri.fsPath)===canonical(working)&&document.isDirty);
    if(current!==undefined){
      if((dirty?.getText()??current).replace(/\r\n/g,'\n')===checked.replace(/\r\n/g,'\n'))return openProject();
      const project=this.tr('Открыть файл проекта','Open project file'),snapshot=this.tr('Открыть проверенную версию','Open checked version');
      const answer=await vscode.window.showWarningMessage(this.tr(
        'Файл проекта отличается от версии, проверенной в MR. Какой файл открыть?',
        'The project file differs from the version checked in the MR. Which file do you want to open?'),project,snapshot);
      if(this.disposed)return;
      if(answer===project)return openProject();
      if(answer!==snapshot)return;
    }
    if(this.disposed)return;
    return this.readOnlyDocuments.open(path.relative(this.root,working),checked,language,this.branchSnapshot?.sourceCommit);
  }
  private async assertMrWritable():Promise<string>{
    await assertGitBranchComparisonCurrent(this.root,this.branchSnapshot);
    const listing=await listGitBranchRefs(this.root);
    const branch=writableSourceBranch(listing,this.branchSnapshot);
    if(!branch||this.workingPreviewBranch&&branch!==this.workingPreviewBranch)throw new Error(this.tr(
      'Для сохранения ожиданий откройте исходную ветку MR и повторите предпросмотр. Проверка снимка доступна без переключения.',
      'To save expectations, open the MR source branch and preview again. Snapshot checks do not require switching.'));
    const changes=await readGitChanges(this.root);
    for(const change of changes){
      const key=canonical(change.path),expected=this.mrAppliedFiles.get(key),pending=this.mrPendingFiles?.get(key);
      const actual=await this.readReviewWorkingFile(change.path);
      if(change.previousPath||!(expected!==undefined&&actual===expected||pending&&(actual===pending.before||actual===pending.after)))throw new Error(this.tr(
        'Перед сохранением MR-ожиданий сохраните или отмените посторонние рабочие изменения. Ничего не перезаписано.',
        'Before saving MR expectations, save or resolve other working-tree changes. Nothing was overwritten.'));
    }
    this.assertSaved(this.root);
    return branch;
  }
  private async assertExpectedWriteSnapshot(baseline:GitChangeSnapshot,changes:readonly {filePath:string;before:string;after:string}[]):Promise<GitChangeSnapshot>{
    const current=await readGitChangeSnapshot(this.root,{includeHeadFiles:false});
    const allowed=new Map(changes.map(change=>[canonical(change.filePath),change]));
    const outside=(snapshot:GitChangeSnapshot)=>snapshot.changes.filter(change=>!allowed.has(canonical(change.path)));
    if(current.headRevision!==baseline.headRevision||baseline.indexFingerprint!==undefined&&current.indexFingerprint!==baseline.indexFingerprint||
      JSON.stringify(outside(current))!==JSON.stringify(outside(baseline)))throw new GitInventoryChangedError();
    for(const change of changes){
      const actual=await this.readReviewWorkingFile(change.filePath);
      if(actual!==change.before&&actual!==change.after)throw new GitInventoryChangedError();
    }
    return{...current,headFiles:baseline.headFiles};
  }
  private async retry(records:TestResultRecord[],token:vscode.CancellationToken):Promise<void>{
    this.assertSaved();
    const ids=new Set(records.map(record=>record.id));
    const assertCurrent=()=>this.assertReviewCurrent();
    await assertCurrent();
    let failure:Error;
    try {
      await runSavedTestResults(this.runConfig(),this.reviewRoot(),records.map(record=>record.test),{token,exactTestSelection:true,source:'diagnostics',
        onProgress:message=>this.updateProgress({phase:'tests',message})});
    }catch(error){failure=error;}
    const changed=new Map(this.store.list(this.reviewRoot()).filter(record=>ids.has(record.id)).map(record=>[record.id,record]));
    const staged=this.records.map(record=>changed.get(record.id)||record);
    if(!this.localizationsRequested)for(const id of changed.keys()){
        delete this.localizationProblems[id];
    }
    try{if(this.localizationsRequested&&!token.isCancellationRequested)
      await this.checkLocalizations(token,staged.filter(record=>ids.has(record.id)));}
    catch(error){failure??=error;}
    if(this.disposed)return;
    try{await assertCurrent();}
    catch(error){
      if(failure&&!(failure instanceof OperationCanceledException)&&!(failure instanceof vscode.CancellationError))
        throw new Error(failure.message+'\n'+error.message);
      throw error;
    }
    this.records=staged;if(this.run)this.run.records=this.records;
    if(failure)throw failure;
  }
  private async apply(ids:unknown,check=false):Promise<void>{
    const selected=this.selected(ids),plan=this.preview;
    this.assertVisibleResultsCurrent(selected);
    if(!plan||selected.some(record=>!plan.changes.some(change=>change.id===record.id)))throw new Error(this.tr('Повторите предпросмотр','Open the preview again'));
    const confirm=check?this.tr('Заменить и проверить','Replace and check'):this.tr('Заменить ожидания','Replace expectations');
    const prompt=check?this.tr('Заменить ожидания выбранных тестов и повторить их запуск?','Replace the expectations of selected tests and rerun them?'):
      this.tr('Заменить ожидания выбранных тестов без повторного запуска?','Replace the expectations of selected tests without rerunning them?');
    const answer=await vscode.window.showWarningMessage(prompt,{modal:true},confirm);
    if(answer!==confirm)return;if(this.preview!==plan)throw new Error(this.tr('Предпросмотр устарел','Preview is stale'));
    await this.operation('apply',async token=>{
      this.assertVisibleResultsCurrent(selected);this.assertSaved();if(token.isCancellationRequested)return;
      const assertFresh=async()=>{if(this.previewSource!==await this.store.currentSource(this.reviewRoot()))throw new Error(this.tr('Исходные файлы изменились','Sources changed'));};
      if(this.immutableComparison()){
        if(this.applyBlocked||!this.workingPreview)throw new Error(this.applyBlocked||this.tr('Повторите предпросмотр','Open the preview again'));
        await this.assertMrWritable();const working=this.workingPreview;
        this.mrPendingFiles=new Map(working.changes.filter(change=>selected.some(record=>record.id===change.id))
          .map(change=>[canonical(change.filePath),{before:change.before,after:change.after}]));
        try{await applyBatchExpectationUpdates(working,selected.map(record=>record.id),{
          outputDirectory:diagnosticOutputDirectory(this.config,this.root,'change-tests','mr-updates'),
          assertContextFresh:async()=>{await assertFresh();await this.assertMrWritable();}});}
        finally{this.mrPendingFiles=undefined;}
        for(const change of working.changes.filter(change=>selected.some(record=>record.id===change.id))){
          this.mrAppliedFiles.set(canonical(change.filePath),change.after);this.ownWrites.set(canonical(change.filePath),change.after);
        }
        // The working transaction owns the durable edit. Updating its isolated
        // check snapshot is a separate operation and must never roll it back.
        try{await applyBatchExpectationUpdates(plan,selected.map(record=>record.id),{
          outputDirectory:diagnosticOutputDirectory(this.config,this.root,'change-tests','mr-snapshot-updates'),assertContextFresh:assertFresh});}
        catch(error){this.store.markAccepted(selected.map(record=>record.id));this.preview=undefined;this.workingPreview=undefined;
          throw new Error(this.tr('Ожидания сохранены в рабочей ветке, но снимок проверки нужно загрузить заново: ',
            'Expectations were saved in the working branch, but the check snapshot must be reloaded: ')+error.message);}
      }else{
        const baseline=this.gitSnapshot,changes=plan.changes.filter(change=>selected.some(record=>record.id===change.id));
        await this.assertReviewCurrent();
        let advanced:GitChangeSnapshot;
        let advancedLocal:GitLocalComparisonSnapshot;
        const previousLocal=this.localComparison;
        await applyBatchExpectationUpdates(plan,selected.map(record=>record.id),{outputDirectory:diagnosticOutputDirectory(this.config,this.root,'change-tests','updates'),
          assertContextFresh:async()=>{
            await assertFresh();if(baseline)advanced=await this.assertExpectedWriteSnapshot(baseline,changes);
            if(previousLocal)advancedLocal=await assertGitLocalComparisonUnchangedExcept(this.root,previousLocal,changes.map(change=>change.filePath));
          }});
        if(advanced){
          this.gitSnapshot=advanced;
          // The last transactional callback validates exact before/after CAS
          // and all unrelated saved bytes before the shared writer commits.
          if(advancedLocal)this.localComparison=advancedLocal;
        }
        // Only the completed CAS-owned expectation edits may advance their
        // display identities. Never adopt other newly dirty saved files here.
        for(const change of changes){
          this.displayCache.capture(change.filePath,'source',change.after);this.ownWrites.set(canonical(change.filePath),change.after);
        }
        this.changeDetails=undefined;
      }
      this.store.markAccepted(selected.map(record=>record.id));this.preview=undefined;
      if(check&&!token.isCancellationRequested)await this.retry(selected,token);
      else this.updateProgress({phase:'done',message:this.tr('Ожидания сохранены. Для проверки повторите тесты.','Expectations saved. Rerun tests to verify them.')});
    });
  }
  private async receive(message:ContentCheckMessage):Promise<void>{
    if(!message||typeof message.type!=='string')return;
    if(message.type==='ready'){this.publish();return;}
    if(message.scopeRevision!==undefined&&message.scopeRevision!==this.scopeRevision){this.publish();return;}
    if(message.type==='cancel'){this.cancellation?.cancel();return;}
    if(resultActions.has(message.type)&&message.runId!==undefined&&message.runId!==this.runId){this.publish();return;}
    const readOnly=['diff','open','open-localization','details','raw-result','open-finding','change-detail','change-open-diff','change-open-file','scope-copy-path','scope-open','full-test',
      'repository-diff','repository-export','repository-results'].includes(message.type);
    if((this.busy||this.actionPending)&&!readOnly)
      throw new Error(this.tr('Дождитесь завершения текущей операции','Wait for the current operation to finish'));
    if(readOnly){await this.receiveAction(message);return;}
    this.error='';this.actionPending=true;this.publish();
    try { await this.receiveAction(message); }
    catch(error) {
      this.error=error.message;
      if(this.preview&&(message.type==='apply'||message.type==='apply-and-check'))this.applyBlocked=error.message;
      throw error;
    }
    finally { this.actionPending=false;this.publish();this.scheduleFreshness(); }
  }
  private async receiveAction(message:ContentCheckMessage):Promise<void>{
    if(message.type==='change-detail'||message.type==='change-open-diff'||message.type==='change-open-file'){
      await this.displayChange(message);return;
    }
    if(message.type==='scope'){
      const scope=message.scope;
      if(contentCheckScopes.includes(scope))await this.setScope(scope,this.root,[],'own',true);
      return;
    }
    if(message.type==='scope-open'&&this.mode==='affected'){
      const item=this.items.find(item=>item.id===message.id&&item.exists);
      if(!item)return;
      const file=item.sourcePath,revision=this.scopeRevision;
      if(message.tests&&['normalization','correlation'].includes(item.kind)){
        await resolveContentCheckPaths(this.root,[file],this.ru);
        const owner=await ContentTreeProvider.createContentElement(path.dirname(file));
        if(!this.disposed&&this.scopeRevision===revision&&owner?.getFilePath()&&canonical(owner.getFilePath())===canonical(file))
          await vscode.commands.executeCommand(item.kind==='normalization'?'ModularTestEditorView.showEditor':'IntegrationTestEditorView.showEditor',owner);
        return;
      }
      const document=await this.openReviewedFile(file,reviewDocumentLanguage(file));
      if(document&&!this.disposed&&this.scopeRevision===revision)await vscode.window.showTextDocument(document);
      return;
    }
    if(message.type==='scope-copy-path'&&this.mode==='affected'){
      const file=Number.isInteger(message.index)?this.sources[message.index]:undefined;
      if(file)await vscode.env.clipboard.writeText(path.relative(this.root,file));
      return;
    }
    if(this.mode==='affected'&&['scope-add-paths','scope-pick-files','scope-pick-folders','scope-remove-path'].includes(message.type)){
      await this.setManualPaths(message);return;
    }
    if(['repository-capture','repository-apply','repository-preview','repository-diff','repository-export','repository-results'].includes(message.type)){
      let sources:string[]|undefined;
      if(message.type==='repository-capture'&&this.mode==='affected'){
        const ids=new Set(Array.isArray(message.ids)?message.ids:[]);
        sources=this.items.filter(item=>item.exists&&ids.has(item.id)).map(item=>item.sourcePath);
        if(!sources.length||sources.length!==ids.size)throw new Error(this.tr('Выберите контент','Select content'));
      }
      await this.repositoryAction(message.type,sources,message.index);return;
    }
    if(message.type==='branch-current'&&this.mode==='mr'){
      await this.operation('load',async()=>{
        const listing=await listGitBranchRefs(this.root),current=listing.currentBranch?'refs/heads/'+listing.currentBranch:listing.headCommit;
        if(!current)throw new Error(this.tr('Текущая ветка отсутствует.','There is no current branch.'));
        await this.reloadComparisonRefs();
        this.comparison[message.side==='target'?'targetRef':'sourceRef']=current;
        this.comparison.loaded=false;this.publish();
      });return;
    }
    if(message.type==='branch-fetch'&&this.mode==='mr'){
      await this.operation('load',async()=>{
        const listing=await listGitBranchRefs(this.root);
        if(!listing.remotes.length)throw new Error(this.tr('В репозитории не настроен удаленный репозиторий.','No remote repository is configured.'));
        const remote=listing.remotes.length===1?listing.remotes[0]:await vscode.window.showQuickPick(listing.remotes,
          {placeHolder:this.tr('Выберите удаленный репозиторий для git fetch','Select a remote repository for git fetch')});
        if(!remote)return;await fetchGitBranchRefs(this.root,remote);await this.reloadComparisonRefs();
      });return;
    }
    if(message.type==='branch-load'&&this.mode==='mr'){
      await this.loadComparison(String(message.sourceRef||''),String(message.targetRef||''),message.sourceMode==='local'?'local':'branch');return;
    }
    if(message.type==='reload'){await this.reload(message.refsOnly===true);return;}
    if(['run','preview','apply','apply-and-check','retry'].includes(message.type))
      await this.offerSave(message.type==='apply'||message.type==='apply-and-check');
    if(message.type==='run'){
      if(this.mode!=='repository'){await this.runSelected(message);return;}
      const checks=parseDiagnosticCheckCategories(message.checks);
      if(!checks)throw new Error(diagnosticsText(vscode.env.language,'selectChecks'));
      const options=diagnosticCategoryOptions(checks);
      await this.runRepository({...options,testKinds:!options.runSdk||options.testKinds.length===3?undefined:options.testKinds,
        localizations:options.runSdk&&message.localizations===true});
      return;
    }
    if(message.type==='clear'){
      this.resetResults();this.repositoryReport=undefined;this.repositoryPreview=undefined;this.repositoryOptions=undefined;
      this.repositoryService=undefined;this.publish();return;
    }
    if(message.type==='preview'){await this.prepare(message.ids);return;}
    if(message.type==='apply'){await this.apply(message.ids);return;}
    if(message.type==='apply-and-check'){await this.apply(message.ids,true);return;}
    if(message.type==='retry'){
      if(this.mode==='repository'){
        if(this.repositoryOptions)await this.runRepository(this.repositoryOptions);
        return;
      }
      const records=Array.isArray(message.ids)&&message.ids.length?this.selected(message.ids):this.records.filter(record=>record.accepted||['failed','error','cancelled'].includes(reportedStatus(record)));
      if(records.length)await this.operation('tests',token=>this.retry(records,token));return;
    }
    if(message.type==='diff'){
      const change=this.preview?.changes.find(value=>value.id===message.id);if(!change)throw new Error('Preview changed');
      const preview=this.preview,language=reviewDocumentLanguage(change.filePath);
      const [before,after]=await Promise.all([
        this.readOnlyDocuments.open('Expected/'+path.basename(change.filePath),change.before,language,change.filePath),
        this.readOnlyDocuments.open('Actual/'+path.basename(change.filePath),change.after,language,change.filePath)]);
      if(!this.disposed&&this.preview===preview&&before&&after)
        await vscode.commands.executeCommand('vscode.diff',before.uri,after.uri,path.basename(change.filePath));return;
    }
    if(message.type==='open'){
      const record=this.selected([message.id])[0],file=message.rule?record.test.rulePath:record.test.testPath;
      const document=await this.openReviewedFile(file,reviewDocumentLanguage(file));
      if(document&&!this.disposed)await vscode.window.showTextDocument(document);return;
    }
    if(message.type==='open-localization'){
      const record=this.selected([message.id])[0];
      const file=path.join(path.dirname(record.test.rulePath),'metainfo.yaml');
      if(!isWithinDirectory(this.reviewRoot(),file))return;
      const document=await this.openReviewedFile(file,'yaml');if(!document||this.disposed)return;
      const match=/^EventDescriptions[\t ]*:/m.exec(document.getText());
      const selection=match?new vscode.Range(document.positionAt(match.index),document.positionAt(match.index+match[0].length)):undefined;
      await vscode.window.showTextDocument(document,{selection});return;
    }
    if(message.type==='full-test'){
      const record=this.selected([message.id])[0],change=message.preview===true?this.preview?.changes.find(value=>value.id===record.id):undefined;
      const runId=this.runId,scopeRevision=this.scopeRevision,preview=this.preview,file=change?.filePath||record.test.testPath;
      if(message.preview===true&&!change)return;
      const source=change?change.after:(await this.openReviewedFile(file,reviewDocumentLanguage(file)))?.getText();
      if(source!==undefined&&!this.disposed&&this.runId===runId&&this.scopeRevision===scopeRevision&&(!change||this.preview===preview))
        void this.panel?.webview.postMessage({type:'full-test',scopeRevision,runId,file:this.relative(file),source,requestId:message.requestId});
      return;
    }
    if(message.type==='details'||message.type==='raw-result'){
      const record=this.selected([message.id])[0];
      if(message.type==='raw-result'||this.immutableComparison()||this.mode==='repository'&&this.store.get(record.id)!==record){
        const runId=this.runId;
        const result=await this.store.loadResult(record);if(this.disposed||this.runId!==runId)return;
        const document=await this.readOnlyDocuments.open(path.basename(record.test.rulePath)+'-'+record.test.number+'-result.json',JSON.stringify(result,null,2),'json',record.id);
        if(document&&!this.disposed&&this.runId===runId)await vscode.window.showTextDocument(document);return;
      }
      await vscode.commands.executeCommand('xp.tests.results',vscode.Uri.file(record.test.rulePath),
        {root:this.root,testPaths:this.records.map(record=>record.test.testPath),detailId:record.id});return;
    }
    if(message.type==='open-finding')await this.openFinding(message.id,message.target);
  }
  private async openFinding(id:unknown,target?:'source'|'test'|'criteria'):Promise<void>{
    const findings=this.run?this.scopedFindings():this.repositoryFindings();
    const runId=this.runId;
    const matchId=typeof id==='string'&&/^finding-(\d+)-(\d+)$/.exec(id);
    const index=matchId?Number(matchId[2]):-1;
    const finding=id===`finding-${runId}-${index}`?findings?.[index]:undefined;
    if(!finding)throw new Error(this.tr('Замечание вне текущей проверки','Finding is outside the current check'));
    const file=target==='test'?finding.testPath:target==='criteria'&&finding.code.startsWith('localization-')
      ?path.join(path.dirname(finding.path),'metainfo.yaml'):finding.path;
    if(!file)return;
    if(!isWithinDirectory(this.reviewRoot(),file))throw new Error(this.tr('Файл вне текущего репозитория','File is outside the current repository'));
    const document=await this.openReviewedFile(file,reviewDocumentLanguage(file));
    if(!document||this.disposed||this.runId!==runId)return;
    let selection:vscode.Range|undefined;
    if(target==='criteria'){
      const criteria=/^(?:EventDescriptions|"EventDescriptions"|'EventDescriptions')[\t ]*:/m.exec(document.getText());
      if(criteria)selection=new vscode.Range(document.positionAt(criteria.index),document.positionAt(criteria.index+criteria[0].length));
    }else if(target!=='test'){
      const line=finding.line,column=finding.column??0,length=finding.length??1;
      if(Number.isInteger(line)&&line>=0&&line<document.lineCount&&Number.isInteger(column)&&column>=0&&Number.isInteger(length)&&length>=0){
        const width=document.lineAt(line).text.length;
        if(column<=width)selection=new vscode.Range(line,column,line,Math.min(width,column+length));
      }
    }
    await vscode.window.showTextDocument(document,selection?{selection}:undefined);
  }
}
