import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { SiemjExecutionResult } from './siemJOutputParser';
import { subprocessExitCodes } from './subprocessExitCodes';
import { PerformanceTrace } from '../../helpers/performanceTrace';
import { drainWithConcurrency } from '../../helpers/runWithConcurrency';
import { buildSourceStatSignature, collectBuildSourceInventory, type BuildSourceStat } from '../../helpers/buildSourceInventory';
import { parseDocument } from 'yaml';
import { OperationCanceledException } from '../operationCanceledException';

import { Configuration } from '../configuration';
import { Log } from '../../extension';

export enum BuildArtifactType {
  Normalizations = 'normalizations',
  Aggregations = 'aggregations',
  TablesSchema = 'tablesSchema',
  TablesDb = 'tablesDb',
  Enrichments = 'enrichments',
  Correlations = 'correlations'
}

interface ToolInputs {
  taxonomy: string;
  appendix?: string;
  contract?: string;
  compiler?: string;
  siemj?: string;
  mkTables?: string;
  additionalTools?: string[];
}

type SingleArtifact = BuildArtifactType.Normalizations | BuildArtifactType.TablesSchema;
type CorrelationScope = readonly string[] | undefined;

/**
 * Снимок исходных файлов контента, сгруппированных по типам.
 * Каждая строка имеет вид `путь|размер|mtime`.
 */
export class ContentSnapshot {
  public normalizations: string[] = [];
  public aggregations: string[] = [];
  public enrichments: string[] = [];
  // Ключ - директория правила, значение - строки файлов правила.
  public correlations = new Map<string, string[]>();
  public tables: string[] = [];
  public macros: string[] = [];
  public tableDependencies: string[] = [];
  public tableLinks: string[] = [];
}

/**
 * Кеш собранных графов и табличных списков для запуска интеграционных тестов.
 * Компонент пересобирается, только если изменились файлы контента, от которых он зависит,
 * либо собранный артефакт отсутствует или был изменен другой командой.
 */
export class BuildArtifactsCache {
  private static readonly MANIFEST_FILE_NAME = 'manifest.json';

  private static readonly MAX_CORRELATION_VARIANTS = 10;
  private static readonly MAX_VARIANT_BYTES = 50 * 1024 * 1024;

  private readonly inputs = new Map<BuildArtifactType, string>();
  private readonly staleTypes = new Set<BuildArtifactType>();
  private initialSources?: string;
  private tableDeclarations?: boolean;
  private additionalSources: (string | undefined)[] = [];
  private localizationEventSources?: { common: string; correlations: string[] };
  private static readonly TOOL_DIGEST_CACHE_LIMIT = 512;
  private static readonly recentWriteWindowMs = 1000;
  private static readonly windowsToolDigests = new Map<string, { stat: string; digest: string }>();

  private constructor(
    private config: Configuration,
    private contentRootPath: string,
    private outputFolder: string,
    private enabled: boolean
  ) {}

  public static isEnabled(config: Configuration): boolean {
    return config.getWorkspaceConfiguration().get<boolean>('integrationTests.buildCache') ?? true;
  }

