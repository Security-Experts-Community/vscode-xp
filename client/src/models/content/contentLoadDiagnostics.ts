import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import * as yaml from 'js-yaml';

export type ContentLoadIssueCode =
  | 'load-error'
  | 'file-unreadable'
  | 'unsafe-path'
  | 'yaml-invalid'
  | 'document-shape'
  | 'event-descriptions-shape'
  | 'entry-shape'
  | 'missing-localization-id'
  | 'missing-criteria'
  | 'missing-event-description'
  | 'duplicate-localization-id'
  | 'conflicting-localization-id'
  | 'localization-id-mismatch'
  | 'missing-localization';

export interface ContentLoadIssue {
  code: ContentLoadIssueCode;
  message: string;
  path: string;
  line?: number;
  severity: 'error' | 'warning';
  localizationId?: string;
}

export interface ContentRepairChange {
  path: string;
  before: string;
  after: string;
  sha256: string;
}

export interface ContentRepairPlan {
  directory: string;
  title: string;
  changes: ContentRepairChange[];
  /** Missing files are also preconditions: a new locale must invalidate an old preview. */
  snapshots: { path: string; sha256: string | null }[];
}

export interface ContentLoadReport {
  directory: string;
  primaryPath: string;
  issues: ContentLoadIssue[];
  repairPlan?: ContentRepairPlan;
}

export interface ContentRepairValidation {
  valid: boolean;
  reason?: string;
  path?: string;
}

interface ParsedFile {
  path: string;
  text?: string;
  sha256?: string;
  value?: Record<string, unknown>;
  entries?: Record<string, unknown>[];
  duplicateIndexes?: number[];
}

const canonical = (value: string) => process.platform === 'win32'
  ? path.resolve(value).toLowerCase()
  : path.resolve(value);
const hash = (value: string | Buffer) => crypto.createHash('sha256').update(value).digest('hex');
const isMapping = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
const own = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

/**
 * Read-only diagnostics for content which cannot be constructed by the regular model.
 * No identifiers, criteria or translations are generated here. The only repair is
 * removing repeated, semantically identical EventDescriptions mappings.
 */
export async function inspectContentLoad(
  directory: string,
  primaryFile: string,
  error?: unknown
): Promise<ContentLoadReport> {
  const resolvedDirectory = path.resolve(directory);
  const primaryPath = path.resolve(resolvedDirectory, primaryFile);
  const report: ContentLoadReport = { directory: resolvedDirectory, primaryPath, issues: [] };
  if (!isWithin(resolvedDirectory, primaryPath) || !(await hasDirectPath(resolvedDirectory))) {
    report.issues.push({
      code: 'unsafe-path', severity: 'error', path: resolvedDirectory,
      message: 'The content path resolves outside its directory or through a symbolic link/junction.'
    });
    return report;
  }

  const paths = [
    primaryPath,
    path.join(resolvedDirectory, 'metainfo.yaml'),
    path.join(resolvedDirectory, 'i18n', 'i18n_ru.yaml'),
    path.join(resolvedDirectory, 'i18n', 'i18n_en.yaml')
  ];
  const files = await Promise.all([...new Set(paths)].map(async (filePath): Promise<ParsedFile> => {
    const file: ParsedFile = { path: filePath };
    try {
      const stat = await fs.promises.lstat(filePath);
      if (!stat.isFile() || stat.isSymbolicLink() || !(await hasDirectPath(filePath))) {
        report.issues.push({ code: 'unsafe-path', severity: 'error', path: filePath,
          message: 'Content diagnostics do not follow symbolic links or non-file paths.' });
        return file;
      }
      const buffer = await fs.promises.readFile(filePath);
      file.text = buffer.toString('utf8');
      file.sha256 = hash(buffer);
      // XP source is not YAML. A table list, package metadata and locale files are.
      if (filePath !== primaryPath || /\.(tl|yaml|yml)$/i.test(primaryPath)) {
        try {
          const value = yaml.load(file.text, { filename: filePath }) ?? {};
          if (!isMapping(value)) {
            report.issues.push({ code: 'document-shape', severity: 'error', path: filePath,
              message: 'A YAML mapping is required at the document root.' });
          } else {
            file.value = value;
          }
        } catch (parseError) {
          report.issues.push({ code: 'yaml-invalid', severity: 'error', path: filePath,
            line: parseError?.mark?.line === undefined ? undefined : parseError.mark.line + 1,
            message: parseError?.reason || String(parseError?.message || parseError) });
        }
      }
    } catch (readError) {
      if (readError?.code !== 'ENOENT' || filePath === primaryPath) {
        report.issues.push({ code: 'file-unreadable', severity: 'error', path: filePath,
          message: String(readError?.message || readError) });
      }
    }
    return file;
  }));

  const metadata = files.find(file => file.path === path.join(resolvedDirectory, 'metainfo.yaml'));
  const locales = files.filter(file => path.basename(file.path).startsWith('i18n_'));
  for (const file of [metadata, ...locales].filter(Boolean)) {
    inspectDescriptions(file, file === metadata, report.issues);
  }
  if (metadata?.text === undefined && locales.some(file => file.entries?.length)) {
    report.issues.push({ code: 'file-unreadable', severity: 'error', path: metadata.path,
      message: 'Metadata is missing; localization entries cannot be matched to criteria.' });
  }
  inspectIdConsistency(metadata, locales, report.issues);

  // A raw loader error is the useful fallback for e.g. an invalid test descriptor.
  // Do not repeat a generic loader message when the offending YAML is already known.
  if (error !== undefined && !report.issues.some(issue => issue.severity === 'error')) {
    report.issues.push({ code: 'load-error', severity: 'error', path: primaryPath,
      message: String((error as Error)?.message || error) });
  }
  report.issues.sort((a, b) => a.path.localeCompare(b.path) || (a.line || 0) - (b.line || 0));

  const changes: ContentRepairChange[] = [];
  for (const file of [metadata, ...locales].filter(Boolean)) {
    if (!file.duplicateIndexes?.length || !file.value) continue;
    const after = deduplicateDescriptionBlocks(file);
    if (after !== undefined && after !== file.text) {
      changes.push({ path: file.path, before: file.text, after, sha256: file.sha256 });
    }
  }
  if (changes.length && !report.issues.some(issue => issue.code === 'unsafe-path')) {
    report.repairPlan = {
      directory: resolvedDirectory,
      title: 'Remove identical duplicate localization entries',
      changes,
      snapshots: files.map(file => ({ path: file.path, sha256: file.sha256 ?? null }))
    };
  }
  return report;
}

