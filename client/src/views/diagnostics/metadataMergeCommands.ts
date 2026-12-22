import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { Configuration } from '../../models/configuration';
import { readGitChanges } from '../../models/diagnostics/gitChanges';
import { isWithinDirectory } from '../../models/diagnostics/diagnosticsConfiguration';
import { mappingKey, MetadataMergeChoices, planMetadataMerge } from '../../models/diagnostics/metadataMerge';
import { serializeJsonForInlineScript } from '../../helpers/inlineScriptJson';
import { stageMergedMetadata } from '../../models/diagnostics/stageMergedMetadata';
import {ReadOnlyDocuments} from '../../helpers/readOnlyDocuments';

type Snapshot = {file: string; before: string; diskBefore: string; choices: MetadataMergeChoices;unmerged?:boolean};
const snapshotPlan=(snapshot:Snapshot)=>planMetadataMerge(snapshot.before,snapshot.choices,
  snapshot.unmerged===true||snapshot.before!==snapshot.diskBefore&&/^<<<<<<<(?: |$)/m.test(snapshot.diskBefore||''));
type MergedSaveTarget = {document: Pick<vscode.TextDocument,'uri'|'getText'|'save'|'isDirty'>; before: string; after: string};
export interface MergedSaveResult {saved: string[]; failed: {file: string; message: string}[];}
const text = (en: string, ru: string) => /^ru(?:-|$)/i.test(vscode.env.language) ? ru : en;
const pathKey = (file:string) => process.platform==='win32'?path.resolve(file).toLowerCase():path.resolve(file);
const issueText = (issue: string) => /^ru(?:-|$)/i.test(vscode.env.language) ? issue
  .replace('Unexpected conflict marker at line ', 'Неожиданный маркер конфликта в строке ')
  .replace('Unclosed conflict at line ', 'Незакрытый конфликт в строке ')
  .replace('Invalid conflict at line ', 'Некорректный конфликт в строке ')
  .replace('Not a flat ObjectId mapping conflict at line ', 'Не поддерживается автоматическое объединение этого блока, строка ')
  .replace('Merged YAML is invalid: ', 'Объединённый YAML некорректен: ') : issue;
const stageIssueText = (issue: string) => text(issue, ({
  'Git command timed out after 30 seconds. Staging was not confirmed; inspect the Git index before retrying.': 'Git не завершился за 30 секунд. Добавление не подтверждено; перед повтором проверьте индекс Git.',
  'Git command output exceeded its 1 MiB limit.': 'Вывод Git превысил ограничение 1 МиБ. Добавление не подтверждено; проверьте индекс Git.',
  'Metadata staging was stopped because its preview or workspace context is no longer active.': 'Добавление в Git остановлено: предпросмотр или рабочая область уже не активны.',
  'The captured KB root must be absolute.': 'Путь к выбранной KB должен быть абсолютным.',
  'The captured KB root is outside its Git work tree.': 'Выбранная KB находится вне рабочего дерева Git.',
  'Metadata paths must be absolute.': 'Пути к файлам меты должны быть абсолютными.',
  'Duplicate metadata staging target.': 'Один файл меты выбран для добавления в Git несколько раз.',
  'Only selected metainfo.yml/metainfo.yaml files inside the captured KB root can be staged.': 'В Git можно добавить только выбранные metainfo.yml/metainfo.yaml внутри этой KB.',
  'Metadata belongs to a different or nested Git repository.': 'Файл меты относится к другому или вложенному Git-репозиторию.',
  'Metadata moved outside the captured KB root.': 'Файл меты перемещён за пределы выбранной KB.',
  'Saved metadata changed before staging; review and stage it manually.': 'Сохранённая мета изменилась перед добавлением в Git. Проверьте файл и добавьте его вручную.',
  'Symlinked metadata paths are not supported.': 'Пути к мете через символические ссылки не поддерживаются.',
  'Metadata parent is not a directory.': 'Родительский путь меты не является папкой.',
  'Metadata path has an unexpected file type.': 'Путь меты имеет неподдерживаемый тип файла.',
  'Metadata path changed its canonical location.': 'Фактическое расположение меты изменилось.'
} as Record<string,string>)[issue] ?? issue.replace(/^Git command failed with exit code (-?\d+)\.$/,'Команда Git завершилась с кодом $1.'));

