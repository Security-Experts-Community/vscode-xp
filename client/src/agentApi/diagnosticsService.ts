import * as path from 'path';

import { Configuration } from '../models/configuration';
import { RepositoryDiagnostics, DiagnosticRunOptions, RepositoryDiagnosticReport } from '../models/diagnostics/repositoryDiagnostics';
import { readGitChanges } from '../models/diagnostics/gitChanges';
import { planMetadataMerge, MetadataMergePlan, MetadataMergeChoices } from '../models/diagnostics/metadataMerge';
import { stageMergedMetadata, MergedMetadataStageTarget } from '../models/diagnostics/stageMergedMetadata';
import { ContentFileSetWrite, publishContentFileSet } from '../helpers/contentFileSetTransaction';
import { EditorDocumentSession } from '../views/editorDocumentSession';
import { FileSystemHelper } from '../helpers/fileSystemHelper';
import { AgentError, boundedText, etagOf, OUTPUT_LIMITS } from './contracts';
import { AgentJobRegistry, AgentJobSnapshot } from './jobs';
import { OperationCoordinator } from './operationCoordinator';
import { PlanRegistry } from './planRegistry';
import { TargetResolver, TargetRequest } from './targetResolver';

export interface DiagnosticsScanRequest {
  rootId?: string;
  selectedPaths?: string[];
  changedPaths?: string[];
  runSdk?: boolean;
  checkStructure?: boolean;
  localizations?: boolean;
  testKinds?: ('normalization' | 'correlation-unit' | 'integration')[];
  testPaths?: string[];
  exactTestSelection?: boolean;
}

export interface MetadataMergePreviewRequest extends TargetRequest {
  /** Explicit metainfo.yaml paths (relative); omit to auto-discover conflicted files. */
  paths?: string[];
}

export interface MetadataMergeFilePlan {
  file: string;
  etag: string;
  blocks: number;
  ambiguities: { key: string; mappings: { id: string; name: string }[] }[];
  issues: string[];
  after?: ReturnType<typeof boundedText>;
}

/**
 * Legacy repository diagnostics, SDK baselines, downstream input migration
 * and git metadata conflict resolution
 * (xp_diagnostics_scan / xp_baseline_capture / xp_input_migration_preview /
 * apply / xp_metadata_merge_preview / apply).
 *
 * The scan is the legacy `RepositoryDiagnostics` with explicit defaults -
 * a wider inventory than the targeted changes_check, never a replacement
 * for it. Baseline/migration is the producer→consumer scenario-input
 * migration, not a Git merge. Metadata merge only resolves metainfo
 * conflict markers; saving and staging stay separate operations.
 */
export class DiagnosticsService {
  private readonly savedMetadata = new Map<string, { rootId: string; generation: number; etag: string }>();

  constructor(
    private readonly config: Configuration,
    private readonly resolver: TargetResolver,
    private readonly jobs: AgentJobRegistry,
    private readonly plans: PlanRegistry,
    private readonly coordinator: OperationCoordinator
  ) {}

  /** Legacy scan job: findings, replays, impact, localization inspections, reportPath. */
  public scan(request: DiagnosticsScanRequest): { jobId: string; state: AgentJobSnapshot['state'] } {
    this.coordinator.assertAcceptingRequests();
    // Paths are KB-root relative (TOOLS.md). Resolve them up front: a path resolved against the
    // extension host cwd silently selected nothing, and an escape must be an error, not a no-op.
    const absolute = (paths: string[] | undefined, mustExist: boolean) => paths?.map(file => (mustExist
      ? this.resolver.resolveExisting({ path: file, rootId: request.rootId })
      : this.resolver.resolveForCreation({ path: file, rootId: request.rootId })).absolutePath);
    const selectedPaths = absolute(request.selectedPaths, true);
    const changedPaths = absolute(request.changedPaths, false); // may name deleted files
    const testPaths = absolute(request.testPaths, true);
    const job = this.jobs.start('xp_diagnostics_scan', 'Repository diagnostics scan', async (handle) => {
      handle.update({ state: 'running', progress: { phase: 'inventory' } });
      const root = this.resolver.resolveRoot(request.rootId);
      const service = new RepositoryDiagnostics(this.config, root.rootPath);
      const options: DiagnosticRunOptions = {
        ...(selectedPaths ? { selectedPaths } : {}),
        ...(changedPaths ? { changedPaths } : {}),
        ...(request.runSdk !== undefined ? { runSdk: request.runSdk } : {}),
        ...(request.checkStructure !== undefined ? { checkStructure: request.checkStructure } : {}),
        ...(request.localizations !== undefined ? { localizations: request.localizations } : {}),
        ...(request.testKinds ? { testKinds: request.testKinds } : {}),
        ...(testPaths ? { testPaths } : {}),
        ...(request.exactTestSelection !== undefined ? { exactTestSelection: request.exactTestSelection } : {}),
        onProgress: (message) => handle.update({ progress: { phase: 'scan', message } })
      };
      const report: RepositoryDiagnosticReport = await service.scan(options, handle.token);
      return this.reportDto(root.rootPath, report);
    });
    return { jobId: job.jobId, state: job.snapshot().state };
  }