  public static async create(
    config: Configuration,
    contentRootPath: string,
    outputFolder: string,
    options: {
      correlationsSrc?: string[];
      force?: boolean;
      only?: SingleArtifact;
      fenceSources?: boolean;
      cancellationToken?: vscode.CancellationToken;
      additionalCorrelationScopes?: readonly CorrelationScope[];
    } = {}
  ): Promise<BuildArtifactsCache> {
    const cache = new BuildArtifactsCache(
      config,
      contentRootPath,
      outputFolder,
      BuildArtifactsCache.isEnabled(config)
    );
    const { correlationsSrc, force, only, fenceSources, cancellationToken, additionalCorrelationScopes = [] } = options;
    let tools = cache.enabled || fenceSources || additionalCorrelationScopes.length ? await cache.toolInputs(only, cancellationToken) : undefined;
    if (tools) {
      try {
        cache.additionalSources = await cache.captureInputs(tools, only, [correlationsSrc, ...additionalCorrelationScopes], cancellationToken);
      } catch (error) {
        if (!additionalCorrelationScopes.length || cancellationToken?.isCancellationRequested ||
            error instanceof OperationCanceledException || error instanceof vscode.CancellationError) throw error;
        // History is observational. A failure in its wider scope may not prevent
        // a narrower run. Recapture all primary inputs at a fresh boundary.
        cache.inputs.clear();
        tools = await cache.toolInputs(only, cancellationToken);
        if (tools) await cache.captureInputs(tools, only, [correlationsSrc], cancellationToken);
        cache.additionalSources = additionalCorrelationScopes.map(() => undefined);
      }
      if (tools && fenceSources) cache.initialSources = cache.getSourceFingerprint();
    }
    if (!tools && fenceSources) {
      throw new Error('Cannot verify the SDK installation for this run.');
    }
    if (!cache.enabled || !tools) {
      cache.enabled = false;
      for (const type of only ? [only] : Object.values(BuildArtifactType)) {
        if (type !== BuildArtifactType.Correlations || correlationsSrc) cache.staleTypes.add(type);
      }
      return cache;
    }

    await fs.promises.mkdir(outputFolder, { recursive: true });
    for (const type of cache.inputs.keys()) {
      if (force || !(await cache.restore(type))) cache.staleTypes.add(type);
    }
    if (
      !fenceSources && cache.inputs.has(BuildArtifactType.TablesSchema) &&
      !cache.needsBuild(BuildArtifactType.TablesSchema)
    ) {
      try {
        await config.publishLspSchema(path.join(outputFolder, config.getSchemaFileName()), true);
      } catch (error) {
        Log.warn('Failed to restore the LSP schema from the build cache', error);
      }
    }
    const upToDate = [...cache.inputs.keys()].filter((type) => !cache.needsBuild(type));
    Log.info(
      `Build cache: up-to-date [${upToDate.join(', ')}], to build [${[...cache.staleTypes].join(', ')}]`
    );
    return cache;
  }

  public static isSuccessfulBuild(result: SiemjExecutionResult, processSucceeded: boolean): boolean {
    return processSucceeded && !result.statusMessage &&
      !subprocessExitCodes(result.rawOutput).some((code) => code !== 0) &&
      !result.fileDiagnostics.some((file) => file.diagnostics.some((item) => item.severity === vscode.DiagnosticSeverity.Error));
  }

  public hasRestoredSchema(): boolean {
    return this.enabled && this.inputs.has(BuildArtifactType.TablesSchema) && !this.needsBuild(BuildArtifactType.TablesSchema);
  }

  /** Available after a fenced capture. Reuse its exact table inventory. */
  public hasTableDeclarations(): boolean | undefined {
    return this.tableDeclarations;
  }

  public requireTablesSchema(): void {
    this.staleTypes.add(BuildArtifactType.TablesSchema);
  }

  public getPreparedSourceFingerprint(): string | undefined {
    return this.initialSources;
  }

  public getAdditionalSourceFingerprints(): readonly (string | undefined)[] {
    return this.additionalSources;
  }

  private getSourceFingerprint(): string {
    return BuildArtifactsCache.hash([...this.inputs].map(([type, value]) => type + '|' + value));
  }

  public static async sourceFingerprint(
    config: Configuration,
    contentRootPath: string,
    correlationsSrc?: readonly string[],
    token?: vscode.CancellationToken,
    only?: SingleArtifact
  ): Promise<string> {
    return (await this.sourceFingerprints(config, contentRootPath, [correlationsSrc], token, only))[0];
  }

  /** Independently project multiple scopes from one fresh observation. No cross-phase reuse. */
  public static async sourceFingerprints(
    config: Configuration,
    contentRootPath: string,
    scopes: readonly CorrelationScope[],
    token?: vscode.CancellationToken,
    only?: SingleArtifact
  ): Promise<string[]> {
    if (!scopes.length) return [];
    return PerformanceTrace.measure('integration.sources.verify', async () => {
      const cache = new BuildArtifactsCache(config, contentRootPath, '', true);
      const tools = await cache.toolInputs(only, token);
      if (!tools) throw new Error('Cannot verify the SDK installation for this run.');
      const additional = await cache.captureInputs(tools, only, scopes, token);
      return [cache.getSourceFingerprint(), ...additional];
    });
  }

