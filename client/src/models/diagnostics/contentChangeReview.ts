import * as path from 'path';
import { createHash } from 'crypto';
import { structuredPatch } from 'diff';
import { isAlias, isMap, isScalar, isSeq, parseDocument } from 'yaml';
import { TestScenario } from '../../helpers/testScenario';
import { isWithinRepositoryPath as within } from '../../helpers/repositoryPaths';
import type { ChangedContentItem } from './changedContent';
import type { GitChange } from './gitChanges';

/** Shared by the worktree and immutable branch-comparison inventories. */
export type GitContentChange = GitChange;
export type ContentChangeCategory = 'source' | 'metadata' | 'tests' | 'localization' | 'table-config' | 'other';
export type ContentChangeFileStatus = 'added' | 'modified' | 'renamed' | 'deleted';
export type ContentChangeIgnoredReason = 'format-only' | 'metadata-relations-only';
export type ContentChangeFileProblem = 'unreadable' | 'too-large' | 'binary' | 'invalid-yaml' | 'invalid-json' | 'cancelled';

export interface ContentChangeFile {
  id: string;
  /** Repository-relative paths only; readers always receive an absolute path. */
  path: string;
  previousPath?: string;
  category: ContentChangeCategory;
  status: ContentChangeFileStatus;
  meaningful: boolean;
  ignoredReason?: ContentChangeIgnoredReason;
  problem?: ContentChangeFileProblem;
}
export interface ReviewedContentItem extends ChangedContentItem {
  files: ContentChangeFile[];
  /** Required package files absent in the after snapshot, for new content only. */
  missing: string[];
  meaningful: boolean;
}
export interface ContentChangeReview {
  /** Retains ignored owners so the UI can explain the filtered count. */
  items: ReviewedContentItem[];
  ignoredItems: number;
  ignoredFiles: number;
  warnings: string[];
  completed: boolean;
}
export interface ContentChangeReviewOptions {
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxFiles?: number;
  isCancelled?: () => boolean;
  onProgress?: (completed: number, total: number, relativePath: string) => void;
}
/** undefined means absent, not unreadable. Readers must bound the underlying I/O. */
export type ContentChangeReader = (absolutePath: string) => Promise<string | undefined>;

const canonical = (file: string) => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24);
const normalEol = (text: string) => text.replace(/\r\n/g, '\n');
const bounded = (value: number | undefined, fallback: number, ceiling: number) =>
  Number.isFinite(value) && value > 0 ? Math.min(Math.floor(value), ceiling) : fallback;

export function contentChangeFileCategory(item: ChangedContentItem, absolutePath: string): ContentChangeCategory {
  if (canonical(absolutePath) === canonical(item.sourcePath)) return 'source';
  const relative = path.relative(path.dirname(item.sourcePath), absolutePath).split(path.sep).map(part => part.toLowerCase());
  if (relative.includes('tests')) return 'tests';
  if (relative.includes('i18n')) return 'localization';
  if (/^metainfo\.ya?ml$/i.test(path.basename(absolutePath))) return 'metadata';
  if (item.kind === 'table' && /\.(?:json|ya?ml)$/i.test(absolutePath)) return 'table-config';
  return 'other';
}

/**
 * Lexical comparison, not whitespace removal: `not in` must never become `notin`,
 * and quoted payloads/regexes retain every character. Comments are tokens too.
 */
