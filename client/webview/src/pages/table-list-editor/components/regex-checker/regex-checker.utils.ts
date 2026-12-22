import { DefaultsKey, TableList } from '~/types';

export type RegexCellSelection = { key: string; pattern: string; label: string; recordKey?: string };
export type RegexRecordOption = { key: string; recordId: string; origin: 'PT' | 'LOC'; pattern: string; label: string };

export function getRegexRecords(data: Pick<TableList, 'columns' | 'defaults'>, columnId: string): RegexRecordOption[] {
  if (!data.columns.some(column => column.id === columnId && column.data.type === 'Regex')) return [];
  const records: RegexRecordOption[] = [];
  for (const origin of ['PT', 'LOC'] as const) {
    let number = 0;
    for (const record of data.defaults[origin].values()) {
      number++;
      const pattern = record.values[columnId];
      if (pattern == null) continue;
      const brief = pattern.replace(/\s+/g, ' ');
      records.push({ key: JSON.stringify([origin, record.id]), recordId: record.id, origin, pattern,
        label: `${origin} #${number}: ${brief.length > 70 ? brief.slice(0, 70) + '…' : brief || '""'}` });
    }
  }
  return records;
}

export function getRegexColumnSelection(
  data: Pick<TableList, 'columns' | 'defaults'>, columnId: string, nonce: string
): RegexCellSelection | undefined {
  const column = data.columns.find(item => item.id === columnId && item.data.type === 'Regex');
  if (!column) return undefined;
  return { key: `${columnId}/${nonce}`, pattern: collectRegexPatterns(data, columnId)[0] ?? '', label: column.name };
}

export function getRegexCellSelection(
  data: Pick<TableList, 'columns' | 'defaults'>, columnId: string,
  origin: DefaultsKey, recordId: string, nonce: string
): RegexCellSelection | undefined {
  const column = data.columns.find(item => item.id === columnId && item.data.type === 'Regex');
  if (!column) return undefined;
  const record = getRegexRecords(data, columnId).find(item => item.origin === origin && item.recordId === recordId);
  if (!record) return undefined;
  return { key: `${columnId}/${record.key}/${nonce}`, recordKey: record.key,
    pattern: record.pattern, label: `${column.name} - ${record.label.split(':', 1)[0]}` };
}

export function collectRegexPatterns(data: Pick<TableList, 'columns' | 'defaults'>, columnId?: string): string[] {
  const columns = data.columns.filter(column => column.data.type === 'Regex' && (!columnId || column.id === columnId));
  const patterns = new Set<string>();
  for (const origin of ['PT', 'LOC'] as const) for (const record of data.defaults[origin].values()) {
    for (const column of columns) {
      const value = record.values[column.id];
      if (value != null) patterns.add(value);
    }
  }
  return [...patterns];
}