/** Save exactly the applied metadata documents, never unrelated dirty editors. */
export async function saveMergedMetadata(targets: readonly MergedSaveTarget[],
  onProgress: (completed:number,total:number)=>void = ()=>{}):Promise<MergedSaveResult> {
  const result:MergedSaveResult={saved:[],failed:[]};
  for(const [index,target] of targets.entries()) {
    const file=target.document.uri.fsPath;
    onProgress(index,targets.length);
    try {
      const disk=await fs.promises.readFile(file,'utf8');
      if(target.document.getText()!==target.after || disk!==target.before&&disk!==target.after)
        throw new Error(text('Metadata changed before saving; it was not overwritten.','Мета изменилась до сохранения и не была перезаписана.'));
      if(!await target.document.save())throw new Error(text('VS Code did not save the document.','VS Code не сохранил документ.'));
      if(target.document.isDirty || target.document.getText()!==target.after || await fs.promises.readFile(file,'utf8')!==target.after)
        throw new Error(text('The saved content does not match the applied preview. Review the file.','Сохранённое содержимое не совпадает с применённым предпросмотром. Проверьте файл.'));
      result.saved.push(file);
    } catch(error) {result.failed.push({file,message:String(error.message??error)});}
    onProgress(index+1,targets.length);
  }
  return result;
}

/** Explicit edits/save; staging is limited to verified saved files and can be disabled. Never commits. */
export class MetadataMergeCommands {
  private readonly previewDocuments=new ReadOnlyDocuments();
  private panel?: vscode.WebviewPanel;
  private snapshots: Snapshot[] = [];
  private busy = false;
  private loading = false;
  private applied = false;
  private appliedUnsaved = false;
  private status = '';
  private generation = 0;
  private root?: string;
  private stageOnSave = true;
  constructor(private config: Configuration, context: vscode.ExtensionContext) {
    context.subscriptions.push(vscode.commands.registerCommand('xp.metadata.resolveConflicts',
      (options?: {root?: string; paths?: string[]}) => this.open(options)));
    context.subscriptions.push({dispose: () => { this.generation++; this.panel?.dispose(); this.previewDocuments.dispose(); }});
  }

