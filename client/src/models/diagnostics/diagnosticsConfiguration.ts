import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { Configuration } from '../configuration';
import { ToolRunner, ToolRunOptions } from '../../tools/toolRunner';
import { isWithinRepositoryPath as isWithinDirectory } from '../../helpers/repositoryPaths';
import { resolveOutputPath } from '../../helpers/outputLocation';
import { workspaceDockerOutput } from '../runtime/configurationRuntime';

export { isWithinDirectory };

// Read a composed facade's path without invoking another KB's guarded getter.
const diagnosticGraphCaches = new WeakMap<Configuration,string>();

/** Automatic diagnostic output must work even when ordinary editor output defaults to KB/tmp. */
export function diagnosticOutputDirectory(
  config: Configuration,
  repositoryRoot: string,
  ...segments: string[]
): string {
  const root = path.resolve(repositoryRoot);
  const configured = path.resolve(config.getBaseOutputDirectoryPath());
  const independent = (directory: string) =>
    !isWithinDirectory(root, directory) && !isWithinDirectory(directory, root);
  let output = configured;
  if (!independent(output)) {
    if (config.shouldUseDockerToolRunner?.()) throw new Error(vscode.env.language.startsWith('ru')
      ? 'Для диагностики через Docker укажите каталог результатов вне KB в настройке XP «Output Directory Path», доступный в контейнере.'
      : 'For Docker diagnostics, configure an output directory outside the KB in XP Output Directory Path and make it accessible in the container.');
    let storage: string | undefined;
    // Headless facades and early activation may not have an ExtensionContext yet.
    try { storage = config.getContext?.()?.globalStorageUri?.fsPath; } catch { /* Use OS scratch. */ }
    const canonical = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
    const hash = (value: string) => crypto.createHash('sha256').update(canonical(value)).digest('hex').slice(0, 16);
    const candidates = [storage, path.join(os.tmpdir(), 'eXtractionAndProcessing')]
      .filter((value): value is string => Boolean(value));
    output = candidates.map(directory => path.join(path.resolve(directory), 'diagnostic-runtime', hash(root), hash(configured)))
      .find(independent);
    if (!output) throw new Error('Cannot select diagnostic output outside the repository.');
  }
  const destination = path.resolve(output, ...segments);
  if (!isWithinDirectory(output, destination))
    throw new Error('Diagnostic output path escapes its runtime directory.');
  // No filesystem writes here. The scoped facade still checks real paths and rejects junctions.
  return destination;
}

/** Check existing ancestors before mkdir: a junction must not create even empty KB directories. */
export function ensureDiagnosticOutput(repositoryRoot: string, outputRoot: string): void {
  const root = path.resolve(repositoryRoot),
    output = path.resolve(outputRoot);
  const realRoot = fs.realpathSync(root);
  let existing = output;
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) throw new Error('Cannot resolve diagnostic output ancestor.');
    existing = parent;
  }
  const realAncestor = fs.realpathSync(existing);
  const destination = path.resolve(realAncestor, path.relative(existing, output));
  if (
    path.resolve(realAncestor).toLowerCase() !== existing.toLowerCase() ||
    isWithinDirectory(realRoot, destination) ||
    isWithinDirectory(destination, realRoot)
  )
    throw new Error('Diagnostics output traverses a link or aliases the repository.');
  fs.mkdirSync(output, { recursive: true });
  if (path.resolve(fs.realpathSync(output)).toLowerCase() !== output.toLowerCase())
    throw new Error('Diagnostics output changed during creation.');
}

/** A run-local facade; never changes workspace settings, singleton roots or user test models. */
export function createDiagnosticConfiguration(
  base: Configuration,
  repositoryRoot: string,
  outputRoot: string,
  token?: vscode.CancellationToken
): Configuration {
  const root = path.resolve(repositoryRoot);
  const output = path.resolve(outputRoot);
  if (isWithinDirectory(root, output) || isWithinDirectory(output, root)) {
    throw new Error('Diagnostics output must be outside the repository.');
  }
  ensureDiagnosticOutput(root, output);
  const scoped = scopedConfiguration(base, root, () => output, token);
  // Discovery, replay and localization have separate mutable output directories,
  // but must not recompile identical immutable graphs in purpose-local caches.
  // Cache keys still include the complete source/tool environment fingerprint.
  let sharedGraphs = diagnosticGraphCaches.get(base);
  if (!sharedGraphs) try { sharedGraphs = base.getBuildArtifactsCacheDirectoryPath?.(); } catch { /* Automatic safe fallback below. */ }
  if (!sharedGraphs || isWithinDirectory(root, sharedGraphs) || isWithinDirectory(sharedGraphs, root))
    sharedGraphs = diagnosticOutputDirectory(base, root, 'graph-cache-v1');
  diagnosticGraphCaches.set(scoped, sharedGraphs);
  scoped.getBuildArtifactsCacheDirectoryPath = () => {
    ensureDiagnosticOutput(root, sharedGraphs);
    return sharedGraphs;
  };
  return scoped;
}

