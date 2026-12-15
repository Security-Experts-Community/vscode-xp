import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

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
}

type SingleArtifact = BuildArtifactType.Normalizations | BuildArtifactType.TablesSchema;

/**
 * Снимок исходных файлов контента, сгруппированных по типам.
 * Каждая строка имеет вид `путь|размер|mtime`.
 */
export class ContentSnapshot {
  public normalizations: string[] = [];
  public aggregations: string[] = [];
  public enrichments: string[] = [];
  // Ключ — директория правила, значение — строки файлов правила.
  public correlations = new Map<string, string[]>();
  public tables: string[] = [];
  public macros: string[] = [];
}

/**
 * Кеш собранных графов и табличных списков для запуска интеграционных тестов.
 * Компонент пересобирается, только если изменились файлы контента, от которых он зависит,
 * либо собранный артефакт отсутствует или был изменен другой командой.
 */
export class BuildArtifactsCache {
  private static readonly MANIFEST_FILE_NAME = 'manifest.json';

  private static readonly RULE_MARKERS: { [fileName: string]: keyof ContentSnapshot } = {
    'formula.xp': 'normalizations',
    'rule.agr': 'aggregations',
    'rule.en': 'enrichments',
    'rule.co': 'correlations'
  };

  private static readonly MAX_CORRELATION_VARIANTS = 10;
  private static readonly MAX_VARIANT_BYTES = 50 * 1024 * 1024;
  private static readonly SKIPPED_DIRS = new Set(['node_modules']);