function inspectDescriptions(file: ParsedFile, metadata: boolean, issues: ContentLoadIssue[]): void {
  if (!file.value || !own(file.value, 'EventDescriptions')) return;
  const entries = file.value.EventDescriptions;
  // An explicitly empty optional section is accepted by the regular models too.
  if (entries === null || entries === undefined) {
    file.entries = [];
    return;
  }
  if (!Array.isArray(entries)) {
    issues.push({ code: 'event-descriptions-shape', severity: 'error', path: file.path,
      message: 'EventDescriptions must be a sequence.' });
    return;
  }
  const seen = new Map<string, Record<string, unknown>>();
  file.duplicateIndexes = [];
  const validEntries: Record<string, unknown>[] = [];
  entries.forEach((entry, index) => {
    if (!isMapping(entry)) {
      issues.push({ code: 'entry-shape', severity: 'error', path: file.path,
        message: `EventDescriptions entry #${index + 1} must be a mapping.` });
      return;
    }
    validEntries.push(entry);
    const id = entry.LocalizationId;
    if (typeof id !== 'string' || !id.trim()) {
      issues.push({ code: 'missing-localization-id', severity: 'error', path: file.path,
        message: `EventDescriptions entry #${index + 1} has no non-empty string LocalizationId.` });
    } else if (seen.has(id)) {
      const same = isDeepStrictEqual(seen.get(id), entry);
      issues.push({ code: same ? 'duplicate-localization-id' : 'conflicting-localization-id',
        severity: 'error', path: file.path, localizationId: id,
        message: same ? `LocalizationId "${id}" is repeated with identical content.`
          : `LocalizationId "${id}" has conflicting entries.` });
      if (same) file.duplicateIndexes.push(index);
    } else {
      seen.set(id, entry);
    }
    const field = metadata ? 'Criteria' : 'EventDescription';
    if (typeof entry[field] !== 'string' || !(entry[field] as string).trim()) {
      // An incomplete translation is an editable draft, not malformed content.
      // Wrong non-null value types, IDs and criteria remain blocking errors.
      const draft = !metadata && (entry[field] == null || typeof entry[field] === 'string');
      issues.push({ code: metadata ? 'missing-criteria' : 'missing-event-description',
        severity: draft ? 'warning' : 'error', path: file.path, localizationId: typeof id === 'string' ? id : undefined,
        message: `EventDescriptions entry #${index + 1} has no non-empty string ${field}.` });
    }
  });
  // Keep original array indexing for byte-level removal; malformed entries are never repaired.
  if (validEntries.length === entries.length) file.entries = validEntries;
}

