export const metadataDateFields = ['Created', 'Updated'] as const;
export type MetadataDateField = typeof metadataDateFields[number];
type MetadataDates = Partial<Record<MetadataDateField, unknown>>;

export const metadataValidationMessages = {
  InvalidDate: 'InvalidDate', DateOrder: 'DateOrder', DependencyTypeUnavailable: 'DependencyTypeUnavailable',
  DependencyIdInvalid: 'DependencyIdInvalid', DependencyNameInvalid: 'DependencyNameInvalid',
  DependencySelf: 'DependencySelf', DependencyDuplicate: 'DependencyDuplicate', DependencyNameMismatch: 'DependencyNameMismatch'
} as const;
export type MetadataValidationCode = keyof typeof metadataValidationMessages;
export type MetadataValidationIssue = {
  field: MetadataDateField | 'category' | 'objectId' | 'name';
  code: MetadataValidationCode;
  dependencyId?: string;
};

export class MetadataEditorInputError extends Error {
  constructor(readonly issue: MetadataValidationIssue) {
    super(issue.code);
    this.name = 'MetadataEditorInputError';
  }
}

function calendarDate(value: unknown, edited = false): number | undefined {
  if (typeof value !== 'string') return;
  const pattern = edited ? /^(\d{2})\.(\d{2})\.([1-9]\d{3})$/ : /^(\d{1,2})\.(\d{1,2})\.([1-9]\d{3})$/;
  const match = pattern.exec(value);
  if (!match) return;
  const [, dayText, monthText, yearText] = match;
  const day = Number(dayText), month = Number(monthText), year = Number(yearText);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date.getTime() : undefined;
}

export function metadataDateChanges(before: MetadataDates, supplied: MetadataDates): MetadataDateField[] {
  return metadataDateFields.filter(field => Object.prototype.hasOwnProperty.call(supplied, field) &&
    supplied[field] !== (before[field] ?? ''));
}

export function validateMetadataDates(before: MetadataDates, supplied: MetadataDates): MetadataValidationIssue[] {
  const changed = metadataDateChanges(before, supplied);
  const issues: MetadataValidationIssue[] = changed.filter(field => calendarDate(supplied[field], true) === undefined)
    .map(field => ({ field, code: 'InvalidDate' }));
  if (!changed.length || issues.length) return issues;
  const date = (field: MetadataDateField) => calendarDate(changed.includes(field) ? supplied[field] : before[field]);
  const created = date('Created'), updated = date('Updated');
  if (created !== undefined && updated !== undefined && created > updated) {
    issues.push({ field: changed.includes('Updated') ? 'Updated' : 'Created', code: 'DateOrder' });
  }
  return issues;
}

export function validateManualDependency(input: { objectId?: unknown; name?: unknown }, options: {
  prefix?: string;
  ownerId?: unknown;
  existingName?: unknown;
  automaticName?: unknown;
  allowExistingMatch?: boolean;
}): MetadataValidationIssue | undefined {
  const { objectId, name } = input;
  const { prefix, ownerId, existingName, automaticName, allowExistingMatch } = options;
  if (!prefix) return { field: 'category', code: 'DependencyTypeUnavailable' };
  if (typeof objectId !== 'string' || !objectId.startsWith(prefix) || !/^\d+$/.test(objectId.slice(prefix.length))) {
    return { field: 'objectId', code: 'DependencyIdInvalid' };
  }
  if (typeof name !== 'string' || !/^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u.test(name)) {
    return { field: 'name', code: 'DependencyNameInvalid' };
  }
  if (objectId === ownerId) return { field: 'objectId', code: 'DependencySelf' };
  if (existingName !== undefined && (!allowExistingMatch || existingName !== name)) {
    return { field: 'objectId', code: 'DependencyDuplicate' };
  }
  if (automaticName !== undefined && automaticName !== name) return { field: 'name', code: 'DependencyNameMismatch' };
}
