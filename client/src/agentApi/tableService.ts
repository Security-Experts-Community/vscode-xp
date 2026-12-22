import { checkTableDraft, saveTableForm, tableToView } from '../helpers/tableForm';
import * as path from 'path';
import * as fs from 'fs';

import { Configuration } from '../models/configuration';
import { Table, TableListType } from '../models/content/table';
import { TableView, getUnsupportedTableEditorReason } from '../views/tableListsEditor/commands/tableListCommandBase';
import { validateTableDirectoryName, saveTableDirectory, sourceDigest } from '../helpers/tableDirectoryTransaction';
import { checkXpRegex, XP_REGEX_CHECK_LIMITS, XpRegexCheckResult } from '../helpers/xpRegexChecker';
import { YamlHelper } from '../helpers/yamlHelper';
import { FileSystemHelper } from '../helpers/fileSystemHelper';
import { AgentError, boundedText, OUTPUT_LIMITS } from './contracts';
import { AgentJobRegistry, AgentJobSnapshot } from './jobs';
import { OperationCoordinator } from './operationCoordinator';
import { TargetResolver, TargetRequest } from './targetResolver';
import {EditorDocumentSession} from '../views/editorDocumentSession';

export interface TableReadResult {
  rootId: string;
  ownerDirectory: string;
  tablePath: string;
  etag: string;
  supported: { supported: boolean; reason?: string };
  view: TableView;
  content: ReturnType<typeof boundedText>;
}

export interface TableSaveRequest extends TargetRequest {
  view: TableView;
  /** ETag from the read; a mismatch aborts without touching disk. */
  expectedEtag: string;
  /** Parent directory (relative to the KB root) when creating a new table. */
  parentDirectory?: string;
}

/**
 * Tabular list authoring and the XP regex engine
 * (xp_table_describe / read / preview / apply, xp_regex_check).
 *
 * The save path mirrors the editor command exactly: the full validation
 * list (name, descriptions, sizes, column names, PK/composite key,
 * PT+LOC exclusivity), unsupported structures (AssetGrid/unknown/foreign
 * defaults) are refused instead of losing hidden data, and the write goes
 * through the staged directory transaction with digest re-checks.
 */
export class TableService {
  constructor(
    private readonly config: Configuration,
    private readonly resolver: TargetResolver,
    private readonly jobs: AgentJobRegistry,
    private readonly coordinator: OperationCoordinator
  ) {}

  public async read(target: TargetRequest): Promise<TableReadResult> {
    this.coordinator.assertAcceptingRequests();
    const resolved = this.resolver.resolveExisting(target);
    // Accept the table.tl file itself or the owner directory.
    const tablePath =
      path.extname(resolved.absolutePath).toLowerCase() === '.tl'
        ? resolved.absolutePath
        : path.join(resolved.absolutePath, Table.DEFAULT_TABLELIST_FILENAME);
    this.resolver.resolveExisting({path: tablePath, rootId: resolved.root.rootId});
    this.resolver.assertOwnerCompanions(path.dirname(tablePath), resolved.root.rootId);
    const digest = await sourceDigest(path.dirname(tablePath));
    const bytes = await readTableBytes(tablePath);
    const parsed = YamlHelper.parse(bytes.toString('utf8'));
    const reason = getUnsupportedTableEditorReason(parsed);
    const ownerDirectory = path.dirname(tablePath);
    const view = tableToView(await Table.parseFromDirectory(ownerDirectory, path.basename(tablePath)), parsed);
    if (await sourceDigest(ownerDirectory) !== digest) {
      throw new AgentError('CONTENT_CONFLICT', 'Table or companion files changed during the read.');
    }
    return {
      rootId: resolved.root.rootId,
      ownerDirectory: toRelative(resolved.root.rootPath, ownerDirectory),
      tablePath: toRelative(resolved.root.rootPath, tablePath),
      etag: 'sha256:' + digest,
      supported: reason ? { supported: false, reason } : { supported: true },
      view,
      content: boundedText(bytes.toString('utf8'), OUTPUT_LIMITS.fileChars)
    };
  }