function codeIdentity(text: string, newlineMode: 'all' | 'directives' | 'none'): string {
  const tokens: string[] = [];
  const source = normalEol(text);
  let jsonDepth = 0;
  for (let i = 0; i < source.length;) {
    const character = source[i];
    if (/\s/.test(character)) {
      // XP statements and test directives are line-oriented. Do not hide a
      // syntactically significant line merge while ignoring JSON pretty-print.
      if (character === '\n' && (newlineMode === 'all' || newlineMode === 'directives' && jsonDepth === 0) &&
        tokens.length && tokens[tokens.length - 1] !== '\n') tokens.push('\n');
      i++; continue;
    }
    if (character === '"' || character === "'" || character === '`') {
      const start = i++, quote = character;
      while (i < source.length) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i++] === quote) break;
      }
      tokens.push(source.slice(start, i));
      continue;
    }
    if (character === '#' || source.slice(i, i + 2) === '//') {
      const end = source.indexOf('\n', i);
      tokens.push(source.slice(i, end < 0 ? source.length : end).trimEnd());
      i = end < 0 ? source.length : end;
      continue;
    }
    if (source.slice(i, i + 2) === '/*') {
      const end = source.indexOf('*/', i + 2);
      const next = end < 0 ? source.length : end + 2;
      tokens.push(source.slice(i, next)); i = next; continue;
    }
    if (/[\p{L}\p{N}_$]/u.test(character)) {
      const start = i++;
      while (i < source.length && /[\p{L}\p{N}_$]/u.test(source[i])) i++;
      tokens.push(source.slice(start, i)); continue;
    }
    // Multi-character operators are indivisible; `= =` is not `==`.
    const operator = /^(?:===|!==|==|!=|<=|>=|&&|\|\||=>|:=|\+\+|--|\+=|-=|\*=|\/=|<<|>>|\?\?)/.exec(source.slice(i, i + 3));
    if (operator) { tokens.push(operator[0]); i += operator[0].length; }
    else {
      tokens.push(character);
      if (character === '{' || character === '[') jsonDepth++;
      else if (character === '}' || character === ']') jsonDepth = Math.max(0, jsonDepth - 1);
      i++;
    }
  }
  if (tokens[tokens.length - 1] === '\n') tokens.pop();
  return JSON.stringify(tokens);
}

interface YamlIdentity { full: string; withoutRelations: string; }
/** Canonical AST traversal does not round numbers or exponentially expand aliases. */
function yamlIdentity(text: string, metadata: boolean): YamlIdentity {
  const document = parseDocument(text, { intAsBigInt: true, uniqueKeys: true, prettyErrors: false, logLevel: 'silent' });
  if (document.errors.length || document.warnings.length) throw new Error('Cannot safely compare invalid or unsupported YAML');
  if (metadata && !isMap(document.contents)) throw new Error('Metadata requires a mapping');
  let nodes = 0;
  const memo = new Map<unknown, string>(), active = new Set<unknown>();
  const fingerprint = (value: string) => createHash('sha256').update(value).digest('hex');
  const identity = (node: unknown, depth = 0, removeRelations = false): string => {
    if (++nodes > 100000 || depth > 80) throw new Error('YAML comparison limit exceeded');
    if (node === null || node === undefined) return 'null';
    if (active.has(node)) throw new Error('Recursive YAML aliases cannot be compared safely');
    const cached = memo.get(node); if (cached !== undefined) return cached;
    active.add(node);
    let result: string;
    if (isAlias(node)) {
      const resolved = node.resolve(document);
      if (!resolved) throw new Error('Unresolved YAML alias');
      // A non-relation field may alias data inside ContentRelations. Its value
      // must still change when that anchor changes; do not compare alias names.
      result = identity(resolved, depth + 1);
    }
    else if (isScalar(node)) {
      const value = node.value;
      // Numeric source spelling is deliberately conservative for overprecision floats.
      result = fingerprint(typeof value === 'number' || typeof value === 'bigint'
        ? typeof value + ':' + (node.source ?? String(value)) : typeof value + ':' + JSON.stringify(value));
    }
    else if (isSeq(node)) result = fingerprint('seq:' + JSON.stringify(node.items.map(item => identity(item, depth + 1))));
    else if (isMap(node)) result = fingerprint('map:' + JSON.stringify(node.items
      .filter(pair => !(removeRelations && isScalar(pair.key) && pair.key.value === 'ContentRelations'))
      .map(pair => [identity(pair.key, depth + 1), identity(pair.value, depth + 1)])
      .sort((left, right) => left[0].localeCompare(right[0]))));
    else throw new Error('Unsupported YAML node');
    active.delete(node); memo.set(node, result); return result;
  };
  const full = identity(document.contents);
  nodes = 0; memo.clear(); active.clear();
  return { full, withoutRelations: metadata ? identity(document.contents, 0, true) : full };
}

