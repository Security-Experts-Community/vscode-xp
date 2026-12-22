import * as vscode from 'vscode';
import { ContentTreeBaseItem } from '../../models/content/contentTreeBaseItem';

export interface ContentAction extends vscode.QuickPickItem { command?:string; }

export const contentActionShortcutLetters:Record<string,string>={
  'xp.contentTree.actions':'a','MetaInfoView.showMetaInfoEditor':'m',
  'ModularTestEditorView.showEditor':'u','IntegrationTestEditorView.showEditor':'i',
  'LocalizationView.showLocalizationEditor':'l','xp.tests.run':'t','xp.contentTree.verifyFolder':'v',
  'xp.diagnostics.affected':'f','xp.diagnostics.captureBaseline':'b','xp.tests.results':'r',
  'xp.contentTree.duplicateItemCommand':'d','xp.contentTree.relations':'c','xp.contentTree.revealFile':'e',
  'xp.contentTree.loadIssues':'p','xp.contentTree.onTableSelectionChange':'o'
};
let readSelection:()=>readonly ContentTreeBaseItem[]=()=>[];
export function bindContentActionSelection(read:()=>readonly ContentTreeBaseItem[]):vscode.Disposable{
  readSelection=read;
  return new vscode.Disposable(()=>{if(readSelection===read)readSelection=()=>[];});
}
/** Keyboard commands receive no tree argument. Only the explicit keybinding marker resolves selection. */
export function withContentActionTarget<Args extends unknown[], Result>(
  command: string, action: (...args: Args) => Result
): (...args: Args) => Result | undefined;
export function withContentActionTarget(command: string, action: (...args: unknown[]) => unknown) {
  return (...args: unknown[]) => {
    const [target, ...remaining] = args;
    if (!target || typeof target !== 'object' || !('xpTreeShortcut' in target) || target.xpTreeShortcut !== true) {
      return action(...args);
    }
    const selection=readSelection();if(selection.length!==1)return;
    const item=selection[0],kind=item.contextValue;
    const supported=contentActions(kind,'en').some(entry=>entry.command===command)||command==='xp.contentTree.actions'||
      command==='xp.diagnostics.captureBaseline'&&['Normalization','Macros','Aggregation','Table'].includes(kind)||
      command==='xp.contentTree.deleteItemCommand'&&kind!=='KbRoot'||
      command==='LocalizationView.showLocalizationEditor'&&kind==='Table'||
      ['PackageFolder','AuxiliaryFolder','ContentRoot','AnotherFolder'].includes(kind)&&
        (command==='xp.contentTree.renameItemCommand'||command==='xp.contentTree.verifyFolder'&&['PackageFolder','AnotherFolder'].includes(kind));
    if(supported)return action(item, ...remaining);
  };
}

/** VS Code omits command icons in native context menus; a native QuickPick keeps them visible. */
export function contentActions(kind:string,language:string):ContentAction[]{
  const ru=language.startsWith('ru'),text=(en:string,russian:string)=>ru?russian:en;
  const entries:ContentAction[]=[];
  const group=(en:string,russian:string)=>entries.push({label:text(en,russian),kind:vscode.QuickPickItemKind.Separator});
  const add=(icon:string,en:string,russian:string,command:string)=>entries.push({label:`$(${icon}) ${text(en,russian)}`,command,
    description:contentActionShortcutLetters[command]?`Ctrl+Alt+${contentActionShortcutLetters[command].toUpperCase()}`:
      command==='xp.contentTree.renameItemCommand'?'F2':command==='xp.contentTree.deleteItemCommand'?'Del':undefined});
  const rules=['Normalization','Correlation','Enrichment','Aggregation'];
  const content=[...rules,'Macros','Table'];
  if(content.includes(kind)){
    group('Editors','Редакторы');
    if(kind==='Correlation')add('debug-alt','Integration tests','Интеграционные тесты','IntegrationTestEditorView.showEditor');
    if(kind==='Normalization')add('beaker','Unit tests','Модульные тесты','ModularTestEditorView.showEditor');
    if(kind==='Normalization')add('globe','Localization','Локализация','LocalizationView.showLocalizationEditor');
    add('settings-gear','Metadata','Метаданные','MetaInfoView.showMetaInfoEditor');
    if(kind==='Correlation')add('globe','Localization','Локализация','LocalizationView.showLocalizationEditor');
    if(['Correlation','Enrichment'].includes(kind))add('beaker','Unit tests','Модульные тесты','ModularTestEditorView.showEditor');
    if(['Enrichment','Aggregation'].includes(kind))add('debug-alt','Integration tests','Интеграционные тесты','IntegrationTestEditorView.showEditor');
    if(['Enrichment','Aggregation'].includes(kind))add('globe','Localization','Локализация','LocalizationView.showLocalizationEditor');
    if(kind==='Table')add('table','Edit table list','Редактировать табличный список','xp.contentTree.onTableSelectionChange');
    group('Checks','Проверки');
    if(rules.includes(kind))add('play','Run rule tests','Запустить тесты правила','xp.tests.run');
    if(['Normalization','Correlation','Enrichment'].includes(kind))add('check-all','Run validation','Запустить валидацию','xp.contentTree.verifyFolder');
    add('references','Content checks','Проверка контента','xp.diagnostics.affected');
    if(rules.includes(kind))add('list-tree','Test results','Результаты тестов','xp.tests.results');
    group('Navigation','Навигация');
    add('type-hierarchy','Relations','Связи','xp.contentTree.relations');
    add('files','Reveal in File Explorer','Показать в проводнике','xp.contentTree.revealFile');
    group('Files','Файлы');
    add('edit','Rename','Переименовать','xp.contentTree.renameItemCommand');
    if(kind==='Correlation')add('copy','Duplicate','Создать копию','xp.contentTree.duplicateItemCommand');
    add('trash','Delete','Удалить','xp.contentTree.deleteItemCommand');
  }else if(kind==='contentLoadError')add('warning','Load problems','Проблемы загрузки','xp.contentTree.loadIssues');
  else if(['PackageFolder','AnotherFolder'].includes(kind))add('references','Content checks','Проверка контента','xp.diagnostics.affected');
  if(!content.includes(kind))add('files','Reveal in File Explorer','Показать в проводнике','xp.contentTree.revealFile');
  return entries;
}

export async function showContentActions(item:ContentTreeBaseItem):Promise<void>{
  if(!item?.getFilePath())return;
  const availableCommands = new Set(await vscode.commands.getCommands());
  const actions = contentActions(item.contextValue, vscode.env.language);
  const availableActions = actions.filter((action, index) => {
    if (action.command) return availableCommands.has(action.command);
    for (let next = index + 1; next < actions.length && actions[next].command; next++) {
      if (availableCommands.has(actions[next].command)) return true;
    }
    return false;
  });
  const action = await vscode.window.showQuickPick(availableActions, {
    title:item.getName(),placeHolder:vscode.env.language.startsWith('ru')?'Выберите действие':'Choose an action',matchOnDescription:true
  });
  if(action?.command)await vscode.commands.executeCommand(action.command,item);
}
