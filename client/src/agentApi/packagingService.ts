import * as fs from 'fs';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import * as jsYaml from 'js-yaml';

import { Configuration } from '../models/configuration';
import { hasPackageDescriptor } from '../views/contentTree/actions/packAction';
import { PackKbCommand } from '../views/contentTree/commands/packKbCommand';
import { UnpackKbCommand } from '../views/contentTree/commands/unpackKbCommand';
import { ContentTreeProvider } from '../views/contentTree/contentTreeProvider';
import { ContentTreeBaseItem } from '../models/content/contentTreeBaseItem';
import { FileSystemHelper } from '../helpers/fileSystemHelper';
import { YamlHelper } from '../helpers/yamlHelper';
import { publishContentFileSet, ContentFileSetWrite } from '../helpers/contentFileSetTransaction';
import { decodeImportText, ImportValidationError, readImportDestination } from '../helpers/kbImportSafety';
import { isWithinRepositoryPath } from '../helpers/repositoryPaths';
import { AgentError } from './contracts';
import { AgentJobRegistry, AgentJobSnapshot } from './jobs';
import { OperationCoordinator } from './operationCoordinator';
import { PlanRegistry } from './planRegistry';
import { TargetResolver, TargetRequest } from './targetResolver';
import {createOutputRuntime} from '../models/runtime/configurationRuntime';

export interface PackageExportRequest extends TargetRequest {
  /** Package directory (relative to the KB root) to export. */
  packagePath: string;
  /** Destination .kb file path; must be outside the KB root. */
  destination: string;
}

export interface PackageImportPreviewRequest extends TargetRequest {
  /** Source .kb file path. */
  kbFilePath: string;
  /** Destination packages directory (relative to the KB root). */
  destinationDirectory: string;
}

export interface ImportFilePlan {
  path: string;
  status: 'create' | 'replace' | 'unchanged';
}

interface StagedImportPlan {
  kind: 'package-import';
  rootId: string;
  scratchDirectory: string;
  rootContentDirPath: string;
  filePlans: {
    absolutePath: string;
    relativePath: string;
    stagedPath: string;
    expectedBytes: Buffer | undefined;
    status: 'create' | 'replace' | 'unchanged';
  }[];
  /** Scratch cleanup when the plan is dropped without an apply. */
  dispose(): Promise<void>;
}

/**
 * .kb export/import (xp_package_export_preview / run /
 * xp_package_import_preview / apply).
 *
 * Export reuses `PackKbCommand` verbatim (staging pack-*, contracts/origin,
 * dotnet kbpack, atomic destination publication) with an explicit
 * destination instead of a save dialog. Import shares the UI's unpack
 * staging pipeline: unpack to an exclusive scratch directory, validate the
 * tree (no symlinks, contained paths), fix tables, normalize EOL, then a
 * preview of created/replaced files with collisions - apply publishes the
 * verified set through `publishContentFileSet` with CAS; overwrite is an
 * explicit per-file approval, never an automatic "Yes".
 */
export class PackagingService {
  constructor(
    private readonly config: Configuration,
    private readonly resolver: TargetResolver,
    private readonly jobs: AgentJobRegistry,
    private readonly plans: PlanRegistry,
    private readonly coordinator: OperationCoordinator
  ) {}

  public async exportPreview(request: PackageExportRequest): Promise<{ rootId: string; packagePath: string; destination: string; files: number }> {
    this.coordinator.assertAcceptingRequests();
    const prepared = await this.prepareExport(request);
    return {
      rootId: prepared.rootId,
      packagePath: prepared.relativePackagePath,
      destination: request.destination,
      files: prepared.fileCount
    };
  }

  public exportRun(request: PackageExportRequest): { jobId: string; state: AgentJobSnapshot['state'] } {
    this.coordinator.assertAcceptingRequests();
    const job = this.jobs.start('xp_package_export', `Export package to ${path.basename(request.destination)}`, async handle => {
      const prepared = await this.prepareExport(request);
      // The manifest command without its dialog: staging, contracts, kbpack,
      // atomic publication; cancellation before publication leaves no .kb.
      await new PackKbCommand(this.config, prepared.item, prepared.destination, {headless: true, token: handle.token}).execute();
      return { rootId: prepared.rootId, destination: prepared.destination };
    });
    return { jobId: job.jobId, state: job.snapshot().state };
  }

