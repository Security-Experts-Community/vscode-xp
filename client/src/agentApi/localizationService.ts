import * as fs from 'fs';
import * as path from 'path';

import { Configuration } from '../models/configuration';
import { Localization } from '../models/content/localization';
import { RuleBaseItem } from '../models/content/ruleBaseItem';
import { ContentTreeProvider } from '../views/contentTree/contentTreeProvider';
import { reloadRuleEditorModel } from '../views/reloadRuleEditorModel';
import { buildContentChangeFileDiff } from '../models/diagnostics/contentChangeReview';
import { publishContentFileSet, ContentFileSetWrite } from '../helpers/contentFileSetTransaction';
import { FileSystemHelper } from '../helpers/fileSystemHelper';
import { isWithinAgentRoot as isWithinRoot } from '../helpers/repositoryPaths';
import { YamlHelper } from '../helpers/yamlHelper';
import { JsHelper } from '../helpers/jsHelper';
import { StringHelper } from '../helpers/stringHelper';
import {
  inspectLocalizationDraft,
  LocalizationQuickCheckDraft,
  LocalizationQuickCheckOptions,
  LocalizationQuickCheckResult
} from '../models/localization/localizationQuickCheck';
import { AgentError, boundedText, etagOf, OUTPUT_LIMITS } from './contracts';
import { OperationCoordinator } from './operationCoordinator';
import { TargetResolver, TargetRequest } from './targetResolver';
import {EditorDocumentSession} from '../views/editorDocumentSession';

export interface LocalizationEntryDto {
  localizationId: string;
  criteria?: string;
  ruText: string;
  enText: string;
}

export interface LocalizationReadResult {
  rootId: string;
  ownerDirectory: string;
  ruDescription: string;
  enDescription: string;
  entries: LocalizationEntryDto[];
  files: {
    role: 'localization-ru' | 'localization-en';
    path: string;
    exists: boolean;
    etag?: string;
    content: ReturnType<typeof boundedText>;
  }[];
  /** Combined etag over the existing i18n files of the owner. */
  etag: string;
  /** Set when the editor model could not be parsed; raw file reads remain available. */
  parseWarning?: string;
}

export interface LocalizationQuickCheckRequest {
  draft: LocalizationQuickCheckDraft;
  options?: LocalizationQuickCheckOptions;
}

/** Editor-shaped save draft (the same DTO the localization form sends). */
export interface LocalizationSaveDraft {
  RuDescription: string;
  EnDescription: string;
  Criteria: string[];
  RuLocalizations: string[];
  EnLocalizations: string[];
  LocalizationIds: string[];
}

export interface LocalizationPreviewFile {
  file: string;
  etag: string;
  before: ReturnType<typeof boundedText>;
  after: ReturnType<typeof boundedText>;
  diff: ReturnType<typeof buildContentChangeFileDiff>;
}

export interface LocalizationPreviewResult {
  rootId: string;
  ownerDirectory: string;
  files: LocalizationPreviewFile[];
  /** Combined etag over all files the apply would write. */
  etag: string;
  quickCheck: LocalizationQuickCheckResult;
}

export interface LocalizationApplyRequest extends TargetRequest {
  draft: LocalizationSaveDraft;
  /** Combined etag from the preview; mismatch aborts without touching disk. */
  expectedEtag: string;
}

/**
 * Localization reads, the pure draft quick check and the guarded save
 * (xp_localization_read / quick_check / preview / apply).
 *
 * The save mirrors the editor exactly: a private candidate model
 * (never the shared backend model), criteria/LocalizationId/language arrays
 * kept linked, and publishing through `saveMetaInfoAndLocalizations`
 * (write lock + multi-file CAS + rollback journal). The quick check is the
 * pure `inspectLocalizationDraft` seam: no files, SDK or writes.
 */
export class LocalizationService {
  constructor(
    private readonly config: Configuration,
    private readonly resolver: TargetResolver,
    private readonly coordinator: OperationCoordinator
  ) {}

  /** Pure draft validation; mirrors localizationQuickCheck.ts exactly. */
  public quickCheck(request: LocalizationQuickCheckRequest): LocalizationQuickCheckResult {
    this.coordinator.assertAcceptingRequests();
    if (!request || typeof request.draft !== 'object') {
      throw new AgentArgumentError('draft');
    }
    const draft = request.draft;
    for (const field of [
      'RuDescription',
      'EnDescription',
      'Criteria',
      'RuLocalizations',
      'EnLocalizations',
      'LocalizationIds'
    ] as const) {
      if (draft[field] === undefined || draft[field] === null) {
        throw new AgentArgumentError(`draft.${field}`);
      }
    }
    return inspectLocalizationDraft(draft, request.options ?? {});
  }