function inspectIdConsistency(metadata: ParsedFile, locales: ParsedFile[], issues: ContentLoadIssue[]): void {
  if (!metadata?.value || (own(metadata.value, 'EventDescriptions') && !metadata.entries)) return;
  const ids = (entries?: Record<string, unknown>[]) => new Set((entries || [])
    .map(entry => entry.LocalizationId).filter((id): id is string => typeof id === 'string' && !!id.trim()));
  const expected = ids(metadata.entries);
  const available = new Set<string>();
  for (const file of locales) {
    for (const id of ids(file.entries)) available.add(id);
    if (!file.entries) continue;
    for (const id of ids(file.entries)) {
      if (!expected.has(id)) {
        issues.push({ code: 'localization-id-mismatch', severity: 'error', path: file.path,
          localizationId: id, message: `LocalizationId "${id}" has no matching metadata criterion.` });
      }
    }
  }
  for (const id of expected) {
    if (!available.has(id)) {
      issues.push({ code: 'missing-localization', severity: 'error', path: metadata.path,
        localizationId: id, message: `LocalizationId "${id}" has no RU or EN event description.` });
    }
  }
}

/** Remove only whole block entries; flow-style YAML, aliases and commented entries stay manual. */
function deduplicateDescriptionBlocks(file: ParsedFile): string | undefined {
  if (!file.entries || !file.duplicateIndexes?.length) return;
  const lines = file.text.match(/[^\n]*(?:\n|$)/g).filter(line => line.length);
  const header = lines.findIndex(line => /^(?:\uFEFF)?EventDescriptions:[ \t]*(?:\r?\n)?$/.test(line));
  if (header < 0) return;
  const starts: number[] = [];
  let indent: number | undefined;
  let end = lines.length;
  for (let i = header + 1; i < lines.length; i++) {
    if (!lines[i].trim() || /^\s*#/.test(lines[i])) continue;
    const match = /^( *)-(?:[ \t]|\r?\n?$)/.exec(lines[i]);
    if (match && indent === undefined) indent = match[1].length;
    if (match && match[1].length === indent) {
      starts.push(i);
    } else if (/^\S/.test(lines[i])) {
      end = i;
      break;
    }
  }
  if (starts.length !== file.entries.length) return;
  const remove = new Set<number>();
  for (const index of file.duplicateIndexes) {
    const from = starts[index];
    let to = starts[index + 1] ?? end;
    // Trailing comments belong to their surrounding source, not to the duplicate.
    while (to > from && (!lines[to - 1].trim() || /^\s*#/.test(lines[to - 1]))) to--;
    const source = lines.slice(from, to).join('');
    // Do not move/delete comments, anchors, tags or aliases, even inside unusual scalars.
    if (/[#&*!]/.test(source)) return;
    for (let i = from; i < to; i++) remove.add(i);
  }
  const after = lines.filter((_, index) => !remove.has(index)).join('');
  const expected = { ...file.value,
    EventDescriptions: file.entries.filter((_, index) => !file.duplicateIndexes.includes(index)) };
  try {
    if (!isDeepStrictEqual(yaml.load(after), expected)) return;
  } catch {
    return;
  }
  return after;
}

function isWithin(directory: string, file: string): boolean {
  const relative = path.relative(directory, file);
  return !!relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function hasDirectPath(file: string): Promise<boolean> {
  try {
    return canonical(await fs.promises.realpath(file)) === canonical(file);
  } catch {
    return false;
  }
}

/** Revalidate immediately before WorkspaceEdit; the caller must also show an explicit preview. */
export async function validateContentRepairPlan(
  plan: ContentRepairPlan,
  dirtyPaths: string[] = []
): Promise<ContentRepairValidation> {
  if (!plan.changes?.length || !plan.snapshots?.length || !(await hasDirectPath(plan.directory))) {
    return { valid: false, reason: 'The repair plan is empty or its directory is no longer available.' };
  }
  const dirty = new Set(dirtyPaths.map(canonical));
  for (const file of plan.snapshots) {
    if (!isWithin(plan.directory, file.path)) {
      return { valid: false, reason: 'A repair path is outside its content directory.', path: file.path };
    }
    if (dirty.has(canonical(file.path))) {
      return { valid: false, reason: 'Save or discard the unsaved file before repairing content.', path: file.path };
    }
    try {
      const stat = await fs.promises.lstat(file.path);
      if (!stat.isFile() || stat.isSymbolicLink() || !(await hasDirectPath(file.path))) {
        return { valid: false, reason: 'A repair source is no longer a direct regular file.', path: file.path };
      }
      if (file.sha256 === null || hash(await fs.promises.readFile(file.path)) !== file.sha256) {
        return { valid: false, reason: 'The file changed after the repair preview. Inspect it again.', path: file.path };
      }
    } catch (error) {
      if (error?.code !== 'ENOENT' || file.sha256 !== null) {
        return { valid: false, reason: 'A repair source is no longer available.', path: file.path };
      }
    }
  }
  for (const change of plan.changes) {
    const snapshot = plan.snapshots.find(file => canonical(file.path) === canonical(change.path));
    if (!snapshot || snapshot.sha256 !== change.sha256 || hash(change.before) !== change.sha256 || change.after === change.before) {
      return { valid: false, reason: 'The repair changes do not match their source snapshots.', path: change.path };
    }
  }
  return { valid: true };
}