  /** Captures the full producer events baseline before changes. */
  public baselineCapture(request: { rootId?: string; paths: string[] }): { jobId: string; state: AgentJobSnapshot['state'] } {
    this.coordinator.assertAcceptingRequests();
    if (!request.paths || request.paths.length === 0) {
      throw new AgentError('INVALID_ARGUMENT', 'paths are required for the baseline capture.');
    }
    // KB-root relative like xp_diagnostics_scan; an escape is refused before any job starts.
    const paths = request.paths.map((relative) => this.resolver.resolveExisting({ path: relative, rootId: request.rootId }).absolutePath);
    const job = this.jobs.start('xp_baseline_capture', 'Capture SDK baseline', async (handle) => {
      handle.update({ state: 'running', progress: { phase: 'baseline' } });
      const root = this.resolver.resolveRoot(request.rootId);
      const service = new RepositoryDiagnostics(this.config, root.rootPath);
      const baselinePath = await service.captureBaseline(
        paths,
        handle.token,
        (message) => handle.update({ progress: { phase: 'baseline', message } })
      );
      return { baselinePath, rootId: root.rootId };
    });
    return { jobId: job.jobId, state: job.snapshot().state };
  }

  /**
   * Input migration preview: scans current producer outputs, compares with
   * the stored baseline and builds the verified plan (conflictPlan seam).
   */
  public inputMigrationPreview(request: { rootId?: string; paths: string[] }): { jobId: string; state: AgentJobSnapshot['state'] } {
    this.coordinator.assertAcceptingRequests();
    const paths = (request.paths ?? []).map((relative) => this.resolver.resolveExisting({ path: relative, rootId: request.rootId }).absolutePath);
    const job = this.jobs.start('xp_input_migration_preview', 'Preview downstream input migration', async (handle) => {
      handle.update({ state: 'running', progress: { phase: 'scan' } });
      const root = this.resolver.resolveRoot(request.rootId);
      const service = new RepositoryDiagnostics(this.config, root.rootPath);
      // The preview requires a fresh completed scan of the same selection.
      await service.scan(
        {
          selectedPaths: paths,
          runSdk: true,
          localizations: false,
          onProgress: (message) => handle.update({ progress: { phase: 'scan', message } })
        },
        handle.token
      );
      handle.update({ progress: { phase: 'plan' } });
      const { plan, validation } = await service.previewConflicts(handle.token);
      if (handle.token.isCancellationRequested) throw new AgentError('CANCELLED', 'Input migration preview was cancelled.');
      const planId = this.plans.register(plan, { kind: 'input-migration', rootId: root.rootId });
      return {
        planId,
        rootId: root.rootId,
        changes: plan.changes.map((change) => ({
          path: toRelative(root.rootPath, change.path),
          kind: change.kind,
          diff: change.diff
        })),
        diagnostics: plan.diagnostics,
        validation: { pass: validation.pass, ...(validation.messages ? { messages: validation.messages } : {}) }
      };
    });
    return { jobId: job.jobId, state: job.snapshot().state };
  }

  /** Applies a verified migration plan (conflictTransaction, all-or-rollback). */
  public async inputMigrationApply(request: { planId: string; rootId?: string }): Promise<Record<string, unknown>> {
    this.coordinator.assertAcceptingRequests();
    const root = this.resolver.resolveRoot(request.rootId);
    const registered = this.plans.acquire<{ changes: unknown[] }>(request.planId, { rootId: root.rootId, kind: 'input-migration' });
    try {
    const service = new RepositoryDiagnostics(this.config, root.rootPath);
    const result = await service.apply(
      registered.plan as Parameters<RepositoryDiagnostics['apply']>[0],
      this.coordinator.token()
    );
    this.plans.consume(request.planId);
    return {
      applied: result.applied,
      journalPath: result.journalPath,
      validation: { pass: result.validation.pass, ...(result.validation.messages ? { messages: result.validation.messages } : {}) }
    };
    } finally { registered.release(); }
  }

