import { finishIndex, buildInTurns } from '../../helpers/indexProgress';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import type * as vscode from 'vscode';
import { ImpactEntry, ImpactFile, affectedTestSteps } from '../../helpers/affectedTestsIndex';
import { runWithConcurrency } from '../../helpers/runWithConcurrency';
import { diagnosticFileHash } from './diagnosticFileHash';
import { contentRelationSteps, ContentRelationKind } from '../contentRelations';
import { isProductionRepositoryPath } from '../../helpers/repositoryPaths';
export { isProductionRepositoryPath } from '../../helpers/repositoryPaths';

export type IndexedRuleKind =
  | 'normalization'
  | 'correlation'
  | 'enrichment'
  | 'aggregation'
  | 'filter';
export type IndexedTestKind = 'normalization' | 'correlation-unit' | 'integration';
export interface IndexedRepositoryFile extends ImpactFile {
  size: number;
  hash: string;
}
export interface IndexedRule {
  path: string;
  directory: string;
  kind: IndexedRuleKind;
  packageRoot?: string;
}
export interface IndexedTestCase {
  rulePath: string;
  testPath: string;
  kind: IndexedTestKind;
  number: number;
  rawPath?: string;
  expectationPath: string;
}
export interface RepositoryInventory {
  root: string;
  files: IndexedRepositoryFile[];
  rules: IndexedRule[];
  tests: IndexedTestCase[];
  warnings: string[];
  completed: boolean;
  /** Ordinary paths observed by the metadata-only owner preview. */
  scopeMembers?: string[];
}
export interface AffectedRepositoryTests {
  tests: IndexedTestCase[];
  entries: ImpactEntry[];
  warnings: string[];
}
/** Read scope is explicit; a completed scoped inventory is not a cached full-KB snapshot. */
export type RepositoryInventoryOptions =
  | { mode: 'owner-tests'; ownerPaths: readonly string[]; testKinds: readonly IndexedTestKind[] }
  | { mode: 'owner-content'; ownerPaths: readonly string[]; testKinds: readonly IndexedTestKind[] }
  | { mode: 'affected-catalog'; ownerPaths: readonly string[] }
  | { mode: 'owner-preview'; directories: readonly string[] };
const canonical = (file: string) =>
  process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
const ignored = new Set([
  '.git',
  'node_modules',
  'out',
  'dist',
  'build',
  '.cache',
  '.vscode-test',
  '__pycache__',
  'coverage',
  'fixtures',
  '__fixtures__',
  'testfixture',
  'testfixtures'
]);
const sourceKinds: Record<string, IndexedRuleKind> = {
  '.xp': 'normalization',
  '.co': 'correlation',
  '.en': 'enrichment',
  '.agr': 'aggregation',
  '.flt': 'filter'
};