  /** Validation-only pass over a draft view; no disk access. */
  public validateView(view: TableView): void {
    this.coordinator.assertAcceptingRequests();
    const reason = getUnsupportedTableEditorReason(view);
    if (reason) {
      throw new AgentError('UNSUPPORTED_CONTENT_TYPE', `Unsupported table structure: ${reason}`);
    }
    if (!view?.name) {
      throw new AgentError('INVALID_ARGUMENT', 'Table name is required.');
    }
    try {
      validateTableDirectoryName(view.name);
    } catch (error) {
      throw new AgentError('INVALID_ARGUMENT', error instanceof Error ? error.message : String(error));
    }
    if (!view.metainfo?.ruDescription && !view.metainfo?.enDescription) {
      throw new AgentError('INVALID_ARGUMENT', 'At least one language description is required.');
    }
    if (view.fillType === TableListType.CorrelationRule || view.fillType === TableListType.EnrichmentRule) {
      const typicalSize = Number(view.typicalSize);
      const maxSize = Number(view.maxSize);
      const ttl = Number(view.ttl);
      if (
        !Number.isInteger(typicalSize) ||
        typicalSize < 0 ||
        !Number.isInteger(maxSize) ||
        maxSize < 1 ||
        !Number.isInteger(ttl) ||
        ttl < 0
      ) {
        throw new AgentError('INVALID_ARGUMENT', 'typicalSize, maxSize and ttl must be non-negative integers (maxSize >= 1).');
      }
      if (typicalSize >= maxSize) {
        throw new AgentError('INVALID_ARGUMENT', 'typicalSize must be smaller than maxSize.');
      }
    }
    if (view.fillType === TableListType.Registry) {
      const pt = view.defaults?.PT;
      const loc = view.defaults?.LOC;
      if (pt && loc && Object.keys(pt).length > 0 && Object.keys(loc).length > 0) {
        throw new AgentError('INVALID_ARGUMENT', 'Registry defaults must not mix PT and LOC origins.');
      }
    }
    const fields = view.fields ?? [];
    if (!Array.isArray(fields) || fields.length === 0) {
      throw new AgentError('INVALID_ARGUMENT', 'At least one column is required.');
    }
    const names = fields.map((field) => Object.keys(field)[0]).filter((name) => name !== undefined) as string[];
    const invalid = names.find((name) => !/^[a-z][a-z0-9_.]{0,31}$/i.test(name));
    if (invalid !== undefined) {
      throw new AgentError('INVALID_ARGUMENT', `Invalid column name: ${invalid}`);
    }
    const duplicate = findDuplicate(names);
    if (duplicate !== null) {
      throw new AgentError('INVALID_ARGUMENT', `Duplicate column name: ${duplicate}`);
    }
    if (primaryKeyNames(view).length < 1) {
      throw new AgentError('INVALID_ARGUMENT', 'At least one primary key column is required.');
    }
    const problem = checkTableDraft(view);
    if (problem) throw new AgentError('INVALID_ARGUMENT', problem);
  }

  /** Guarded save through the staged directory transaction. */
  public async apply(
    request: TableSaveRequest
  ): Promise<{ rootId: string; saved: true; ownerDirectory: string; retainedBackup?: string }> {
    this.coordinator.assertAcceptingRequests();
    this.validateView(request.view);
    const root = this.resolver.resolveRoot(request.rootId);

    if (request.path && request.path !== '.' && request.parentDirectory) {
      throw new AgentError('INVALID_ARGUMENT', 'Use path for an existing table or parentDirectory for a new one.');
    }
    let ownerDirectory: string;
    let originalName: string | undefined;
    let originalBytes: Buffer | undefined;
    let originalFileName = Table.DEFAULT_TABLELIST_FILENAME;
    let expectedSourceDigest: string | undefined;
    if (request.parentDirectory) {
      const parent = this.resolver.resolveExisting({ ...request, path: request.parentDirectory });
      ownerDirectory = path.join(parent.absolutePath, request.view.name);
    } else {
      const resolved = this.resolver.resolveExisting(request);
      ownerDirectory =
        path.extname(resolved.absolutePath).toLowerCase() === '.tl'
          ? path.dirname(resolved.absolutePath)
          : resolved.absolutePath;
      if (path.extname(resolved.absolutePath).toLowerCase() === '.tl') {
        originalFileName = path.basename(resolved.absolutePath);
      }
      const tablePath = path.join(ownerDirectory, originalFileName);
      this.resolver.resolveExisting({path: tablePath, rootId: root.rootId});
      this.resolver.assertOwnerCompanions(ownerDirectory, root.rootId);
      const bytes = await readTableBytes(tablePath);
      expectedSourceDigest = await sourceDigest(ownerDirectory);
      if ('sha256:' + expectedSourceDigest !== request.expectedEtag) {
        throw new AgentError('CONTENT_CONFLICT', 'The table changed since the read; re-read and re-apply.');
      }
      originalName = path.basename(ownerDirectory);
      originalBytes = bytes;
      const unsupported = getUnsupportedTableEditorReason(YamlHelper.parse(bytes.toString('utf8')));
      if (unsupported) throw new AgentError('UNSUPPORTED_CONTENT_TYPE', unsupported);
    }

    const view = JSON.parse(JSON.stringify(request.view)) as TableView;
    const rename = !!originalBytes && YamlHelper.parse(originalBytes.toString('utf8')).name !== view.name;
    const targetName = originalName && !rename ? originalName : view.name;
    const result = await saveTableDirectory({
      parentDirectory: path.dirname(ownerDirectory),
      originalName,
      expectedSourceDigest,
      newName: targetName,
      assertCanReplace: (directory) => {
        this.coordinator.assertAcceptingRequests();
        this.resolver.resolveForCreation({path: directory, rootId: root.rootId});
        FileSystemHelper.assertNoDirtyDocuments(directory, true);
        if (EditorDocumentSession.findBlockingContentEditor(directory)) throw new AgentError('DIRTY_DOCUMENT', 'Save changes in the open table form first.');
        if (originalBytes && path.relative(ownerDirectory, directory) === '' && !fs.readFileSync(path.join(ownerDirectory, originalFileName)).equals(originalBytes))
          throw new AgentError('CONTENT_CONFLICT', 'The table changed since the preview.');
      },
      save: async (stagedDirectory) => {
        const table = originalName
          ? await Table.parseFromDirectory(stagedDirectory, originalFileName)
          : Table.create(view.name, view.fillType as TableListType, path.dirname(stagedDirectory));
        await saveTableForm(table, view, !!originalName, rename);
      }
    });
    return {
      rootId: root.rootId,
      saved: true,
      ownerDirectory: toRelative(root.rootPath, path.join(path.dirname(ownerDirectory), targetName)),
      ...(result.retainedBackup ? { retainedBackup: result.retainedBackup } : {})
    };
  }