  public async importPreview(request: PackageImportPreviewRequest): Promise<{
    rootId: string;
    planId: string;
    files: ImportFilePlan[];
    collisions: string[];
  }> {
    this.coordinator.assertAcceptingRequests();
    const staged = await this.stageImport(request);
    return {
      rootId: staged.rootId,
      planId: staged.planId,
      files: staged.filePlans.map((plan) => ({ path: plan.relativePath, status: plan.status })),
      collisions: staged.collisions
    };
  }

  public async importApply(request: {
    planId: string;
    rootId?: string;
    /** Relative file paths from the preview whose replacement is approved. */
    approveOverwrite?: string[];
  }): Promise<{ rootId: string; written: string[] }> {
    this.coordinator.assertAcceptingRequests();
    const root = this.resolver.resolveRoot(request.rootId);
    const registered = this.plans.acquire<StagedImportPlan>(request.planId, { rootId: root.rootId, kind: 'package-import' });
    try {
    const approved = new Set(
      (request.approveOverwrite ?? []).map((relative) => path.resolve(root.rootPath, relative).toLowerCase())
    );

    const writes: ContentFileSetWrite[] = [];
    for (const plan of registered.plan.filePlans) {
      if (plan.status === 'replace' && !approved.has(plan.absolutePath.toLowerCase())) {
        throw new AgentError('CONTENT_CONFLICT', `Unapproved overwrite collision: ${plan.relativePath}`, {
          file: plan.relativePath
        });
      }
      if (plan.status === 'unchanged') {
        continue;
      }
      const content = await fs.promises.readFile(plan.stagedPath);
      writes.push({ file: plan.absolutePath, content, expectedBytes: plan.expectedBytes });
    }
    if (writes.length === 0) {
      throw new AgentError('INVALID_ARGUMENT', 'The import contains no files to write.');
    }
    await publishContentFileSet({
      root: registered.plan.rootContentDirPath,
      writes,
      assertCanReplace: () => {
        this.coordinator.assertAcceptingRequests();
        for (const write of writes) {
          FileSystemHelper.assertNoDirtyDocuments(write.file);
        }
      }
    });
    await ContentTreeProvider.refresh();
    this.plans.consume(request.planId);
    return {
      rootId: root.rootId,
      written: writes.map((write) => toRelative(root.rootPath, write.file))
    };
    } finally { registered.release(); }
  }

  private async prepareExport(request: PackageExportRequest): Promise<{
    rootId: string;
    relativePackagePath: string;
    item: ContentTreeBaseItem;
    destination: string;
    fileCount: number;
  }> {
    const root = this.resolver.resolveRoot(request.rootId);
    const packageResolved = this.resolver.resolveExisting({ ...request, path: request.packagePath });
    // Relative paths are relative to the KB root (TOOLS.md), not the extension host's working directory.
    const destination = path.resolve(root.rootPath, request.destination);
    // The .kb destination must live outside the KB.
    if (isWithinRepositoryPath(root.rootPath, destination)) {
      throw new AgentError('PATH_ESCAPE', 'The export destination must be outside the knowledgebase root.');
    }
    if (path.extname(destination).toLowerCase() !== '.kb') {
      throw new AgentError('INVALID_ARGUMENT', 'The export destination must end with .kb.');
    }
    if (this.config.shouldUseDockerToolRunner()) {
      throw new AgentError('TOOLCHAIN_UNAVAILABLE', 'Package export is not available in Docker mode.');
    }
    const kbPack = this.config.getKbPackFullPath();
    if (!fs.existsSync(kbPack)) {
      throw new AgentError('TOOLCHAIN_UNAVAILABLE', `kbpack was not found: ${kbPack}`);
    }
    if (!await hasPackageDescriptor(packageResolved.absolutePath))
      throw new AgentError('INVALID_ARGUMENT', 'Select a package containing a valid _meta/metainfo.yaml file.');
    const item = await ContentTreeProvider.loadContentElement(packageResolved.absolutePath, root.rootPath);
    return {
      rootId: root.rootId,
      relativePackagePath: packageResolved.relativePath,
      item,
      destination,
      fileCount: countFiles(packageResolved.absolutePath)
    };
  }

