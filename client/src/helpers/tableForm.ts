import { isDeepStrictEqual } from 'util';
import { isScalar, parseDocument, visit } from 'yaml';
import type { Table } from '../models/content/table';
import type { TableView } from '../views/tableListsEditor/commands/tableListCommandBase';
import { YamlHelper } from './yamlHelper';
import { readTestTableNumber } from './jsonNumberSafety';
import { JsHelper } from './jsHelper';

const formKeys = ['name', 'type', 'fillType', 'ttl', 'maxSize', 'typicalSize', 'userCanEditContent', 'fields', 'defaults'];
const names = (fields: any[]) => fields.map(field => Object.keys(field)[0]);
const has = (record: unknown, key: string) => Object.prototype.hasOwnProperty.call(record, key);
const json = (object: unknown) => JSON.parse(JSON.stringify(object));
const same = (left: unknown, right: unknown) => isDeepStrictEqual(json(left), json(right));

/** A supported form must be able to express every field of a row. */
export function unsupportedTableValues(source: any): boolean {
  const fields = source?.fields;
  if (!Array.isArray(fields)) return false;
  const types = new Map<string, string>();
  for (const field of fields) {
    if (!field || typeof field !== 'object' || Array.isArray(field) || Object.keys(field).length !== 1) return true;
    const name = Object.keys(field)[0];
    const column = field[name];
    if (!column || typeof column !== 'object' || Array.isArray(column)) return true;
    if (name === 'complex_key' && Array.isArray(column.compositeFields)) continue;
    if (column.type && !['Number','String','Regex','Datetime','DateTime'].includes(column.type)) return true;
    types.set(name, column.type);
  }
  for (const rows of Object.values(source.defaults ?? {}) as any[]) {
    if (!Array.isArray(rows)) return true;
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return true;
      for (const [key, value] of Object.entries(row)) {
        const type = types.get(key);
        if (!types.has(key)) return true;
        if (value === null) continue;
        if (type === 'Number') {
          if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) return true;
        } else if (typeof value !== 'string' && !(['DateTime','Datetime'].includes(type) && value instanceof Date)) return true;
      }
    }
  }
  return false;
}

/** Additional checks at both IPC boundaries, independent of UI validation. */
export function checkTableDraft(view: TableView): string | undefined {
  if (unsupportedTableValues(view)) return 'Unsupported table fields or values in defaults.';
  if (view.fillType !== 'Registry') {
    for (const size of [view.ttl, view.maxSize, view.typicalSize]) {
      if (!Number.isInteger(size) || size < 0 || size > 2147483647) return 'Table sizes and TTL must fit a nonnegative Int32.';
    }
  }
  const columns = view.fields.map(field => [Object.keys(field)[0], Object.values(field)[0]] as [string, any]);
  // Only a standalone primary key has the nullable restriction. The SDK
  // allows nullable constituents of a non-nullable composite key.
  const keyColumns = columns.filter(([, field]) => field.primaryKey);
  if (view.compositeKey && (!Array.isArray(view.compositeKey.compositeFields) ||
      view.compositeKey.compositeFields.some(name => typeof name !== 'string'))) return 'Invalid composite key.';
  if (keyColumns.length === 1 && keyColumns[0][1].nullable) return 'A primary key cannot be nullable.';
  if (columns.some(([, field]) => !field.type || field.type === 'composite')) return 'Specify one scalar type per column.';
  if (view.fillType !== 'Registry') return;
  for (const rows of Object.values(view.defaults ?? {}) as any[]) {
    const keys = new Set<string>();
    for (const row of rows) {
      const key: unknown[] = [];
      for (const [name, field] of columns) {
        const value = has(row, name) ? row[name] : null;
        if (value == null && !field.nullable) return 'Missing required value in defaults for ' + name;
        const date = ['Datetime','DateTime'].includes(field.type);
        if (date && value != null && !Number.isFinite(new Date(value).getTime())) return 'Invalid date in ' + name;
        if (field.primaryKey) key.push(date && value != null ? new Date(value).getTime() : value);
      }
      const id = JSON.stringify(key);
      if (keys.has(id)) return 'Duplicate primary key in defaults.';
      keys.add(id);
    }
  }
}

/** Decode the SDK wrapper once. Keep the original constituent order separately. */
export function tableToView(model: Table, parsed: any): TableView {
  const view = json(parsed) as TableView;
  if (!view.name) view.name = model.getName();
  view.defaults = { PT: [], LOC: [], ...view.defaults };
  view.fields = view.fields ?? [];
  const first = view.fields[0]?.complex_key;
  if (first && Array.isArray(first.compositeFields)) {
    view.compositeKey = { ...first };
    view.fields.shift();
    for (const field of view.fields) {
      const name = Object.keys(field)[0];
      if (first.compositeFields.includes(name)) field[name].primaryKey = true;
    }
  }
  view.metainfo = {
    ruDescription: model.getRuDescription() ?? '',
    enDescription: model.getEnDescription() ?? '',
    objectId: model.getMetaInfo().getObjectId() ?? ''
  };
  return view;
}

