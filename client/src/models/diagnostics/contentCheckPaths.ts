import * as fs from 'fs';
import * as path from 'path';
import type { CancellationToken } from 'vscode';
import { ChangedContentItem, selectedContentItems } from './changedContent';
import { inventoryContentPreviewOwners } from './changedContentPreview';
import { isWithinDirectory } from './diagnosticsConfiguration';
import { inventoryRepository } from './repositoryIndex';

export interface ContentCheckPath {
  path: string;
  directory: boolean;
}
export interface ManualContentScope {
  items: ChangedContentItem[];
  directories: ReadonlySet<string>;
  members: ReadonlySet<string>;
  fingerprint: string;
}

export const contentCheckPathKey = (file: string): string =>
  process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);

function belowAnyDirectory(file:string,directories:ReadonlySet<string>):boolean{
  for(let folder=path.dirname(file);;folder=path.dirname(folder)){
    if(directories.has(contentCheckPathKey(folder)))return true;
    if(folder===path.dirname(folder))return false;
  }
}
/** Every selection is resolved again before listing or executing its checks. */
export async function resolveContentCheckPaths(
  root: string,
  inputs: readonly string[],
  russian = false
): Promise<ContentCheckPath[]> {
  const resolvedRoot = path.resolve(root);
  const realRoot = await fs.promises.realpath(resolvedRoot);
  if (contentCheckPathKey(realRoot) !== contentCheckPathKey(resolvedRoot)) {
    throw new Error(russian ? 'Корень базы знаний проходит через ссылку.' : 'The knowledge base root resolves through a link.');
  }
  const selected = new Map<string, ContentCheckPath>();
  const errors = new Set<string>();
  for (const input of inputs) {
    if (!input.trim()) continue;
    const file = path.resolve(resolvedRoot, input);
    const key = contentCheckPathKey(file);
    if (selected.has(key)) continue;
    try {
      if (!isWithinDirectory(resolvedRoot, file) || key === contentCheckPathKey(resolvedRoot)) {
        throw new Error(russian ? 'Выберите путь внутри базы знаний.' : 'Choose a path inside the knowledge base.');
      }
      const stat = await fs.promises.lstat(file);
      const realFile = await fs.promises.realpath(file);
      if (stat.isSymbolicLink() || !isWithinDirectory(realRoot, realFile) || contentCheckPathKey(realFile) !== key) {
        throw new Error(russian ? 'Ссылки в выбранном пути не поддерживаются.' : 'Links in a selected path are not supported.');
      }
      if (!stat.isFile() && !stat.isDirectory()) {
        throw new Error(russian ? 'Выберите файл или папку.' : 'Choose a file or folder.');
      }
      selected.set(key, { path: file, directory: stat.isDirectory() });
    } catch (error) {
      const message = error.code === 'ENOENT'
        ? russian ? 'Путь не найден.' : 'Path not found.'
        : error.message;
      errors.add(`${input}: ${message}`);
    }
  }
  if (errors.size) throw new Error([...errors].join('\n'));
  return [...selected.values()];
}

/** Reuse the repository walk to bind owner membership without reading the files. */
export async function readManualContentScope(
  root:string,
  inputs:readonly string[],
  russian=false,
  token?:CancellationToken
):Promise<ManualContentScope|undefined>{
  const paths=await resolveContentCheckPaths(root,inputs,russian);
  if(token?.isCancellationRequested)return;
  // The owner lookup accepts file paths. This marker only starts its walk at
  // the directory itself; it is never opened or passed to execution.
  const direct=paths.map(entry=>entry.directory?path.join(entry.path,'.content-check-directory'):entry.path);
  const preview=await inventoryContentPreviewOwners(root,direct,token);
  if(token?.isCancellationRequested)return;
  if(!preview.completed)throw new Error(preview.warnings.slice(0,3).join('\n'));
  const folders=paths.filter(entry=>entry.directory).map(entry=>entry.path);
  const directories=[...new Set([...folders,...preview.files.map(file=>path.dirname(file.path))])];
  const catalog=await inventoryRepository(root,token,undefined,{mode:'owner-preview',directories});
  if(token?.isCancellationRequested)return;
  if(!catalog.completed)throw new Error(catalog.warnings.slice(0,3).join('\n'));
  const folderKeys=new Set(folders.map(contentCheckPathKey));
  const inFolders=(entry:{path:string})=>belowAnyDirectory(entry.path,folderKeys);
  const listedFiles=catalog.files.filter(inFolders);
  const dedupe=<T extends {path:string}>(values:T[]):T[]=>[...new Map(values.map(value=>[contentCheckPathKey(value.path),value])).values()];
  const inventory={...preview,rules:dedupe([...preview.rules,...catalog.rules.filter(inFolders)]),
    files:dedupe([...preview.files,...listedFiles])};
  const items=selectedContentItems(inventory,[...direct,...listedFiles.map(file=>file.path)]).filter(item=>item.exists);
  const matched=new Set(items.flatMap(item=>item.paths.map(contentCheckPathKey)));
  const unmatched=paths.filter((entry,index)=>!matched.has(contentCheckPathKey(direct[index]))&&
    (!entry.directory||!items.some(item=>isWithinDirectory(entry.path,item.sourcePath))));
  if(unmatched.length)throw new Error((russian?'Нет контента для проверки: ':'No checkable content: ')+
    unmatched.map(entry=>path.relative(root,entry.path)).join(', '));
  const members=new Set((catalog.scopeMembers??[]).map(contentCheckPathKey));
  const fingerprint=JSON.stringify([paths,items.map(item=>item.id),[...members].sort()]);
  return {items,directories:new Set(directories.map(contentCheckPathKey)),members,fingerprint};
}

export function hasUnlistedContent(scope:ManualContentScope,files:readonly {path:string}[]):boolean{
  return files.some(file=>!scope.members.has(contentCheckPathKey(file.path))&&belowAnyDirectory(file.path,scope.directories));
}