  /** Metadata conflict plan; choices resolve ambiguities. */
  public async metadataMergePreview(request: MetadataMergePreviewRequest): Promise<{
    rootId: string;
    planId: string;
    files: MetadataMergeFilePlan[];
  }> {
    this.coordinator.assertAcceptingRequests();
    const root = this.resolver.resolveRoot(request.rootId);
    const files = request.paths && request.paths.length > 0
      ? request.paths.map((relative) => this.resolver.resolveExisting({path: relative, rootId: root.rootId}).absolutePath)
      : await this.discoverConflictedMetadata(root.rootPath);
    if (files.length === 0) {
      throw new AgentError('INVALID_ARGUMENT', 'No metainfo.yaml files with conflict markers found.');
    }

    const filePlans: (MetadataMergeFilePlan & { absolutePath: string; before: string })[] = [];
    for (const file of files.slice(0, OUTPUT_LIMITS.pageMax)) {
      if (!/^metainfo\.ya?ml$/i.test(path.basename(file))) {
        throw new AgentError('INVALID_ARGUMENT', 'Only metainfo.yaml and metainfo.yml can be merged.');
      }
      const before = await FileSystemHelper.readContentFile(file);
      const plan: MetadataMergePlan = planMetadataMerge(before, {});
      if (plan.issues.length > 0 || !plan.after) {
        filePlans.push({
          file: toRelative(root.rootPath, file),
          absolutePath: file,
          before,
          etag: etagOf(Buffer.from(before, 'utf8')),
          blocks: plan.blocks,
          ambiguities: plan.ambiguities,
          issues: plan.issues
        });
        continue;
      }
      filePlans.push({
        file: toRelative(root.rootPath, file),
        absolutePath: file,
        before,
        etag: etagOf(Buffer.from(before, 'utf8')),
        blocks: plan.blocks,
        ambiguities: plan.ambiguities,
        issues: plan.issues,
        after: boundedText(plan.after, OUTPUT_LIMITS.fileChars)
      });
    }
    const planId = this.plans.register(filePlans, { kind: 'metadata-merge', rootId: root.rootId });
    return {
      rootId: root.rootId,
      planId,
      files: filePlans.map(({ file, etag, blocks, ambiguities, issues, after }) => ({
        file, etag, blocks, ambiguities, issues, ...(after ? { after } : {})
      }))
    };
  }

  /** Saves the resolved metadata files (CAS per file); staging stays separate. */
  public async metadataMergeApply(request: {
    planId: string;
    rootId?: string;
    /** Choices keyed by file path -> ambiguity key -> selected mapping ids. */
    choices?: Record<string, MetadataMergeChoices>;
  }): Promise<{ rootId: string; saved: string[]; unresolved: string[] }> {
    this.coordinator.assertAcceptingRequests();
    const root = this.resolver.resolveRoot(request.rootId);
    const registered = this.plans.acquire<(MetadataMergeFilePlan & { absolutePath: string; before: string })[]>(
      request.planId,
      { rootId: root.rootId, kind: 'metadata-merge' }
    );
    try {
    const saved: string[] = [];
    const unresolved: string[] = [];
    const writes: ContentFileSetWrite[] = [];
    const generation = this.coordinator.currentGeneration();
    for (const filePlan of registered.plan) {
      const current = await FileSystemHelper.readContentFile(filePlan.absolutePath).catch(() => undefined);
      if (current === undefined || etagOf(Buffer.from(current, 'utf8')) !== filePlan.etag) {
        throw new AgentError('CONTENT_CONFLICT', `The file changed since the preview: ${filePlan.file}`);
      }
      const choices = request.choices?.[filePlan.file] ?? {};
      const plan = planMetadataMerge(filePlan.before, choices);
      if (!plan.after) {
        unresolved.push(filePlan.file);
        continue;
      }
      this.coordinator.assertAcceptingRequests();
      writes.push({file: filePlan.absolutePath, content: plan.after, expectedBytes: Buffer.from(filePlan.before, 'utf8')});
      saved.push(filePlan.file);
    }
    if (writes.length) {
      await publishContentFileSet({
        root: root.rootPath,
        writes,
        assertCanReplace: () => {
          this.coordinator.assertAcceptingRequests();
          if (this.coordinator.currentGeneration() !== generation)
            throw new AgentError('STALE_PLAN', 'The workspace changed during the merge.');
          for (const {file} of writes) {
            FileSystemHelper.assertNoDirtyDocuments(file);
            if (EditorDocumentSession.findBlockingContentEditor(path.dirname(file)))
              throw new AgentError('DIRTY_DOCUMENT', 'Save the open form before merging metadata.');
          }
        }
      });
      for (const {file, content} of writes) {
        this.savedMetadata.set(file, {rootId: root.rootId, generation, etag: etagOf(Buffer.from(content as string, 'utf8'))});
      }
    }
    this.plans.consume(request.planId);
    return { rootId: root.rootId, saved, unresolved };
    } finally { registered.release(); }
  }

