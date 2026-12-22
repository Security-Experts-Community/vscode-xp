import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as yaml from 'js-yaml';
import { ContentTreeBaseItem } from '../models/content/contentTreeBaseItem';
import { ContentFolder, ContentFolderType } from '../models/content/contentFolder';
import { RuleBaseItem } from '../models/content/ruleBaseItem';
import { ArgumentException } from '../models/argumentException';
import { Correlation } from '../models/content/correlation';
import { Enrichment } from '../models/content/enrichment';
import { Aggregation } from '../models/content/aggregation';
import { Normalization } from '../models/content/normalization';
import { Macros } from '../models/content/macros';
import { Table } from '../models/content/table';
import { mutateContentDirectory, isWithinContentDirectory } from './contentDirectoryTransaction';
import { ContentIdentity, editIdentityYaml, readDeclaredContentName, renameContentSource, renameTestIdentity } from './contentIdentityEdit';
import { contentMutationMessage as message } from './contentMutationMessages';
import { EditorDocumentSession } from '../views/editorDocumentSession';
import { normalizationEventIdRenames } from './normalizationRename';

export function findDirtyContentDocument(directory: string): vscode.TextDocument | undefined {
  return vscode.workspace.textDocuments.find(document => document.isDirty && isWithinContentDirectory(directory, document.fileName));
}

async function parseLike(item: ContentTreeBaseItem, directory: string): Promise<ContentTreeBaseItem> {
  if (item.isFolder()) return ContentFolder.create(directory, item.contextValue as ContentFolderType);
  const parsers = { CR: Correlation.parseFromDirectory, ER: Enrichment.parseFromDirectory, AR: Aggregation.parseFromDirectory, NF: Normalization.parseFromDirectory, RF: Macros.parseFromDirectory, TL: Table.parseFromDirectory };
  const parser = parsers[item.getObjectType()];
  if (!parser) throw new Error(message('Данный тип контента не поддерживает переименование', 'This content type does not support renaming'));
  return parser(directory, item.getFileName());
}

/** The selected model is never mutated before publication, including failed/cancelled operations. */
export async function mutateContentItem(item: ContentTreeBaseItem, newName: string, duplicate = false, destinationParent?: string): Promise<{ item: ContentTreeBaseItem; retainedBackup?: string }> {
  const source = item.getDirectoryPath();
  const assertCanReplace = (directory: string) => {
    const dirty = findDirtyContentDocument(directory);
    if (dirty) throw new Error(message(`Сначала сохраните изменения в файле ${dirty.fileName}`, `Save changes to ${dirty.fileName} first`));
    const editor = EditorDocumentSession.findBlockingContentEditor(directory);
    if (editor) throw new Error(editor.writing
      ? message(`Дождитесь завершения сохранения формы: ${editor.directory}`, `Wait for the editor to finish saving: ${editor.directory}`)
      : message(`Сначала сохраните изменения в открытой форме: ${editor.directory}`, `Save changes in the open editor first: ${editor.directory}`));
  };
  assertCanReplace(source);
  const lease = EditorDocumentSession.lockContentDirectory(source);
  try {
    const transaction = await mutateContentDirectory({ source, newName, duplicate, destinationParent, assertCanReplace, transform: async staged => {
    if (item.isFolder()) return;
    const kind = item.getObjectType() as ContentIdentity['kind'];
    if (kind !== 'NF' && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(newName))
      throw new Error(message('Имя правила должно начинаться с латинской буквы или _', 'A rule name must start with a Latin letter or _'));
    if (kind === 'NF' && duplicate) throw new Error(message('Копирование нормализации требует отдельного event id и не поддерживается этой командой', 'Duplicating a normalization requires a separate event id and is not supported by this command'));
    const primary = path.join(staged, item.getFileName());
    const sourceCode = await fs.promises.readFile(primary, 'utf8');
    // Empty event-rule drafts have a folder identity but no declaration to rewrite.
    // Restrict this fallback to blank/#comment lines, not masked string literals or malformed code.
    const draft = ['CR', 'ER', 'AR'].includes(kind) && sourceCode.split(/\r\n?|\n/)
      .every(line => /^\s*(?:#.*)?$/.test(line));
    const oldName = kind === 'NF' ? item.getName() : readDeclaredContentName(sourceCode, kind) || (draft ? item.getName() : undefined);
    if (!oldName) throw new ArgumentException(message(
      'Не найдено однозначное имя/id в файле правила', 'No unambiguous name/id was found in the rule file'), 'source');
    const identity: ContentIdentity = { kind, oldName, newName, oldDirectoryName: item.getName() };
    if (kind === 'NF') identity.eventIds = normalizationEventIdRenames(sourceCode, item.getName(), newName);
    if (duplicate && fs.existsSync(path.join(staged, 'metainfo.yaml'))) {
      const metadata = yaml.load(await fs.promises.readFile(path.join(staged, 'metainfo.yaml'), 'utf8')) as { EventDescriptions?: { LocalizationId?: unknown }[] } | undefined;
      identity.localizationIds = {};
      const used = new Set<string>();
      for (const [index, entry] of (metadata?.EventDescriptions || []).entries()) {
        const id = entry.LocalizationId;
        if (typeof id !== 'string') continue;
        const prefix = [oldName, item.getName()].find(name => id === name || id.startsWith(name + '_'));
        let next = prefix ? newName + id.slice(prefix.length) : `${newName}_${index + 1}`;
        while (used.has(next)) next += '_copy';
        used.add(next);
        identity.localizationIds[id] = next;
      }
    }
    if (!draft) await fs.promises.writeFile(primary, renameContentSource(sourceCode, identity), 'utf8');
    let objectId: string | null | undefined;
    if (duplicate) {
      // A fresh parsed model generates an ID using the new name (and the table fill type).
      const candidate = await parseLike(item, staged) as RuleBaseItem;
      objectId = candidate.generateObjectId() || null;
    }
    for (const [relative, type] of [['metainfo.yaml', 'metadata'], ['i18n/i18n_ru.yaml', 'localization'], ['i18n/i18n_en.yaml', 'localization']] as const) {
      const file = path.join(staged, relative);
      if (!fs.existsSync(file)) continue;
      const text = await fs.promises.readFile(file, 'utf8');
      const changed = editIdentityYaml(text, identity, type, objectId);
      if (changed !== text) await fs.promises.writeFile(file, changed, 'utf8');
    }
    const tests = path.join(staged, 'tests');
    if (fs.existsSync(tests)) {
      for (const name of await fs.promises.readdir(tests)) {
        if (!/\.(?:tc|sc)$/.test(name) && !(kind === 'NF' && /^norm_\d+\.js$/.test(name))) continue;
        const file = path.join(tests, name);
        const text = await fs.promises.readFile(file, 'utf8');
        const changed = renameTestIdentity(text, identity);
        if (changed !== text) await fs.promises.writeFile(file, changed, 'utf8');
      }
    }
    await parseLike(item, staged);
    } });
    return { item: await parseLike(item, transaction.directory), retainedBackup: transaction.retainedBackup };
  } finally { lease.dispose(); }
}
