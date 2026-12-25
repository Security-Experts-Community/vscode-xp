import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import * as vscode from 'vscode';

import { Configuration } from '../models/configuration';
import { ArgumentException } from '../models/argumentException';
import { ContentHelper } from '../helpers/contentHelper';
import { NameValidator } from '../models/nameValidator';
import { KbHelper } from '../helpers/kbHelper';
import { YamlHelper } from '../helpers/yamlHelper';
import { FileSystemHelper } from '../helpers/fileSystemHelper';
import { MetaInfo } from '../models/metaInfo/metaInfo';
import { ContentFolder } from '../models/content/contentFolder';
import { Macros } from '../models/content/macros';
import { RuleBaseItem } from '../models/content/ruleBaseItem';
import { ContentTreeProvider } from '../views/contentTree/contentTreeProvider';
import { mutateContentItem } from '../helpers/contentItemMutation';
import { mutateContentDirectory } from '../helpers/contentDirectoryTransaction';
import { withContentWriteLocks } from '../helpers/resourceWriteCoordinator';
import { EditorDocumentSession } from '../views/editorDocumentSession';
import { createOutputRuntime } from '../models/runtime/configurationRuntime';
import { AgentError, OUTPUT_LIMITS } from './contracts';
import { OperationCoordinator } from './operationCoordinator';
import { TargetResolver } from './targetResolver';

export type CreateContentType = 'package' | 'normalization' | 'correlation' | 'enrichment' | 'aggregation' | 'macro' | 'folder';

export interface ContentCreateRequest {
  rootId?: string;
  /** Parent directory relative to the KB root. */
  parentDirectory: string;
  type: CreateContentType;
  name: string;
  /** Shipped template name (required for rule types, see xp_content_templates). */
  template?: string;
}

export interface ContentCreatePreview {
  rootId: string;
  parentDirectory: string;
  type: CreateContentType;
  name: string;
  /** Files/directories the apply would create. */
  created: { path: string; kind: 'file' | 'directory' }[];
  objectId?: string;
}

export type MutationOperation = 'rename' | 'copy' | 'delete';

export interface ContentMutationRequest {
  rootId?: string;
  /** Owner source file or directory, relative to the KB root. */
  path: string;
  operation: MutationOperation;
  /** New name for rename/copy. */
  newName?: string;
  /** Required for delete apply. */
  expectedEtag?: string;
}

export interface ContentMutationPreview {
  rootId: string;
  operation: MutationOperation;
  ownerDirectory: string;
  newName?: string;
  /** Files that would move or be trashed. */
  affected: { path: string; kind: 'file' | 'directory' }[];
  /** Delete previews include every file and bind approval to the entire directory. */
  total?: number;
  etag?: string;
  objectId?: string;
}

/** Create from bundled templates and use the same directory transactions as the editor. */
export class ContentAuthoringService {
  constructor(
    private readonly config: Configuration,
    private readonly resolver: TargetResolver,
    private readonly coordinator: OperationCoordinator,
    private readonly fileSystem: Pick<vscode.FileSystem, 'delete'> = vscode.workspace.fs
  ) {}

  public async createPreview(request: ContentCreateRequest): Promise<ContentCreatePreview> {
    this.coordinator.assertAcceptingRequests();
    const plan = await this.planCreate(request);
    return plan;
  }

  public async createApply(request: ContentCreateRequest): Promise<{ rootId: string; created: string; objectId?: string }> {
    this.coordinator.assertAcceptingRequests();
    const plan = await this.planCreate(request);
    const lease = await createOutputRuntime(this.config, 'template', {prefix: 'mcp-create-'});
    const stagedTarget = path.join(lease.directory, request.name.trim());
    try {
    if (request.type === 'package') {
      for (const entry of plan.created.filter((item) => item.kind === 'directory')) {
        await fs.promises.mkdir(path.join(stagedTarget, path.relative(plan.targetDirectory, entry.path)), { recursive: true });
      }
      const metainfo = plan.created.find((item) => item.kind === 'file');
      if (metainfo) {
        const object: Record<string, unknown> = plan.objectId
          ? { ObjectId: plan.objectId, Version: '1.0.0' }
          : { Version: '1.0.0' };
        await FileSystemHelper.writeContentFile(path.join(stagedTarget, path.relative(plan.targetDirectory, metainfo.path)), await YamlHelper.stringify(object));
      }
    } else if (request.type === 'folder') {
      await fs.promises.mkdir(stagedTarget);
    } else if (request.type === 'macro') {
      const macro = await Macros.create(request.name.trim(), lease.directory);
      await macro.save(lease.directory);
    } else {
      const rule = await this.createRuleFromTemplate(request);
      try {
        await rule.save(lease.directory);
      } finally {
        await ContentHelper.releaseTemplateScratch(rule);
      }
    }
    this.coordinator.assertAcceptingRequests();
    await withContentWriteLocks([plan.targetDirectory], () => mutateContentDirectory({
      source: stagedTarget, destinationParent: path.dirname(plan.targetDirectory), newName: request.name.trim(), duplicate: true,
      transform: async () => {},
      assertCanReplace: directory => FileSystemHelper.assertNoDirtyDocuments(directory, true)
    }));
    } finally { await lease.release(true); }
    await ContentTreeProvider.refresh();
    return {
      rootId: plan.rootId,
      created: toRelative(plan.rootPath, plan.targetDirectory),
      ...(plan.objectId ? { objectId: plan.objectId } : {})
    };
  }