/** A conservative read-only classification; an uncertain file is never hidden. */
export function classifyContentChange(before: string | undefined, after: string | undefined,
  category: ContentChangeCategory, file: string): Pick<ContentChangeFile, 'meaningful' | 'ignoredReason' | 'problem'> {
  if (before === undefined || after === undefined) return { meaningful: true };
  if (before.includes('\0') || after.includes('\0')) return { meaningful: true, problem: 'binary' };
  // Token identity alone cannot establish JSON validity: `1e+3` and `1e +3`
  // used to produce the same lexical tokens while only the former is valid.
  // Parse strictly for validation only; retaining the original tokens below
  // avoids rounding any large/overprecision numeric values through JS objects.
  const jsonFile = /\.json$/i.test(file) || category === 'tests' && /^norm_\d+\.js$/i.test(path.basename(file));
  const scenarioFile = category === 'tests' && /\.(?:sc|tc)$/i.test(file);
  if (jsonFile) {
    try { JSON.parse(after); } catch { return { meaningful: true, problem: 'invalid-json' }; }
    try { JSON.parse(before); } catch { return { meaningful: true }; }
  }
  if (scenarioFile) {
    // Reuse the editor's scenario reader for JSON bodies of expect/table/input
    // directives. This is not a second parser or a full DSL validity claim.
    try { new TestScenario(after); } catch { return { meaningful: true, problem: 'invalid-json' }; }
    try { new TestScenario(before); } catch { return { meaningful: true }; }
  }
  if (normalEol(before) === normalEol(after)) return { meaningful: false, ignoredReason: 'format-only' };
  const yamlFile = /\.(?:ya?ml|tl)$/i.test(file);
  if (yamlFile) {
    try {
      const oldIdentity = yamlIdentity(before, category === 'metadata');
      const newIdentity = yamlIdentity(after, category === 'metadata');
      if (oldIdentity.full === newIdentity.full) return { meaningful: false, ignoredReason: 'format-only' };
      if (category === 'metadata' && oldIdentity.withoutRelations === newIdentity.withoutRelations)
        return { meaningful: false, ignoredReason: 'metadata-relations-only' };
    } catch { return { meaningful: true, problem: 'invalid-yaml' }; }
    return { meaningful: true };
  }
  // Raw inputs are payloads. Changing their spaces may change normalization output.
  const lexical = category === 'source' || category === 'table-config' ||
    category === 'tests' && /\.(?:js|json|sc|tc)$/i.test(file);
  const newlineMode = category === 'source' ? 'all' : /\.(?:sc|tc)$/i.test(file) ? 'directives' : 'none';
  if (lexical && codeIdentity(before, newlineMode) === codeIdentity(after, newlineMode))
    return { meaningful: false, ignoredReason: 'format-only' };
  return { meaningful: true };
}

interface ReadResult { text?: string; problem?: ContentChangeFileProblem; }