  public async read(target: TargetRequest): Promise<LocalizationReadResult> {
    this.coordinator.assertAcceptingRequests();
    const resolved = this.resolver.resolveExisting(target);
    const ownerDirectory = this.resolver.ownerDirectoryOf(resolved.absolutePath);
    if (!ownerDirectory || !isWithinRoot(resolved.root.rootPath, ownerDirectory)) {
      throw new AgentArgumentError('path');
    }

    const ruPath = path.join(
      ownerDirectory,
      Localization.LOCALIZATIONS_DIRNAME,
      Localization.RU_LOCALIZATION_FILENAME
    );
    const enPath = path.join(
      ownerDirectory,
      Localization.LOCALIZATIONS_DIRNAME,
      Localization.EN_LOCALIZATION_FILENAME
    );
    const files: LocalizationReadResult['files'] = [];
    this.resolver.assertOwnerCompanions(ownerDirectory, resolved.root.rootId);
    const etagParts: Buffer[] = [];
    for (const [role, filePath] of [
      ['localization-ru', ruPath],
      ['localization-en', enPath]
    ] as const) {
      const bytes = await readFileOrNull(filePath);
      const relative = toRelativePath(resolved.root.rootPath, filePath);
      if (bytes === undefined) {
        files.push({ role, path: relative, exists: false, content: boundedText('', OUTPUT_LIMITS.fileChars) });
        continue;
      }
      etagParts.push(bytes);
      files.push({
        role,
        path: relative,
        exists: true,
        etag: etagOf(bytes),
        content: boundedText(bytes.toString('utf8'), OUTPUT_LIMITS.fileChars)
      });
    }

    // The editor model links criteria, LocalizationId and both language arrays.
    let entries: LocalizationEntryDto[] = [];
    let parseWarning: string | undefined;
    try {
      const localizations = await Localization.parseFromDirectory(ownerDirectory);
      entries = localizations.map((localization) => ({
        localizationId: localization.getLocalizationId(),
        ...(localization.getCriteria() ? { criteria: localization.getCriteria() } : {}),
        ruText: localization.getRuLocalizationText(),
        enText: localization.getEnLocalizationText()
      }));
    } catch (error) {
      // Missing metainfo/i18n must not hide the raw files; report the cause.
      parseWarning = error instanceof Error ? error.message : String(error);
    }
    // Descriptions live outside EventDescriptions; read them the way the editor does.
    const ruDescription = await Localization.parseRuDescription(ownerDirectory);
    const enDescription = await Localization.parseEnDescription(ownerDirectory);

    return {
      rootId: resolved.root.rootId,
      ownerDirectory: toRelativePath(resolved.root.rootPath, ownerDirectory),
      ruDescription,
      enDescription,
      entries,
      files,
      etag: etagOf(Buffer.concat(etagParts.length ? etagParts : [Buffer.alloc(0)])),
      ...(parseWarning ? { parseWarning } : {})
    };
  }

  /** Builds the exact writes the editor would make; no disk changes. */
  public async preview(target: TargetRequest, draft: LocalizationSaveDraft): Promise<LocalizationPreviewResult> {
    const prepared = await this.prepareCandidate(target, draft);
    const previewFiles: LocalizationPreviewFile[] = [];
    for (const write of prepared.writes) {
      const beforeBytes = write.expectedBytes ?? Buffer.alloc(0);
      const before = beforeBytes.toString('utf8');
      const after = typeof write.content === 'string' ? write.content : write.content.toString('utf8');
      previewFiles.push({
        file: toRelativePath(prepared.root.rootPath, write.file),
        etag: etagOf(beforeBytes),
        before: boundedText(before, OUTPUT_LIMITS.fileChars),
        after: boundedText(after, OUTPUT_LIMITS.fileChars),
        diff: buildContentChangeFileDiff(before, after, { maxLines: OUTPUT_LIMITS.pageMax })
      });
    }
    return {
      rootId: prepared.root.rootId,
      ownerDirectory: toRelativePath(prepared.root.rootPath, prepared.ownerDirectory),
      files: previewFiles,
      etag: prepared.combinedEtag,
      quickCheck: inspectLocalizationDraft(draft)
    };
  }