  private readonly inputs = new Map<BuildArtifactType, string>();
  private readonly staleTypes = new Set<BuildArtifactType>();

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
    options: { correlationsSrc?: string[]; force?: boolean; only?: SingleArtifact } = {}
  ): Promise<BuildArtifactsCache> {
    const cache = new BuildArtifactsCache(
      config,
      contentRootPath,
      outputFolder,
      BuildArtifactsCache.isEnabled(config)
    );
    const { correlationsSrc, force, only } = options;
    const tools = cache.enabled ? await cache.toolInputs(only) : undefined;
    if (!tools) {
      cache.enabled = false;
      for (const type of only ? [only] : Object.values(BuildArtifactType)) {
        if (type !== BuildArtifactType.Correlations || correlationsSrc) cache.staleTypes.add(type);
      }
      return cache;
    }

    cache.computeInputs(await this.takeSnapshot(contentRootPath, only), tools, correlationsSrc);
    await fs.promises.mkdir(outputFolder, { recursive: true });
    for (const type of cache.inputs.keys()) {
      if (force || !(await cache.restore(type))) cache.staleTypes.add(type);
    }
    if (
      cache.inputs.has(BuildArtifactType.TablesSchema) &&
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

  private async toolInputs(only?: SingleArtifact): Promise<ToolInputs | undefined> {
    const files: ToolInputs = { taxonomy: this.config.getTaxonomyFullPath() };
    if (only !== BuildArtifactType.TablesSchema) files.appendix = this.config.getAppendixFullPath();
    if (only !== BuildArtifactType.Normalizations) files.contract = this.config.getTablesContract();
    if (!this.config.shouldUseDockerToolRunner()) {
      for (const key of Object.keys(files)) files[key] = BuildArtifactsCache.statLine(files[key]);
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

  private computeInputs(
    snapshot: ContentSnapshot,
    tools: ToolInputs,
    correlationsSrc?: string[]
  ): void {
    const common = [
      `root|${this.contentRootPath}`,
      `kbt|${this.config.getKbtVersion()}`,
      `mode|${this.config.getToolExecutionMode()}`,
      `sdk|${this.config.getSiemSdkDirectoryPath()}`,
      `siemj|${this.config.getCurrentSIEMJVersion()}`,
      tools.taxonomy,
      tools.compiler,
      tools.siemj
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
    if (!tools.contract) return;

    const tablesSchemaHash = BuildArtifactsCache.hash([
      ...common,
      tools.contract,
      tools.mkTables,
      ...snapshot.tables
    ]);
    this.inputs.set(BuildArtifactType.TablesSchema, tablesSchemaHash);
    if (!tools.appendix) return;

    const aggregations = [...common, ...snapshot.aggregations];
    this.inputs.set(BuildArtifactType.Aggregations, BuildArtifactsCache.hash(aggregations));
    this.inputs.set(BuildArtifactType.TablesDb, BuildArtifactsCache.hash([tablesSchemaHash]));

    const rulesFiltersPath = this.config.getRulesDirFiltersByContentRoot(this.contentRootPath);
    const macros = [
      ...snapshot.macros,
      ...BuildArtifactsCache.statFilesRecursive(rulesFiltersPath)
    ];

    const enrichments = [...common, tablesSchemaHash, ...macros, ...snapshot.enrichments];
    this.inputs.set(BuildArtifactType.Enrichments, BuildArtifactsCache.hash(enrichments));

    if (correlationsSrc) {
      const srcPaths = correlationsSrc.map((p) => path.resolve(p)).sort();
      const correlations = [
        ...common,
        tablesSchemaHash,
        ...macros,
        ...srcPaths.map((p) => `src|${p}`)
      ];
      for (const [ruleDirPath, lines] of snapshot.correlations) {
        if (srcPaths.some((src) => BuildArtifactsCache.isSubPath(ruleDirPath, src))) {
          correlations.push(...lines);
        }
      }
      this.inputs.set(BuildArtifactType.Correlations, BuildArtifactsCache.hash(correlations));
    }
  }

  /**
   * Обходит дерево контента и собирает файлы правил каждого типа.
   * У правила учитываются файлы из его директории без поддиректорий (tests, i18n),
   * поэтому правка тестов и локализаций не приводит к пересборке графов.
   */
  public static async takeSnapshot(
    contentRootPath: string,
    only?: SingleArtifact
  ): Promise<ContentSnapshot> {
    const snapshot = new ContentSnapshot();

    const statLines = (dirPath: string, fileNames: string[]): Promise<string[]> =>
      Promise.all(fileNames.map((fn) => this.statLineAsync(path.join(dirPath, fn))));

    const walk = async (dirPath: string): Promise<string[]> => {
      const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
      const fileNames = entries.filter((e) => e.isFile()).map((e) => e.name);
      const ruleMarker = fileNames.find((fn) => BuildArtifactsCache.RULE_MARKERS[fn]);
      if (ruleMarker) {
        const ruleType = BuildArtifactsCache.RULE_MARKERS[ruleMarker];
        if (only && ruleType !== only) return [];
        const lines = await statLines(dirPath, fileNames);
        if (ruleType === 'correlations') {
          snapshot.correlations.set(path.resolve(dirPath), lines.sort());
        } else {
          (snapshot[ruleType] as string[]).push(...lines);
        }
        return [];
      }

      if (only !== BuildArtifactType.Normalizations)
        snapshot.tables.push(
          ...(await statLines(
            dirPath,
            fileNames.filter((fn) => fn.endsWith('.tl'))
          ))
        );
      if (!only)
        snapshot.macros.push(
          ...(await statLines(
            dirPath,
            fileNames.filter((fn) => fn.endsWith('.flt'))
          ))
        );
      if (only !== BuildArtifactType.TablesSchema)
        snapshot.normalizations.push(
          ...(await statLines(
            dirPath,
            fileNames.filter((fn) => fn.endsWith('.xp'))
          ))
        );

      return entries
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .filter((e) => !BuildArtifactsCache.SKIPPED_DIRS.has(e.name))
        .map((e) => path.join(dirPath, e.name));
    };

    // Обход параллельный, поэтому для стабильного отпечатка результаты сортируются.
    const walkRecursive = async (dirPath: string): Promise<void> => {
      const subDirs = await walk(dirPath);
      await Promise.all(subDirs.map(walkRecursive));
    };
    await walkRecursive(contentRootPath);

    snapshot.normalizations.sort();
    snapshot.aggregations.sort();
    snapshot.enrichments.sort();
    snapshot.tables.sort();
    snapshot.macros.sort();
    snapshot.correlations = new Map(
      [...snapshot.correlations].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    );
    return snapshot;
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
      this.config.getRuntimeDirectories().cache,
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
        // У SIEMJ 2 FPTA — каталог, у старых версий — файл. Каждой утилите нужна своя копия.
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
      (entry) => entry.isDirectory() && /^[a-f0-9]{40}$/.test(entry.name)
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

  private static async statLineAsync(filePath: string): Promise<string> {
    try {
      const stat = await fs.promises.stat(filePath);
      return `${filePath}|${stat.size}|${stat.mtimeMs}`;
    } catch {
      return `${filePath}|missing`;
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
      stat = fs.statSync(fileOrDirPath);
    } catch {
      return [`${fileOrDirPath}|missing`];
    }

    if (!stat.isDirectory()) {
      return [`${fileOrDirPath}|${stat.size}|${stat.mtimeMs}`];
    }

    return fs
      .readdirSync(fileOrDirPath)
      .sort()
      .flatMap((name) => this.statFilesRecursive(path.join(fileOrDirPath, name)));
  }

  private static isSubPath(childPath: string, parentPath: string): boolean {
    const relative = path.relative(parentPath, childPath);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  }

  private static hash(lines: string[]): string {
    return crypto.createHash('sha1').update(lines.join('\n')).digest('hex');
  }
}