  /** Reuses the preparation inventory; only the owner's localization criteria/IDs are omitted.
   * All other metadata, dependency, table and tool identities remain in the fence.
   */
  public async getLocalizationEventFingerprint(ruleFile: string): Promise<string | undefined> {
    const source = this.localizationEventSources;
    if (!source || path.basename(ruleFile).toLowerCase() !== 'rule.co') return undefined;
    const owner = path.dirname(path.resolve(ruleFile));
    if (!BuildArtifactsCache.isSubPath(owner, this.contentRootPath)) return undefined;
    const metadata = path.join(owner, 'metainfo.yaml');
    const identity = BuildArtifactsCache.pathIdentity(metadata);
    const before = await BuildArtifactsCache.statLineAsync(metadata);
    const recorded = source.correlations.find(line => line.startsWith(identity + '|'));
    if (recorded && recorded !== before) return undefined;
    const stat = await fs.promises.lstat(metadata);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) return undefined;
    const bytes = await fs.promises.readFile(metadata);
    if (bytes.length !== stat.size || before !== await BuildArtifactsCache.statLineAsync(metadata)) return undefined;
    if (!Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes)) return undefined;
    const document = parseDocument(bytes.toString('utf8'), { intAsBigInt: true });
    if (document.errors.length) return undefined;
    const value = document.toJS({ maxAliasCount: 0 });
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    delete value.EventDescriptions;
    // A real localization criterion save also stamps these metadata dates.
    // Match MetaInfo's no-op-save comparison, without ignoring any other metadata.
    delete value.Updated;
    if (value.ExpertContext && typeof value.ExpertContext === 'object' && !Array.isArray(value.ExpertContext))
      delete value.ExpertContext.Updated;
    let count = 0;
    const canonical = (item: unknown, depth = 0): unknown => {
      if (++count > 10000 || depth > 64) throw new Error('Metadata is too complex for event reuse');
      if (item === null) return ['null'];
      if (typeof item === 'bigint') return ['integer', item.toString()];
      if (Array.isArray(item)) return ['array', item.map(child => canonical(child, depth + 1))];
      if (item && typeof item === 'object') {
        const prototype = Object.getPrototypeOf(item);
        if (prototype !== Object.prototype && prototype !== null) throw new Error('Unsupported metadata object for event reuse');
        return ['object', Object.keys(item).sort().map(key =>
          [key, canonical((item as Record<string, unknown>)[key], depth + 1)])];
      }
      if (typeof item === 'number') return ['number', String(item)];
      if (typeof item === 'boolean' || typeof item === 'string') return [typeof item, item];
      throw new Error('Unsupported metadata value for event reuse');
    };
    const normalized = `${identity}|without-localization|${BuildArtifactsCache.hash([JSON.stringify(canonical(value))])}`;
    const lines = source.correlations.filter(line => !line.startsWith(identity + '|'));
    // The owner is also fenced when a legacy option did not compile a shared correlation graph.
    lines.push(normalized, await BuildArtifactsCache.statLineAsync(ruleFile));
    return BuildArtifactsCache.hash(['localization-events-v1', source.common, ...lines.sort()]);
  }

  public static async localizationEventFingerprint(config: Configuration, contentRootPath: string,
    correlationsSrc: string[] | undefined, ruleFile: string, token?: vscode.CancellationToken): Promise<string | undefined> {
    const cache = new BuildArtifactsCache(config, contentRootPath, '', true);
    const tools = await cache.toolInputs(undefined, token);
    if (!tools) return undefined;
    await cache.captureInputs(tools, undefined, [correlationsSrc], token);
    return cache.getLocalizationEventFingerprint(ruleFile);
  }

  public needsBuild(type: BuildArtifactType): boolean {
    return this.staleTypes.has(type);
  }

  public hasArtifactsToBuild(): boolean {
    return this.staleTypes.size > 0;
  }

  public async rebuildNormalizations(): Promise<void> {
    this.staleTypes.add(BuildArtifactType.Normalizations);
    await fs.promises.rm(
      path.join(this.outputFolder, this.config.getNormalizationsGraphFileName()),
      { force: true }
    );
  }

  public async commit(): Promise<void> {
    if (!this.enabled) return;
    for (const type of this.staleTypes) {
      const files = this.files(type);
      if (files.some((name) => !fs.existsSync(path.join(this.outputFolder, name)))) continue;
      try {
        await this.publish(type, files);
      } catch (error) {
        Log.warn(`Failed to cache ${type}`, error);
      }
    }
  }

  private async toolInputs(only?: SingleArtifact, token?: vscode.CancellationToken): Promise<ToolInputs | undefined> {
    const files: ToolInputs = { taxonomy: this.config.getTaxonomyFullPath() };
    if (only !== BuildArtifactType.TablesSchema) files.appendix = this.config.getAppendixFullPath('graph');
    if (only !== BuildArtifactType.Normalizations) files.contract = this.config.getTablesContract();
    if (!this.config.shouldUseDockerToolRunner()) {
      const directories = [...new Set([
        this.config.getSiemSdkDirectoryPath(),
        this.config.getBuildToolsDirectoryFullPath(),
        path.dirname(this.config.getSiemjPath())
      ].filter(Boolean).map(file => path.resolve(file)))];
      const roots = directories.filter(directory => !directories.some(parent => parent !== directory &&
        BuildArtifactsCache.isSubPath(directory, parent)));
      const rows = await Promise.all(roots.map(directory => BuildArtifactsCache.statToolTree(directory, token)));
      files.additionalTools = rows.flat().sort();
      for (const key of ['taxonomy', 'appendix', 'contract']) {
        if (files[key]) files[key] = await BuildArtifactsCache.statLineAsync(files[key], true, token);
      }
      return files;
    }

    // Эти пути существуют только в контейнере. При обновлении KBT по тому же пути
    // сверяем и сами инструменты, и контракты за один вызов docker exec.
    files.compiler = this.config.getRccCli();
    files.siemj = this.config.getSiemjPath();
    if (files.contract) files.mkTables = this.config.getMkTablesPath();
    try {
      const result = await this.config
        .getToolRunner()
        .runTool('stat', ['-Lc', '%n|%s|%y', '--', ...Object.values(files)], { encoding: 'utf-8' });
      const lines = result.output.trim().split(/\r?\n/);
      const keys = Object.keys(files);
      if (!result.exitCode && lines.length === keys.length) {
        keys.forEach((key, index) => (files[key] = lines[index]));
        return files;
      }
      Log.warn('Docker KBT file metadata unavailable, skipping build cache');
    } catch (error) {
      Log.warn('Could not check Docker KBT files, skipping build cache', error);
    }
    return undefined;
  }

  private async computeInputs(
    snapshot: ContentSnapshot,
    tools: ToolInputs,
    [primary, ...additional]: readonly CorrelationScope[],
    token?: vscode.CancellationToken
  ): Promise<string[]> {
    const common = [
      `root|${this.contentRootPath}`,
      `kbt|${this.config.getKbtVersion()}`,
      `mode|${this.config.getToolExecutionMode()}`,
      `sdk|${this.config.getSiemSdkDirectoryPath()}`,
      `siemj|${this.config.getCurrentSIEMJVersion()}`,
      tools.taxonomy,
      tools.compiler,
      tools.siemj,
      ...(tools.additionalTools ?? [])
    ];

    if (this.config.shouldUseDockerToolRunner()) {
      common.push(
        this.config.getWorkspaceConfiguration().get<string>('docker.containerName') ?? ''
      );
    }
    if (tools.appendix) {
      const normalizations = [...common, tools.appendix, ...snapshot.normalizations];
      this.inputs.set(BuildArtifactType.Normalizations, BuildArtifactsCache.hash(normalizations));
    }
    if (!tools.contract) return additional.map(() => this.getSourceFingerprint());

    this.tableDeclarations = snapshot.tables.length > 0;
    const tablesSchemaHash = BuildArtifactsCache.hash([
      ...common,
      tools.contract,
      tools.mkTables,
      ...snapshot.tables,
      ...snapshot.tableDependencies,
      ...snapshot.tableLinks
    ]);
    this.inputs.set(BuildArtifactType.TablesSchema, tablesSchemaHash);
    if (!tools.appendix) return additional.map(() => this.getSourceFingerprint());

    const aggregations = [...common, ...snapshot.aggregations];
    this.inputs.set(BuildArtifactType.Aggregations, BuildArtifactsCache.hash(aggregations));
    this.inputs.set(BuildArtifactType.TablesDb, BuildArtifactsCache.hash([tablesSchemaHash]));

    const rulesFiltersPath = this.config.getRulesDirFiltersByContentRoot(this.contentRootPath);
    const macros = [
      ...snapshot.macros,
      ...(await BuildArtifactsCache.statToolTree(rulesFiltersPath, token, 'source')).sort()
    ];

    const enrichments = [...common, tablesSchemaHash, ...macros, ...snapshot.enrichments];
    this.inputs.set(BuildArtifactType.Enrichments, BuildArtifactsCache.hash(enrichments));

    const baseInputs = [...this.inputs].map(([type, value]) => type + '|' + value);
    const localizationCommon = BuildArtifactsCache.hash(baseInputs);
    const rowsFor = (scope: CorrelationScope) => {
      const rows: string[] = [];
      if (scope) for (const [directory, lines] of snapshot.correlations) {
        if (!additional.length || scope.some(source => BuildArtifactsCache.isSubPath(directory, source))) rows.push(...lines);
      }
      return rows;
    };
    const correlationHash = (scope: readonly string[], rows: string[]) => BuildArtifactsCache.hash([
      ...common, tablesSchemaHash, ...macros, ...scope.map(source => `src|${source}`), ...rows
    ]);
    const eventRows = rowsFor(primary);
    if (primary) this.inputs.set(BuildArtifactType.Correlations, correlationHash(primary, eventRows));
    this.localizationEventSources = { common: BuildArtifactsCache.hash([localizationCommon,
      ...(primary ?? []).map(source => BuildArtifactsCache.pathIdentity(source)).sort()]), correlations: eventRows };
    return additional.map(scope => scope ? BuildArtifactsCache.hash([
      ...baseInputs, BuildArtifactType.Correlations + '|' + correlationHash(scope, rowsFor(scope))
    ]) : localizationCommon);
  }

  private async captureInputs(tools: ToolInputs, only: SingleArtifact | undefined,
    scopes: readonly CorrelationScope[], token?: vscode.CancellationToken): Promise<string[]> {
    const sources = scopes.map(scope => scope?.map(source => path.resolve(source)).sort());
    const union = [...new Set(sources.flatMap(scope => scope ?? []))];
    const snapshot = await collectBuildSourceInventory(this.config.getContext?.(), this.contentRootPath,
      only !== BuildArtifactType.TablesSchema, union, token, stat => BuildArtifactsCache.statSignature(stat));
    return this.computeInputs(snapshot, tools, sources, token);
  }

  /** A complete content inventory, including root/link and table dependency identities. */
  public static async takeSnapshot(contentRootPath: string, only?: SingleArtifact,
    token?: vscode.CancellationToken): Promise<ContentSnapshot> {
    const snapshot = await collectBuildSourceInventory(undefined, contentRootPath, only !== BuildArtifactType.TablesSchema, undefined, token,
      stat => this.statSignature(stat));
    return Object.assign(new ContentSnapshot(), snapshot);
  }

  private files(type: BuildArtifactType): string[] {
    switch (type) {
      case BuildArtifactType.Normalizations:
        return [this.config.getNormalizationsGraphFileName()];
      case BuildArtifactType.Aggregations:
        return [this.config.getAggregationGraphFileName()];
      case BuildArtifactType.TablesSchema:
        return [this.config.getSchemaFileName(), this.config.getCorrelationDefaultsFileName()];
      case BuildArtifactType.TablesDb:
        return [this.config.getFptaDbFileName()];
      case BuildArtifactType.Enrichments:
        return [this.config.getEnrichmentsGraphFileName()];
      case BuildArtifactType.Correlations:
        return [this.config.getCorrelationsGraphFileName()];
    }
  }

  private directory(type: BuildArtifactType): string {
    const tables = type === BuildArtifactType.TablesSchema || type === BuildArtifactType.TablesDb;
    return path.join(
      this.config.getBuildArtifactsCacheDirectoryPath(),
      path.basename(this.contentRootPath),
      tables ? 'tables' : 'graphs',
      type,
      this.inputs.get(type)
    );
  }

  // Отпечаток относится к постоянной копии. Рабочие каталоги у всех запусков разные.
  private fingerprint(directory: string, files: string[]): string {
    const lines = files.flatMap((name) =>
      BuildArtifactsCache.statFilesRecursive(path.join(directory, name))
    );
    return BuildArtifactsCache.hash(lines.map((line) => line.slice(directory.length)));
  }

  private async copyFiles(from: string, to: string, files: string[]): Promise<void> {
    for (const name of files) {
      const source = path.join(from, name);
      const target = path.join(to, name);
      if ((await fs.promises.lstat(source)).isDirectory()) {
        // У SIEMJ 2 FPTA - каталог, у старых версий - файл. Каждой утилите нужна своя копия.
        await fs.promises.cp(source, target, {
          recursive: true,
          mode: fs.constants.COPYFILE_FICLONE
        });
      } else {
        await fs.promises.copyFile(source, target, fs.constants.COPYFILE_FICLONE);
      }
    }
  }

  private async restore(type: BuildArtifactType): Promise<boolean> {
    const directory = this.directory(type);
    if (!fs.existsSync(directory)) return false;
    const files = this.files(type);
    try {
      const manifest = JSON.parse(
        await fs.promises.readFile(
          path.join(directory, BuildArtifactsCache.MANIFEST_FILE_NAME),
          'utf8'
        )
      );
      if (
        manifest.inputs !== this.inputs.get(type) ||
        manifest.artifact !== this.fingerprint(directory, files)
      ) {
        return false;
      }
      await this.copyFiles(directory, this.outputFolder, files);
      if (manifest.artifact !== this.fingerprint(directory, files)) {
        throw new Error('The cache entry changed while the build artifacts were being copied.');
      }
      const now = new Date();
      await fs.promises.utimes(directory, now, now);
      return true;
    } catch (error) {
      // Очистку кеша или пересборку в другом окне обрабатываем как промах.
      if (error.code !== 'ENOENT') Log.warn(`Failed to restore ${type}`, error);
      for (const file of files) {
        await fs.promises.rm(path.join(this.outputFolder, file), { recursive: true, force: true });
      }
      return false;
    }
  }

  private async publish(type: BuildArtifactType, files: string[]): Promise<void> {
    const directory = this.directory(type);
    const parent = path.dirname(directory);
    const staging = await fs.promises.mkdtemp(path.join(this.outputFolder, 'cache-'));
    try {
      await this.copyFiles(this.outputFolder, staging, files);
      const manifest = {
        inputs: this.inputs.get(type),
        artifact: this.fingerprint(staging, files)
      };
      await fs.promises.writeFile(
        path.join(staging, BuildArtifactsCache.MANIFEST_FILE_NAME),
        JSON.stringify(manifest)
      );
      // Публикуем весь комплект одним rename, включая пару schema + correlation_defaults.
      await fs.promises.mkdir(parent, { recursive: true });
      if (fs.existsSync(directory)) {
        await fs.promises.rename(directory, staging + '-old');
      }
      try {
        await fs.promises.rename(staging, directory);
      } catch (error) {
        if (!fs.existsSync(directory) && fs.existsSync(staging + '-old')) {
          await fs.promises.rename(staging + '-old', directory);
        }
        throw error;
      }
      await this.trim(type, parent);
    } finally {
      await fs.promises.rm(staging, { recursive: true, force: true });
      await fs.promises.rm(staging + '-old', { recursive: true, force: true });
    }
  }

  private async trim(type: BuildArtifactType, parent: string): Promise<void> {
    const entries = (await fs.promises.readdir(parent, { withFileTypes: true })).filter(
      (entry) => entry.isDirectory() && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(entry.name)
    );
    const variants = await Promise.all(
      entries.map(async (entry) => {
        const directory = path.join(parent, entry.name);
        const mtime = (await fs.promises.stat(directory)).mtimeMs;
        return { directory, mtime };
      })
    );
    variants.sort((a, b) => b.mtime - a.mtime);
    // Кроме текущей сборки сохраняем до десяти небольших графов для отдельных правил.
    let remaining = BuildArtifactsCache.MAX_CORRELATION_VARIANTS;
    for (const variant of variants.slice(1)) {
      if (type === BuildArtifactType.Correlations && remaining > 0) {
        const file = path.join(variant.directory, this.config.getCorrelationsGraphFileName());
        if ((await fs.promises.stat(file)).size <= BuildArtifactsCache.MAX_VARIANT_BYTES) {
          remaining--;
          continue;
        }
      }
      await fs.promises.rm(variant.directory, { recursive: true, force: true });
    }
  }

  private static async statLineAsync(filePath: string, required = false, token?: vscode.CancellationToken): Promise<string> {
    const identity = this.pathIdentity(filePath);
    if (token?.isCancellationRequested) throw new OperationCanceledException('SDK verification cancelled');
    let handle: fs.promises.FileHandle;
    try { handle = await fs.promises.open(filePath, 'r'); }
    catch (error) {
      if (required || error.code !== 'ENOENT') throw error;
      return identity + '|missing';
    }
    let signature: string;
    let digest: string | undefined;
    try {
      const observed = await handle.stat();
      signature = this.statSignature(observed);
      if (!observed.isFile()) throw new Error('Build input is not a regular file: ' + filePath);
      digest = await this.readSourceDigest(handle, observed.size, token);
    } finally {
      await handle.close();
    }
    // The pre-read identity belongs to the opened handle. Recheck the logical
    // path as well, so unlink/rename/link replacement cannot validate this read.
    if (!digest || signature !== this.statSignature(await fs.promises.stat(filePath))) {
      throw new Error('Build input changed while being read: ' + filePath);
    }
    if (token?.isCancellationRequested) throw new OperationCanceledException('SDK verification cancelled');
    return identity + '|' + signature + '|' + digest;
  }

  private static async readSourceDigest(handle: fs.promises.FileHandle, size: number,
    token?: vscode.CancellationToken): Promise<string | undefined> {
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, size + 1));
    let remaining = size;
    do {
      if (token?.isCancellationRequested) throw new OperationCanceledException('SDK verification cancelled');
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, remaining + 1), null);
      if (bytesRead > remaining || (!bytesRead && remaining)) return undefined;
      hash.update(buffer.subarray(0, bytesRead));
      remaining -= bytesRead;
    } while (remaining);
    return hash.digest('hex');
  }

  private static statSignature(stat: BuildSourceStat): string {
    return buildSourceStatSignature(stat);
  }

  private static async windowsToolDigest(file: string, stat: fs.Stats, token?: vscode.CancellationToken): Promise<string> {
    const identity = path.resolve(file).toLowerCase();
    let signature = this.statSignature(stat);
    for (let attempt = 0; attempt < 2; attempt++) {
      if (token?.isCancellationRequested) throw new vscode.CancellationError();
      const cached = this.windowsToolDigests.get(identity);
      // NTFS can give two consecutive same-size writes identical time and file identities.
      // Do not memoize an identity until its timestamps are clear of the coarse write window.
      if (cached?.stat === signature && Math.max(stat.mtimeMs, stat.ctimeMs) < Date.now() - this.recentWriteWindowMs) return cached.digest;

      // Process/image loading can change NTFS ctime while the tool bytes stay
      // identical. Use ctime to invalidate memoization, not the build key.
      const digest = await this.readToolDigest(file, signature, token);
      const observed = await fs.promises.stat(file);
      const current = this.statSignature(observed);
      if (token?.isCancellationRequested) throw new vscode.CancellationError();
      if (digest !== undefined && current === signature) {
        this.windowsToolDigests.delete(identity);
        if (Math.max(observed.mtimeMs, observed.ctimeMs) < Date.now() - this.recentWriteWindowMs) {
          if (this.windowsToolDigests.size >= this.TOOL_DIGEST_CACHE_LIMIT)
            this.windowsToolDigests.delete(this.windowsToolDigests.keys().next().value);
          this.windowsToolDigests.set(identity, { stat: current, digest });
        }
        return digest;
      }
      signature = current;
      stat = observed;
    }
    throw new Error(`Cannot fingerprint SDK tool because it changed while being read: ${file}`);
  }

  private static async readToolDigest(file: string, signature: string, token?: vscode.CancellationToken): Promise<string | undefined> {
    const handle = await fs.promises.open(file, 'r');
    try {
      const opened = await handle.stat();
      if (token?.isCancellationRequested) throw new vscode.CancellationError();
      // The path can be replaced between stat and open. Only hash the observed file.
      if (this.statSignature(opened) !== signature) return undefined;
      const hash = crypto.createHash('sha256');
      const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, Math.max(1, opened.size)));
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (token?.isCancellationRequested) throw new vscode.CancellationError();
        if (!bytesRead) return hash.digest('hex');
        hash.update(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
      }
    } finally {
      await handle.close();
    }
  }

  private static statLine(filePath: string): string {
    try {
      const stat = fs.statSync(filePath);
      return `${filePath}|${stat.size}|${stat.mtimeMs}`;
    } catch {
      return `${filePath}|missing`;
    }
  }

  private static statFilesRecursive(fileOrDirPath: string): string[] {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(fileOrDirPath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      throw new Error('Build artifact missing: ' + fileOrDirPath);
    }

    if (!stat.isDirectory()) {
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Build artifact aliases an external path: ' + fileOrDirPath);
      return [fileOrDirPath + '|' + this.statSignature(stat)];
    }

    return fs
      .readdirSync(fileOrDirPath)
      .sort()
      .flatMap((name) => this.statFilesRecursive(path.join(fileOrDirPath, name)));
  }

  private static async statToolTree(
    fileOrDirPath: string, token?: vscode.CancellationToken, kind: 'tool' | 'source' = 'tool'
  ): Promise<string[]> {
    const pending: { file: string; ancestors: readonly string[] }[] = [
      { file: fileOrDirPath, ancestors: [] }
    ];
    const lines: string[] = [];
    await drainWithConcurrency(pending, 16, async ({ file, ancestors }) => {
      if (token?.isCancellationRequested) throw new vscode.CancellationError();
      let stat: fs.Stats;
      try { stat = await fs.promises.stat(file); } catch (error) {
        if (ancestors.length || error.code !== 'ENOENT') throw error;
        lines.push(`${this.pathIdentity(file)}|missing`);
        return;
      }
      if (token?.isCancellationRequested) throw new vscode.CancellationError();
      if (!stat.isDirectory()) {
        if (kind === 'source') {
          lines.push(await this.statLineAsync(file, true, token));
          return;
        }
        const signature = process.platform === 'win32' ? `sha256|${await this.windowsToolDigest(file, stat, token)}` : this.statSignature(stat);
        lines.push(`${this.pathIdentity(file)}|${signature}`);
        return;
      }
      const physical = this.pathIdentity(await fs.promises.realpath(file));
      if (ancestors.includes(physical)) throw new Error(`Directory cycle while reading build inputs at '${file}'.`);
      if (token?.isCancellationRequested) throw new vscode.CancellationError();
      const next = [...ancestors, physical];
      const names = await fs.promises.readdir(file);
      for (const name of names) pending.push({ file: path.join(file, name), ancestors: next });
    });
    if (token?.isCancellationRequested) throw new vscode.CancellationError();
    return lines;
  }

  private static pathIdentity(file: string): string {
    const resolved = path.resolve(file);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  private static isSubPath(childPath: string, parentPath: string): boolean {
    const relative = path.relative(parentPath, childPath);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  }

  private static hash(lines: string[]): string {
    return crypto.createHash('sha256').update(JSON.stringify(lines)).digest('hex');
  }
}
