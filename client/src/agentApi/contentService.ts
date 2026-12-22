import * as fs from 'fs';
import * as path from 'path';

import * as vscode from 'vscode';

import { Configuration } from '../models/configuration';
import { FileSystemHelper } from '../helpers/fileSystemHelper';
import { ContentHelper } from '../helpers/contentHelper';
import { isWithinAgentRoot as isWithinRoot } from '../helpers/repositoryPaths';
import { savedRuleTests } from '../models/tests/testResultsRunner';
import { IndexedTestCase, IndexedTestKind } from '../models/diagnostics/repositoryIndex';
import {
  createExplorerBackend,
  ExplorerInventoryChangedError,
  filterExplorerEntries,
  filterExplorerFolders
} from '../views/contentTree/contentExplorerBackend';
import { ExplorerBackend, ExplorerEntry, ExplorerType } from '../views/contentTree/contentExplorerUi';
import {
  AgentError,
  boundedText,
  clampLimit,
  etagOf,
  OUTPUT_LIMITS,
  Page,
  paginate,
  parseCursor
} from './contracts';
import { OperationCoordinator } from './operationCoordinator';
import { WorkspaceReadiness, ReadinessTracker } from './readiness';
import { TargetResolver, TargetRequest } from './targetResolver';
import { WorkspaceIdentity } from './workspaceIdentity';

/** Owner type codes as used across the extension (XPObjectType values). */
export type OwnerTypeCode = 'NF' | 'CR' | 'ER' | 'AR' | 'RF' | 'TL';

export interface WorkspaceStatusResult {
  instanceId: string;
  rootId: string;
  rootPath: string;
  product: 'SIEM' | 'EDR' | 'unknown';
  toolchain: {
    kbtVersion?: string;
    executionMode: 'local' | 'docker';
    dockerConfigured: boolean;
  };
  readiness: WorkspaceReadiness;
  contentRevision: number;
  capabilities: string[];
}

export interface ContentEntryDto {
  /** Content kind; folders have none (folder search matches the folder name). */
  kind?: ExplorerType;
  /** Path relative to the KB root, forward slashes. */
  path: string;
  name: string;
  id: string;
}

export interface ContentSearchResult extends Page<ContentEntryDto> {
  target: 'rules' | 'folders';
  warnings: string[];
  completed: boolean;
}

export interface ContentFileDto {
  role: 'source' | 'metadata' | 'localization-ru' | 'localization-en' | 'test-input' | 'test';
  /** Path relative to the KB root, forward slashes. */
  path: string;
  exists: boolean;
  sizeBytes?: number;
  etag?: string;
}

export interface ContentReadResult {
  rootId: string;
  type: OwnerTypeCode;
  kind: string;
  /** Path relative to the KB root, forward slashes. */
  path: string;
  ownerDirectory: string;
  name: string;
  files: ContentFileDto[];
  content: ReturnType<typeof boundedText>;
  etag: string;
}

export interface TemplateDto {
  name: string;
  type: OwnerTypeCode;
  /** Files of the template, relative to its directory. */
  files: string[];
}

export interface TestDto {
  kind: IndexedTestKind;
  number: number;
  /** Path relative to the KB root, forward slashes. */
  testPath: string;
  rawPath?: string;
  ownerPath: string;
}

export interface TestReadResult {
  rootId: string;
  kind: IndexedTestKind;
  number: number;
  testPath: string;
  rawPath?: string;
  ownerPath: string;
  testContent: ReturnType<typeof boundedText>;
  testEtag: string;
  rawContent?: ReturnType<typeof boundedText>;
  rawEtag?: string;
  rawExists: boolean;
}

export interface ContentSearchRequest {
  query?: string;
  types?: ExplorerType[];
  target?: 'rules' | 'folders';
  cursor?: string | null;
  limit?: number;
  rootId?: string;
}

const SOURCE_EXTENSIONS: Record<string, { type: OwnerTypeCode; kind: string }> = {
  '.xp': { type: 'NF', kind: 'normalization' },
  '.co': { type: 'CR', kind: 'correlation' },
  '.en': { type: 'ER', kind: 'enrichment' },
  '.agr': { type: 'AR', kind: 'aggregation' },
  '.flt': { type: 'RF', kind: 'macro' },
  '.tl': { type: 'TL', kind: 'table' }
};

const TEMPLATE_DIRECTORIES: Record<string, string> = {
  normalization: ContentHelper.NORMALIZATIONS_DIRECTORY_NAME,
  correlation: ContentHelper.CORRELATIONS_DIRECTORY_NAME,
  enrichment: ContentHelper.ENRICHMENTS_DIRECTORY_NAME,
  aggregation: ContentHelper.AGGREGATIONS_DIRECTORY_NAME
};

