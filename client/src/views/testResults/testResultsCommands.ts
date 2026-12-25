import { reportedStatus, isAggregateWarning } from '../../models/tests/aggregateHash';
import { executionHandle, ExecutionPathView, integrationExecutionReason } from '../integrationTests/executionPathView';
import type { IntegrationExecutionTrace } from '../../models/tests/integrationExecutionTrace';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { Configuration } from '../../models/configuration';
import { TestResultsStore, TestResultRecord } from '../../models/tests/testResultsStore';
import { runSavedTestResults, savedRuleTests, testRepositoryRoot } from '../../models/tests/testResultsRunner';
import { BatchExpectationPlan, previewBatchExpectationUpdates, applyBatchExpectationUpdates } from '../../models/tests/batchExpectationUpdates';
import { serializeJsonForInlineScript } from '../../helpers/inlineScriptJson';
import { compactTestResultFields, testResultsTexts, formatTestResultMessage, testResultNotes } from './testResultsTexts';
import { IndexedTestCase } from '../../models/diagnostics/repositoryIndex';
import { diagnosticOutputDirectory,isWithinDirectory } from '../../models/diagnostics/diagnosticsConfiguration';
import { summarizeTestResult, prettyTestResultCode } from '../../models/tests/testResultPresentation';
import {withContentActionTarget} from '../contentTree/contentActions';
import {ReadOnlyDocuments,reviewDocumentLanguage} from '../../helpers/readOnlyDocuments';
import {summarizeIntegrationExecution} from '../../models/tests/integrationExecutionTrace';
import {unsavedTestDependency} from '../../models/tests/testInputGuard';
import { createOutputPathFilter } from '../../helpers/outputPathFilter';
import { isPossibleContentDirectoryDeletion } from '../contentTree/contentDirectoryDeletion';
import { DockerToolRunner } from '../../tools/toolRunner';

const resultRootKey=(root?:string)=>root?(process.platform==='win32'?path.resolve(root).toLowerCase():path.resolve(root)):undefined;
const sameResultRoot=(left?:string,right?:string)=>resultRootKey(left)===resultRootKey(right);
const uniqueResultRoots=(roots:string[])=>[...new Map(roots.map(root=>[resultRootKey(root),root])).values()];

interface TestResultsMessage {
  type: string;
  root?: string;
  status?: string;
  search?: string;
  page?: number;
  ids?: unknown;
  id?: string;
  token?: unknown;
  rule?: boolean;
  allFields?: boolean;
  forceOpen?: boolean;
}

function itemPath(item: unknown, key: 'getFilePath' | 'getDirectoryPath'): string | undefined {
  if (!item || typeof item !== 'object') return;
  if (key === 'getFilePath' && 'fsPath' in item && typeof item.fsPath === 'string') return item.fsPath;
  const getter = key === 'getFilePath' && 'getFilePath' in item ? item.getFilePath
    : key === 'getDirectoryPath' && 'getDirectoryPath' in item ? item.getDirectoryPath : undefined;
  if (typeof getter !== 'function') return;
  const file: unknown = getter.call(item);
  return typeof file === 'string' ? file : undefined;
}

