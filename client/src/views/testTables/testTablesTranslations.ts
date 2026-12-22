import { Configuration } from '../../models/configuration';

const keys = [
  'Text', 'Tables', 'AddTable', 'Whitelisting', 'WhitelistingHint', 'TableName', 'Phase',
  'Before', 'Expected', 'Excluded', 'ExcludedHint', 'Add', 'Cancel', 'RemoveTable', 'AddRow', 'RemoveRow', 'Null',
  'Missing', 'Value', 'Required', 'UnknownColumn', 'RemoveColumn', 'ColumnName',
  'NoTables', 'RemainingCode', 'ReadOnly', 'Loading', 'LoadFailed', 'Issues', 'EmptyTable',
  'UnixSeconds', 'LiteralHint', 'ExpectedHint', 'InvalidName', 'OperationFailed', 'TypeError',
  'RequiredError', 'UnknownTable', 'UnsupportedType', 'DuplicateTable', 'StaleEdit',
  'InvalidData', 'AmbiguousTable', 'VirtualColumn', 'DateTimeFormat'
];

export function getTestTablesTranslations(config: Configuration): Record<string, string> {
  return Object.fromEntries(keys.map(key => ['TestTables' + key, config.getMessage('View.TestTables.' + key)]));
}