/** No symlink/junction traversal; retain only content source and test descriptors in memory. */
export async function inventoryRepository(
  root: string,
  token?: vscode.CancellationToken,
  onProgress?: (message: string) => void,
  options?: RepositoryInventoryOptions
): Promise<RepositoryInventory> {
  const result: RepositoryInventory = {
    root: path.resolve(root),
    files: [],
    rules: [],
    tests: [],
    warnings: [],
    completed: true
  };
  try {
    const realRoot = await fs.promises.realpath(result.root);
    if (canonical(realRoot) !== canonical(result.root)) {
      result.completed = false;
      result.warnings.push(
        `Root resolves through a symbolic link/junction; indexing was not started: ${result.root} -> ${realRoot}`
      );
      return result;
    }
  } catch (error) {
    result.completed = false;
    result.warnings.push(`${result.root}: ${error.message}`);
    return result;
  }
  const ownerDirectories = new Map<string,string>();
  for (const source of options && 'ownerPaths' in options ? options.ownerPaths : []) {
    const owner = path.dirname(path.resolve(source));
    const relative = path.relative(result.root,owner);
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) {
      result.completed = false;
      result.warnings.push(`Content owner lies outside the repository: ${source}`);
      return result;
    }
    ownerDirectories.set(canonical(owner),owner);
  }
  const selectedOwners = new Set(ownerDirectories.keys());
  const ownersOnly = options?.mode === 'owner-tests';
  const ownerContent = options?.mode === 'owner-content';
  const affectedCatalog = options?.mode === 'affected-catalog';
  const ownerPreview = options?.mode === 'owner-preview';
  if(ownerPreview)result.scopeMembers=[];
  const pending = ownerPreview
    ? [...new Set(options.directories.map(directory => path.resolve(directory)))]
    : ownersOnly ? [...ownerDirectories.values()] : [result.root];
  const visited = ownerPreview ? new Set<string>() : undefined;
  const filePaths = new Set<string>();
  const cancelled = () => token?.isCancellationRequested;
  let directories = 0;
  while (pending.length) {
    if (cancelled()) {
      result.completed = false;
      break;
    }
    const files: { directory: string; entry: fs.Dirent }[] = [];
    // Separate phases keep one global file limit; eight directories never spawn
    // eight independent groups of sixteen readers.
    await runWithConcurrency(pending.splice(-8), 8, async (directory) => {
      if (cancelled()) return;
      if (++directories % 32 === 0) onProgress?.(`Index: ${directories} directories, ${result.files.length} files`);
      let entries: fs.Dirent[];
      try {
        if (visited) {
          const key = canonical(directory);
          if (visited.has(key)) return;
          visited.add(key);
          const relative = path.relative(result.root, directory);
          if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep))
            throw new Error('Content directory lies outside the repository');
          if (relative.split(path.sep).some(segment => ignored.has(segment.toLowerCase()))) return;
        }
        // Direct owner entry points must not bypass the root walk's junction guard.
        if ((ownersOnly || ownerPreview) && canonical(await fs.promises.realpath(directory)) !== canonical(directory)) {
          result.completed = false;
          result.warnings.push(`Skipped linked content directory: ${directory}`);
          return;
        }
        entries = await fs.promises.readdir(directory, { withFileTypes: true });
      } catch (error) {
        result.completed = false;
        result.warnings.push(`${directory}: ${error.message}`);
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (cancelled()) break;
        const filePath = path.join(directory, entry.name);
        if (ignored.has(entry.name.toLowerCase())) continue;
        if (entry.isDirectory()) {
          if (ownersOnly && !(selectedOwners.has(canonical(directory)) && entry.name.toLowerCase() === 'tests')) continue;
          // Own structure checks need global metadata identities, not other
          // owners' tests/localizations. Keep the selected owner payload intact.
          if (ownerContent && ['tests','i18n'].includes(entry.name.toLowerCase()) && !selectedOwners.has(canonical(directory))) continue;
          if (affectedCatalog && entry.name.toLowerCase() === 'i18n' && !selectedOwners.has(canonical(directory))) continue;
        }
        if (entry.isSymbolicLink()) {
          result.completed = false;
          result.warnings.push(`Skipped symbolic link/junction: ${filePath}`);
        } else if (entry.isDirectory()) pending.push(filePath);
        else if (entry.isFile()) {
          result.scopeMembers?.push(filePath);
          files.push({ directory, entry });
        }
      }
    });
    await runWithConcurrency(files, 16, async ({ directory, entry }) => {
      if (cancelled()) return;
      const filePath = path.join(directory, entry.name);
      const extension = path.extname(entry.name).toLowerCase();
      const selectedOwner = selectedOwners.has(canonical(directory)) ||
        ['tests','i18n'].includes(path.basename(directory).toLowerCase()) && selectedOwners.has(canonical(path.dirname(directory)));
      // A scoped structure inventory still discovers identity collisions across
      // the KB. No other unselected source/test/context bytes are needed.
      if (ownerContent && !selectedOwner && entry.name.toLowerCase() !== 'metainfo.yaml') return;
      const production = isProductionRepositoryPath(result.root, filePath);
      const sourceKind = production ? sourceKinds[extension] : undefined;
      if (ownerPreview && !sourceKind && !(production && extension === '.tl')) return;
      const metadataFile =
        (production && entry.name.toLowerCase() === 'metainfo.yaml') ||
        /^i18n_(ru|en)\.yaml$/i.test(entry.name);
      const relativeSegments = path.relative(result.root, filePath).split(path.sep);
      const contextFile =
        !ownersOnly && (extension === '.tl' || !affectedCatalog && (
          extension === '.csv' || relativeSegments[0]?.toLowerCase() === 'common' && extension === '.json'));
      const testFile =
        /^(norm_\d+\.js|raw_\d+\.txt|test_\d+\.sc|test_conds_\d+\.tc|raw_events_\d+\.json)$/i.test(
          entry.name
        ) && path.basename(directory).toLowerCase() === 'tests';
      if (ownersOnly && !selectedOwner) return;
      if (testFile && options?.mode === 'owner-tests') {
        const kind: IndexedTestKind = /^(norm_|raw_\d)/i.test(entry.name) ? 'normalization' :
          /^test_\d+\.sc$/i.test(entry.name) ? 'correlation-unit' : 'integration';
        if (!options.testKinds.includes(kind)) return;
      }
      if (affectedCatalog && !selectedOwner && (testFile && /^(norm_\d+\.js|raw_\d+\.txt)$/i.test(entry.name) ||
        /^i18n_(ru|en)\.yaml$/i.test(entry.name))) return;
      if (!sourceKind && !testFile && !metadataFile && !contextFile) return;
      try {
        const stat = await fs.promises.lstat(filePath);
        if (stat.isSymbolicLink()) {
          result.completed = false;
          result.warnings.push(`Skipped symbolic link/junction: ${filePath}`);
          return;
        }
        const relative = path.relative(result.root, filePath).split(path.sep);
        const packages = relative.indexOf('packages');
        const packageRoot =
          packages >= 0 && relative[packages + 1]
            ? path.join(result.root, ...relative.slice(0, packages + 2))
            : undefined;
        // Large raw exports are replayed from disk, never retained by the lexical index.
        const isRaw = /^(raw_\d+\.txt|raw_events_\d+\.json)$/i.test(entry.name);
        // Candidate discovery consumes SC inputs, not TC assertions. Bindings
        // capture and verify the selected TC/raw bytes before any SDK operation.
        const descriptorOnly = affectedCatalog && !selectedOwner && /^test_conds_\d+\.tc$/i.test(entry.name);
        let code = '';
        let hash = '';
        if (ownerPreview) {
          // Scope selection needs source identities only.
        } else if (!isRaw && !descriptorOnly && stat.size <= 16 * 1024 * 1024) {
          code = await fs.promises.readFile(filePath, 'utf8');
          hash = crypto.createHash('sha256').update(code).digest('hex');
        } else if (contextFile && !sourceKind && !metadataFile && !testFile) {
          // Large MITRE/default/CSV context is fingerprinted, not parsed as XP or
          // retained in the lexical index. Its size is not an incomplete scan.
          hash = await diagnosticFileHash(filePath);
        } else if (!isRaw && !descriptorOnly) {
          result.completed = false;
          result.warnings.push(`Not indexed (larger than 16 MiB): ${filePath}`);
        }
        result.files.push({ path: filePath, code, packageRoot, size: stat.size, hash });
        filePaths.add(canonical(filePath));
        // Shared contracts and build/checker scaffolds are dependencies, not
        // standalone rules requiring tests or user-facing localizations.
        const auxiliary = ['contracts', '_extra'].includes(relativeSegments[0]?.toLowerCase());
        if (sourceKind && !auxiliary)
          result.rules.push({ path: filePath, directory, kind: sourceKind, packageRoot });
      } catch (error) {
        result.completed = false;
        result.warnings.push(`${filePath}: ${error.message}`);
      }
    });
  }
  if (cancelled()) result.completed = false;
  onProgress?.(`Index: ${directories} directories, ${result.files.length} files`);
  const ownerRules = new Map<string, IndexedRule[]>();
  for (const rule of result.rules.filter((rule) => rule.kind !== 'filter')) {
    const key = canonical(rule.directory);
    ownerRules.set(key, [...(ownerRules.get(key) || []), rule]);
  }
  for (const file of result.files) {
    const name = path.basename(file.path);
    const match = /^(norm_(\d+)\.js|test_(\d+)\.sc|test_conds_(\d+)\.tc)$/i.exec(name);
    if (!match) continue;
    const owners = ownerRules.get(canonical(path.dirname(path.dirname(file.path)))) || [];
    if (owners.length !== 1) {
      result.warnings.push(`Test has ${owners.length} possible owners: ${file.path}`);
      continue;
    }
    const kind: IndexedTestKind = match[2]
      ? 'normalization'
      : match[3]
        ? 'correlation-unit'
        : 'integration';
    const number = Number(match[2] || match[3] || match[4]);
    const rawPath =
      kind === 'normalization'
        ? path.join(path.dirname(file.path), `raw_${number}.txt`)
        : kind === 'integration'
          ? path.join(path.dirname(file.path), `raw_events_${number}.json`)
          : undefined;
    if (rawPath && !filePaths.has(canonical(rawPath)))
      result.warnings.push(`Missing input: ${rawPath}`);
    result.tests.push({
      rulePath: owners[0].path,
      testPath: file.path,
      expectationPath: file.path,
      rawPath,
      kind,
      number
    });
  }
  result.files.sort((a, b) => a.path.localeCompare(b.path));
  result.rules.sort((a, b) => a.path.localeCompare(b.path));
  result.tests.sort(
    (a, b) =>
      a.rulePath.localeCompare(b.rulePath) || a.kind.localeCompare(b.kind) || a.number - b.number
  );
  result.warnings.sort();
  return result;
}

