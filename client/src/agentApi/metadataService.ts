import * as fs from 'fs';
import * as path from 'path';
import {EditorDocumentSession} from '../views/editorDocumentSession';

import { Configuration } from '../models/configuration';
import { MetaInfo } from '../models/metaInfo/metaInfo';
import { MetaInfoEditorDocument, metadataProfile } from '../views/metaInfo/metaInfoEditorDocument';
import { DateHelper } from '../helpers/dateHelper';
import { YamlHelper } from '../helpers/yamlHelper';
import { FileSystemHelper } from '../helpers/fileSystemHelper';
import { isWithinAgentRoot as isWithinRoot } from '../helpers/repositoryPaths';
import { buildContentChangeFileDiff } from '../models/diagnostics/contentChangeReview';
import { AgentError, etagOf, OUTPUT_LIMITS } from './contracts';
import { OperationCoordinator } from './operationCoordinator';
import { TargetResolver, TargetRequest } from './targetResolver';

export interface MetadataProfileDto {
  kind: string;
  generalFields: string[];
  dataSources: boolean;
  attacks: boolean;
  macro: boolean;
  readOnly: string[];
}

export interface MetadataReadResult {
  rootId: string;
  ownerDirectory: string;
  metaInfoPath: string;
  etag: string;
  /** Parsed metadata as the editor model sees it. */
  metaInfo: Record<string, unknown>;
  /** Profile describing which fields this owner type may edit. */
  profile: MetadataProfileDto;
}

export interface MetadataPreviewResult extends MetadataReadResult {
  patchApplied: boolean;
  diff: ReturnType<typeof buildContentChangeFileDiff>;
  /** Resulting yaml text after the patch (bounded). */
  after: ReturnType<typeof bounded>;
}

export interface MetadataApplyRequest extends TargetRequest {
  /** Field patch in the editor payload shape (same fields the UI sends). */
  patch: Record<string, unknown>;
  /** ETag from the read/preview; a mismatch aborts without touching disk. */
  expectedEtag: string;
}

type Bounded = { text: string; truncated: boolean; totalLength: number; limit: number };
const bounded = (text: string): Bounded => ({
  text: text.length > OUTPUT_LIMITS.fileChars ? text.slice(0, OUTPUT_LIMITS.fileChars) : text,
  truncated: text.length > OUTPUT_LIMITS.fileChars,
  totalLength: text.length,
  limit: OUTPUT_LIMITS.fileChars
});

/**
 * Metadata authoring (xp_metadata_describe / read /
 * previewPatch / apply).
 *
 * The profile is the owner's, not a shared form: only the fields
 * `metadataProfile(kind)` allows are editable, unknown YAML fields and
 * comments survive every save (`patchPreservingComments`), and `Updated`
 * only changes where the original context provides it. The apply path is
 * the guarded `MetaInfoEditorDocument.save` (write lock + CAS) with an
 * extra etag fence so an externally changed file is CONTENT_CONFLICT.
 */
export class MetadataService {
  constructor(
    private readonly config: Configuration,
    private readonly resolver: TargetResolver,
    private readonly coordinator: OperationCoordinator
  ) {}

  public async describe(target: TargetRequest): Promise<MetadataProfileDto & { rootId: string; ownerDirectory: string }> {
    const owner = await this.resolveOwner(target);
    return {
      rootId: owner.rootId,
      ownerDirectory: owner.ownerDirectory,
      ...this.profileFor(owner.kind)
    };
  }

  public async read(target: TargetRequest): Promise<MetadataReadResult> {
    const owner = await this.resolveOwner(target);
    const metaInfo = await this.parseMetaInfo(owner.ownerDirectory);
    const bytes = await fs.promises.readFile(owner.metaInfoPath);
    return {
      rootId: owner.rootId,
      ownerDirectory: owner.relativeDirectory,
      metaInfoPath: owner.relativeMetaInfoPath,
      etag: etagOf(bytes),
      metaInfo: metaInfo.toObject() as Record<string, unknown>,
      profile: this.profileFor(owner.kind)
    };
  }

  /** Applies the patch in memory and returns the diff; no disk writes. */
  public async previewPatch(target: TargetRequest, patch: Record<string, unknown>): Promise<MetadataPreviewResult> {
    const owner = await this.resolveOwner(target);
    const currentBytes = await fs.promises.readFile(owner.metaInfoPath);
    const currentYaml = currentBytes.toString('utf8');
    const raw = YamlHelper.parse(currentYaml);
    const updated = MetaInfoEditorDocument.apply(raw, patch, owner.kind);
    const unchanged = JSON.stringify(raw ?? {}) === JSON.stringify(updated ?? {});
    // Same serialization order as MetaInfoEditorDocument.save: keep dates,
    // patch comments/indent instead of re-dumping the document.
    let afterYaml = currentYaml;
    if (!unchanged) {
      const context = (updated as Record<string, unknown>).ExpertContext || updated;
      if (Object.prototype.hasOwnProperty.call(context, 'Updated')) {
        context.Updated = DateHelper.dateToString(new Date());
      }
      afterYaml = await YamlHelper.patchPreservingComments(updated, currentYaml, 'metadata');
    }
    const diff = buildContentChangeFileDiff(currentYaml, afterYaml, { maxLines: OUTPUT_LIMITS.pageMax });
    return {
      rootId: owner.rootId,
      ownerDirectory: owner.relativeDirectory,
      metaInfoPath: owner.relativeMetaInfoPath,
      etag: etagOf(currentBytes),
      metaInfo: raw as Record<string, unknown>,
      profile: this.profileFor(owner.kind),
      patchApplied: !unchanged,
      diff,
      after: bounded(afterYaml)
    };
  }