const TEMPLATE_TYPE_CODES: Record<string, OwnerTypeCode> = {
  normalization: 'NF',
  correlation: 'CR',
  enrichment: 'ER',
  aggregation: 'AR'
};

/**
 * Read-only content operations shared by the MCP tools
 * (xp_workspace_status / xp_content_search / xp_content_list /
 * xp_content_read / xp_content_templates / xp_tests_list / xp_tests_read).
 *
 * Nothing here writes to the KB, runs the SDK or opens editors. Listing and
 * search reuse the explorer backend so MCP results and the Object Tree see
 * the same inventory; a target is re-resolved on every call.
 */
export class ContentService implements vscode.Disposable {
  private readonly backends = new Map<string, ExplorerBackend>();

  constructor(
    private readonly config: Configuration,
    private readonly identity: WorkspaceIdentity,
    private readonly resolver: TargetResolver,
    private readonly coordinator: OperationCoordinator,
    private readonly readiness: ReadinessTracker
  ) {}

  public dispose(): void {
    for (const backend of this.backends.values()) {
      backend.dispose?.();
    }
    this.backends.clear();
  }

  public async status(): Promise<WorkspaceStatusResult> {
    this.coordinator.assertAcceptingRequests();
    const root = this.resolver.resolveRoot();
    let product: 'SIEM' | 'EDR' | 'unknown' = 'unknown';
    try {
      const contentType = this.config.getContentType();
      product = contentType === undefined ? 'unknown' : contentType;
    } catch {
      product = 'unknown';
    }
    let kbtVersion: string | undefined;
    try {
      kbtVersion = this.config.resolveKbtVersion();
    } catch {
      kbtVersion = undefined;
    }
    const dockerMode = this.config.shouldUseDockerToolRunner();
    return {
      instanceId: this.identity.instanceId,
      rootId: root.rootId,
      rootPath: root.rootPath,
      product,
      toolchain: {
        ...(kbtVersion ? { kbtVersion } : {}),
        executionMode: dockerMode ? 'docker' : 'local',
        dockerConfigured: Boolean(
          this.config.getWorkspaceConfiguration().get<string>('docker.containerName')
        )
      },
      readiness: this.readiness.snapshot(),
      contentRevision: this.config.getContentRevision(),
      capabilities: [
        'workspace_status',
        'content_search',
        'content_list',
        'content_read',
        'content_templates',
        'tests_list',
        'tests_read',
        'tests_results',
        'tests_run',
        'localization_read',
        'localization_quick_check',
        'localization_preview',
        'localization_apply',
        'changes_discover',
        'changes_diff',
        'changes_check',
        'relations_find',
        'expectations_preview',
        'expectations_apply',
        'metadata_describe',
        'metadata_read',
        'metadata_preview',
        'metadata_apply',
        'table_read',
        'table_preview',
        'table_apply',
        'regex_check',
        'content_create',
        'content_mutation',
        'build',
        'pipeline_run',
        'package_export',
        'package_import',
        'diagnostics_scan',
        'baseline_capture',
        'input_migration',
        'metadata_merge',
        'language_diagnostics',
        'format_preview',
        'environment_inspect',
        'artifacts_read',
        'jobs_status',
        'jobs_cancel',
        'jobs_results'
      ]
    };
  }

  public async search(request: ContentSearchRequest): Promise<ContentSearchResult> {
    this.coordinator.assertAcceptingRequests();
    const root = this.resolver.resolveRoot(request.rootId);
    const query = request.query ?? '';
    const target = request.target ?? 'rules';
    const types = request.types && request.types.length > 0 ? request.types : undefined;
    const cursor = parseCursor(request.cursor);
    const limit = clampLimit(request.limit, OUTPUT_LIMITS.pageDefault, OUTPUT_LIMITS.pageMax);

    const backend = this.backendFor(root.rootId, root.rootPath);
    let fallback:vscode.CancellationTokenSource|undefined;
    const token=this.coordinator.token()??(fallback=new vscode.CancellationTokenSource()).token;
    const inventory=await backend.entries(token).catch(error=>{
      if(!(error instanceof ExplorerInventoryChangedError))throw error;
      this.coordinator.assertAcceptingRequests();
      throw new AgentError('WORKSPACE_CHANGED',error.message);
    }).finally(()=>fallback?.dispose());
    this.coordinator.assertAcceptingRequests();
    if (target === 'folders') {
      // Folder search matches the folder name itself, not rules inside it.
      const folders = filterExplorerFolders(inventory.folders ?? [], query);
      const total = folders.length;
      const page = folders.slice(cursor, cursor + limit);
      return {
        target,
        items: page.map((folder) => this.folderEntry(root.rootPath, folder)),
        total,
        limit,
        nextCursor: cursor + page.length < total ? String(cursor + page.length) : null,
        warnings: inventory.warnings,
        completed: inventory.completed
      };
    }
    const filtered = filterExplorerEntries(inventory.items, {
      query,
      types: types ?? (['normalization', 'correlation', 'enrichment', 'aggregation', 'macro', 'table'] as ExplorerType[]),
      target: 'rules'
    }, root.rootPath);
    const sorted = [...filtered].sort((a, b) => a.path.localeCompare(b.path));
    return {
      target,
      ...paginate(
        sorted.map((entry) => this.toEntryDto(root.rootPath, entry)),
        cursor,
        limit
      ),
      warnings: inventory.warnings,
      completed: inventory.completed
    };
  }