export function findAffectedRepositoryTests(
  inventory: RepositoryInventory,
  selectedPaths: string[],
  token?: vscode.CancellationToken,
  includeUnroutedTests = false
): AffectedRepositoryTests {
  return finishIndex(repositoryTestSteps(inventory, selectedPaths, token, includeUnroutedTests));
}

export async function affectedRepositoryTestsAsync(
  inventory: RepositoryInventory,
  selectedPaths: string[],
  token?: vscode.CancellationToken,
  includeUnroutedTests = false
): Promise<AffectedRepositoryTests> {
  return await buildInTurns(repositoryTestSteps(inventory, selectedPaths, token, includeUnroutedTests), token)
    ?? { tests: [], entries: [], warnings: ['Dependency analysis was cancelled.'] };
}

function* repositoryTestSteps(
  inventory: RepositoryInventory,
  selectedPaths: string[],
  token: vscode.CancellationToken | undefined,
  includeUnroutedTests: boolean
): Generator<void, AffectedRepositoryTests> {
  const entries: ImpactEntry[] = [];
  const warnings = inventory.completed ? [] : ['The dependency index is incomplete; affected tests may be missing.'];
  if (!selectedPaths.length || token?.isCancellationRequested) return {tests:[],entries,warnings};
  // Use the same production-source graph as Relations, without reading raw exports.
  const relations = yield* contentRelationSteps(inventory.root, inventory.files, token);
  if (token?.isCancellationRequested) return {tests:[],entries,warnings};
  const lexical = yield* affectedTestSteps(inventory.files);
  for (const selected of selectedPaths) {
    yield;
    if (token?.isCancellationRequested) break;
    const file = inventory.files.find((item) => canonical(item.path) === canonical(selected));
    const normalized = file ? file.path : selected;
    const rule = inventory.rules.find(item => canonical(item.path) === canonical(normalized));
    const kind: ContentRelationKind = rule?.kind === 'filter' ? 'macro' : rule?.kind ?? (/\.tl$/i.test(normalized)?'table':undefined);
    const related = kind ? relations.findConsumers({kind, path: normalized}, token) : undefined;
    const consumers = related?.correlations ?? [];
    // Tables do not have an XP declaration node in the lexical producer index.
    // Their actual production dependency consumers must not disappear there.
    if(kind==='table'){
      for(const consumer of related?.testOwners ?? consumers){
        const own=inventory.tests.filter(test=>canonical(test.rulePath)===canonical(consumer.item.path));
        if(own.length)entries.push({level:'candidate',chain:[normalized,...consumer.chain.map(item=>item.path)],
          testPaths:own.map(test=>test.testPath),reason:'Production table dependency candidate; runtime use is not established.'});
      }
      continue;
    }
    entries.push(...lexical.find(normalized, {
      includeUnroutedTests,
      relatedConsumers: consumers.map(match => ({
        path: match.item.path, chain: match.chain.map(item => item.path),
        reason: match.origin === 'metadata' ? 'Declared in production metadata; SDK replay must establish runtime impact.' :
          'Production dependency candidate from the Relations index; SDK replay must establish runtime impact.'
      }))
    }).entries);
  }
  const affectedPaths = new Set(entries.flatMap((entry) => entry.testPaths).map(canonical));
  return {
    tests: inventory.tests.filter((test) => affectedPaths.has(canonical(test.testPath))),
    entries,
    warnings
  };
}