  /** Guarded write: etag fence first, then the profile-preserving save. */
  public async apply(request: MetadataApplyRequest): Promise<{ rootId: string; saved: true; newEtag: string }> {
    this.coordinator.assertAcceptingRequests();
    const owner = await this.resolveOwner(request);
    const currentBytes = await fs.promises.readFile(owner.metaInfoPath);
    const currentEtag = etagOf(currentBytes);
    if (request.expectedEtag !== currentEtag) {
      throw new AgentError('CONTENT_CONFLICT', 'metainfo.yaml changed since the preview; re-read and re-apply.', {
        expectedEtag: request.expectedEtag,
        currentEtag
      });
    }
    // The editor seam re-reads the file under the write lock and applies the
    // patch with comment preservation and CAS; a mid-flight external change
    // still fails inside the transaction instead of overwriting.
    this.coordinator.assertAcceptingRequests();
    const savedYaml = await MetaInfoEditorDocument.save(owner.ownerDirectory, request.patch, owner.kind, currentBytes, () => {
      this.coordinator.assertAcceptingRequests();
      if (EditorDocumentSession.findBlockingContentEditor(owner.ownerDirectory)) throw new AgentError('DIRTY_DOCUMENT', 'Save changes in the open content form first.');
    });
    const newEtag = etagOf(Buffer.from(savedYaml, 'utf8'));
    return { rootId: owner.rootId, saved: true, newEtag };
  }

  /** Profile-limited parse; malformed metadata is INVALID_ARGUMENT, not an internal crash. */
  private async parseMetaInfo(ownerDirectory: string): Promise<MetaInfo> {
    try {
      return await MetaInfo.fromFile(ownerDirectory);
    } catch (error) {
      throw new AgentError(
        'INVALID_ARGUMENT',
        `Failed to parse ${MetaInfo.METAINFO_FILENAME}: ${error instanceof Error ? error.message : String(error)}`,
        { ownerDirectory }
      );
    }
  }

  private profileFor(kind: string): MetadataProfileDto {
    const profile = metadataProfile(kind);
    const readOnly =
      kind === 'NF' ? ['EventDescriptions', 'EventCategories'] : kind === 'AR' ? ['EventDescriptions'] : kind === 'TL' ? ['Whitelisting', 'Declarations'] : [];
    return {
      kind,
      generalFields: profile.generalFields,
      dataSources: profile.dataSources,
      attacks: profile.attacks,
      macro: profile.macro,
      readOnly
    };
  }

  private async resolveOwner(target: TargetRequest): Promise<{
    rootId: string;
    ownerDirectory: string;
    relativeDirectory: string;
    metaInfoPath: string;
    relativeMetaInfoPath: string;
    kind: string;
  }> {
    this.coordinator.assertAcceptingRequests();
    const resolved = this.resolver.resolveExisting(target);
    const ownerDirectory = this.resolver.ownerDirectoryOf(resolved.absolutePath);
    if (!ownerDirectory || !isWithinRoot(resolved.root.rootPath, ownerDirectory)) {
      throw new AgentError('INVALID_ARGUMENT', 'Target is not a content owner.');
    }
    const kind = ownerKindOf(ownerDirectory);
    const metaInfoPath = path.join(ownerDirectory, MetaInfo.METAINFO_FILENAME);
    this.resolver.resolveForCreation({path: metaInfoPath, rootId: resolved.root.rootId});
    if (!fs.existsSync(metaInfoPath)) {
      throw new AgentError('INVALID_ARGUMENT', `No ${MetaInfo.METAINFO_FILENAME} in the owner directory.`);
    }
    return {
      rootId: resolved.root.rootId,
      ownerDirectory,
      relativeDirectory: toRelative(resolved.root.rootPath, ownerDirectory),
      metaInfoPath,
      relativeMetaInfoPath: toRelative(resolved.root.rootPath, metaInfoPath),
      kind
    };
  }
}

/** Owner type code from the source file inside the directory. */
function ownerKindOf(ownerDirectory: string): string {
  const extension = sourceExtensionOf(ownerDirectory);
  switch (extension) {
    case '.xp':
      return 'NF';
    case '.co':
      return 'CR';
    case '.en':
      return 'ER';
    case '.agr':
      return 'AR';
    case '.flt':
      return 'RF';
    case '.tl':
      return 'TL';
    default:
      throw new AgentError('UNSUPPORTED_CONTENT_TYPE', 'The directory has no recognizable content source.');
  }
}

function sourceExtensionOf(ownerDirectory: string): string | undefined {
  const names = FileSystemHelper.readFiles(ownerDirectory);
  for (const name of names) {
    if (/^\.(xp|co|en|agr|flt|tl)$/i.test(path.extname(name))) {
      return path.extname(name).toLowerCase();
    }
  }
  return undefined;
}

function toRelative(rootPath: string, candidate: string): string {
  return path.relative(path.resolve(rootPath), path.resolve(candidate)).split(path.sep).join('/');
}
