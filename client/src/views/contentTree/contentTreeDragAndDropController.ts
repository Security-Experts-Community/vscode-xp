import * as path from 'path';
import * as vscode from 'vscode';
import type { Configuration } from '../../models/configuration';
import type { ContentTreeBaseItem } from '../../models/content/contentTreeBaseItem';
import { ContentTreeFileOperations } from './contentTreeFileOperations';
import { ExceptionHelper } from '../../helpers/exceptionHelper';

export class ContentTreeDragAndDropController implements vscode.TreeDragAndDropController<ContentTreeBaseItem> {
  private readonly mime = 'application/vnd.code.tree.knowledgebasetree';
  private readonly issued = new WeakSet<object>();
  readonly dragMimeTypes = ['text/uri-list'];
  readonly dropMimeTypes = [this.mime];
  constructor(private readonly config: Configuration, private readonly refresh: () => void) {}
  handleDrag(source: readonly ContentTreeBaseItem[], transfer: vscode.DataTransfer): void {
    const items = source.filter(ContentTreeFileOperations.isMovable); if (!items.length) return;
    this.issued.add(items);
    transfer.set(this.mime, new vscode.DataTransferItem(items));
    transfer.set('text/uri-list', new vscode.DataTransferItem(items.map(item => vscode.Uri.file(item.getFilePath() || item.getDirectoryPath()).toString()).join('\r\n')));
  }
  async handleDrop(target: ContentTreeBaseItem | undefined, transfer: vscode.DataTransfer, token: vscode.CancellationToken): Promise<void> {
    const items = transfer.get(this.mime)?.value as ContentTreeBaseItem[] | undefined;
    if (!target || !items || !this.issued.has(items) || token.isCancellationRequested) return;
    const destination = ContentTreeFileOperations.getTargetDirectoryPath(target);
    const answer = await vscode.window.showWarningMessage(
      vscode.l10n.t('Move {0} item(s) to {1}?', items.length, path.basename(destination)), {modal: true}, vscode.l10n.t('Move'));
    if (answer !== vscode.l10n.t('Move') || token.isCancellationRequested) return;
    try {await ContentTreeFileOperations.move(this.config, items, destination);}
    catch (error) {await ExceptionHelper.show(error);}
    finally {this.refresh();}
  }
}
