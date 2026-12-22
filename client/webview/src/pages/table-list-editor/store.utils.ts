import { proxyMap } from 'valtio/utils';
import { TableColumn, TableDefaultsRecord, TableList, TableListDto } from '~/types';
import { state } from './store';

/**
 * This file contains utility functions for transforming the data for convenient
 * use on the client, and vice versa
 */

// Converts initial data into a more suitable format to work with on the client
export const preprocessData = (data: TableListDto) => {
  const columns = data.fields.map((field) => {
    const [[name, columnData]] = Object.entries(field);
    return { id: window.crypto.randomUUID(), name, originalName: name, data: { ...columnData } };
  });
  return {
    ...data,
    columns,
    defaults: {
      PT: (data.defaults?.PT ?? []).reduce((result, values) => {
        const recordId = window.crypto.randomUUID();
        result.set(recordId, { id: recordId, values: preprocessDefaultValues(values, columns) });
        return result;
      }, proxyMap<string, TableDefaultsRecord>()),
      LOC: (data.defaults?.LOC ?? []).reduce((result, values) => {
        const recordId = window.crypto.randomUUID();
        result.set(recordId, { id: recordId, values: preprocessDefaultValues(values, columns) });
        return result;
      }, proxyMap<string, TableDefaultsRecord>())
    }
  };
};

// Preserve explicit null separately from a meaningful empty string.
export const preprocessDefaultValues = (values: Record<string, unknown>, columns: TableColumn[]) => {
  const result: Record<string, string | null> = {};
  for (const { id, name } of columns) {
    if (!Object.prototype.hasOwnProperty.call(values, name)) continue;
    result[id] = values[name] == null ? null : String(values[name]);
  }

  return result;
};

// Converts the data to initial format
export const postprocessData = (data: TableList) => {
  const result = {
    name: data.name,
    type: data.type,
    fillType: data.fillType,
    metainfo: { ...data.metainfo },
    compositeKey: data.compositeKey ? { ...data.compositeKey,
      compositeFields: (data.compositeKey.compositeFields as string[]).flatMap(original => {
        const column = data.columns.find(candidate => candidate.originalName === original);
        return column?.data.primaryKey ? [column.name] : [];
      }) } : undefined,
    fields: data.columns.map((column) => ({ [column.name]: { ...column.data } }))
  } as TableListDto;

  switch (data.fillType) {
    case 'Registry':
      result.userCanEditContent = data.userCanEditContent ?? true;
      result.defaults = {
        PT: Array.from(data.defaults.PT.values()).map(postprocessDefaultValues),
        LOC: Array.from(data.defaults.LOC.values()).map(postprocessDefaultValues)
      };
      break;

    case 'CorrelationRule':
    case 'EnrichmentRule':
      Object.assign(result, {
        ttl: data.ttl,
        maxSize: data.maxSize,
        typicalSize: data.typicalSize
      });
      break;
  }

  return result;
};

// Convert Number column values only; do not merge empty string and null.
// Save only the values of existing columns
export const postprocessDefaultValues = (record: TableDefaultsRecord) => {
  const result: Record<string, unknown> = {};

  // Extract only the values of existing columns
  state.data.columns.forEach((column) => {
    if (!Object.prototype.hasOwnProperty.call(record.values, column.id)) return;
    const value = record.values[column.id];
    if (value == null) {
      result[column.name] = null;
    } else {
      const { data } = column;
      result[column.name] = data.type == 'Number' ? Number(value) : value;
    }
  });

  return result;
};