/** All test surfaces share this result list; actions always use backend-owned records. */
export class TestResultsCommands implements vscode.Disposable {
  private readonly store: TestResultsStore;
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly previewDocuments=new ReadOnlyDocuments();
  private panel?: vscode.WebviewPanel;
  private panelReady = false;
  private pendingDetail?: string;
  private detailRecord?: TestResultRecord;
  private detailTrace?: IntegrationExecutionTrace;
  private readonly executionPath = new ExecutionPathView();
  private detailEpoch = 0;
  private busy = false;
  private root?: string;
  private preview?: BatchExpectationPlan;
  private previewContext?: () => Promise<void>;
  private message = '';
  private lastRule?: string;
  private scopedTests?: Set<string>;
  private operationEpoch = 0;
  private updateTimer?: ReturnType<typeof setTimeout>;
  private readonly staleResults = new WeakSet<TestResultRecord>();
  private filter = { search: '', status: '', page: 0 };
  private cancellationToken?: vscode.CancellationToken;
  private errorMessage?: string;
  private readonly text = testResultsTexts(vscode.env.language);
  constructor(private readonly config: Configuration, context: vscode.ExtensionContext) {
    this.store = TestResultsStore.get(config);
    const register = <Args extends unknown[], Result>(name: string, action: (...args: Args) => Result) =>
      this.subscriptions.push(vscode.commands.registerCommand(name, withContentActionTarget(name,action)));
    register('xp.tests.results', async (item?: unknown, scope?: {root?: string; testPaths: string[]; detailId?: string; folderRun?: boolean}) => {
      if (scope?.folderRun && this.busy) { void vscode.window.showWarningMessage(this.text.busy); return; }
      const source = scope?.folderRun ? itemPath(item, 'getFilePath') : this.source(item);
      if (scope?.folderRun) this.lastRule = undefined;
      if (source && /\.(xp|co|en|agr)$/i.test(source)) this.lastRule = source;
      const root=scope?.root??this.itemRoot(item);
      const folder = item && typeof item === 'object' && 'isFolder' in item &&
        typeof item.isFolder === 'function' && item.isFolder() ? itemPath(item, 'getDirectoryPath') : undefined;
      const nextScope = scope ? new Set(scope.testPaths.map(file=>resultRootKey(file))) : folder?
        new Set(this.store.list(root).filter(record=>isWithinDirectory(folder,record.test.rulePath)).map(record=>resultRootKey(record.test.testPath))):undefined;
      this.setResultScope(nextScope);
      if (scope?.folderRun) {
        this.filter = { search: '', status: '', page: 0 };
        this.preview = this.previewContext = undefined;
        this.pendingDetail = this.detailRecord = undefined;
        this.detailTrace = undefined;
        this.executionPath.invalidate();
        this.detailEpoch++;
        this.message = nextScope.size ? '' : this.text.noNewResults;
        this.errorMessage = undefined;
      } else if (this.message === this.text.noNewResults) this.message = '';
      this.show(root);
      if (scope?.detailId) {
        if (this.panelReady) await this.receive({type:'details',id:scope.detailId,forceOpen:true});
        else this.pendingDetail = scope.detailId;
      }
    });
    register('xp.tests.previewExpectations', async(scope: {root: string; testPaths: string[]})=>{
      if(this.busy)throw new Error(this.text.busy);
      this.setResultScope(new Set(scope.testPaths.map(file=>resultRootKey(file))));
      this.preview = undefined;
      this.previewContext = undefined;
      this.filter={search:'',status:'',page:0};this.show(scope.root);
      const records=this.store.list(scope.root).filter(record=>!isAggregateWarning(record.presentation) && (record.result.status==='failed'||record.presentation?.kind==='warning') &&
        !record.accepted && this.scopedTests.has(resultRootKey(record.test.testPath)));
      if(!records.length){this.message=this.text.noUpdates;this.update();return;}
      await this.prepare(records.map(record=>record.id));
    });
    register('xp.tests.run', (item?: unknown, options?: { kind?: 'unit' | 'integration'; silent?: boolean }) =>
      this.runRule(item, options));
    register('xp.tests.rerunFailed', () => this.retry());
    this.subscriptions.push(this.store.onDidChange(() => {
      this.executionPath.invalidate();
      this.preview = undefined;
      this.previewContext = undefined;
      // New results supersede a previous action's error that is still shown.
      if (!this.busy && this.errorMessage !== undefined && this.message === this.errorMessage) this.message = '';
      this.errorMessage = undefined;
      this.update();
    }));
    this.watchWorkspace();
    context.subscriptions.push(this);
  }
  dispose(): void { this.executionPath.dispose(); clearTimeout(this.updateTimer); this.panel?.dispose(); this.previewDocuments.dispose(); for (const subscription of this.subscriptions) subscription.dispose(); }
  private source(item?: unknown): string | undefined {
    return typeof item === 'string' ? item : itemPath(item, 'getFilePath') ??
      vscode.window.activeTextEditor?.document.uri.fsPath;
  }
  private itemRoot(item?: unknown): string | undefined {
    try {
      const directory = itemPath(item, 'getDirectoryPath');
      if(directory)return fs.existsSync(path.join(directory,'packages'))?path.resolve(directory):testRepositoryRoot(path.join(directory,'_'));
      const file = this.source(item); return file ? testRepositoryRoot(file) : undefined;
    }
    catch { return undefined; }
  }