  public async mutationPreview(request: ContentMutationRequest): Promise<ContentMutationPreview> {
    this.coordinator.assertAcceptingRequests();
    const plan = await this.planMutation(request);
    if (request.operation !== 'delete') return plan;
    return { ...plan, ...await deletionSnapshot(plan.rootId, plan.rootPath, plan.ownerAbsolutePath) };
  }

  public async mutationApply(request: ContentMutationRequest): Promise<{ rootId: string; result: string; retainedBackup?: string }> {
    this.coordinator.assertAcceptingRequests();
    if (request.operation === 'delete' && !request.expectedEtag) {
      throw new AgentError('INVALID_ARGUMENT', 'Delete requires expectedEtag from xp_content_mutation_preview.');
    }
    const plan = await this.planMutation(request);

    if (request.operation === 'delete') {
      // OS trash, never a forced recursive delete.
      await withContentWriteLocks([plan.ownerAbsolutePath], async () => {
        this.coordinator.assertAcceptingRequests();
        const target = { path: plan.ownerAbsolutePath, rootId: plan.rootId };
        const conflict = new AgentError('CONTENT_CONFLICT', 'The directory changed since the preview. Preview the deletion again.');
        if (this.resolver.resolveExisting(target).absolutePath !== plan.ownerAbsolutePath) throw conflict;
        const current = await deletionSnapshot(plan.rootId, plan.rootPath, plan.ownerAbsolutePath);
        if (current.etag !== request.expectedEtag || this.resolver.resolveExisting(target).absolutePath !== plan.ownerAbsolutePath) throw conflict;
        this.coordinator.assertAcceptingRequests();
        FileSystemHelper.assertNoDirtyDocuments(plan.ownerAbsolutePath, true);
        if (EditorDocumentSession.findBlockingContentEditor(plan.ownerAbsolutePath)) throw new AgentError('DIRTY_DOCUMENT', 'Save the open content form before deleting its content.');
        const session = EditorDocumentSession.lockContentDirectory(plan.ownerAbsolutePath);
        try {
          await this.fileSystem.delete(vscode.Uri.file(plan.ownerAbsolutePath), {recursive: true, useTrash: true});
        } finally {
          session.dispose();
        }
      });
      await ContentTreeProvider.refresh();
      return { rootId: plan.rootId, result: 'deleted' };
    }

    if (!request.newName) {
      throw new AgentError('INVALID_ARGUMENT', 'newName is required for rename/copy.');
    }
    const item = await ContentTreeProvider.loadContentElement(plan.ownerAbsolutePath, plan.rootPath);
    const mutated = await mutateContentItem(item, request.newName, request.operation === 'copy').catch((error: unknown) => {
      if (error instanceof ArgumentException) throw new AgentError('INVALID_ARGUMENT', error.message);
      throw error;
    });
    await ContentTreeProvider.refresh();
    return {
      rootId: plan.rootId,
      result: request.operation === 'copy' ? 'copied' : 'renamed',
      ...(mutated.retainedBackup ? { retainedBackup: mutated.retainedBackup } : {})
    };
  }