  public async read(target: TargetRequest): Promise<ContentReadResult> {
    this.coordinator.assertAcceptingRequests();
    const resolved = this.resolver.resolveExisting(target);
    const owner = this.resolveOwner(resolved.root.rootPath, resolved.absolutePath);
    this.resolver.resolveExisting({path: owner.sourcePath, rootId: resolved.root.rootId});
    const sourceBytes = await fs.promises.readFile(owner.sourcePath);
    const files = await this.ownerFileIndex(resolved.root.rootPath, owner.ownerDirectory, owner.sourcePath);
    return {
      rootId: resolved.root.rootId,
      type: owner.type,
      kind: SOURCE_EXTENSIONS[owner.extension].kind,
      path: toRelativePath(resolved.root.rootPath, owner.sourcePath),
      ownerDirectory: toRelativePath(resolved.root.rootPath, owner.ownerDirectory),
      name: path.basename(owner.ownerDirectory),
      files,
      content: boundedText(sourceBytes.toString('utf8'), OUTPUT_LIMITS.fileChars),
      etag: etagOf(sourceBytes)
    };
  }

  public templates(type: string): TemplateDto[] {
    this.coordinator.assertAcceptingRequests();
    const directory = TEMPLATE_DIRECTORIES[type];
    if (!directory) {
      throw new AgentError(
        'UNSUPPORTED_CONTENT_TYPE',
        `Templates are only shipped for normalization, correlation, enrichment and aggregation rules.`,
        { supported: Object.keys(TEMPLATE_DIRECTORIES) }
      );
    }
    const templateNames = ContentHelper.getTemplateNames(this.config, directory);
    return templateNames.map((name) => ({
      name,
      type: TEMPLATE_TYPE_CODES[type],
      files: templateFiles(this.config, directory, name)
    }));
  }

  public async listTests(target: TargetRequest, kind?: 'unit' | 'integration'): Promise<TestDto[]> {
    this.coordinator.assertAcceptingRequests();
    const resolved = this.resolver.resolveExisting(target);
    const owner = this.resolveOwner(resolved.root.rootPath, resolved.absolutePath);
    if (owner.extension === '.flt' || owner.extension === '.tl') {
      // RF/TL have no own supported test pipeline.
      throw new AgentError(
        'UNSUPPORTED_CONTENT_TYPE',
        'Macros and tabular lists have no own supported test cases.',
        { type: owner.type }
      );
    }
    if ((owner.extension === '.xp' && kind === 'integration') || (owner.extension === '.agr' && kind === 'unit')) {
      return [];
    }
    // Without `kind` the tool lists every test of the owner (xp_tests_run defaults to all as well);
    // savedRuleTests alone would treat an omitted kind as integration only.
    const cases = kind || /\.xp$/i.test(owner.sourcePath) ? await savedRuleTests(owner.sourcePath, kind)
      : [...await savedRuleTests(owner.sourcePath, 'unit'), ...await savedRuleTests(owner.sourcePath, 'integration')];
    return cases.map((testCase) => this.toTestDto(resolved.root.rootPath, testCase));
  }