  private watchWorkspace(): void {
    const root = this.config.getKbFullPath();
    if (!root) return;
    const inOutput = createOutputPathFilter(this.config);
    const sources = /\.(xp|co|en|agr|tl|flt)$/i;
    const metadata = /(?:^|[\\/])metainfo\.ya?ml$/i;
    const testInput = /(?:^|[\\/])tests[\\/][^\\/]+\.(js|json|txt|tc|sc|log|csv|xml)$/i;
    const changed = new Map<string, number>();
    const deleted = new Set<string>();
    let update: ReturnType<typeof setTimeout>;
    let prune: ReturnType<typeof setTimeout>;
    const revokeObsoleteActions = () => {
      this.preview = this.previewContext = undefined;
      if (this.detailRecord && this.staleResults.has(this.detailRecord)) {
        this.detailTrace = undefined;
        this.detailEpoch++;
        this.executionPath.invalidate();
      }
      this.update();
    };
    const refresh = () => {
      const paths = [...changed];
      changed.clear();
      let affected = false;
      for (const record of this.store.list()) {
        const dependsOn = (file: string): boolean => {
          if (!isWithinDirectory(record.root, file)) return false;
          if (isWithinDirectory(file, record.test.testPath) ||
              isWithinDirectory(path.dirname(record.test.rulePath), file)) return true;
          if (!sources.test(file)) return false;
          const scope = record.binding?.sourceScope;
          return !scope || scope.some(source => sameResultRoot(source, file));
        };
        if (this.staleResults.has(record) || !paths.some(([file, time]) =>
          Date.parse(record.updatedAt) <= time && dependsOn(file))) continue;
        this.staleResults.add(record);
        affected = true;
      }
      if (affected) revokeObsoleteActions();
    };
    const change = (uri: vscode.Uri, removing = false, editorSave = false) => {
      if (uri.scheme !== 'file' || inOutput(uri.fsPath)) return;
      const file = uri.fsPath;
      const relative = path.relative(root, file);
      if (!relative || path.isAbsolute(relative) || relative.split(path.sep).some(part => part.startsWith('.'))) return;
      const source = sources.test(relative);
      if (!editorSave && (source || (removing && isPossibleContentDirectoryDeletion(relative)))) this.config.invalidateContent();
      // Saving i18n data must not invalidate its own active SDK localization check.
      if (source || metadata.test(relative) || testInput.test(relative) || removing) {
        changed.set(file, Date.now());
        clearTimeout(update);
        update = setTimeout(refresh, 100);
      }
      if (removing) {
        deleted.add(file);
        clearTimeout(prune);
        // A guarded save may move a file aside before publication.
        prune = setTimeout(() => {
          for (const path of deleted) if (!fs.existsSync(path)) this.store.forgetTest(path);
          deleted.clear();
        }, 1500);
      }
    };
    const invalidateEnvironment = () => {
      for (const record of this.store.list()) this.staleResults.add(record);
      revokeObsoleteActions();
    };
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, '**/*'));
    this.subscriptions.push(watcher,
      watcher.onDidCreate(uri => change(uri)), watcher.onDidChange(uri => change(uri)),
      watcher.onDidDelete(uri => change(uri, true)),
      vscode.workspace.onDidSaveTextDocument(document => change(document.uri, false, true)),
      this.config.onDidChangeContentType(invalidateEnvironment),
      vscode.workspace.onDidChangeConfiguration(event => {
        if (['xpConfig.kbtBaseDirectory', 'xpConfig.kbtVersionsDirectory', 'xpConfig.outputDirectoryPath',
          'xpConfig.toolExecutionMode', 'xpConfig.docker', 'xpConfig.normalizationUnitAppendix',
          'xpConfig.graphAppendixSource'].some(setting => event.affectsConfiguration(setting))) invalidateEnvironment();
      }),
      new vscode.Disposable(() => { clearTimeout(update); clearTimeout(prune); }));
  }
  show(root?: string): void {
    if (this.busy && root && !sameResultRoot(root,this.root)) throw new Error(this.text.busy);
    if (root && !sameResultRoot(root,this.root)) { this.root = root; this.preview = undefined; this.previewContext = undefined; this.filter.page = 0; }
    this.executionPath.invalidate();
    if (this.panel) { this.panel.reveal(); this.update(); return; }
    this.panel = vscode.window.createWebviewPanel('xp.testResults', this.text.title, vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.file(path.join(this.config.getExtensionPath(), 'client/templates'))] });
    const panel = this.panel;
    this.panelReady = false;
    panel.onDidDispose(() => {
      if (this.panel !== panel) return;
      this.executionPath.dispose();
      this.detailTrace = undefined;
      this.panel = undefined;
      this.panelReady = false;
      this.pendingDetail = undefined;
      this.detailRecord = undefined;
      this.detailEpoch++;
    });
    panel.webview.onDidReceiveMessage(message => this.receive(message).catch(error => {
      this.message = this.errorMessage = formatTestResultMessage(error.message, vscode.env.language);
      this.update(); vscode.window.showErrorMessage(this.message);
    }));
    const nonce = crypto.randomBytes(20).toString('hex');
    const html = fs.readFileSync(path.join(this.config.getExtensionPath(), 'client/templates/TestResults.html'), 'utf8');
    const script = panel.webview.asWebviewUri(vscode.Uri.file(
      path.join(this.config.getExtensionPath(), 'client/templates/js/test-results.js'))).toString();
    const previewScript=panel.webview.asWebviewUri(vscode.Uri.file(path.join(this.config.getExtensionPath(),'client/templates/shared/expectation-preview.js'))).toString();
    const previewStyles=fs.readFileSync(path.join(this.config.getExtensionPath(),'client/templates/styles/expectation-preview.css'),'utf8');
    const testResultStyles=fs.readFileSync(path.join(this.config.getExtensionPath(),'client/templates/styles/test-result-visuals.css'),'utf8');
    const testOutputScript=panel.webview.asWebviewUri(vscode.Uri.file(path.join(this.config.getExtensionPath(),'client/templates/shared/test-output-color.js'))).toString();
    const executionTraceScript=panel.webview.asWebviewUri(vscode.Uri.file(path.join(this.config.getExtensionPath(),'client/templates/shared/integration-trace.js'))).toString();
    const executionTraceStyles=fs.readFileSync(path.join(this.config.getExtensionPath(),'client/templates/styles/integration-trace.css'),'utf8');
    panel.webview.html = html.replace(/\{\{(language|nonce|csp|script|bootstrap|previewScript|previewStyles|testResultStyles|testOutputScript|executionTraceScript|executionTraceStyles)\}\}/g, (_match, name) =>
      ({ language: vscode.env.language.startsWith('ru') ? 'ru' : 'en', nonce, csp: panel.webview.cspSource, script,previewScript,previewStyles,testResultStyles,testOutputScript,executionTraceScript,executionTraceStyles,
        bootstrap: serializeJsonForInlineScript({ text: this.text, ...this.state() }) })[name]);
  }
  private state() {
    const all = this.store.list();
    const roots = uniqueResultRoots([...all.map(record => record.root), ...this.root ? [this.root] : []]);
    const query = this.filter.search.toLowerCase();
    const scoped = all.filter(record => (!this.root || sameResultRoot(record.root,this.root)) &&
      (!this.scopedTests || this.scopedTests.has(resultRootKey(record.test.testPath))) &&
      `${record.test.rulePath} ${record.test.testPath} ${record.test.number} ${record.result.error ?? ''}`.toLowerCase().includes(query));
    const category = (record: TestResultRecord) => record.presentation?.kind ??
      (record.result.status === 'failed' ? 'assertion' : record.result.status);
    // A passed NF without the mandatory status stays "passed" (Replace cannot fix the rule) but is a Warning to find.
    const statusWarning = (record: TestResultRecord) => record.presentation?.kind === 'passed' && !!record.presentation.statusIssue;
    const matched = scoped.filter(record => !this.filter.status || (this.filter.status === 'failed'
      ? ['failed', 'error'].includes(reportedStatus(record)) : this.filter.status === record.result.status ||
        this.filter.status === category(record) || (this.filter.status === 'warning' && statusWarning(record))));
    const order = ['differences', 'warning', 'no-event', 'assertion', 'error', 'cancelled', 'passed'];
    matched.sort((a, b) => order.indexOf(category(a)) - order.indexOf(category(b)));
    this.filter.page = Math.max(0, Math.min(this.filter.page, Math.ceil(matched.length / 200) - 1));
    const selectionContext=crypto.createHash('sha256').update(JSON.stringify([
      this.root?resultRootKey(this.root):null,
      this.scopedTests?[...this.scopedTests].sort():null
    ])).digest('hex');
    return { busy: this.busy, root: this.root, selectionContext, message: this.message,
      filters:{...this.filter},
      clearCount:this.store.list(this.root).length, scoped:!!this.scopedTests,
      total: all.length, matched: matched.length, roots, page: this.filter.page,
      categories: scoped.reduce((counts, record) => { const key = category(record); counts[key] = (counts[key] ?? 0) + 1;
        if (statusWarning(record)) counts.warning = (counts.warning ?? 0) + 1; return counts; }, {} as Record<string, number>),
      // Do not use paginated rows to decide whether an open detail is still current.
      detail: this.detailRecord ? {id:this.detailRecord.id,current:!this.staleResults.has(this.detailRecord) && this.store.get(this.detailRecord.id)===this.detailRecord && !this.detailRecord.accepted &&
        (!this.root || sameResultRoot(this.detailRecord.root,this.root)) && (!this.scopedTests || this.scopedTests.has(resultRootKey(this.detailRecord.test.testPath)))} : undefined,
      pageCount: Math.ceil(matched.length / 200),
      records: matched.slice(this.filter.page * 200, (this.filter.page + 1) * 200).map(record => ({ id: record.id, root: record.root,
        rule: path.relative(record.root, record.test.rulePath), number: record.test.number,
        testPath: path.relative(record.root, record.test.testPath), kind: record.test.kind,
        status: reportedStatus(record), source: record.source, updatedAt: record.updatedAt,
        presentation: record.presentation ? {...record.presentation,
          fields: compactTestResultFields(record.presentation.fields),
          reason: testResultNotes(record.presentation, vscode.env.language, record.test.kind)} : undefined,
        accepted: record.accepted, aggregateWarning: isAggregateWarning(record.presentation),
        canUpdate: !!record.binding && !record.accepted && !this.staleResults.has(record) && !isAggregateWarning(record.presentation),
        error: record.result.error ? formatTestResultMessage(record.result.error, vscode.env.language) : undefined })),
      preview: this.preview ? { changes: this.preview.changes.map(change => ({ id: change.id,
        contentKind:({'.xp':'normalization','.co':'correlation','.en':'enrichment','.agr':'aggregation'} as Record<string,string>)[path.extname(change.test?.rulePath||change.filePath).toLowerCase()]||'other',
        file: path.relative(this.preview.repositoryRoot, change.filePath), diff: change.diff,
        fields: change.fieldChanges.map(field => field.field),fieldChanges:change.fieldChanges })),
        rejections: this.preview.rejections.map(item => ({ id: item.id,
          file: path.relative(this.preview.repositoryRoot, item.test.testPath),
          message: formatTestResultMessage(item.message, vscode.env.language) })) } : undefined };
  }
  private update(): void {
    if (!this.panel || this.updateTimer) return;
    this.updateTimer = setTimeout(() => { this.updateTimer = undefined;
      void this.panel?.webview.postMessage({ type: 'state', ...this.state() }); }, 100);
  }
  private setResultScope(next?: Set<string>): void {
    const current = this.scopedTests;
    if (current === next || current && next && current.size === next.size && [...next].every(file => current.has(file))) return;
    if (this.busy) throw new Error(this.text.busy);
    this.scopedTests = next;
    this.executionPath.invalidate();
    this.preview = undefined;
    this.previewContext = undefined;
    this.pendingDetail = undefined;
  }
  private selected(ids: unknown): TestResultRecord[] {
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) throw new Error(this.text.noSelection);
    const records = [...new Set(ids)].map(id => this.store.get(id));
    if (!records.length || records.some(record => !record)) throw new Error(this.text.noSelection);
    if(records.some(record=>(this.root&&!sameResultRoot(record.root,this.root))||
      (this.scopedTests&&!this.scopedTests.has(resultRootKey(record.test.testPath)))))throw new Error(this.text.noSelection);
    return records;
  }
  private isCurrentDetail(record: TestResultRecord): boolean {
    return this.detailRecord === record && this.store.get(record.id) === record && !record.accepted && !this.staleResults.has(record) &&
      (!this.root || sameResultRoot(record.root, this.root)) &&
      (!this.scopedTests || this.scopedTests.has(resultRootKey(record.test.testPath)));
  }
  private async operation<T>(action: (token: vscode.CancellationToken) => Promise<T>): Promise<T> {
    if (this.busy) throw new Error(this.text.busy);
    this.busy = true; this.message = this.text.running; this.update();
    this.operationEpoch++;
    try {
      return await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
        title: this.text.title, cancellable: true }, async (progress, token) => {
        this.cancellationToken = token;
        const result = await action(token); progress.report({ message: this.text.ready }); return result;
      });
    } finally { this.cancellationToken = undefined; this.busy = false; this.update(); }
  }
  private assertSaved(root: string, tests?: readonly IndexedTestCase[]): void {
    let sources:string[]|undefined;
    if(tests?.length&&tests.every(test=>test.kind==='normalization')){
      try{if(this.config.getCurrentSIEMJVersion()==='2'&&!this.config.shouldUseDockerToolRunner())sources=tests.map(test=>test.rulePath);}catch{}
    }
    if(unsavedTestDependency(this.config,root,sources))throw new Error(this.text.saveFirst);
  }
  async runRule(item?: unknown, options: { kind?: 'unit' | 'integration'; silent?: boolean } = {}): Promise<TestResultRecord[]> {
    if (this.busy) throw new Error(this.text.busy);
    const active = this.source(item);
    const file = active && /\.(xp|co|en|agr)$/i.test(active) ? active : item === undefined ? this.lastRule : undefined;
    if (!file || !/\.(xp|co|en|agr)$/i.test(file)) throw new Error(this.text.chooseRule);
    const root = testRepositoryRoot(file);
    this.lastRule = file;
    const tests = await savedRuleTests(file, options.kind);
    this.assertSaved(root,tests);
    if (!tests.length) { vscode.window.showInformationMessage(this.text.noTests); return []; }
    this.setResultScope();
    if (!options.silent) this.show(root);
    return this.execute(root, tests);
  }
  private async execute(root: string, tests: IndexedTestCase[]): Promise<TestResultRecord[]> {
    return this.operation(async token => {
      const results = await runSavedTestResults(this.config, root, tests, { token, editorRun: true,
        onProgress: message => { this.message = message; this.update(); } });
      this.message = `${token.isCancellationRequested ? this.text.cancelled : this.text.ready}: ${results.length}`;
      return results;
    });
  }
  async retry(ids?: unknown): Promise<TestResultRecord[]> {
    const records = ids ? this.selected(ids) : this.store.list(this.root)
      .filter(record => (record.accepted || ['failed', 'error'].includes(reportedStatus(record))) &&
        (!this.scopedTests || this.scopedTests.has(resultRootKey(record.test.testPath))) &&
        `${record.test.rulePath} ${record.test.testPath} ${record.test.number} ${record.result.error ?? ''}`
          .toLowerCase().includes(this.filter.search.toLowerCase()));
    if (!records.length) { vscode.window.showInformationMessage(this.text.noFailed); return []; }
    const roots = uniqueResultRoots(records.map(record => record.root));
    for (const root of roots) this.assertSaved(root,records.filter(record=>sameResultRoot(record.root,root)).map(record=>record.test));
    this.show(this.root ?? roots[0]);
    return this.operation(async token => {
      const results: TestResultRecord[] = [];
      for (const root of roots) {
        if (token.isCancellationRequested) break;
        results.push(...await runSavedTestResults(this.config, root,
          records.filter(record => sameResultRoot(record.root,root)).map(record => record.test),
          { token, editorRun: true, onProgress: message => { this.message = message; this.update(); } }));
      }
      this.message = `${token.isCancellationRequested ? this.text.cancelled : this.text.ready}: ${results.length}`;
      return results;
    });
  }
  private async prepare(ids: unknown): Promise<void> {
    const records = this.selected(ids);
    const roots = uniqueResultRoots(records.map(record => record.root));
    if (roots.length !== 1) throw new Error(this.text.oneRoot);
    const displayedRoot = this.root;
    const displayedScope = this.scopedTests;
    this.preview = undefined;
    this.previewContext = undefined;
    await this.operation(async () => {
      // Never use a partial snapshot for a mixed batch. assertFresh still verifies
      // the original scope of each result, including after the modal confirmation.
      const allScoped = records.every(record => record.test.kind === 'normalization' && record.binding?.sourceScope?.length);
      const scope = allScoped ? records.flatMap(record => record.binding.sourceScope) : undefined;
      const currentSource = () => this.store.currentSource(roots[0], scope, this.cancellationToken);
      let epoch = -1, revision: number, fingerprint: Promise<string>;
      const context = async () => {
        if (this.cancellationToken?.isCancellationRequested) throw new Error(this.text.cancelled);
        if (epoch !== this.operationEpoch) {
          epoch = this.operationEpoch; revision = this.config.getContentRevision();
          fingerprint = currentSource();
        }
        const source = await fingerprint;
        if (revision !== this.config.getContentRevision()) throw new Error(this.text.reportChanged);
        return source;
      };
      const candidates = await Promise.all(records.map(async record => ({ id: record.id,
        test: record.test, result: await this.store.loadResult(record),
        assertFresh: async () => this.store.assertFresh(record, await context()) })));
      const plan = await previewBatchExpectationUpdates(candidates,
      { repositoryRoot: roots[0] });
      if (await context() !== await currentSource() ||
          this.scopedTests !== displayedScope || !sameResultRoot(this.root,displayedRoot) || records.some(record => this.store.get(record.id) !== record))
        throw new Error(this.text.reportChanged);
      this.preview = plan;
      this.previewContext = async () => {
        if (await context() !== await currentSource()) throw new Error(this.text.reportChanged);
      };
      this.message = this.preview.changes.length ? this.text.previewTitle : this.text.noUpdates;
    });
  }
  private async apply(ids: unknown, check = false): Promise<void> {
    if (!this.preview) throw new Error(this.text.reportChanged);
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string')) throw new Error(this.text.noSelection);
    this.selected(ids);
    const plan = this.preview;
    const action = check ? this.text.confirmAndCheckAction : this.text.confirmAction;
    const answer = await vscode.window.showWarningMessage(check ? this.text.confirmAndCheck : this.text.confirm, { modal: true }, action);
    if (answer !== action) return;
    if (this.preview !== plan) throw new Error(this.text.reportChanged);
    this.selected(ids);
    let updated: TestResultRecord[] = [];
    let applyToken: vscode.CancellationToken;
    await this.operation(async token => {
      applyToken = token;
      if (token.isCancellationRequested) throw new vscode.CancellationError();
      const result = await applyBatchExpectationUpdates(plan, ids, {
        outputDirectory: diagnosticOutputDirectory(this.config, plan.repositoryRoot, 'test-results', 'updates'),
        assertContextFresh: this.previewContext });
      updated = result.updatedIds.map(id => this.store.get(id));
      this.store.markAccepted(result.updatedIds); this.preview = undefined;
      this.message = check && !token.isCancellationRequested ? this.text.updatedAndChecking : this.text.updated;
    });
    // Acceptance is never shown as PASS: only the fresh SDK retry can provide that status.
    if (check && updated.length && !applyToken.isCancellationRequested) await this.retry(updated.map(record => record.id));
  }
  private async receive(message: TestResultsMessage): Promise<void> {
    if (!message || typeof message.type !== 'string') return;
    if (message.type === 'ready') {
      this.panelReady = true; this.update();
      const id = this.pendingDetail; this.pendingDetail = undefined;
      if (id) await this.receive({type:'details',id,forceOpen:true});
      return;
    }
    // Retain the legacy protocol without bypassing the regular root/context fence.
    if(message.type==='root')message={type:'filter',root:typeof message.root==='string'?message.root:'',
      search:this.filter.search,status:this.filter.status,page:0};
    if (message.type === 'filter') {
      if (this.busy && typeof message.root === 'string' && !sameResultRoot(message.root,this.root)) {
        this.update(); return;
      }
      this.filter = { search: typeof message.search === 'string' ? message.search.slice(0, 1000) : '',
        status: ['', 'failed', 'passed', 'error', 'cancelled', 'differences', 'warning', 'no-event', 'assertion'].includes(message.status) ? message.status : '',
        page: Number.isInteger(message.page) && message.page >= 0 ? message.page : 0 };
      if (typeof message.root === 'string' && !sameResultRoot(message.root,this.root)) {
        this.root = message.root || undefined; this.preview = undefined; this.previewContext = undefined;this.scopedTests=undefined;
        this.executionPath.invalidate();
        if (this.message === this.text.noNewResults) this.message = '';
      }
      this.update(); return;
    }
    if (message.type === 'run') { await this.runRule(); return; }
    if(message.type==='show-all'){
      if(this.busy)throw new Error(this.text.busy);
      this.scopedTests=undefined;this.preview=undefined;this.previewContext=undefined;
      if (this.message === this.text.noNewResults) this.message = '';
      this.filter.page=0;this.update();return;
    }
    if(message.type==='clear'){
      if(this.busy)throw new Error(this.text.busy);
      const root = this.root, records = this.store.list(root), count = records.length;
      if(!count)return;
      const answer=await vscode.window.showWarningMessage(this.text.clearConfirm.replace('{0}',String(count)),{modal:true},this.text.clear);
      if(answer!==this.text.clear)return;
      const current = this.store.list(root);
      if (this.busy || !sameResultRoot(this.root, root) || current.length !== count ||
          current.some((record, index) => record !== records[index])) throw new Error(this.text.reportChanged);
      this.detailRecord=undefined;this.detailTrace=undefined;this.detailEpoch++;this.store.clear(root);this.preview=undefined;this.previewContext=undefined;this.filter.page=0;this.message=this.text.cleared;
      await this.panel?.webview.postMessage({type:'cleared'});this.update();return;
    }
    if (message.type === 'retry') { await this.retry(message.ids); return; }
    if (message.type === 'preview') { await this.prepare(message.ids); return; }
    if (message.type === 'apply') { await this.apply(message.ids); return; }
    if (message.type === 'apply-and-check') { await this.apply(message.ids, true); return; }
    if (message.type === 'diff') {
      const change = this.preview?.changes.find(item => item.id === message.id);
      if (!change) throw new Error(this.text.reportChanged);
      const preview=this.preview,epoch=this.operationEpoch,panel=this.panel,language=reviewDocumentLanguage(change.filePath);
      const [before,after]=await Promise.all([
        this.previewDocuments.open('Expected/'+path.basename(change.filePath),change.before,language,change.filePath),
        this.previewDocuments.open('Actual/'+path.basename(change.filePath),change.after,language,change.filePath)]);
      if(this.preview===preview&&this.operationEpoch===epoch&&this.panel===panel&&before&&after)
        await vscode.commands.executeCommand('vscode.diff', before.uri, after.uri, path.basename(change.filePath));
      return;
    }
    if (message.type === 'openExecutionPath') {
      const record = this.detailRecord, trace = this.detailTrace;
      if (!record || record.id !== message.id || !trace ||
          !this.executionPath.open(this.config.getExtensionUri(), path.basename(path.dirname(record.test.rulePath)) +
            ' #' + record.test.number, trace, message.token,
          () => this.detailTrace === trace && this.isCurrentDetail(record))) throw new Error(this.text.reportChanged);
      return;
    }
    if (message.type === 'details' || message.type === 'open') {
      const record = this.selected([message.id])[0];
      if (message.type === 'open') {
        this.lastRule = record.test.rulePath;
        await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(message.rule ? record.test.rulePath : record.test.testPath));
      } else {
        const epoch = ++this.detailEpoch;
        const result = await this.store.loadResult(record);
        if (epoch !== this.detailEpoch) return;
        if (this.store.get(record.id) !== record || this.selected([message.id])[0] !== record) throw new Error(this.text.reportChanged);
        this.detailRecord = record;
        const presentation = summarizeTestResult(result, {allFields:message.allFields === true});
        const aggregateWarning = isAggregateWarning(presentation);
        this.detailTrace = result.kind === 'integration' && !record.accepted && !this.staleResults.has(record) ? result.executionTrace ?? summarizeIntegrationExecution({
          ownerName: path.basename(path.dirname(record.test.rulePath)), status: result.status,
          output: result.output, error: result.error, actualEvents: result.actualEventJson?.length ? result.actualEventJson : result.actualEvents,
          expected: result.expected
        }) : undefined;
        const handle = executionHandle(this.detailTrace, presentation.kind === 'warning',
          integrationExecutionReason(presentation, this.detailTrace, vscode.env.language));
        this.executionPath.invalidate();
        presentation.reason = handle ? undefined : testResultNotes(presentation, vscode.env.language, record.test.kind);
        // Keep the original SDK transcript for parsing and map paths only for display.
        const tools = this.config.shouldUseDockerToolRunner() && this.config.getToolRunner();
        const display = (text: string) => tools instanceof DockerToolRunner ? tools.getPathMapper().mapTextToHost(text) : text;
        void this.panel?.webview.postMessage({ type: 'details',
        id: record.id, kind: record.test.kind, forceOpen: !!message.forceOpen, presentation, accepted: record.accepted, aggregateWarning,
        canUpdate: !!record.binding && !record.accepted && !this.staleResults.has(record) && !isAggregateWarning(record.presentation) && (result.status === 'failed' || presentation.kind === 'warning'),
        title: `${path.basename(path.dirname(record.test.rulePath))} #${record.test.number}`,
        expected: prettyTestResultCode((result.scenario ?? result.expected ?? '').slice(0, 1000000)),
        actual: (result.actualEventJson?.length
          ? result.actualEventJson.map(prettyTestResultCode).join('\n\n')
          : JSON.stringify(result.actualEvents, null, 2)).slice(0, 1000000),
        error: result.error ? display(formatTestResultMessage(result.error, vscode.env.language)) : '',
        executionTrace: handle,
        output: display((result.output ?? '').slice(0, 100000)) });
      }
    }
  }
}