  private async stageImport(request: PackageImportPreviewRequest): Promise<{
    rootId: string;
    planId: string;
    filePlans: StagedImportPlan['filePlans'];
    collisions: string[];
  }> {
    const root = this.resolver.resolveRoot(request.rootId);
    if (!this.config.isKbOpened()) {
      throw new AgentError('CAPABILITY_NOT_READY', 'The knowledge base is not opened.');
    }
    const kbFilePath = path.resolve(root.rootPath, request.kbFilePath);
    if (!fs.existsSync(kbFilePath) || path.extname(kbFilePath).toLowerCase() !== '.kb') {
      throw new AgentError('INVALID_ARGUMENT', `Not a .kb file: ${kbFilePath}`);
    }
    if (this.config.shouldUseDockerToolRunner()) {
      throw new AgentError('TOOLCHAIN_UNAVAILABLE', 'Package import is not available in Docker mode.');
    }
    const kbPack = this.config.getKbPackFullPath();
    if (!fs.existsSync(kbPack)) {
      throw new AgentError('TOOLCHAIN_UNAVAILABLE', `kbpack was not found: ${kbPack}`);
    }

    const destination = this.resolver.resolveExisting({ ...request, path: request.destinationDirectory });
    const packageDirPath = destination.absolutePath;
    const rootContentDirPath = path.dirname(packageDirPath);
    if (!['packages', 'objects'].includes(path.basename(packageDirPath).toLowerCase()))
      throw new AgentError('INVALID_ARGUMENT', 'Import destination must be a packages or objects content directory.');

    // Exclusive scratch outside the KB; never unpack over the live tree.
    const lease = await createOutputRuntime(this.config, 'template', {prefix: 'mcp-unpack-'});
    const scratchDirectory = lease.directory;
    let retained = false;
    try {
      const outputDirPath = path.join(scratchDirectory, 'content');
      const assertActive = () => this.coordinator.assertAcceptingRequests();
      const execution = await this.config.getToolRunner().runTool(
        'dotnet',
        [kbPack, 'unpack', '-s', kbFilePath, '-o', outputDirPath],
        {
          encoding: 'utf-8', outputChannel: this.config.getOutputChannel(), cancellationToken: this.coordinator.token(),
          cwd: scratchDirectory, env: { TEMP: scratchDirectory, TMP: scratchDirectory, TMPDIR: scratchDirectory }
        }
      );
      const successMarker = 'Knowledge base unpacking completed successfully';
      assertActive();
      if (execution.isInterrupted) throw new AgentError('CANCELLED', 'Package unpacking was cancelled.');
      if (execution.exitCode !== 0 || !execution.output.includes(successMarker)) {
        throw new AgentError('SDK_EXECUTION_ERROR', `Unpacking failed (exit ${execution.exitCode}).`, {
          output: execution.output.slice(0, 2048)
        });
      }

      const files = await UnpackKbCommand.prepareUnpackedContent(outputDirPath, packageDirPath, assertActive);
      const filePlans: StagedImportPlan['filePlans'] = [];
      const collisions: string[] = [];
      for (const { source, target } of files) {
        assertActive();
        const expectedBytes = await readImportDestination(rootContentDirPath, target);
        const relativeTarget = toRelative(root.rootPath, target);
        let status: ImportFilePlan['status'] = 'create';
        if (expectedBytes !== undefined) {
          let stagedBytes = await fs.promises.readFile(source);
          const restored = restoreDroppedYamlKeys(source, stagedBytes, expectedBytes);
          if (restored) {
            assertActive();
            await fs.promises.writeFile(source, restored);
            stagedBytes = restored;
          }
          if (stagedBytes.equals(expectedBytes) || sameIgnoringLineEndings(stagedBytes, expectedBytes)
            || sameYamlContent(source, stagedBytes, expectedBytes)) {
            status = 'unchanged';
          } else {
            status = 'replace';
            collisions.push(relativeTarget);
          }
        }
        filePlans.push({ absolutePath: target, relativePath: relativeTarget, stagedPath: source, expectedBytes, status });
      }
      assertActive();
      const plan: StagedImportPlan = {
        kind: 'package-import',
        rootId: root.rootId,
        scratchDirectory,
        rootContentDirPath,
        filePlans,
        dispose: () => lease.release(true)
      };
      const planId = this.plans.register(plan, { kind: 'package-import', rootId: root.rootId });
      retained = true;
      return { rootId: root.rootId, planId, filePlans, collisions };
    } catch (error) {
      if (error instanceof ImportValidationError) throw new AgentError('INVALID_ARGUMENT', error.message);
      throw error;
    } finally {
      if (!retained) await lease.release(true);
    }
  }
}

