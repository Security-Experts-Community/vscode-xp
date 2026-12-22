import * as crypto from 'crypto';
import * as path from 'path';
import { contentMutationMessage } from './contentMutationMessages';
import { EditorConflictException } from '../models/xpException';

/**
 * One editor action. Start with the exact snapshot admitted by the form.
 * Each writer checks its captured bytes against this map before staging,
 * then projects only its own changes. Reject a different final tree.
 */
export class ContentFileAdmission {
  public readonly expected = new Map<string, string>();

  private static hash(bytes: Buffer): string {
    return crypto.createHash('sha256').update(bytes).digest('hex');
  }

  public plan(file: string, before: Buffer | undefined, after: Buffer | undefined): void {
    const absolute = path.resolve(file);
    if (this.expected.get(absolute) !== (before === undefined ? undefined : ContentFileAdmission.hash(before))) {
      throw new EditorConflictException(contentMutationMessage(
        'Файл изменился после проверки формы. Обновите редактор перед сохранением.',
        'The file changed after the form was checked. Reload the editor before saving.'
      ));
    }
    if (after === undefined) this.expected.delete(absolute);
    else this.expected.set(absolute, ContentFileAdmission.hash(after));
  }

  public matches(observed: ReadonlyMap<string, string>): boolean {
    if (this.expected.size !== observed.size) return false;
    for (const [file, hash] of this.expected) if (observed.get(file) !== hash) return false;
    return true;
  }
}