/** No repository traversal: only listed changed files and two new-package prerequisites. */
export async function attachContentChangeReview(root: string, items: ChangedContentItem[], changes: GitContentChange[],
  readBefore: ContentChangeReader, readAfter: ContentChangeReader, options: ContentChangeReviewOptions = {}): Promise<ContentChangeReview> {
  const resolvedRoot = path.resolve(root);
  const maxFileBytes = bounded(options.maxFileBytes, 1024 * 1024, 4 * 1024 * 1024);
  const maxTotalBytes = bounded(options.maxTotalBytes, 32 * 1024 * 1024, 128 * 1024 * 1024);
  const maxFiles = bounded(options.maxFiles, 20000, 50000);
  const result: ContentChangeReview = { items: [], ignoredFiles: 0, ignoredItems: 0, warnings: [], completed: true };
  const changeByPath = new Map(changes.map(change => [canonical(change.path), change]));
  const beforeCache = new Map<string, Promise<ReadResult>>(), afterCache = new Map<string, Promise<ReadResult>>();
  let totalBytes = 0;
  const readFiles = new Set<string>();
  const warn = (file: string, problem: ContentChangeFileProblem) => {
    result.completed = false;
    result.warnings.push(path.relative(resolvedRoot, file) + ': ' + problem);
  };
  const read = (file: string, after: boolean): Promise<ReadResult> => {
    const cache = after ? afterCache : beforeCache, key = canonical(file);
    const existing = cache.get(key); if (existing) return existing;
    const pending = (async (): Promise<ReadResult> => {
      if (!within(resolvedRoot, file)) throw new Error('Change path lies outside the content root');
      if (options.isCancelled?.()) { warn(file, 'cancelled'); return { problem: 'cancelled' }; }
      readFiles.add(key);
      if (readFiles.size > maxFiles || totalBytes >= maxTotalBytes) { warn(file, 'too-large'); return { problem: 'too-large' }; }
      try {
        const text = await (after ? readAfter : readBefore)(file);
        if (options.isCancelled?.()) { warn(file, 'cancelled'); return { problem: 'cancelled' }; }
        if (text === undefined) return {};
        const bytes = Buffer.byteLength(text, 'utf8'); totalBytes += bytes;
        if (bytes > maxFileBytes || totalBytes > maxTotalBytes) { warn(file, 'too-large'); return { problem: 'too-large' }; }
        if (text.includes('\0')) { warn(file, 'binary'); return { problem: 'binary' }; }
        return { text };
      } catch {
        warn(file, 'unreadable'); return { problem: 'unreadable' };
      }
    })();
    cache.set(key, pending); return pending;
  };
  const total = items.reduce((count, item) => count + item.paths.length, 0);
  let completed = 0;
  options.onProgress?.(0, total, '');
  for (const item of items) {
    if (!within(resolvedRoot, item.sourcePath)) throw new Error('Content owner lies outside the content root');
    const review: ReviewedContentItem = { ...item, files: [], missing: [], meaningful: false };
    const paths = [...new Map(item.paths.map(file => [canonical(file), path.resolve(file)])).values()];
    for (const absolutePath of paths) {
      if (!within(resolvedRoot, absolutePath)) throw new Error('Change path lies outside the content root');
      const change = changeByPath.get(canonical(absolutePath));
      if (change?.previousPath && !within(resolvedRoot, change.previousPath)) throw new Error('Previous change path lies outside the content root');
      const previousPath = change?.previousPath;
      // An unmerged UD/DU record is not proof that the working file is absent.
      // Read its actual after snapshot so conflict text remains inspectable.
      const unmerged = change && (/U/.test(change.status) || /^(?:AA|DD)$/.test(change.status));
      const status: ContentChangeFileStatus = unmerged ? 'modified' : change && /R/.test(change.status) ? 'renamed' :
        change && /D/.test(change.status) ? 'deleted' : change && /A|\?|C/.test(change.status) ? 'added' : 'modified';
      const category = contentChangeFileCategory(item, absolutePath);
      const [before, after] = await Promise.all([
        status === 'added' ? Promise.resolve({} as ReadResult) : read(previousPath ?? absolutePath, false),
        status === 'deleted' ? Promise.resolve({} as ReadResult) : read(absolutePath, true)
      ]);
      const problem = before.problem ?? after.problem;
      const classification = problem ? { meaningful: true, problem } :
        status === 'renamed' ? { meaningful: true } : classifyContentChange(before.text, after.text, category, absolutePath);
      const file: ContentChangeFile = {
        id: digest(canonical(absolutePath)), path: path.relative(resolvedRoot, absolutePath),
        ...(previousPath ? { previousPath: path.relative(resolvedRoot, previousPath) } : {}), category, status, ...classification
      };
      if (file.problem && !problem) warn(absolutePath, file.problem);
      if (!file.meaningful) result.ignoredFiles++;
      review.files.push(file);
      options.onProgress?.(++completed, total, file.path);
    }
    if (item.status === 'added') {
      for (const prerequisite of [item.sourcePath, path.join(path.dirname(item.sourcePath), 'metainfo.yaml')]) {
        const current = await read(prerequisite, true);
        if (!current.problem && current.text === undefined) review.missing.push(path.relative(resolvedRoot, prerequisite));
      }
    }
    review.meaningful = item.status === 'added' || item.status === 'deleted' || item.status === 'renamed' ||
      review.files.some(file => file.meaningful) || review.missing.length > 0;
    if (!review.meaningful) result.ignoredItems++;
    result.items.push(review);
  }
  result.warnings = [...new Set(result.warnings)];
  return result;
}

