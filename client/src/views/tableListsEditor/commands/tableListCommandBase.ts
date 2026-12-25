import { unsupportedTableValues } from '../../../helpers/tableForm';
import { TableListType } from '../../../models/content/table';
import { TableListsEditorViewProvider } from '../tableListsEditorViewProvider';

export class TableListMessage {
  command: string;
  payload: TableView;
  document?: string;
  editorDocument?: string;
  editorVersion?: number;
  editorRevision?: number;
}

export type TableFieldView = {
  index: boolean;
  nullable: boolean;
  primaryKey: boolean;
  type: string;
  unique: boolean;
  compositeFields?: string[];
};

export interface TableView {
  name: string;
  fillType: TableListType;
  type: number;
  ttl: number;
  maxSize: number | undefined;
  typicalSize: number | undefined;
  userCanEditContent: boolean;
  fields: Record<string, TableFieldView>[];
  metainfo: {
    ruDescription: string;
    enDescription: string;
    objectId: string;
  };
  defaults: Record<string, Record<string, string | number | null>[]>;
  /** UI-only copy of the hidden composite key, removed before serialization. */
  compositeKey?: TableFieldView;
}

export interface TableListCommand {
  processMessage(message: any): void;
  execute(webView: TableListsEditorViewProvider): Promise<boolean>;
}

/** Unsupported structures must stay in the text editor rather than lose hidden data on save. */
export function getUnsupportedTableEditorReason(table: unknown, translate?: (key: string, ...args: string[]) => string): string | undefined {
  if (!table || typeof table !== 'object' || Array.isArray(table)) return translate?.('View.Dialogs.TableInvalidStructure') ?? 'Некорректная структура ТС';
  const source = table as Record<string, unknown>;
  if (!['Registry', 'CorrelationRule', 'EnrichmentRule'].includes(String(source.fillType))) {
    return translate?.('View.Dialogs.TableUnsupportedType', String(source.fillType)) ?? `Тип ТС ${String(source.fillType)} пока не поддерживается формой`;
  }
  const defaults = source.defaults;
  if (defaults != null && (typeof defaults !== 'object' || Array.isArray(defaults))) return translate?.('View.Dialogs.TableInvalidDefaults') ?? 'Некорректная структура defaults';
  const origins = Object.keys(defaults ?? {}).filter(origin => !['PT', 'LOC'].includes(origin));
  if (origins.length) return translate?.('View.Dialogs.TableUnsupportedDefaultsOrigin', origins.join(', ')) ?? `Происхождение defaults ${origins.join(', ')} пока не поддерживается формой`;
  if (unsupportedTableValues(source)) {
    return translate?.('View.Dialogs.TableInvalidDefaults') ?? 'Структура колонок или значения defaults не поддерживаются формой';
  }
  return undefined;
}