  private async planCreate(request: ContentCreateRequest): Promise<
    ContentCreatePreview & { parentDirectory: string; rootPath: string; targetDirectory: string }
  > {
    if (!request.name || !request.parentDirectory) {
      throw new AgentError('INVALID_ARGUMENT', 'name and parentDirectory are required.');
    }
    const root = this.resolver.resolveRoot(request.rootId);
    const parent = this.resolver.resolveForCreation({ path: request.parentDirectory, rootId: request.rootId });
    if (!parent.exists) {
      throw new AgentError('INVALID_ARGUMENT', `Parent directory does not exist: ${parent.relativePath}`);
    }

    const name = request.name.trim();
    const validationError = NameValidator.validate(name, this.config, parent.absolutePath);
    if (validationError) {
      throw new AgentError('INVALID_ARGUMENT', `Invalid name: ${validationError}`, { name });
    }

    const rootPath = root.rootPath;
    if (request.type === 'package') {
      const target = path.join(parent.absolutePath, name);
      const directories = [
        target,
        path.join(target, 'aggregation_rules'),
        path.join(target, 'normalization_formulas'),
        path.join(target, 'correlation_rules'),
        path.join(target, 'enrichment_rules'),
        path.join(target, 'tabular_lists'),
        path.join(target, ContentFolder.PACKAGE_METAINFO_DIRNAME)
      ];
      const contentPrefix = this.config.getContentPrefix();
      const objectId = contentPrefix !== '' ? KbHelper.generateObjectId(name, contentPrefix, 'PKG') : undefined;
      return {
        rootId: root.rootId,
        parentDirectory: parent.relativePath,
        type: request.type,
        name,
        rootPath,
        targetDirectory: target,
        created: [
          ...directories.map((directory) => ({ path: directory, kind: 'directory' as const })),
          { path: path.join(target, ContentFolder.PACKAGE_METAINFO_DIRNAME, MetaInfo.METAINFO_FILENAME), kind: 'file' as const }
        ],
        ...(objectId ? { objectId } : {})
      };
    }

    if (request.type === 'folder') {
      const target = path.join(parent.absolutePath, name);
      return {
        rootId: root.rootId,
        parentDirectory: parent.relativePath,
        type: request.type,
        name,
        rootPath,
        targetDirectory: target,
        created: [{ path: target, kind: 'directory' }]
      };
    }

    if (request.type === 'macro') {
      const target = path.join(parent.absolutePath, name);
      return {
        rootId: root.rootId,
        parentDirectory: parent.relativePath,
        type: request.type,
        name,
        rootPath,
        targetDirectory: target,
        created: [
          { path: target, kind: 'directory' },
          { path: path.join(target, 'filter.flt'), kind: 'file' }
        ]
      };
    }

    // Rule types are created from shipped templates inside their type folder.
    if (!request.template) {
      throw new AgentError('INVALID_ARGUMENT', `A template name is required for ${request.type} creation.`);
    }
    if (!ContentHelper.getTemplateNames(this.config, this.templateDirectoryName(request.type)).includes(request.template))
      throw new AgentError('INVALID_ARGUMENT', 'Select a shipped template returned by xp_content_templates.');
    const directoryName = this.templateDirectoryName(request.type);
    const effectiveParent = this.appendTypeFolderIfNeeded(parent.absolutePath, directoryName);
    const target = path.join(effectiveParent, name);
    const templatePath = path.join(this.config.getExtensionPath(), 'content_templates', directoryName, request.template);
    if (!fs.existsSync(templatePath)) {
      throw new AgentError('INVALID_ARGUMENT', `Unknown template '${request.template}' for ${request.type}.`, {
        template: request.template
      });
    }
    const files = FileSystemHelper.getRecursiveFilesSync(templatePath)
      .slice(0, OUTPUT_LIMITS.pageMax)
      .map((file) => ({ path: path.join(target, toRelative(templatePath, file)), kind: 'file' as const }));
    return {
      rootId: root.rootId,
      parentDirectory: toRelative(rootPath, effectiveParent),
      type: request.type,
      name,
      rootPath,
      targetDirectory: target,
      created: [{ path: target, kind: 'directory' }, ...files]
    };
  }

  private async planMutation(request: ContentMutationRequest): Promise<
    ContentMutationPreview & { rootPath: string; ownerAbsolutePath: string }
  > {
    if (!request.path) {
      throw new AgentError('INVALID_ARGUMENT', 'path is required.');
    }
    const root = this.resolver.resolveRoot(request.rootId);
    const resolved = this.resolver.resolveExisting({ path: request.path, rootId: request.rootId });
    const ownerDirectory = this.resolver.ownerDirectoryOf(resolved.absolutePath);
    if (!ownerDirectory || !isWithinRoot(root.rootPath, ownerDirectory)) {
      throw new AgentError('INVALID_ARGUMENT', 'Target is not a content owner.');
    }
    // Protect the content roots themselves from mutation.
    const contentRoots = this.safeContentRoots();
    if (contentRoots.some((contentRoot) => samePath(contentRoot, ownerDirectory) || isWithinRoot(ownerDirectory, contentRoot))) {
      throw new AgentError('ROOT_NOT_ALLOWED', 'Content roots cannot be mutated.');
    }

    const item = await ContentTreeProvider.loadContentElement(ownerDirectory, root.rootPath);
    const objectType = (item as RuleBaseItem).getObjectType?.();
    if (request.operation === 'copy') {
      // Copy is correlation-only in this version.
      if (objectType !== 'CR') {
        throw new AgentError('UNSUPPORTED_CONTENT_TYPE', 'Copy is only supported for correlation rules.', { objectType });
      }
    }
    if (request.newName) {
      const validationError = NameValidator.validate(request.newName.trim(), this.config, path.dirname(ownerDirectory), ownerDirectory);
      if (validationError) {
        throw new AgentError('INVALID_ARGUMENT', `Invalid new name: ${validationError}`, { newName: request.newName });
      }
    }

    const affected = request.operation === 'delete' ? [] :
      FileSystemHelper.getRecursiveFilesSync(ownerDirectory)
        .slice(0, OUTPUT_LIMITS.pageMax)
        .map((file) => ({ path: toRelative(root.rootPath, file), kind: 'file' as const }));

    return {
      rootId: root.rootId,
      operation: request.operation,
      ownerDirectory: toRelative(root.rootPath, ownerDirectory),
      rootPath: root.rootPath,
      ownerAbsolutePath: ownerDirectory,
      ...(request.newName ? { newName: request.newName } : {}),
      affected
    };
  }