export interface ContentChangeDiffLine {
  kind: 'context' | 'added' | 'removed';
  oldLine?: number;
  newLine?: number;
  text: string;
  /** Optional character highlights, as plain text. Joining parts always equals text. */
  parts?: { text: string; changed: boolean }[];
}
export interface ContentChangeDiffHunk {
  oldStart: number;
  newStart: number;
  oldLines: number;
  newLines: number;
  lines: ContentChangeDiffLine[];
}
export interface ContentChangeFileDiff {
  lines: ContentChangeDiffLine[];
  hunks: ContentChangeDiffHunk[];
  added: number;
  removed: number;
  truncated: boolean;
  problem?: 'too-large' | 'binary' | 'diff-limit';
}
export interface ContentChangeDiffOptions { context?: number; maxLines?: number; maxBytes?: number; maxEditLength?: number; }

interface IntralineBudget { pairs: number; cells: number; }

/**
 * Presentation-only pairing, not another patch algorithm. Equal-sized replacement
 * blocks use ordinal pairs; unrelated or expensive pairs retain whole-line color.
 * Code points keep supplementary Unicode characters intact. All limits are shared
 * by a file diff, so a large replacement cannot multiply quadratic work per line.
 */
function highlightReplacementBlock(lines: ContentChangeDiffLine[], budget: IntralineBudget): void {
  const removed = lines.filter(line => line.kind === 'removed');
  const added = lines.filter(line => line.kind === 'added');
  if (!removed.length || removed.length !== added.length) return;
  for (let pair = 0; pair < removed.length && budget.pairs > 0; pair++) {
    const before = removed[pair], after = added[pair];
    budget.pairs--;
    // Check UTF-16 lengths before allocating code-point arrays for very long lines.
    if (!before.text.length || !after.text.length || before.text.length > 2048 || after.text.length > 2048) continue;
    const oldPoints = Array.from(before.text), newPoints = Array.from(after.text);
    let prefix = 0, suffix = 0;
    while (prefix < oldPoints.length && prefix < newPoints.length && oldPoints[prefix] === newPoints[prefix]) prefix++;
    while (suffix < oldPoints.length - prefix && suffix < newPoints.length - prefix &&
      oldPoints[oldPoints.length - 1 - suffix] === newPoints[newPoints.length - 1 - suffix]) suffix++;
    const oldLength = oldPoints.length - prefix - suffix, newLength = newPoints.length - prefix - suffix;
    const cells = oldLength * newLength;
    if (cells > 131072 || cells > budget.cells) continue;
    budget.cells -= cells;
    const width = newLength + 1, lengths = new Uint16Array((oldLength + 1) * width);
    for (let oldIndex = oldLength - 1; oldIndex >= 0; oldIndex--) {
      for (let newIndex = newLength - 1; newIndex >= 0; newIndex--) {
        const index = oldIndex * width + newIndex;
        lengths[index] = oldPoints[prefix + oldIndex] === newPoints[prefix + newIndex]
          ? 1 + lengths[index + width + 1] : Math.max(lengths[index + width], lengths[index + 1]);
      }
    }
    // Avoid suggesting a correspondence merely because two unrelated lines were
    // adjacent. Common text must cover a substantial part of the longer line.
    if (prefix + suffix + lengths[0] < Math.max(oldPoints.length, newPoints.length) * 0.4) continue;
    const oldParts: NonNullable<ContentChangeDiffLine['parts']> = [], newParts: NonNullable<ContentChangeDiffLine['parts']> = [];
    const append = (parts: NonNullable<ContentChangeDiffLine['parts']>, text: string, changed: boolean) => {
      if (!text) return;
      const previous = parts[parts.length - 1];
      if (previous?.changed === changed) previous.text += text;
      else parts.push({ text, changed });
    };
    const commonPrefix = oldPoints.slice(0, prefix).join('');
    append(oldParts, commonPrefix, false); append(newParts, commonPrefix, false);
    let oldIndex = 0, newIndex = 0;
    while (oldIndex < oldLength || newIndex < newLength) {
      if (oldIndex < oldLength && newIndex < newLength && oldPoints[prefix + oldIndex] === newPoints[prefix + newIndex]) {
        const text = oldPoints[prefix + oldIndex];
        append(oldParts, text, false); append(newParts, text, false); oldIndex++; newIndex++;
      } else if (oldIndex < oldLength && (newIndex === newLength ||
        lengths[(oldIndex + 1) * width + newIndex] >= lengths[oldIndex * width + newIndex + 1])) {
        append(oldParts, oldPoints[prefix + oldIndex++], true);
      } else append(newParts, newPoints[prefix + newIndex++], true);
    }
    const commonSuffix = suffix ? oldPoints.slice(-suffix).join('') : '';
    append(oldParts, commonSuffix, false); append(newParts, commonSuffix, false);
    before.parts = oldParts; after.parts = newParts;
  }
}