/** Text equal except for CRLF/LF is the same content; binary files must match byte for byte. */
function sameIgnoringLineEndings(left: Buffer, right: Buffer): boolean {
  const leftText = decodeImportText(left);
  const rightText = decodeImportText(right);
  return leftText !== undefined && rightText !== undefined
    && leftText.replace(/\r\n/g, '\n') === rightText.replace(/\r\n/g, '\n');
}

/** Top-level keys kbpack drops when it re-serializes YAML on export. */
const KBPACK_DROPPED_KEYS = ['ContentAutoName'];

function parseYamlFile(file: string, bytes: Buffer): unknown {
  if (!/\.ya?ml$/i.test(file)) return undefined;
  const text = decodeImportText(bytes);
  if (text === undefined) return undefined;
  try {
    return YamlHelper.parse(text);
  } catch {
    return undefined;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * kbpack re-serializes YAML on export (quoting, list indents, key order), so a package exported
 * from this KB never matches it byte for byte. Equal parsed documents are the same content; keys
 * kbpack drops count as equal when only the KB has them.
 */
function sameYamlContent(file: string, staged: Buffer, existing: Buffer): boolean {
  const stagedValue = parseYamlFile(file, staged);
  const existingValue = parseYamlFile(file, existing);
  if (stagedValue === undefined || existingValue === undefined) return false;
  if (isDeepStrictEqual(stagedValue, existingValue)) return true;
  if (!isPlainObject(stagedValue) || !isPlainObject(existingValue)) return false;
  const trimmed = { ...existingValue };
  for (const key of KBPACK_DROPPED_KEYS) if (!(key in stagedValue)) delete trimmed[key];
  return isDeepStrictEqual(stagedValue, trimmed);
}

/**
 * A real replacement must not lose what kbpack dropped: the KB's ContentAutoName goes back into
 * the staged file as its first line. Returns the new bytes, or undefined when nothing was dropped.
 */
function restoreDroppedYamlKeys(file: string, staged: Buffer, existing: Buffer): Buffer | undefined {
  const stagedValue = parseYamlFile(file, staged);
  const existingValue = parseYamlFile(file, existing);
  if (!isPlainObject(stagedValue) || !isPlainObject(existingValue)) return undefined;
  const lines: string[] = [];
  for (const key of KBPACK_DROPPED_KEYS) {
    if (key in stagedValue || !(key in existingValue)) continue;
    const value = existingValue[key];
    if (typeof value !== 'string' || /[\r\n]/.test(value)) continue;
    lines.push(jsYaml.dump({ [key]: value }, { lineWidth: -1 }).trimEnd());
  }
  if (!lines.length) return undefined;
  const text = staged.toString('utf8');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  return Buffer.from(bom + lines.join(eol) + eol + text.slice(bom.length), 'utf8');
}

function countFiles(directory: string): number {
  try {
    return FileSystemHelper.getRecursiveFilesSync(directory).length;
  } catch {
    return 0;
  }
}

function toRelative(rootPath: string, candidate: string): string {
  return path.relative(path.resolve(rootPath), path.resolve(candidate)).split(path.sep).join('/');
}