  /** Guarded multi-file save with an etag fence over every target file. */
  public async apply(request: LocalizationApplyRequest): Promise<{ rootId: string; savedFiles: string[] }> {
    this.coordinator.assertAcceptingRequests();
    const prepared = await this.prepareCandidate(request, request.draft);
    if (request.expectedEtag !== prepared.combinedEtag)
      throw new AgentError('CONTENT_CONFLICT', 'Localization files changed since the preview; refresh the preview before applying.');
    // Freshness: every file the transaction would touch must match the preview.
    for (const write of prepared.writes) {
      const current = await readFileOrNull(write.file);
      const expected = (write.expectedBytes ?? undefined) as Buffer | undefined;
      if (expected === undefined) {
        continue; // create-only target captured under the write lock
      }
      if (!current || etagOf(current) !== etagOf(expected)) {
        throw new AgentError('CONTENT_CONFLICT', `A localization target changed since the preview: ${write.file}`);
      }
    }
    this.coordinator.assertAcceptingRequests();
    await publishContentFileSet({
      root: prepared.ownerDirectory,
      writes: prepared.writes,
      assertCanReplace: prepared.assertCanReplace
    });
    await reloadRuleEditorModel(prepared.rule, true);
    return {
      rootId: prepared.root.rootId,
      savedFiles: prepared.writes.map((write) => toRelativePath(prepared.root.rootPath, write.file))
    };
  }

  /**
   * The editor's private-candidate construction: clone the rule and its
   * metadata, apply the draft, and serialize the exact writes without
   * touching the shared backend model or the disk.
   */
  private async prepareCandidate(
    target: TargetRequest,
    draft: LocalizationSaveDraft
  ): Promise<{
    root: { rootId: string; rootPath: string };
    ownerDirectory: string;
    rule: RuleBaseItem;
    writes: ContentFileSetWrite[];
    combinedEtag: string;
    assertCanReplace: () => void;
  }> {
    this.coordinator.assertAcceptingRequests();
    const resolved = this.resolver.resolveExisting(target);
    const ownerDirectory = this.resolver.ownerDirectoryOf(resolved.absolutePath);
    if (!ownerDirectory || !isWithinRoot(resolved.root.rootPath, ownerDirectory)) {
      throw new AgentArgumentError('path');
    }
    this.resolver.assertOwnerCompanions(ownerDirectory, resolved.root.rootId);
    const item = await ContentTreeProvider.loadContentElement(ownerDirectory, resolved.root.rootPath);
    const rule = item as RuleBaseItem;
    if (!rule || typeof (rule as RuleBaseItem).getRuleCode !== 'function') {
      throw new AgentError('UNSUPPORTED_CONTENT_TYPE', 'The owner does not support localization saves.');
    }

    const ruDescription = String(draft.RuDescription ?? '').trim();
    const enDescription = String(draft.EnDescription ?? '').trim();
    const criteria = (draft.Criteria ?? []).map((value) => String(value).trim());
    const ruLocalizations = (draft.RuLocalizations ?? []).map((value) => StringHelper.textToOneLineAndTrim(String(value)));
    const enLocalizations = (draft.EnLocalizations ?? []).map((value) => StringHelper.textToOneLineAndTrim(String(value)));
    const localizationIds = (draft.LocalizationIds ?? []).map((value) => String(value).trim());

    if (criteria.length !== ruLocalizations.length || criteria.length !== enLocalizations.length ||
        (localizationIds.length > 0 && localizationIds.length !== criteria.length)) {
      throw new AgentError('INVALID_ARGUMENT', 'Criteria, localization texts and supplied ids must have the same length.');
    }
    const ids = localizationIds.filter(Boolean);
    if (new Set(ids).size !== ids.length) {
      throw new AgentError('INVALID_ARGUMENT', 'Duplicate localization id.');
    }
    const duplicate = JsHelper.findDuplicates(criteria);
    if (duplicate != null) {
      throw new AgentError('INVALID_ARGUMENT', `Duplicate localization criteria: ${duplicate}`);
    }
    const localizations = criteria.map((criterion, index) => {
      const localization = Localization.create(criterion, ruLocalizations[index], enLocalizations[index]);
      const localizationId = localizationIds[index];
      if (localizationId) {
        localization.setLocalizationId(localizationId);
      }
      return localization;
    });

    // A failed save must never leave the shared model describing unsaved drafts.
    await rule.getRuleCode();
    const candidate = Object.assign(Object.create(Object.getPrototypeOf(rule)), rule) as RuleBaseItem;
    const metadata = rule.getMetaInfo();
    const candidateMetadata = Object.assign(Object.create(Object.getPrototypeOf(metadata)), metadata);
    const savedMetadata = structuredClone(metadata.toObject().AsInFile);
    // An explicitly empty draft removes the existing criteria as well as both
    // localization lists. Keep an existing empty YAML sequence as authored.
    if (!localizations.length && Array.isArray(savedMetadata?.EventDescriptions) && savedMetadata.EventDescriptions.length) {
      delete savedMetadata.EventDescriptions;
    }
    candidateMetadata.toObject().AsInFile = savedMetadata;
    candidate.setMetaInfo(candidateMetadata);
    candidate.setRuDescription(ruDescription);
    candidate.setEnDescription(enDescription);
    candidate.setLocalizationTemplates(localizations);

    const metadataWrite = await candidate.getMetaInfo().serializeForSave(ownerDirectory);
    const localizationWrites = await this.buildLocalizationWrites(candidate, ownerDirectory);
    const writes = [metadataWrite, ...localizationWrites];
    const etagParts: Buffer[] = [];
    for (const write of writes) {
      const bytes = write.expectedBytes;
      etagParts.push(Buffer.from(JSON.stringify([toRelativePath(resolved.root.rootPath, write.file), bytes === undefined ? null : bytes.toString('base64')]), 'utf8'));
    }
    return {
      root: { rootId: resolved.root.rootId, rootPath: resolved.root.rootPath },
      ownerDirectory,
      rule,
      writes,
      combinedEtag: etagOf(Buffer.concat(etagParts.length ? etagParts : [Buffer.alloc(0)])),
      assertCanReplace: () => {
        this.coordinator.assertAcceptingRequests();
        this.resolver.assertOwnerCompanions(ownerDirectory, resolved.root.rootId);
        if (EditorDocumentSession.findBlockingContentEditor(ownerDirectory)) throw new AgentError('DIRTY_DOCUMENT', 'Save changes in the open content form first.');
        for (const write of writes) {
          FileSystemHelper.assertNoDirtyDocuments(write.file);
        }
      }
    };
  }