  public async readTest(target: TargetRequest): Promise<TestReadResult> {
    this.coordinator.assertAcceptingRequests();
    const resolved = this.resolver.resolveExisting(target);
    const ownerDirectory = this.resolver.ownerDirectoryOf(resolved.absolutePath);
    if (!ownerDirectory || !isWithinRoot(resolved.root.rootPath, ownerDirectory)) {
      throw new AgentError('INVALID_ARGUMENT', 'Target is not a saved test of a content owner.', {
        path: resolved.relativePath
      });
    }
    const testInfo = parseTestFileName(path.basename(resolved.absolutePath));
    if (!testInfo) {
      throw new AgentError('INVALID_ARGUMENT', 'Target is not a saved test file (norm_N.js / test_N.sc / test_conds_N.tc).', {
        path: resolved.relativePath
      });
    }
    const ownerSource = this.findOwnerSource(ownerDirectory);
    if (!ownerSource) {
      throw new AgentError('INVALID_ARGUMENT', 'The test directory has no content owner.', {
        path: resolved.relativePath
      });
    }
    const testBytes = await fs.promises.readFile(resolved.absolutePath);
    const rawPath = testInfo.rawName ? path.join(path.dirname(resolved.absolutePath), testInfo.rawName) : undefined;
    const rawExists = rawPath ? fs.existsSync(rawPath) : false;
    if (rawExists && rawPath) this.resolver.resolveExisting({path: rawPath, rootId: resolved.root.rootId});
    const rawBytes = rawExists && rawPath ? await fs.promises.readFile(rawPath) : undefined;
    return {
      rootId: resolved.root.rootId,
      kind: testInfo.kind,
      number: testInfo.number,
      testPath: resolved.relativePath,
      ...(rawPath ? { rawPath: toRelativePath(resolved.root.rootPath, rawPath) } : {}),
      ownerPath: toRelativePath(resolved.root.rootPath, ownerSource.sourcePath),
      testContent: boundedText(testBytes.toString('utf8'), OUTPUT_LIMITS.fileChars),
      testEtag: etagOf(testBytes),
      ...(rawBytes
        ? {
            rawContent: boundedText(rawBytes.toString('utf8'), OUTPUT_LIMITS.rawFileChars),
            rawEtag: etagOf(rawBytes)
          }
        : {}),
      rawExists
    };
  }

  /** One cached backend per root; the same inventory the Object Tree search uses. */
  private backendFor(rootId: string, rootPath: string): ExplorerBackend {
    const existing = this.backends.get(rootId);
    if (existing) {
      // The backend's own watcher + document listeners keep the inventory
      // fresh; no forced rescan on every search.
      return existing;
    }
    const backend = createExplorerBackend(rootPath, this.config);
    this.backends.set(rootId, backend);
    return backend;
  }

  private toEntryDto(rootPath: string, entry: ExplorerEntry): ContentEntryDto {
    return { kind: entry.kind, path: toRelativePath(rootPath, entry.path), name: entry.name, id: entry.id };
  }

  private folderEntry(rootPath: string, folder: string): ContentEntryDto {
    return {
      path: toRelativePath(rootPath, folder),
      name: path.basename(folder),
      id: path.basename(folder)
    };
  }

  private toTestDto(rootPath: string, testCase: IndexedTestCase): TestDto {
    return {
      kind: testCase.kind,
      number: testCase.number,
      testPath: toRelativePath(rootPath, testCase.testPath),
      ...(testCase.rawPath ? { rawPath: toRelativePath(rootPath, testCase.rawPath) } : {}),
      ownerPath: toRelativePath(rootPath, testCase.rulePath)
    };
  }

  /**
   * Resolves the owner source of a target: a source file maps to itself, any
   * other file (metainfo/i18n/test) maps to its rule directory, and a
   * directory maps to the source file it contains.
   */
  private resolveOwner(rootPath: string, absolutePath: string): {
    sourcePath: string;
    ownerDirectory: string;
    extension: string;
    type: OwnerTypeCode;
  } {
    const stat = statOrNull(absolutePath);
    const candidateFile = stat?.isFile() ? absolutePath : undefined;
    if (candidateFile && SOURCE_EXTENSIONS[path.extname(candidateFile).toLowerCase()]) {
      return describeOwner(candidateFile);
    }
    const ownerDirectory = this.resolver.ownerDirectoryOf(absolutePath);
    if (!ownerDirectory || !isWithinRoot(rootPath, ownerDirectory)) {
      throw new AgentError('INVALID_ARGUMENT', 'Target is not a content owner or its file.', {
        path: toRelativePath(rootPath, absolutePath)
      });
    }
    const owner = this.findOwnerSource(ownerDirectory);
    if (!owner) {
      throw new AgentError('INVALID_ARGUMENT', 'The directory has no recognizable content source file.', {
        path: toRelativePath(rootPath, ownerDirectory)
      });
    }
    return owner;
  }

