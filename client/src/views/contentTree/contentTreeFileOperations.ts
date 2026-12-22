import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { Configuration } from '../../models/configuration';
import { ContentTreeBaseItem } from '../../models/content/contentTreeBaseItem';
import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { mutateContentItem } from '../../helpers/contentItemMutation';
import { mutateContentDirectory } from '../../helpers/contentDirectoryTransaction';
import { withContentWriteLocks } from '../../helpers/resourceWriteCoordinator';
import { EditorDocumentSession } from '../editorDocumentSession';
import { NameValidator } from '../../models/nameValidator';

const key = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
const within = (root: string, file: string) => {const relative = path.relative(root, file); return !relative || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);};
const exists = (file: string) => fs.promises.lstat(file).catch(error => {if (error.code === 'ENOENT') return undefined; throw error;});

/** Explorer actions retain the fork's dirty-form, root and non-overwriting publication fences. */
export class ContentTreeFileOperations {
  static isMovable(item: ContentTreeBaseItem): boolean { return !!item && !['KbRoot', 'ContentRoot'].includes(item.contextValue); }
  static getTargetDirectoryPath(target: ContentTreeBaseItem): string { return target.isFolder() ? target.getDirectoryPath() : target.getParentPath(); }
  static topLevel(items: readonly ContentTreeBaseItem[]): ContentTreeBaseItem[] {
    const unique = [...new Map(items.map(item => [key(item.getDirectoryPath()), item])).values()];
    return unique.filter(item => !unique.some(parent => parent !== item && within(key(parent.getDirectoryPath()), key(item.getDirectoryPath()))));
  }
  private static async contained(config: Configuration, file: string): Promise<string> {
    const root = await fs.promises.realpath(config.getKbFullPath()), target = path.resolve(file), real = await fs.promises.realpath(target);
    if (!within(key(root), key(target)) || !within(key(root), key(real))) throw new Error('The explorer target is outside the knowledgebase.');
    if ((await fs.promises.lstat(target)).isSymbolicLink()) throw new Error('Explorer operations do not follow directory links.');
    return real;
  }
  private static writable(directory: string): void {
    FileSystemHelper.assertNoDirtyDocuments(directory, true);
    if (EditorDocumentSession.findBlockingContentEditor(directory)) throw new Error('Save the open content form before moving or copying this content.');
  }
  static async move(config: Configuration, items: ContentTreeBaseItem[], targetDirectory: string): Promise<string[]> {
    const target = await this.contained(config, targetDirectory);
    if (!(await fs.promises.stat(target)).isDirectory()) throw new Error('The paste target must be a directory.');
    const moves: {source: string; target: string; signature: string}[] = [];
    for (const item of this.topLevel(items)) {
      if (!this.isMovable(item)) throw new Error('Knowledgebase and content roots cannot be moved.');
      const source = await this.contained(config, item.getDirectoryPath()), destination = path.join(target, path.basename(source));
      if (key(source) === key(destination)) continue;
      if (within(key(source), key(target))) throw new Error('Cannot move content into itself.');
      const sourceKind = /(?:^|[\\/])(normalization_formulas|correlation_rules|enrichment_rules|aggregation_rules|rules_filters|tabular_lists)(?:[\\/]|$)/.exec(source)?.[1];
      const targetKind = /(?:^|[\\/])(normalization_formulas|correlation_rules|enrichment_rules|aggregation_rules|rules_filters|tabular_lists)(?:[\\/]|$)/.exec(target)?.[1];
      if (sourceKind && sourceKind !== targetKind) throw new Error('Move this content into a folder of the same content type.');
      if (!sourceKind && (!['packages', 'objects'].includes(path.basename(path.dirname(source)).toLowerCase()) || !['packages', 'objects'].includes(path.basename(target).toLowerCase())))
        throw new Error('Move a package only into a packages or objects root.');
      if (await exists(destination)) throw new Error('The destination already exists: ' + destination);
      const info = await fs.promises.lstat(source);
      moves.push({source, target: destination, signature: `${info.dev}:${info.ino}`});
    }
    if (!moves.length) return [];
    return withContentWriteLocks(moves.flatMap(move => [move.source, move.target]), async () => {
      const recheck = async () => {
        for (const move of moves) {
          await this.contained(config, move.source); await this.contained(config, path.dirname(move.target));
          this.writable(move.source); this.writable(move.target);
          if (await exists(move.target)) throw new Error('The destination appeared before the move: ' + move.target);
        }
      };
      await recheck();
      const edit = new vscode.WorkspaceEdit();
      for (const move of moves) edit.renameFile(vscode.Uri.file(move.source), vscode.Uri.file(move.target), {overwrite: false});
      try {
        if (!await vscode.workspace.applyEdit(edit)) throw new Error('VS Code could not complete the move.');
        return moves.flatMap(move => [move.source, move.target]);
      } catch (error) {
        // WorkspaceEdit file actions need not be atomic. Undo only our exact
        // moved directory and only into an absent source; never overwrite races.
        const retained: string[] = [];
        for (const move of [...moves].reverse()) {
          const source = await exists(move.source), targetInfo = await exists(move.target);
          if (!source && targetInfo && `${targetInfo.dev}:${targetInfo.ino}` === move.signature) {
            const rollback = new vscode.WorkspaceEdit(); rollback.renameFile(vscode.Uri.file(move.target), vscode.Uri.file(move.source), {overwrite: false});
            try { if (!await vscode.workspace.applyEdit(rollback)) retained.push(move.target); }
            catch { retained.push(move.target); }
          } else if (!source) retained.push(move.target);
        }
        throw new Error(String(error) + (retained.length ? '\nMoved content retained at: ' + retained.join(', ') : ''));
      }
    });
  }
  static async copy(config: Configuration, items: ContentTreeBaseItem[], targetDirectory: string): Promise<string[]> {
    const target = await this.contained(config, targetDirectory);
    if (!(await fs.promises.stat(target)).isDirectory()) throw new Error('The paste target must be a directory.');
    const sources = this.topLevel(items.filter(this.isMovable));
    const created: string[] = [];
    for (const item of sources) {
      const source = await this.contained(config, item.getDirectoryPath());
      if (item.isFolder() && within(key(source), key(target))) {
        throw new Error(config.getMessage('View.ObjectTree.Message.CannotCopyIntoItself', item.getName()));
      }
      const basename = path.basename(source);
      let name = basename;
      if (!item.isFolder() || await exists(path.join(target, name))) {
        let index = 1;
        name = basename + '_copy';
        while (await exists(path.join(target, name))) name = basename + '_copy' + (++index);
      }
      if (sources.length === 1) {
        const suggested = await vscode.window.showInputBox({
          value: name,
          ignoreFocusOut: true,
          prompt: config.getMessage(item.isFolder() ? 'NameOfNewFolder' : 'NameOfNewRule'),
          validateInput: value => this.validateCopyName(config, item, value, target)
        });
        if (!suggested) return created;
        name = suggested.trim();
      }
      const validation = this.validateCopyName(config, item, name, target);
      if (validation) throw new Error(validation);
      const destination = path.join(target, name);
      const copied = await withContentWriteLocks([source, destination], async () => {
        await this.contained(config, item.getDirectoryPath());
        await this.contained(config, targetDirectory);
        this.writable(source);
        this.writable(destination);
        if (item.getObjectType() === 'CR') {
          return (await mutateContentItem(item, name, true, target)).item.getDirectoryPath();
        }
        const result = await mutateContentDirectory({
          source,
          newName: name,
          duplicate: true,
          rawDirectoryCopy: true,
          destinationParent: target,
          transform: async () => {},
          assertCanReplace: directory => this.writable(directory)
        });
        return result.directory;
      });
      created.push(copied);
    }
    return created;
  }

  private static validateCopyName(config: Configuration, item: ContentTreeBaseItem, name: string, target: string): string | undefined {
    const value = name.trim();
    if (!value) return config.getMessage('EmptyName');
    if (!item.isFolder()) return NameValidator.validate(value, config, target);
    if (/[<>:"/\\|?*]|[. ]$/.test(value) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)) {
      return config.getMessage('NameContainsInvalidCharacters');
    }
    if (fs.existsSync(path.join(target, value))) return config.getMessage('AlreadyExists');
    return undefined;
  }
}