  /** Serialize the draft against the exact saved bytes used by preview and apply. */
  private async buildLocalizationWrites(candidate: RuleBaseItem, ownerDirectory: string): Promise<ContentFileSetWrite[]> {
    const localizations = candidate.getLocalizations();
    const ruPath = path.join(ownerDirectory, Localization.LOCALIZATIONS_DIRNAME, Localization.RU_LOCALIZATION_FILENAME);
    const enPath = path.join(ownerDirectory, Localization.LOCALIZATIONS_DIRNAME, Localization.EN_LOCALIZATION_FILENAME);
    const ruDescriptions = localizations.map((localization) => ({
      LocalizationId: localization.getLocalizationId(),
      EventDescription: localization.getRuLocalizationText() ?? ''
    }));
    const enDescriptions = localizations.map((localization) => ({
      LocalizationId: localization.getLocalizationId(),
      EventDescription: localization.getEnLocalizationText() ?? ''
    }));
    return [
      await this.buildLocalizationFile(ruPath, ruDescriptions, candidate.getRuDescription()),
      await this.buildLocalizationFile(enPath, enDescriptions, candidate.getEnDescription())
    ];
  }

  private async buildLocalizationFile(
    localizationFullPath: string,
    eventDescriptions: { LocalizationId: string; EventDescription: string }[],
    description: string
  ): Promise<ContentFileSetWrite> {
    const localizationYamlObject: Record<string, unknown> = { Description: description };
    if (eventDescriptions.length !== 0) {
      localizationYamlObject['EventDescriptions'] = eventDescriptions;
    }
    const expectedBytes = await readFileOrNull(localizationFullPath);
    // The draft owns the description and event entries. Other keys, including
    // whitelisting descriptions, come from these same saved bytes.
    const localizationYamlContent = await YamlHelper.localizationsStringify(
      localizationYamlObject,
      expectedBytes?.toString('utf8'),
      true
    );
    return { file: localizationFullPath, content: localizationYamlContent, expectedBytes };
  }
}

class AgentArgumentError extends AgentError {
  constructor(field: string) {
    super('INVALID_ARGUMENT', `Missing or invalid field: ${field}`, { field });
  }
}

function readFileOrNull(filePath: string): Promise<Buffer | undefined> {
  return fs.promises.readFile(filePath).catch(error => {if (error.code === 'ENOENT') return undefined; throw error;});
}

function toRelativePath(rootPath: string, candidate: string): string {
  return path.relative(path.resolve(rootPath), path.resolve(candidate)).split(path.sep).join('/');
}