  /** Stages only the saved merged files in Git. */
  public async metadataMergeStage(request: { planId?: string; rootId?: string; files: string[] }): Promise<{ staged: string[]; failed: { file: string; message: string }[] }> {
    this.coordinator.assertAcceptingRequests();
    const root = this.resolver.resolveRoot(request.rootId);
    const generation = this.coordinator.currentGeneration();
    const targets: MergedMetadataStageTarget[] = [];
    for (const relative of request.files) {
      const file = this.resolver.resolveExisting({path: relative, rootId: root.rootId}).absolutePath;
      const saved = this.savedMetadata.get(file);
      if (!saved || saved.rootId !== root.rootId || saved.generation !== generation) {
        throw new AgentError('STALE_PLAN', 'The requested file has no saved merge in this session.');
      }
      const after = await FileSystemHelper.readContentFile(file);
      if (etagOf(Buffer.from(after, 'utf8')) !== saved.etag) {
        throw new AgentError('CONTENT_CONFLICT', 'Metadata changed after the saved merge.');
      }
      FileSystemHelper.assertNoDirtyDocuments(file);
      targets.push({ file, after });
    }
    const result = await stageMergedMetadata(targets, root.rootPath, () => {}, () =>
      this.coordinator.currentGeneration() === generation && !this.coordinator.token()?.isCancellationRequested);
    for (const staged of result.staged) this.savedMetadata.delete(staged);
    return { staged: result.staged, failed: result.failed };
  }

  private async discoverConflictedMetadata(rootPath: string): Promise<string[]> {
    const changes = await readGitChanges(rootPath);
    const conflicted = changes
      .map((change) => change.path)
      .filter((file) => /^metainfo\.ya?ml$/i.test(path.basename(file)));
    const withMarkers: string[] = [];
    for (const file of conflicted.slice(0, OUTPUT_LIMITS.pageMax)) {
      try {
        const content = await FileSystemHelper.readContentFile(file);
        if (content.includes('<<<<<<<')) {
          withMarkers.push(file);
        }
      } catch {
        // Unreadable files are skipped; the scan reports them separately.
      }
    }
    return withMarkers;
  }

  private reportDto(rootPath: string, report: RepositoryDiagnosticReport): Record<string, unknown> {
    return {
      root: toRelative(rootPath, report.root),
      created: report.created,
      inventory: report.inventory,
      selectedTests: report.selectedTests,
      checkedRules: report.checkedRules,
      completedTests: report.completedTests,
      completed: report.completed,
      sdkRequested: report.sdkRequested,
      ...(report.sdkExecuted !== undefined ? { sdkExecuted: report.sdkExecuted } : {}),
      partialSdkSelection: report.partialSdkSelection,
      ...(report.testKinds ? { testKinds: report.testKinds } : {}),
      deferredUnknownTests: report.deferredUnknownTests,
      findings: report.findings.slice(0, OUTPUT_LIMITS.pageMax).map((finding) => ({
        code: finding.code,
        severity: finding.severity,
        path: toRelative(rootPath, finding.path),
        ...(finding.line !== undefined ? { line: finding.line } : {}),
        message: finding.message
      })),
      findingsTruncated: report.findings.length > OUTPUT_LIMITS.pageMax,
      replays: report.replays.slice(0, OUTPUT_LIMITS.pageMax).map((replay) => ({
        rulePath: toRelative(rootPath, replay.rulePath),
        testPath: toRelative(rootPath, replay.testPath),
        kind: replay.kind,
        status: replay.status
      })),
      localizations: report.localizations.slice(0, OUTPUT_LIMITS.pageMax).map((entry) => ({
        rulePath: toRelative(rootPath, entry.rulePath)
      })),
      impact: report.impact.slice(0, OUTPUT_LIMITS.pageMax),
      reportPath: report.reportPath
    };
  }
}

function toRelative(rootPath: string, candidate: string): string {
  return path.relative(path.resolve(rootPath), path.resolve(candidate)).split(path.sep).join('/');
}