  private async createRuleFromTemplate(request: ContentCreateRequest): Promise<RuleBaseItem> {
    const name = request.name.trim();
    switch (request.type) {
      case 'normalization':
        return ContentHelper.createNormalizationFromTemplate(name, request.template as string, this.config);
      case 'correlation':
        return ContentHelper.createCorrelationFromTemplate(name, request.template as string, this.config);
      case 'enrichment':
        return ContentHelper.createEnrichmentFromTemplate(name, request.template as string, this.config);
      case 'aggregation':
        return ContentHelper.createAggregationFromTemplate(name, request.template as string, this.config);
      default:
        throw new AgentError('UNSUPPORTED_CONTENT_TYPE', `Creation of '${request.type}' does not use a template.`);
    }
  }

  /** The tree appends the type folder when the parent is a package root. */
  private appendTypeFolderIfNeeded(parentPath: string, typeFolderName: string): string {
    try {
      const packageRoots = this.config.getContentRoots().flatMap((root) =>
        this.config.getPackages().map((packageName) => path.join(root, packageName))
      );
      return packageRoots.some((packageRoot) => samePath(packageRoot, parentPath))
        ? path.join(parentPath, typeFolderName)
        : parentPath;
    } catch {
      return parentPath;
    }
  }

  private templateDirectoryName(type: CreateContentType): string {
    switch (type) {
      case 'normalization':
        return ContentHelper.NORMALIZATIONS_DIRECTORY_NAME;
      case 'correlation':
        return ContentHelper.CORRELATIONS_DIRECTORY_NAME;
      case 'enrichment':
        return ContentHelper.ENRICHMENTS_DIRECTORY_NAME;
      case 'aggregation':
        return ContentHelper.AGGREGATIONS_DIRECTORY_NAME;
      default:
        throw new AgentError('UNSUPPORTED_CONTENT_TYPE', `No template directory for '${type}'.`);
    }
  }

  private safeContentRoots(): string[] {
    try {
      return this.config.getContentRoots();
    } catch {
      return [];
    }
  }
}

/** Build the visible list and its etag in one traversal, including empty folders in the etag. */
async function deletionSnapshot(rootId: string, rootPath: string, owner: string) {
  const hash = crypto.createHash('sha256');
  hash.update(JSON.stringify(['delete', rootId, rootPath, owner]));
  const affected: ContentMutationPreview['affected'] = [];
  const pending = [owner];
  while (pending.length) {
    const entry = pending.pop();
    const stats = await fs.promises.lstat(entry);
    const relative = toRelative(rootPath, entry);
    if (!stats.isDirectory() && !stats.isFile()) {
      throw new AgentError('INVALID_ARGUMENT', 'Cannot delete a directory containing links or special files.', { path: relative });
    }
    hash.update(JSON.stringify([relative, stats.isDirectory(), stats.dev, stats.ino, stats.ctimeMs, stats.mtimeMs]));
    if (stats.isDirectory()) {
      for (const name of (await fs.promises.readdir(entry)).sort().reverse()) {
        pending.push(path.join(entry, name));
      }
    } else {
      const content = crypto.createHash('sha256');
      for await (const chunk of fs.createReadStream(entry)) content.update(chunk);
      hash.update(content.digest());
      affected.push({ path: relative, kind: 'file' });
    }
  }
  return { affected, total: affected.length, etag: 'sha256:' + hash.digest('hex') };
}

function samePath(left: string, right: string): boolean {
  return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
}

function isWithinRoot(rootPath: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(rootPath), path.resolve(candidate));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function toRelative(rootPath: string, candidate: string): string {
  return path.relative(path.resolve(rootPath), path.resolve(candidate)).split(path.sep).join('/');
}