/** Lazy presentation only. Text is plain text, never HTML or an executable patch. */
export function buildContentChangeFileDiff(before: string | undefined, after: string | undefined,
  options: ContentChangeDiffOptions = {}): ContentChangeFileDiff {
  const result: ContentChangeFileDiff = { lines: [], hunks: [], added: 0, removed: 0, truncated: false };
  const oldText = normalEol(before ?? ''), newText = normalEol(after ?? '');
  const maxBytes = bounded(options.maxBytes, 2 * 1024 * 1024, 4 * 1024 * 1024);
  if (oldText.includes('\0') || newText.includes('\0')) return { ...result, truncated: true, problem: 'binary' };
  if (Buffer.byteLength(oldText, 'utf8') + Buffer.byteLength(newText, 'utf8') > maxBytes)
    return { ...result, truncated: true, problem: 'too-large' };
  const context = Number.isFinite(options.context) && options.context >= 0 ? Math.min(20, Math.floor(options.context)) : 3;
  const maxLines = bounded(options.maxLines, 4000, 20000);
  const patch = structuredPatch('before', 'after', oldText, newText, undefined, undefined, {
    context, maxEditLength: bounded(options.maxEditLength, 4000, 10000)
  });
  if (!patch) return { ...result, truncated: true, problem: 'diff-limit' };
  const intralineBudget: IntralineBudget = { pairs: 128, cells: 2000000 };
  for (const raw of patch.hunks) {
    const hunk: ContentChangeDiffHunk = { oldStart: raw.oldStart, newStart: raw.newStart,
      oldLines: raw.oldLines, newLines: raw.newLines, lines: [] };
    let oldLine = raw.oldStart, newLine = raw.newStart, hunkTruncated = false;
    for (const rawLine of raw.lines) {
      if (rawLine[0] === '\\') continue; // Unified-diff EOF annotation is not source text.
      const kind: ContentChangeDiffLine['kind'] = rawLine[0] === '+' ? 'added' : rawLine[0] === '-' ? 'removed' : 'context';
      if (kind === 'added') result.added++; else if (kind === 'removed') result.removed++;
      const line: ContentChangeDiffLine = { kind, text: rawLine.slice(1),
        ...(kind !== 'added' ? { oldLine: oldLine++ } : {}), ...(kind !== 'removed' ? { newLine: newLine++ } : {}) };
      if (result.lines.length < maxLines) { hunk.lines.push(line); result.lines.push(line); }
      else { result.truncated = true; hunkTruncated = true; }
    }
    // Highlight only retained lines. A truncated/unpaired block safely keeps the
    // original whole-line diff instead of allocating data the UI will not show.
    let replacement: ContentChangeDiffLine[] = [];
    for (const line of hunk.lines) {
      if (line.kind === 'context') { highlightReplacementBlock(replacement, intralineBudget); replacement = []; }
      else replacement.push(line);
    }
    if (!hunkTruncated) highlightReplacementBlock(replacement, intralineBudget);
    if (hunk.lines.length) result.hunks.push(hunk);
  }
  return result;
}