export function encodeTableKeys(table: TableView): void {
  const saved = table.compositeKey;
  delete table.compositeKey;
  const keys = names(table.fields).filter((name, i) => table.fields[i][name].primaryKey);
  if (keys.length <= 1) return;
  const compositeFields = [...new Set([...(saved?.compositeFields ?? []).filter(name => keys.includes(name)), ...keys])];
  for (const field of table.fields) {
    const name = Object.keys(field)[0];
    if (!field[name].primaryKey) continue;
    field[name].primaryKey = false;
    if (name === compositeFields[0]) field[name].index = false;
  }
  table.fields.unshift({ complex_key: {
    ...saved, compositeFields, index: saved?.index ?? false, nullable: false,
    primaryKey: true, type: 'composite', unique: saved?.unique ?? true
  }});
}

/** Prevent a structural edit from rounding a scalar or dropping comments. */
function protectedContent(text: string): string[] {
  const document = parseDocument(text, { intAsBigInt: true });
  if (document.errors.length) throw document.errors[0];
  const parts: string[] = [];
  const inspect = (node: any) => {
    if (node?.comment) parts.push('#' + node.comment);
    if (node?.commentBefore) parts.push('#' + node.commentBefore);
    if (node?.anchor) parts.push('&' + node.anchor);
    if (isScalar(node) && (typeof node.value === 'number' || typeof node.value === 'bigint') &&
        node.source && typeof readTestTableNumber(node.source) !== 'number') parts.push('number ' + node.source);
  };
  inspect(document);
  visit(document, (_, node) => { inspect(node); });
  return parts.sort();
}

/** Called only inside the verified stage. No-op forms leave all bytes and paths intact. */
export async function saveTableForm(table: Table, input: TableView, existing: boolean, rename: boolean): Promise<void> {
  const original = existing ? await table.getRuleCode() : '';
  const before = existing ? YamlHelper.parse(original) : {};
  if (existing && unsupportedTableValues(before)) throw new Error('Unsupported table. Use the text editor.');
  const view = json(input) as TableView;
  const ruChanged = (view.metainfo.ruDescription ?? '') !== (table.getRuDescription() ?? '');
  const enChanged = (view.metainfo.enDescription ?? '') !== (table.getEnDescription() ?? '');
  const localized = ruChanged || enChanged;
  table.setRuDescription(view.metainfo.ruDescription ?? '');
  table.setEnDescription(view.metainfo.enDescription ?? '');
  table.setTableType(view.fillType);
  delete view.metainfo;
  const prior = existing ? tableToView(table, before) : undefined;
  if (prior) delete prior.metainfo;
  const values = (v: TableView) => Object.fromEntries([...formKeys, 'compositeKey'].map(k => [k, v[k]]));
  if (existing && !rename && same(values(view), values(prior))) {
    if (localized) await table.saveEditorDescriptions(ruChanged, enChanged);
    return;
  }
  if (view.fillType !== 'Registry') {
    delete view.userCanEditContent;
    delete view.defaults;
  } else {
    delete view.ttl;
    delete view.maxSize;
    delete view.typicalSize;
    for (const key of ['PT','LOC']) {
      if (view.defaults?.[key]?.length === 0 && !has(before.defaults ?? {}, key)) delete view.defaults[key];
    }
    if (existing && !has(before, 'defaults') && !Object.keys(view.defaults ?? {}).length) delete view.defaults;
    if (existing && !has(before, 'userCanEditContent') && view.userCanEditContent === true && before.fillType === 'Registry') {
      delete view.userCanEditContent;
    }
  }
  if (prior && same([view.fields,view.compositeKey], [prior.fields,prior.compositeKey])) {
    view.fields = before.fields;
    delete view.compositeKey;
  } else encodeTableKeys(view);
  const updated = { ...before };
  for (const key of formKeys) {
    if (has(view, key)) updated[key] = view[key];
    else delete updated[key];
  }
  if (!existing || !same(before, updated)) {
    let output: string;
    if (existing) {
      output = YamlHelper.patchPreservingComments(updated, original);
      if (original.startsWith('\uFEFF') && !output.startsWith('\uFEFF')) output = '\uFEFF' + output;
      if (!original.endsWith('\n')) output = output.replace(/\r?\n$/, '');
      if (!isDeepStrictEqual(protectedContent(original), protectedContent(output))) {
        throw new Error('The form cannot preserve comments, aliases or numeric precision. Use the text editor.');
      }
    } else output = await YamlHelper.tableStringify(JsHelper.sortRootKeysAccordingToSchema(updated, formKeys));
    if (!same(YamlHelper.parse(output), updated)) throw new Error('Table serialization changed another value.');
    await table.setRuleCode(output, false);
  }
  if (!existing || rename) {
    table.getMetaInfo().setName(view.name);
    await table.save();
  } else {
    if (await table.getRuleCode() !== original) await table.saveTableListStructure();
    if (localized) await table.saveEditorDescriptions(ruChanged, enChanged);
  }
}