  private async open(options: {root?: string; paths?: string[]} = {}) {
    if (this.busy) return;
    const rootPath = this.config.getContentRoots()[0];
    const root = path.resolve(options.root ?? (path.basename(rootPath).toLowerCase() === 'packages' ? path.dirname(rootPath) : rootPath));
    const generation = ++this.generation;
    this.loading=true;
    // Open the panel before scanning Git and every metainfo.yaml: the scan can take seconds and
    // the command looked ignored until it finished. The panel shows a loading state meanwhile.
    if (!this.panel) {
      this.stageOnSave = true;
      this.panel = vscode.window.createWebviewPanel('xp.metadataMerge', text('Metadata conflicts', 'Конфликты меты'),
        vscode.ViewColumn.Active, {enableScripts: true, retainContextWhenHidden: true, localResourceRoots: []});
      this.panel.onDidDispose(() => { this.panel = undefined; this.generation++; });
      this.panel.webview.onDidReceiveMessage(async message => {
        try {
          if (this.busy || this.loading) return;
          if(message?.type==='refresh'){await this.open({root:this.root,paths:this.snapshots.map(item=>item.file)});return;}
          if(message?.type==='open'&&this.snapshots[message.index]){
            await vscode.window.showTextDocument(vscode.Uri.file(this.snapshots[message.index].file));return;
          }
          if(this.applied&&message?.type==='apply-save'&&this.appliedUnsaved){
            const stage=typeof message.stage==='boolean'?message.stage:this.stageOnSave;
            this.stageOnSave=stage;
            // Preserve the exact disk and editor snapshots from the confirmed merge.
            await this.apply(true,stage);return;
          }
          if(this.applied)return;
          const snapshot = this.snapshots[message?.index];
          if (message?.type === 'stage-option' && typeof message.enabled === 'boolean') {
            this.stageOnSave = message.enabled;
          } else if (message?.type === 'choice' && snapshot && typeof message.key === 'string' && Array.isArray(message.values)) {
            const group = snapshotPlan(snapshot).ambiguities.find(group => group.key === message.key);
            if (!group || message.values.some(value => !group.mappings.some(mapping => mappingKey(mapping) === value))) return;
            snapshot.choices[message.key] = message.values;
            this.render();
          } else if (message?.type === 'diff' && snapshot) {
            const after = snapshotPlan(snapshot).after;
            if (!after) return;
            const previewGeneration=this.generation,panel=this.panel,choices=JSON.stringify(snapshot.choices);
            const proposed = await this.previewDocuments.open(path.basename(path.dirname(snapshot.file))+'/metainfo.yaml',after,'yaml',snapshot.file);
            if(!proposed||this.generation!==previewGeneration||this.panel!==panel||!this.snapshots.includes(snapshot)||JSON.stringify(snapshot.choices)!==choices)return;
            await vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(snapshot.file), proposed.uri,
              path.basename(path.dirname(snapshot.file)) + ' - ' + text('merged metadata', 'объединённая мета'));
          } else if (message?.type === 'apply') await this.apply();
          else if (message?.type === 'apply-save') {
            if (typeof message.stage === 'boolean') this.stageOnSave = message.stage;
            await this.apply(true, this.stageOnSave);
          }
        } catch (error) {
          this.status=String(error.message??error)+'\n'+text('Refresh the preview to read current editor buffers. Nothing is saved by Refresh.','Обновите предпросмотр из редакторов. Само обновление ничего не сохраняет.');
          this.render();void vscode.window.showErrorMessage(String(error.message ?? error));
        }
      });
    } else this.panel.reveal();
    this.render();
    try {
    let gitChanges=options.paths?undefined:await vscode.window.withProgress({location:vscode.ProgressLocation.Window,
      title:text('Metadata conflicts: reading Git changes…','Конфликты меты: чтение изменений Git…')},()=>readGitChanges(root));
    const files = options.paths ?? gitChanges.map(change => change.path);
    const snapshots: Snapshot[] = [];
    for (const file of [...new Set(files.map(file => path.resolve(file)))]) {
      if (!isWithinDirectory(root, file) || !/^metainfo\.ya?ml$/i.test(path.basename(file))) continue;
      if (!fs.existsSync(file)) continue;
      const real = await fs.promises.realpath(file);
      if (real.toLowerCase() !== file.toLowerCase()) throw new Error(text('Symlinked metadata is not supported: ', 'Мета по символической ссылке не поддерживается: ') + file);
      const document = vscode.workspace.textDocuments.find(doc => doc.uri.scheme === 'file' && doc.uri.fsPath.toLowerCase() === file.toLowerCase());
      const diskBefore = await fs.promises.readFile(file, 'utf8');
      const before = document?.getText() ?? diskBefore;
      const markers=/^<<<<<<<(?: |$)/m.test(before)||/^<<<<<<<(?: |$)/m.test(diskBefore);
      if(!markers&&gitChanges===undefined){try{gitChanges=await readGitChanges(root);}catch{gitChanges=[];}}
      const unmerged=gitChanges?.some(change=>pathKey(change.path)===pathKey(file)&&['DD','AU','UD','UA','DU','AA','UU'].includes(change.status));
      if(markers||unmerged) snapshots.push({file, before, diskBefore, choices: {},unmerged});
    }
    if (generation !== this.generation) return;
    this.snapshots = snapshots; this.applied = false;this.appliedUnsaved=false; this.status = ''; this.root = root;
    return {files: snapshots.length, ready: snapshots.filter(snapshot => snapshotPlan(snapshot).after !== undefined).length};
    } finally {if(generation===this.generation){this.loading=false;this.render();}}
  }

  private async apply(saveChanges = false, stageChanges = false) {
    const saveDraft = saveChanges && this.applied && this.appliedUnsaved;
    if (this.busy || this.loading || (this.applied && !saveDraft) || !this.snapshots.length) return;
    const generation=this.generation,panel=this.panel,root=this.root;
    const snapshots=this.snapshots;
    const current=()=>!!panel&&!this.loading&&this.panel===panel&&this.generation===generation&&this.snapshots===snapshots&&this.root===root;
    if(!current()||!root)return;
    if(saveChanges&&stageChanges&&!vscode.workspace.isTrusted)
      throw new Error(text('Trust this workspace to add files to Git, or turn off Add to Git.',
        'Для добавления файлов в Git нужно доверять рабочей области. Либо выключите «Добавить в Git».'));
    const prepared = this.snapshots.map(snapshot => ({...snapshot, plan: snapshotPlan(snapshot)}));
    if (prepared.some(snapshot => snapshot.plan.after === undefined))
      throw new Error(text('Resolve every ambiguous or unsupported conflict first.', 'Сначала разрешите все спорные или неподдерживаемые конфликты.'));
    const confirm = saveChanges ? text('Apply and save','Применить и сохранить') : text('Apply in editors', 'Применить в редакторах');
    this.busy = true; this.render();
    try {
      const answer = await vscode.window.showWarningMessage(saveChanges ? text(
        `Resolve and save metadata in ${prepared.length} files? This also saves their existing unsaved changes. Other open files will not be saved.${stageChanges?' Successfully saved files will also be added to the Git index. Existing staged changes in other files will not be changed.':''}`,
        `Разрешить конфликты и сохранить мету в ${prepared.length} файлах? Их уже имеющиеся несохранённые правки тоже сохранятся. Остальные открытые файлы не сохраняются.${stageChanges?' Успешно сохранённые файлы также будут добавлены в индекс Git. Уже подготовленные изменения в других файлах не затрагиваются.':''}`) : text(
        `Resolve metadata conflicts in ${prepared.length} files? Changes remain unsaved and can be undone.`,
        `Разрешить конфликты меты в ${prepared.length} файлах? Правки останутся несохранёнными, их можно отменить.`), {modal: true}, confirm);
      if (answer !== confirm || !current()) return;
      const documents = await Promise.all(prepared.map(snapshot => vscode.workspace.openTextDocument(vscode.Uri.file(snapshot.file))));
      if(!current())return;
      const valid = (i: number, disk: string) => {
        const snapshot = prepared[i];
        const expected = saveDraft ? snapshot.plan.after : snapshot.before;
        return documents[i].getText() === expected &&
          (disk === snapshot.diskBefore || (saveDraft && disk === expected));
      };
      const edit = new vscode.WorkspaceEdit();
      for (const [i, snapshot] of prepared.entries()) {
        const document = documents[i];
        if (!valid(i, await fs.promises.readFile(snapshot.file, 'utf8')))
          throw new Error(text('Metadata changed after preview. Reopen the action: ', 'Мета изменилась после предпросмотра. Откройте действие заново: ') + snapshot.file);
        if (!saveDraft) edit.replace(document.uri, new vscode.Range(0, 0, document.lineCount, 0), snapshot.plan.after);
      }
      if (!current()) return;
      if (prepared.some((snapshot, i) => !valid(i, fs.readFileSync(snapshot.file, 'utf8'))))
        throw new Error(text('Metadata changed after preview.', 'Мета изменилась после предпросмотра.'));
      if (!saveDraft && !await vscode.workspace.applyEdit(edit))
        throw new Error(text('VS Code rejected the edit.', 'VS Code отклонил правки.'));
      this.applied = true;
      this.appliedUnsaved = true;
      if(saveChanges && current()) {
        const result=await vscode.window.withProgress({location:vscode.ProgressLocation.Notification,
          title:text('Saving merged metadata','Сохранение объединённой меты'),cancellable:false},async progress=>{
          let previous=0;
          return saveMergedMetadata(prepared.map((snapshot,index)=>({document:documents[index],before:snapshot.diskBefore,after:snapshot.plan.after})),
            (completed,total)=>{progress.report({message:`${completed} / ${total}`,increment:total?(completed-previous)*100/total:0});previous=completed;});
        });
        this.status=result.failed.length ? text(
          `Applied in editors. Saved and verified: ${result.saved.length} / ${prepared.length}. Saving was not confirmed for:\n`,
          `Применено в редакторах. Сохранено и проверено: ${result.saved.length} / ${prepared.length}. Сохранение не подтверждено для:\n`)+
          result.failed.map(item=>`${item.file}: ${item.message}`).join('\n') : text(
            `Applied and saved: ${result.saved.length} files.`,`Применено и сохранено: ${result.saved.length} файлов.`);
        this.appliedUnsaved=!!result.failed.length;
        if(stageChanges && result.saved.length && current()) {
          if(!vscode.workspace.isTrusted) {
            this.status+='\n'+text('Files were saved but not added to Git: workspace trust was revoked.',
              'Файлы сохранены, но не добавлены в Git: доверие к рабочей области отозвано.');
            void vscode.window.showWarningMessage(this.status);
          } else {
            const saved=new Set(result.saved.map(pathKey));
            const staged=await vscode.window.withProgress({location:vscode.ProgressLocation.Notification,
              title:text('Adding merged metadata to Git','Добавление объединённой меты в Git'),cancellable:false},async progress=>{
              let previous=0;
              return stageMergedMetadata(prepared.filter(snapshot=>saved.has(pathKey(snapshot.file))).map(snapshot=>({file:snapshot.file,after:snapshot.plan.after})),
                root,(completed,total)=>{progress.report({message:`${completed} / ${total}`,increment:total?(completed-previous)*100/total:0});previous=completed;},
                ()=>current()&&vscode.workspace.isTrusted);
            });
            this.status+='\n'+text(`Added to Git: ${staged.staged.length} / ${result.saved.length}.`,
              `Добавлено в Git: ${staged.staged.length} / ${result.saved.length}.`);
            if(staged.failed.length) {
              this.status+='\n'+text('Saved but not confirmed in the Git index:\n','Сохранены, но добавление в индекс Git не подтверждено:\n')+
                staged.failed.map(item=>`${item.file}: ${stageIssueText(item.message)}`).join('\n');
              void vscode.window.showWarningMessage(this.status);
            }
          }
        }
        if(result.failed.length && current())void vscode.window.showWarningMessage(this.status);
      }
    } finally { this.busy = false; this.render(); }
  }

  private render() {
    if (!this.panel) return;
    const nonce = crypto.randomBytes(18).toString('hex');
    const data = this.snapshots.map(snapshot => {
      const plan = snapshotPlan(snapshot);
      return {file: snapshot.file,dirty:snapshot.before!==snapshot.diskBefore,...plan, issues: plan.issues.map(issueText), choices: snapshot.choices};
    });
    const words = {
      empty: text('No metadata conflict markers in changed files.', 'В изменённых файлах нет конфликтов меты.'),
      loading: text('Looking for metadata conflicts…', 'Поиск конфликтов меты…'),
      choose: text('Choose compatible mappings to keep:', 'Выберите сохраняемые сопоставления без повторов ID и имени:'),
      ready: text('Ready', 'Готово'), wait: text('Needs a choice or manual resolution', 'Нужен выбор или ручное разрешение'),
      diff: text('View diff', 'Посмотреть diff'), applied: text('Applied in editors. Review and save the files.', 'Применено в редакторах. Проверьте и сохраните файлы.'),
      preview: text('Merged YAML', 'Объединённый YAML'),
      refresh:text('Refresh from editors','Обновить из редакторов'),open:text('Open file','Открыть файл'),
      dirty:text('Includes unsaved editor changes','Включены несохранённые правки редактора'),manual:text('Resolved manually in the editor','Разрешено вручную в редакторе'),
      draftTitle:text('Editor only','Только редакторы'),saveTitle:text('Save and Git','Сохранение и Git'),saveCurrent:text('Save applied changes','Сохранить применённое'),
      apply: text('Apply in editors', 'Применить в редакторах'),
      applySave: text('Apply and save','Применить и сохранить'),
      saveHelp: text('Save only these metadata files, including their existing unsaved changes.','Сохранить только эти файлы меты, включая их уже имеющиеся несохранённые правки.'),
      stage: text('Add to Git','Добавить в Git'),
      stageHelp: text('Stage only successfully saved metadata files. No other paths are added and no commit is created.',
        'Добавить в индекс только успешно сохранённые файлы меты. Другие пути не добавляются, коммит не создаётся.'),
    };
    this.panel.webview.html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'"><style nonce="${nonce}">
*{box-sizing:border-box}.xp-loading::before{content:'';display:inline-block;width:12px;height:12px;margin-right:8px;vertical-align:-2px;border-radius:50%;border:2px solid var(--vscode-progressBar-background,#0e70c0);border-right-color:transparent;animation:xpspin .8s linear infinite}@keyframes xpspin{to{transform:rotate(360deg)}}body{font:var(--vscode-font-size)/1.5 var(--vscode-font-family);color:var(--vscode-foreground);padding:20px;max-width:1100px;margin:auto}header{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}.actions{display:flex;gap:8px;flex-wrap:wrap;align-items:flex-start}.save-actions{display:flex;flex-direction:column;gap:4px}.save-actions label{font-size:.92em;margin:0;align-items:center}.save-actions input{accent-color:var(--vscode-focusBorder)}h1{font-size:21px}button{font:inherit;cursor:pointer;border:1px solid transparent;border-radius:2px;padding:6px 12px;background:var(--vscode-button-background);color:var(--vscode-button-foreground);min-height:32px}button:disabled{opacity:.5;cursor:default}button:focus-visible,input:focus-visible,summary:focus-visible{outline:1px solid var(--vscode-focusBorder)}button.secondary{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}.muted{color:var(--vscode-descriptionForeground)}.issue{color:var(--vscode-editorWarning-foreground)}article{padding:14px 0;border-top:1px solid var(--vscode-panel-border)}summary{cursor:pointer;overflow-wrap:anywhere}pre{white-space:pre;overflow:auto;padding:12px;background:var(--vscode-textCodeBlock-background)}label{display:flex;gap:8px;align-items:baseline;margin:6px 0;overflow-wrap:anywhere}.choices{border:1px solid var(--vscode-panel-border);padding:10px;margin:10px 0}#status{margin:12px 0;white-space:pre-wrap;overflow-wrap:anywhere}p{max-width:90ch}@media(max-width:520px){header{align-items:flex-start;flex-direction:column}body{padding:12px}}
.merge-layout{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin:14px 0}.merge-action-card{border:1px solid var(--vscode-panel-border);border-radius:4px;padding:12px}.merge-action-card h2{font-size:14px;margin:0 0 8px}.merge-action-card p{font-size:12px;margin:6px 0}.merge-help{margin:10px 0}.file-heading{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.file-path{flex-basis:100%;font-size:11px;color:var(--vscode-descriptionForeground)}.editor-draft-note{border-left:2px solid var(--vscode-editorWarning-foreground);padding:5px 9px}.merge-toolbar{display:flex;gap:8px;flex-wrap:wrap;margin:9px 0}#status:not(:empty){border:1px solid var(--vscode-panel-border);border-left:3px solid var(--vscode-focusBorder);padding:10px}@media(max-width:650px){.merge-layout{grid-template-columns:1fr}}
</style></head><body><header><h1>${text('Metadata conflicts','Конфликты меты')}</h1><button id="refresh" class="secondary">${words.refresh}</button></header><div class="merge-layout"><section class="merge-action-card"><h2>${words.draftTitle}</h2><button id="apply" class="secondary">${words.apply}</button><p class="muted">${text('Apply only to the selected editor buffers. No save or Git operation.','Только правки в выбранных редакторах. Без сохранения и Git.')}</p></section><section class="merge-action-card save-actions"><h2>${words.saveTitle}</h2><button id="apply-save">${words.applySave}</button><label title="${words.stageHelp}"><input id="stage-saved" type="checkbox" ${this.stageOnSave!==false?'checked':''}>${words.stage}</label><p class="muted">${text('Saves only these files. Optional Git add follows verified saves; no commit.','Сохраняет только эти файлы. Git add - после проверки сохранения; без коммита.')}</p></section></div><details class="merge-help"><summary>${text('How this works','Как это работает')}</summary><p class="muted">${text('The preview includes unsaved editor text. If you edit it afterwards, refresh before applying. Arbitrary YAML conflicts are not guessed. Refresh never saves files.','Предпросмотр учитывает несохранённый текст редакторов. После новых правок обновите его перед применением. Произвольные конфликты YAML не разрешаются наугад. Обновление ничего не сохраняет.')}</p></details><div id="status" role="status"></div><main id="files"></main><script nonce="${nonce}">
const vscode=acquireVsCodeApi(),data=${serializeJsonForInlineScript(data)},words=${serializeJsonForInlineScript(words)},busy=${this.busy||this.loading||false},loading=${this.loading},applied=${this.applied},appliedUnsaved=${this.appliedUnsaved===true},status=${serializeJsonForInlineScript(this.status||'')};const add=(tag,value,parent)=>{const n=document.createElement(tag);if(value!==undefined)n.textContent=value;parent.append(n);return n};const statusNode=document.getElementById('status');statusNode.textContent=loading?words.loading:status||(applied?words.applied:!data.length?words.empty:'');statusNode.classList.toggle('xp-loading',loading);statusNode.setAttribute('aria-busy',String(loading));const apply=document.getElementById('apply'),applySave=document.getElementById('apply-save'),stageSaved=document.getElementById('stage-saved');apply.disabled=busy||applied||!data.length||data.some(item=>item.after===undefined);applySave.disabled=busy||(applied&&!appliedUnsaved)||!data.length||data.some(item=>item.after===undefined);stageSaved.disabled=busy||(applied&&!appliedUnsaved)||!data.length;if(appliedUnsaved)applySave.textContent=words.saveCurrent;document.getElementById('refresh').disabled=busy;document.getElementById('refresh').onclick=()=>vscode.postMessage({type:'refresh'});apply.onclick=()=>vscode.postMessage({type:'apply'});applySave.title=words.saveHelp;applySave.onclick=()=>vscode.postMessage({type:'apply-save',stage:stageSaved.checked});stageSaved.onchange=()=>{remember();vscode.postMessage({type:'stage-option',enabled:stageSaved.checked})};
const saved=vscode.getState()||{};
function remember(){const open={};document.querySelectorAll('details[data-file]').forEach(details=>open[details.dataset.file]=details.open);vscode.setState({scroll:window.scrollY,open,stage:stageSaved.checked})}
data.forEach((item,index)=>{
  const row=add('article',undefined,document.getElementById('files')),details=add('details',undefined,row);
  details.dataset.file=item.file;details.open=saved.open?.[item.file]??true;details.ontoggle=remember;
  const heading=add('summary',undefined,details);heading.className='file-heading';const parts=String(item.file).split(/[\\\\/]/);add('strong','▤ '+parts.slice(-2).join(' / '),heading);add('span',item.file,heading).className='file-path';
  add('p',item.after===undefined?words.wait:words.ready,details).className=item.after===undefined?'issue':'muted';
  if(item.dirty)add('p',words.dirty,details).className='editor-draft-note';if(!item.blocks&&item.after!==undefined)add('p',words.manual,details).className='muted';
  const tools=add('div',undefined,details);tools.className='merge-toolbar';const open=add('button',words.open,tools);open.className='secondary';open.onclick=()=>vscode.postMessage({type:'open',index});
  for(const issue of item.issues)add('p',issue,details).className='issue';
  for(const group of item.ambiguities){
    const box=add('div',undefined,details);box.className='choices';add('p',words.choose,box);
    for(const mapping of group.mappings){
      const label=add('label',undefined,box),checkbox=add('input',undefined,label);
      checkbox.type='checkbox';checkbox.value=mapping.id+': '+mapping.name;
      checkbox.checked=(item.choices[group.key]||[]).includes(checkbox.value);checkbox.disabled=busy||applied;
      add('span',checkbox.value,label);
      checkbox.onchange=()=>{remember();vscode.postMessage({type:'choice',index,key:group.key,values:Array.from(box.querySelectorAll('input:checked')).map(input=>input.value)})};
    }
  }
  if(item.after!==undefined){
    const button=add('button',words.diff,details);button.className='secondary';button.disabled=busy||applied;
    button.onclick=()=>vscode.postMessage({type:'diff',index});
    const preview=add('details',undefined,details);add('summary',words.preview,preview);add('pre',item.after,preview);
  }
});
requestAnimationFrame(()=>window.scrollTo(0,Number(saved.scroll)||0));window.addEventListener('scroll',remember,{passive:true});
</script></body></html>`;
  }
}
