import { checkTableDraft, encodeTableKeys, saveTableForm } from '../../../helpers/tableForm';
import * as path from 'path';
import { Configuration } from '../../../models/configuration';

import { FileSystemHelper } from '../../../helpers/fileSystemHelper';
import { TableHelper } from '../../../helpers/tableHelper';
import { YamlHelper } from '../../../helpers/yamlHelper';
import { XpException } from '../../../models/xpException';
import {
  getUnsupportedTableEditorReason,
  TableListCommand,
  TableListMessage,
  TableView
} from './tableListCommandBase';
import { DialogHelper } from '../../../helpers/dialogHelper';
import { TableListsEditorViewProvider } from '../tableListsEditorViewProvider';
import { Table } from '../../../models/content/table';
import { ContentTreeProvider } from '../../contentTree/contentTreeProvider';
import { JsHelper } from '../../../helpers/jsHelper';
import {
  saveTableDirectory,
  sourceDigest,
  validateTableDirectoryName
} from '../../../helpers/tableDirectoryTransaction';

export class SaveTableListCommand implements TableListCommand {
  public processMessage(message: TableListMessage): void {
    if (message.command !== SaveTableListCommand.commandName) {
      throw new XpException(`Вызвана некорректная команда ${message.command}`);
    }

    if (!message.payload) {
      throw new XpException(
        `В команду ${SaveTableListCommand.commandName} не было передано поле 'payload'`
      );
    }

    const jsonTableView = message.payload;
    const tableObject = jsonTableView;
    const unsupported = getUnsupportedTableEditorReason(tableObject);
    if (unsupported) throw new XpException(`${unsupported}. Правьте ТС в текстовом редакторе; сохранение формы отключено`);

    if (!tableObject.name) {
      throw new XpException(`Не задано имя табличного списка. Задайте его и повторите`);
    }
    validateTableDirectoryName(tableObject.name);

    if (!tableObject.metainfo.ruDescription && !tableObject.metainfo.enDescription) {
      throw new XpException(
        `Не задано описание табличного списка. Задайте хотя бы описание на одном языке и повторите`
      );
    }

    if (['CorrelationRule', 'EnrichmentRule'].includes(tableObject.fillType) &&
        (!Number.isInteger(tableObject.typicalSize) || !Number.isInteger(tableObject.maxSize) ||
         tableObject.typicalSize < 0 || tableObject.maxSize < 1 ||
         tableObject.typicalSize >= tableObject.maxSize || !Number.isInteger(tableObject.ttl) || tableObject.ttl < 0)) {
      throw new XpException(
        `Не может типичный размер табличного списка быть больше или равен максимальному. Исправьте данные параметры и повторите`
      );
    }
    if (tableObject.fillType === 'Registry' && tableObject.defaults?.PT?.length && tableObject.defaults?.LOC?.length) {
      throw new XpException('SDK допускает defaults только одного происхождения: PT или LOC. Данные не изменены.');
    }

    // Проверяем уникальность полей
    if (!Array.isArray(tableObject.fields)) throw new XpException("Не заданы поля табличного списка");
    const columnNames = tableObject.fields.map((f) => TableHelper.getFieldName(f));
    if (!columnNames.length || columnNames.some(name => !/^[a-z][a-z0-9_.]{0,31}$/i.test(name))) {
      throw new XpException('Задайте корректные имена всех колонок табличного списка');
    }
    if (!tableObject.fields.some(field => field[TableHelper.getFieldName(field)].primaryKey)) {
      throw new XpException('Табличному списку нужен хотя бы один первичный ключ');
    }
    const duplicateColumnName = JsHelper.findDuplicates(columnNames);
    if (duplicateColumnName) {
      throw new XpException(
        `Имена колонок должны быть уникальными в рамках табличного списка. Колонка ${duplicateColumnName} дублируется`
      );
    }

    const problem = checkTableDraft(tableObject);
    if (problem) throw new XpException(problem);
    this._message = message;
  }

  async execute(webView: TableListsEditorViewProvider): Promise<boolean> {
    const tableObject = this._message.payload;
    if (!tableObject?.fillType) {
      throw new XpException('Не задан тип табличного списка. Выберете тип из списка и повторите');
    }

    const original = webView.getTable();
    const expectedSourceDigest = original ? await sourceDigest(original.getDirectoryPath()) : undefined;
    const declared = original ? YamlHelper.parse(await FileSystemHelper.readContentFile(original.getFilePath())).name : undefined;
    // A folder may have a legacy spelling. A new form name is the only rename signal.
    const rename = !!original && declared !== tableObject.name;
    const targetName = original && !rename ? original.getName() : tableObject.name;
    const parentDirectory = original
      ? original.getParentPath()
      : webView.getParentItem().getDirectoryPath();
    const transaction = await saveTableDirectory({
      parentDirectory,
      originalName: original?.getName(),
      expectedSourceDigest,
      newName: targetName,
      assertCanReplace: (directory) => FileSystemHelper.assertNoDirtyDocuments(directory, true),
      save: async (stagedDirectory) => {
        // Read and edit only the staged model: metadata serialization mutates its in-memory state.
        this._newTable = original
          ? await Table.parseFromDirectory(stagedDirectory, original.getFileName())
          : Table.create(tableObject.name, tableObject.fillType, path.dirname(stagedDirectory));
        await saveTableForm(this._newTable, tableObject, !!original, rename);
      }
    });
    this._newTable.setParentPath(parentDirectory);
    if (original) {
      // Publish model changes only after the directory swap succeeded.
      original.setName(this._newTable.getName());
      original.setTableType(this._newTable.getTableType());
      original.setMetaInfo(this._newTable.getMetaInfo());
      original.setRuDescription(this._newTable.getRuDescription());
      original.setEnDescription(this._newTable.getEnDescription());
      await original.setRuleCode(await this._newTable.getRuleCode(), false);
    }
    if (transaction.retainedBackup) {
      DialogHelper.showWarning(
        Configuration.get().getMessage('View.Dialogs.TableSavedBackupRetained', transaction.retainedBackup)
      );
    }

    // Дерево обновляем целиком, так как иначе не будет выделены все директории выше, относительно измененного объекта.
    ContentTreeProvider.refresh();
    webView.setTable(original || this._newTable);

    if (original) {
      DialogHelper.showInfo(Configuration.get().getMessage('View.Dialogs.TableSaved'));
      return true;
    }

    DialogHelper.showInfo(Configuration.get().getMessage('View.Dialogs.TableSaved'));
    return true;
  }

  protected convertKeysToYamlFormat(tableObject: TableView): void {
    encodeTableKeys(tableObject);
  }

  protected getMessage(): TableListMessage {
    return this._message;
  }

  private _message: TableListMessage;
  private _newTable: Table;

  static get commandName(): string {
    return 'TableListEditor.saveTableList';
  }
}