  private findOwnerSource(ownerDirectory: string):
    | { sourcePath: string; ownerDirectory: string; extension: string; type: OwnerTypeCode }
    | undefined {
    let names: string[];
    try {
      names = fs.readdirSync(ownerDirectory);
    } catch {
      return undefined;
    }
    for (const name of names) {
      const extension = path.extname(name).toLowerCase();
      if (SOURCE_EXTENSIONS[extension]) {
        return describeOwner(path.join(ownerDirectory, name));
      }
    }
    return undefined;
  }

  /** Related owner files with etags: source, metadata, i18n, saved tests. */
  private async ownerFileIndex(rootPath: string, ownerDirectory: string, sourcePath: string): Promise<ContentFileDto[]> {
    this.resolver.assertOwnerCompanions(ownerDirectory);
    const files: ContentFileDto[] = [];
    const sourceStat = statOrNull(sourcePath);
    files.push({
      role: 'source',
      path: toRelativePath(rootPath, sourcePath),
      exists: true,
      sizeBytes: sourceStat?.size
    });
    const metainfoPath = path.join(ownerDirectory, 'metainfo.yaml');
    files.push(await describeFile(rootPath, 'metadata', metainfoPath));
    files.push(await describeFile(rootPath, 'localization-ru', path.join(ownerDirectory, 'i18n', 'i18n_ru.yaml')));
    files.push(await describeFile(rootPath, 'localization-en', path.join(ownerDirectory, 'i18n', 'i18n_en.yaml')));
    const testsDirectory = path.join(ownerDirectory, 'tests');
    let testNames: string[] = [];
    try {
      testNames = (await fs.promises.readdir(testsDirectory)).filter(
        (name) => /^(norm_\d+\.js|raw_\d+\.txt|test_\d+\.sc|test_conds_\d+\.tc|raw_events_\d+\.json)$/i.test(name)
      );
    } catch {
      // No saved tests for this owner.
    }
    for (const name of testNames.slice(0, OUTPUT_LIMITS.pageMax)) {
      const testPath = path.join(testsDirectory, name);
      this.resolver.resolveExisting({path: testPath});
      files.push(
        await describeFile(rootPath, /^raw/i.test(name) ? 'test-input' : 'test', testPath)
      );
    }
    return files;
  }
}

function describeOwner(sourcePath: string): {
  sourcePath: string;
  ownerDirectory: string;
  extension: string;
  type: OwnerTypeCode;
} {
  const extension = path.extname(sourcePath).toLowerCase();
  const info = SOURCE_EXTENSIONS[extension];
  return {
    sourcePath,
    ownerDirectory: path.dirname(sourcePath),
    extension,
    type: info.type
  };
}

async function describeFile(rootPath: string, role: ContentFileDto['role'], absolutePath: string): Promise<ContentFileDto> {
  const stat = statOrNull(absolutePath);
  if (!stat) {
    return { role, path: toRelativePath(rootPath, absolutePath), exists: false };
  }
  const bytes = await fs.promises.readFile(absolutePath);
  return {
    role,
    path: toRelativePath(rootPath, absolutePath),
    exists: true,
    sizeBytes: stat.size,
    etag: etagOf(bytes)
  };
}

function parseTestFileName(name: string): { kind: IndexedTestKind; number: number; rawName?: string } | undefined {
  let match = /^norm_(\d+)\.js$/i.exec(name);
  if (match) {
    return { kind: 'normalization', number: Number(match[1]), rawName: `raw_${match[1]}.txt` };
  }
  match = /^test_(\d+)\.sc$/i.exec(name);
  if (match) {
    return { kind: 'correlation-unit', number: Number(match[1]) };
  }
  match = /^test_conds_(\d+)\.tc$/i.exec(name);
  if (match) {
    return { kind: 'integration', number: Number(match[1]), rawName: `raw_events_${match[1]}.json` };
  }
  return undefined;
}

function templateFiles(config: Configuration, directory: string, templateName: string): string[] {
  const templatePath = path.join(config.getExtensionPath(), 'content_templates', directory, templateName);
  try {
    return FileSystemHelper.getRecursiveFilesSync(templatePath)
      .map((file) => toRelativePath(templatePath, file))
      .slice(0, OUTPUT_LIMITS.pageMax);
  } catch {
    return [];
  }
}

function statOrNull(target: string): fs.Stats | undefined {
  try {
    return fs.statSync(target);
  } catch {
    return undefined;
  }
}

function toRelativePath(rootPath: string, candidate: string): string {
  return path.relative(path.resolve(rootPath), path.resolve(candidate)).split(path.sep).join('/');
}