  /**
   * The XP regex check uses the real SDK engine in a Runtime-write
   * job, never a JavaScript RegExp. Runs as a job because it launches
   * evt-tests with the documented limits and can be cancelled.
   */
  public regexCheck(request: { patterns: string[]; sample: string }): { jobId: string; state: AgentJobSnapshot['state'] } {
    this.coordinator.assertAcceptingRequests();
    if (!Array.isArray(request.patterns) || request.patterns.length === 0) {
      throw new AgentError('INVALID_ARGUMENT', 'patterns are required.');
    }
    if (request.patterns.length > XP_REGEX_CHECK_LIMITS.patterns) {
      throw new AgentError('OUTPUT_LIMIT', `At most ${XP_REGEX_CHECK_LIMITS.patterns} patterns per request.`);
    }
    if (typeof request.sample !== 'string' || request.sample.length > XP_REGEX_CHECK_LIMITS.sampleLength) {
      throw new AgentError('OUTPUT_LIMIT', `sample must be a string of at most ${XP_REGEX_CHECK_LIMITS.sampleLength} characters.`);
    }
    const job = this.jobs.start('xp_regex_check', `Check ${request.patterns.length} XP regex pattern(s)`, async (handle) => {
      handle.update({ state: 'running', progress: { phase: 'engine' } });
      const results: XpRegexCheckResult[] = await checkXpRegex(this.config, request.patterns, request.sample, handle.token);
      return {
        limits: XP_REGEX_CHECK_LIMITS,
        results,
        summary: {
          valid: results.filter((result) => result.valid).length,
          invalid: results.filter((result) => !result.valid).length,
          matched: results.filter((result) => result.valid && result.match !== undefined).length
        }
      };
    });
    return { jobId: job.jobId, state: job.snapshot().state };
  }

}

function primaryKeyNames(view: TableView): string[] {
  return (view.fields ?? [])
    .filter((field) => {
      const name = Object.keys(field)[0];
      return name !== undefined && field[name]?.primaryKey === true;
    })
    .map((field) => Object.keys(field)[0] as string);
}

function findDuplicate(values: string[]): string | null {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) {
      return value;
    }
    seen.add(value);
  }
  return null;
}

async function readTableBytes(tablePath: string): Promise<Buffer> {
  try {
    const text = await FileSystemHelper.readContentFile(tablePath);
    return Buffer.from(text, 'utf8');
  } catch {
    throw new AgentError('INVALID_ARGUMENT', `No tabular list file at: ${tablePath}`);
  }
}

function toRelative(rootPath: string, candidate: string): string {
  return path.relative(path.resolve(rootPath), path.resolve(candidate)).split(path.sep).join('/');
}