/** Saved editor tests operate on the open KB. Snapshot diagnostics still require independent output. */
export function testResultsRuntime(base: Configuration, repositoryRoot: string, editor = false) {
  const root = path.resolve(repositoryRoot);
  const key = crypto.createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 16);
  const segments = ['test-results', key, 'runs'];
  const mounted = editor && workspaceDockerOutput(base, root);
  if (!mounted) {
    const output = diagnosticOutputDirectory(base, root, ...segments);
    return { output, create: (token?: vscode.CancellationToken) => createDiagnosticConfiguration(base, root, output, token) };
  }

  const output = path.join(mounted, ...segments);
  const check = (directory: string) => {
    if (workspaceDockerOutput(base, root) !== mounted || path.relative(directory, resolveOutputPath(directory)))
      throw new Error(base.getMessage('Error.UnsafeSdkRuntime'));
    return directory;
  };
  const create = (token?: vscode.CancellationToken) => {
    // Revalidate after queueing, before mkdir and whenever the SDK uses this output.
    fs.mkdirSync(check(output), { recursive: true });
    check(output);
    const scoped = scopedConfiguration(base, root, () => check(output), token);
    scoped.getOutputRootDirectoryPath = scoped.getBaseOutputDirectoryPath;
    scoped.getBuildArtifactsCacheDirectoryPath = () => check(path.join(output, 'graph-cache-v1'));
    return scoped;
  };
  return { output, create };
}

function scopedConfiguration(
  base: Configuration, root: string, readOutput: () => string, token?: vscode.CancellationToken
): Configuration {
  const scoped = Object.create(base) as Configuration;
  const packages = path.join(root, 'packages');
  if (!fs.existsSync(packages))
    throw new Error('Select a knowledgebase root containing packages/.');
  scoped.getContentRoots = () => [packages];
  scoped.getKbFullPath = () => root;
  scoped.getBaseOutputDirectoryPath = readOutput;
  scoped.getRootByPath = (file) => {
    if (!isWithinDirectory(packages, file))
      throw new Error('Rule lies outside the selected content root.');
    return packages;
  };
  scoped.getRulesDirFilters = () => path.join(root, 'common', 'rules_filters');
  scoped.getRulesDirFiltersByContentRoot = () => path.join(root, 'common', 'rules_filters');
  scoped.isKbOpened = () => true;
  // Schema builds for diagnostics must not repoint the user's LSP or rewrite .vscode/settings.
  scoped.publishLspSchema = async () => true;
  scoped.ensureLspSchemaPath = async () => undefined;
  scoped.getPackages = () =>
    fs
      .readdirSync(packages, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  const tools = base.getToolRunner();
  const options = (provided: ToolRunOptions = {}): ToolRunOptions => {
    const output = readOutput();
    const requestedTemp = provided.env?.TEMP;
    const temp = typeof requestedTemp === 'string' && isWithinDirectory(output, requestedTemp)
      ? requestedTemp
      : output;
    return {
      ...provided,
      cwd: provided.cwd ?? output,
      cancellationToken: provided.cancellationToken ?? token,
      env: { ...provided.env, TEMP: temp, TMP: temp }
    };
  };
  const runner: ToolRunner = {
    runTool: (command, args, provided) => tools.runTool(command, args, options(provided)),
    runKbt: (args, provided) => tools.runKbt(args, options(provided)),
    runSiemj: (args, provided) => tools.runSiemj(args, options(provided)),
    runNormalizer: (args, provided) => tools.runNormalizer(args, options(provided))
  };
  scoped.getToolRunner = () => runner;
  scoped.mapPathForExecution = (file) => base.mapPathForExecution(file);
  return scoped;
}
