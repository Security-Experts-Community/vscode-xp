import { FileSystemHelper } from '../../../helpers/fileSystemHelper';
import { tableToView } from '../../../helpers/tableForm';
import { YamlHelper } from '../../../helpers/yamlHelper';
import { Table } from '../../../models/content/table';
import { XpException } from '../../../models/xpException';
import {
  TableListCommand,
  TableListMessage,
  TableView
} from './tableListCommandBase';
import { TableListsEditorViewProvider } from '../tableListsEditorViewProvider';

export class DocumentIsReadyCommand implements TableListCommand {
  public processMessage(message: TableListMessage): void {
    if (message.command !== DocumentIsReadyCommand.commandName) {
      throw new XpException(`Вызвана некорректная команда ${message.command}`);
    }
  }

  async execute(webView: TableListsEditorViewProvider): Promise<boolean> {
    const table = webView.getTable();

    let tableObject = {};
    // Либо открываем таблицу, либо передаем значения по умолчанию для новой.
    if (table) {
      tableObject = await this.tableToEditorJsonView(table);
    } else {
      tableObject = {
        name: '',
        type: 1,
        fillType: 'Registry',
        userCanEditContent: true,
        ttl: TableListsEditorViewProvider.DEFAULT_TTL_PER_SEC,
        maxSize: TableListsEditorViewProvider.DEFAULT_MAX_SIZE,
        typicalSize: TableListsEditorViewProvider.DEFAULT_TYPICAL_SIZE,
        metainfo: {
          ruDescription: '',
          enDescription: ''
        },
        fields: [
          {
            '': {
              type: 'String',
              primaryKey: true,
              index: true,
              nullable: false
            }
          }
        ],
        defaults: this._getEmptyDefaults()
      };
    }

    return webView.postMessage({
      command: 'TableListEditor.setState',
      payload: tableObject as TableView
    });
  }

  public async tableToEditorJsonView(table: Table): Promise<TableView> {
    if (!table) {
      return null;
    }

    const text = await FileSystemHelper.readContentFile(table.getFilePath());
    return tableToView(table, YamlHelper.parse(text));
  }

  private _getEmptyDefaults() {
    return {
      PT: [],
      LOC: []
    };
  }

  static get commandName(): string {
    return 'documentIsReady';
  }
}
