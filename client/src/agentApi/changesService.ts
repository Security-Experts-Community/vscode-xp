import { reportedStatus } from '../models/tests/aggregateHash';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import * as vscode from 'vscode';

import { Configuration } from '../models/configuration';
import { changedContentItems, ChangedContentItem } from '../models/diagnostics/changedContent';
import { attachContentChangeReview, buildContentChangeFileDiff, ContentChangeReader, ContentChangeReview } from '../models/diagnostics/contentChangeReview';
import { runContentChangeTests, ContentChangeRunResult } from '../models/diagnostics/contentChangeTestRun';
import { readGitChangeSnapshot, readGitHeadSource, GitChange, GitChangeSnapshot } from '../models/diagnostics/gitChanges';
import { readGitLocalComparison, savedIdentity } from '../models/diagnostics/gitLocalComparison';
import { readGitBranchComparison, readGitBranchTree, readGitComparisonSource, readGitComparisonSources, materializeGitBranchSource,
  assertGitBranchComparisonCurrent, BranchComparisonSnapshot } from '../models/diagnostics/gitBranchComparison';
import { createDiagnosticConfiguration, diagnosticOutputDirectory } from '../models/diagnostics/diagnosticsConfiguration';
import { inventoryContentPreviewOwners } from '../models/diagnostics/changedContentPreview';
import { inventoryRepository, IndexedTestKind } from '../models/diagnostics/repositoryIndex';
import { scopeReviewChanges, inventoryBranchPreviewOwners } from '../models/diagnostics/branchReviewInventory';
import { ContentRelationKind, ContentRelationItem, isContentRelationsSourcePath } from '../models/contentRelations';
import { AgentRelationsIndex } from './agentRelationsIndex';
import { createOutputRuntime } from '../models/runtime/configurationRuntime';
import { TestResultRecord, TestResultsStore } from '../models/tests/testResultsStore';
import { AgentError, OUTPUT_LIMITS } from './contracts';
import { AgentJobHandle, AgentJobRegistry, AgentJobSnapshot } from './jobs';
import { OperationCoordinator } from './operationCoordinator';
import { TargetResolver, TargetRequest } from './targetResolver';
import { WorkspaceIdentity } from './workspaceIdentity';

export type ChangesScope = 'uncommitted' | 'local-mr' | 'branch';

export interface ChangedItemDto {
  id: string;
  relativePath: string;
  name: string;
  kind: string;
  status: ChangedContentItem['status'];
  meaningful: boolean;
  files: { path: string; category: string; status: string; meaningful: boolean; problem?: string; ignoredReason?: string }[];
}

export interface ChangesDiscoverRequest {
  scope: ChangesScope;
  /** MR/branch target ref, e.g. 'origin/master'. */
  targetRef?: string;
  /** Branch-mode source ref; defaults to current HEAD for local comparison. */
  sourceRef?: string;
  rootId?: string;
}

export interface ChangesDiscoverResult {
  rootId: string;
  scope: ChangesScope;
  fingerprint: string;
  headRevision?: string;
  items: ChangedItemDto[];
  ignoredItems: number;
  warnings: string[];
  completed: boolean;
}

export interface ChangesDiffRequest extends TargetRequest {
  scope?: ChangesScope;
  targetRef?: string;
  sourceRef?: string;
  /** Diff the HEAD version of this file against the saved file on disk. */
  file: string;
  context?: number;
}

export interface ChangesCheckRequest {
  rootId?: string;
  /**
   * The change set to check, as in xp_changes_discover (default 'uncommitted'). 'local-mr' tests the
   * saved working tree against the merge base with targetRef; 'branch' tests an immutable snapshot
   * of sourceRef (default HEAD) against targetRef, like Check MR in the UI.
   */
  scope?: ChangesScope;
  targetRef?: string;
  sourceRef?: string;
  mode: 'own' | 'using';
  /** Owner ids (from xp_changes_discover) or relative source paths to check. */
  ids?: string[];
  paths?: string[];
  structure?: boolean;
  unit?: boolean;
  integration?: boolean;
  /** Fingerprint from xp_changes_discover; mismatch aborts with WORKSPACE_CHANGED. */
  fingerprint?: string;
}

export interface RelationsMatchDto {
  path: string;
  name: string;
  id: string;
  confidence: string;
  origin?: string;
  direct: boolean;
  chain: string[];
  evidence: { path: string; line: number; text: string; kind: string }[];
}

export interface RelationsFindRequest extends TargetRequest {
  kind?: ContentRelationKind;
  /** Use open dirty buffers as source overrides for exploration only. */
  useDirtyOverride?: boolean;
}

export interface RelationsFindResult {
  rootId: string;
  selected: { kind: ContentRelationKind; path: string; name: string; id: string }[];
  correlations: RelationsMatchDto[];
  testOwners?: RelationsMatchDto[];
  warnings: string[];
  completed: boolean;
}

/**
 * Changed-content discovery, semantic diff, own/using checks and relations
 * (xp_changes_discover / xp_changes_diff /
 * xp_changes_check / xp_relations_find).
 *
 * Reuses the production seams: git snapshots with fingerprints, the
 * changed-content owner aggregation, semantic review (format-only and
 * relations-only diffs are ignored reasons, not "no changes"), the
 * owner-scoped inventory and `runContentChangeTests` with its membership
 * admission. Opening a list or a diff never runs the SDK.
 */
export class ChangesService implements vscode.Disposable {
  private readonly relationsReader: AgentRelationsIndex;

  public dispose(): void {
    this.relationsReader.dispose();
  }

  public invalidateRelations(): void {
    this.relationsReader.clear();
  }

  constructor(
    private readonly config: Configuration,
    private readonly identity: WorkspaceIdentity,
    private readonly resolver: TargetResolver,
    private readonly jobs: AgentJobRegistry,
    private readonly coordinator: OperationCoordinator
  ) {
    this.relationsReader = new AgentRelationsIndex(() => config.getContentRevision());
  }

  /** Git-first change set with semantic review; no SDK, no graph build. */
  public async discover(request: ChangesDiscoverRequest): Promise<ChangesDiscoverResult> {
    this.coordinator.assertAcceptingRequests();
    const root = this.resolver.resolveRoot(request.rootId);
    const collected = await this.collectChanges(root.rootPath, request);
    const dto: ChangedItemDto[] = collected.review.items.slice(0, OUTPUT_LIMITS.pageMax).map((item) => ({
      id: item.id,
      relativePath: toRelative(root.rootPath, item.sourcePath),
      name: item.name,
      kind: item.kind,
      status: item.status,
      meaningful: item.meaningful,
      files: item.files.map((file) => ({
        path: file.path,
        category: file.category,
        status: file.status,
        meaningful: file.meaningful,
        ...(file.problem ? { problem: file.problem } : {}),
        ...(file.ignoredReason ? { ignoredReason: file.ignoredReason } : {})
      }))
    }));
    return {
      rootId: root.rootId,
      scope: request.scope,
      fingerprint: collected.fingerprint,
      ...(collected.headRevision ? { headRevision: collected.headRevision } : {}),
      items: dto,
      ignoredItems: collected.review.ignoredItems,
      warnings: collected.review.warnings,
      completed: collected.review.completed
    };
  }

  /** Structured diff of one file: HEAD (or merge-base) version vs saved disk version. */
  public async diff(request: ChangesDiffRequest): Promise<ReturnType<typeof buildContentChangeFileDiff> & { path: string; rootId: string }> {
    this.coordinator.assertAcceptingRequests();
    const resolved = this.resolver.resolveForCreation({ path: request.file, rootId: request.rootId });
    const root = resolved.root.rootPath;
    let before: string | undefined, after: string | undefined;
    if (request.scope === 'branch' || request.scope === 'local-mr') {
      if (!request.targetRef) throw new AgentError('INVALID_ARGUMENT', 'targetRef is required for comparison diff.');
      const snapshot = request.scope === 'branch' ? await readGitBranchComparison(root, request.sourceRef ?? 'HEAD', request.targetRef)
        : (await readGitLocalComparison(root, request.targetRef)).branch;
      const prior = snapshot.changes.find(change => path.relative(change.path, resolved.absolutePath) === '')?.previousPath ?? resolved.absolutePath;
      before = await readGitComparisonSource(root, snapshot, prior, 'base');
      after = request.scope === 'branch' ? await readGitComparisonSource(root, snapshot, resolved.absolutePath, 'source') : await readDiffSide(resolved.absolutePath);
    } else {
      after = await readDiffSide(resolved.absolutePath);
      before = await readGitHeadSource(root, resolved.absolutePath);
    }
    // Both sides are compared whole; the diff builder itself reports truncated/too-large. Silently
    // cutting only the working side at 128K used to show its whole tail as deleted.
    if ([before, after].some(side => side !== undefined && side.length > DIFF_SIDE_LIMIT))
      return { lines: [], hunks: [], added: 0, removed: 0, truncated: true, problem: 'too-large',
        path: resolved.relativePath, rootId: resolved.root.rootId };
    const diff = buildContentChangeFileDiff(before, after, {
      context: request.context,
      maxLines: OUTPUT_LIMITS.pageMax
    });
    return { ...diff, path: resolved.relativePath, rootId: resolved.root.rootId };
  }

  /** Starts the own/using check job (structure + selected test kinds). */
  public async check(request: ChangesCheckRequest): Promise<{ jobId: string; state: AgentJobSnapshot['state'] }> {
    this.coordinator.assertAcceptingRequests();
    const root = this.resolver.resolveRoot(request.rootId);
    const testKinds: IndexedTestKind[] = [
      ...(request.unit ? (['normalization', 'correlation-unit'] as IndexedTestKind[]) : []),
      ...(request.integration ? (['integration'] as IndexedTestKind[]) : [])
    ];
    if (!request.structure && testKinds.length === 0) {
      throw new AgentError('INVALID_ARGUMENT', 'Select at least one check: structure, unit or integration.');
    }
    if ((request.scope === 'local-mr' || request.scope === 'branch') && !request.targetRef) {
      throw new AgentError('INVALID_ARGUMENT', `A targetRef is required for scope '${request.scope}'.`);
    }
    if (request.sourceRef !== undefined && request.scope !== 'branch') {
      throw new AgentError('INVALID_ARGUMENT', 'sourceRef applies to scope branch only.');
    }

    const job = this.jobs.start(
      'xp_changes_check',
      `Check changed content (${request.mode})`,
      async (handle) => this.runCheckJob(handle, root.rootPath, root.rootId, request, testKinds)
    );
    return { jobId: job.jobId, state: job.snapshot().state };
  }

  /** Relations evidence graph; a different question than affected tests. */
  public async relations(request: RelationsFindRequest): Promise<RelationsFindResult> {
    this.coordinator.assertAcceptingRequests();
    const resolved = this.resolver.resolveExisting(request);
    const root = resolved.root.rootPath;
    const token = this.coordinator.token();
    const snapshot = await this.relationsReader.read(root, token,
      request.useDirtyOverride ? () => collectDirtyOverrides(root) : undefined);
    this.coordinator.assertAcceptingRequests();
    const kind: ContentRelationKind = request.kind ?? inferRelationKind(resolved.absolutePath);
    snapshot.assertCurrent();
    const found = snapshot.index.findConsumers({ kind, path: resolved.absolutePath }, token);
    snapshot.assertCurrent();
    const mapMatch = (match: { item: ContentRelationItem; confidence: string; origin?: string; direct: boolean; chain: ContentRelationItem[]; evidence: { path: string; line: number; text: string; kind: string }[] }): RelationsMatchDto => ({
      path: toRelative(resolved.root.rootPath, match.item.path),
      name: match.item.name,
      id: match.item.id,
      confidence: match.confidence,
      ...(match.origin ? { origin: match.origin } : {}),
      direct: match.direct,
      chain: match.chain.map((item) => item.id || item.name),
      evidence: match.evidence
    });
    return {
      rootId: resolved.root.rootId,
      selected: found.selected.map((item) => ({
        kind: item.kind,
        path: toRelative(resolved.root.rootPath, item.path),
        name: item.name,
        id: item.id
      })),
      correlations: found.correlations.map(mapMatch),
      ...(found.testOwners ? { testOwners: found.testOwners.map(mapMatch) } : {}),
      warnings: found.warnings,
      completed: found.completed
    };
  }

  private async runCheckJob(
    handle: AgentJobHandle,
    rootPath: string,
    rootId: string,
    request: ChangesCheckRequest,
    testKinds: IndexedTestKind[]
  ): Promise<Record<string, unknown>> {
    const startedAt = Date.now();
    handle.update({ state: 'running', progress: { phase: 'inventory' } });

    // The same change set as xp_changes_discover: ids and fingerprints of a local-mr/branch discovery
    // used to be checked against uncommitted changes and silently matched nothing.
    const scope: ChangesScope = request.scope ?? 'uncommitted';
    const discovery: ChangesDiscoverRequest = { scope, targetRef: request.targetRef, sourceRef: request.sourceRef, rootId };
    const collected = await this.collectChanges(rootPath, discovery);
    if (request.fingerprint !== undefined && request.fingerprint !== collected.fingerprint) {
      throw new AgentError('WORKSPACE_CHANGED', 'The git change set changed since discovery; re-run xp_changes_discover.');
    }
    let items = collected.review.items;
    if (request.ids && request.ids.length > 0) {
      const wanted = new Set(request.ids);
      items = items.filter((item) => wanted.has(item.id));
    } else if (request.paths && request.paths.length > 0) {
      const wanted = new Set(request.paths.map((relative) => path.resolve(rootPath, relative).toLowerCase()));
      items = items.filter((item) => wanted.has(path.resolve(item.sourcePath).toLowerCase()));
    } else {
      items = items.filter((item) => item.meaningful && item.exists);
    }
    if (items.length === 0) {
      return { rootId, scope, checkedContent: 0, records: [], counts: {}, warnings: ['No changed items matched the request.'] };
    }

    // Branch scope runs on a materialized source snapshot with its own output and result store; local
    // scopes run on the saved working tree.
    let executionRoot = rootPath, executionConfig = this.config, release: (() => Promise<void>) | undefined;
    if (scope === 'branch') {
      handle.update({ progress: { phase: 'snapshot' } });
      // In the configured XP output like the UI's Check MR snapshot (not the VS Code profile on C:).
      const lease = await createOutputRuntime(this.config, 'git-snapshot', { prefix: 'mcp-mr-' });
      const output = diagnosticOutputDirectory(this.config, rootPath, 'mcp-mr-tests', String(Date.now()));
      // The snapshot, its result store and its private output exist for this job only (the
      // records are returned in the result); leave nothing behind, like the UI's releaseSnapshot.
      release = async () => {
        try { if (executionConfig !== this.config) TestResultsStore.get(executionConfig).clear(executionRoot); } catch { /* best effort */ }
        await lease.release(true);
        await fs.promises.rm(output, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
        await fs.promises.rmdir(path.dirname(output)).catch(() => undefined);
      };
      try {
        const destination = path.join(lease.directory, 'source');
        await fs.promises.mkdir(destination);
        await materializeGitBranchSource(rootPath, collected.branch, destination, handle.token);
        await assertGitBranchComparisonCurrent(rootPath, collected.branch);
        executionRoot = destination;
        executionConfig = createDiagnosticConfiguration(this.config, destination, output, handle.token);
      } catch (error) { await release(); throw error; }
      const toExecution = (file: string) => path.join(executionRoot, path.relative(rootPath, file));
      items = items.map((item) => ({ ...item, sourcePath: toExecution(item.sourcePath), paths: item.paths.map(toExecution),
        previousPath: item.previousPath ? toExecution(item.previousPath) : undefined }));
    }
    try {
      return await this.runCheckOn(handle, { rootPath, rootId, scope, discovery, collected, executionRoot, executionConfig, items, request, testKinds, startedAt });
    } finally { await release?.(); }
  }

  private async runCheckOn(handle: AgentJobHandle, context: {
    rootPath: string; rootId: string; scope: ChangesScope; discovery: ChangesDiscoverRequest;
    collected: Awaited<ReturnType<ChangesService['collectChanges']>>; executionRoot: string; executionConfig: Configuration;
    items: ChangedContentItem[]; request: ChangesCheckRequest; testKinds: IndexedTestKind[]; startedAt: number;
  }): Promise<Record<string, unknown>> {
    const { rootPath, rootId, scope, discovery, collected, executionRoot, executionConfig, items, request, testKinds, startedAt } = context;
    const original = (file: string) => path.join(rootPath, path.relative(executionRoot, file));
    // "using" compares with the previous source: HEAD for uncommitted, the merge base for MR scopes.
    const previous = collected.branch && request.mode === 'using' ? await readGitComparisonSources(rootPath, collected.branch,
      items.map((item) => original(item.previousPath || item.sourcePath)), 'base', handle.token) : undefined;
    const readPreviousSource = previous ? async (current: string, previousPath?: string) => {
      const wanted = path.resolve(original(previousPath || current)).toLowerCase();
      const entry = [...previous.entries()].find(([file]) => path.resolve(file).toLowerCase() === wanted);
      const value = entry?.[1];
      if (value instanceof Error) throw value;
      return value;
    } : undefined;
    const ownerPaths = items.filter((item) => item.exists).map((item) => item.sourcePath);
    const inventory = await inventoryRepository(executionRoot, handle.token, undefined, {
      mode: request.mode === 'using' && testKinds.length > 0 ? 'affected-catalog' : request.structure ? 'owner-content' : 'owner-tests',
      ownerPaths,
      testKinds
    });
    handle.addTiming('inventory', Date.now() - startedAt);
    handle.update({ progress: { phase: 'tests', total: inventory.tests.length, completed: 0, unit: 'test' } });

    const run: ContentChangeRunResult = await runContentChangeTests(
      executionConfig,
      inventory,
      items,
      request.mode,
      'all',
      handle.token,
      (progress) =>
        handle.update({
          progress: {
            phase: progress.phase,
            message: progress.message,
            ...(progress.completed !== undefined ? { completed: progress.completed } : {}),
            ...(progress.total !== undefined ? { total: progress.total } : {})
          }
        }),
      { checkStructure: request.structure, ...(testKinds.length ? { testKinds } : {}), ...(readPreviousSource ? { readPreviousSource } : {}) },
      collected.branch ? undefined : collected.headRevision
    );
    handle.addTiming('replay', Date.now() - startedAt);
    // Results belong to the change set they were computed for: a commit, checkout or (local scopes)
    // an edit during the run makes them stale, as the UI's final revision fence does.
    if (!run.cancelled && (await this.collectChanges(rootPath, discovery)).fingerprint !== collected.fingerprint)
      throw new AgentError('WORKSPACE_CHANGED', 'The change set changed during the check; results were discarded. Re-run xp_changes_discover.');

    return {
      rootId,
      scope,
      mode: request.mode,
      checkedContent: run.checkedContent,
      counts: {
        matchedSources: Object.keys(run.matchedSources).length,
        skipped: run.skipped,
        unknown: run.unknown,
        tests: run.records.length
      },
      warnings: run.warnings,
      cancelled: run.cancelled,
      findings: run.findings.slice(0, OUTPUT_LIMITS.pageMax).map((finding) => ({
        code: finding.code,
        severity: finding.severity,
        path: toRelative(executionRoot, finding.path),
        ...(finding.line !== undefined ? { line: finding.line } : {}),
        message: finding.message
      })),
      records: run.records.map((record) => testRecordDto(executionRoot, record))
    };
  }

  /** One collection pass shared by discover and check. */
  private async collectChanges(
    rootPath: string,
    request: ChangesDiscoverRequest
  ): Promise<{
    changes: GitChange[];
    headFiles: ReadonlySet<string>;
    fingerprint: string;
    headRevision?: string;
    review: ContentChangeReview;
    /** The comparison of MR scopes (merge base, source/target commits). */
    branch?: BranchComparisonSnapshot;
  }> {
    if (request.scope === 'local-mr' || request.scope === 'branch') {
      const sourceRef = request.scope === 'branch' ? (request.sourceRef ?? 'HEAD') : 'HEAD';
      const targetRef = request.targetRef;
      if (!targetRef) {
        throw new AgentError('INVALID_ARGUMENT', `A targetRef is required for scope '${request.scope}'.`);
      }
      if (request.scope === 'local-mr') {
        // Saved local bytes vs the target/HEAD merge base; no checkout.
        const snapshot = await readGitLocalComparison(rootPath, targetRef);
        return { ...await this.reviewChanges(rootPath, snapshot.changes, snapshot.branch.headFiles, snapshot.fingerprint, snapshot.branch.mergeBase),
          branch: snapshot.branch };
      }
      const snapshot = await readGitBranchComparison(rootPath, sourceRef, targetRef);
      return { ...await this.reviewChanges(rootPath, snapshot.changes, snapshot.headFiles, snapshot.fingerprint, snapshot.mergeBase, snapshot),
        branch: snapshot };
    }
    const snapshot: GitChangeSnapshot = await readGitChangeSnapshot(rootPath, { includeHeadFiles: true });
    // Porcelain status and index are stable across edits of an already-dirty file.
    // Reuse the local MR byte fence for this scope, limited to changed content.
    const scoped = scopeReviewChanges(rootPath, snapshot.changes);
    const digest = async () => {
      const root = {gitRoot: rootPath, contentRoot: rootPath, sourceCommit: snapshot.headRevision ?? ''};
      const hash = createHash('sha256').update(snapshot.fingerprint);
      for (const change of scoped) {
        const identity = await savedIdentity(change.path, root, this.coordinator.token());
        hash.update(JSON.stringify([change.path, identity]));
      }
      return hash.digest('hex');
    };
    const exact = await digest();
    const reviewed = await this.reviewChanges(rootPath, snapshot.changes, snapshot.headFiles, exact, snapshot.headRevision);
    if (await digest() !== exact) throw new AgentError('WORKSPACE_CHANGED', 'Saved content changed during discovery.');
    return reviewed;
  }

  private async reviewChanges(
    rootPath: string,
    changes: GitChange[],
    headFiles: ReadonlySet<string>,
    fingerprint: string,
    headRevision: string | undefined,
    branch?: BranchComparisonSnapshot
  ): Promise<{ changes: GitChange[]; headFiles: ReadonlySet<string>; fingerprint: string; headRevision?: string; review: ContentChangeReview }> {
    const scoped = scopeReviewChanges(rootPath, changes);
    const preview = branch ? inventoryBranchPreviewOwners(rootPath, await readGitBranchTree(rootPath, branch), scoped) : await inventoryContentPreviewOwners(
      rootPath,
      scoped.map((change) => change.path)
    );
    const items = changedContentItems(preview, scoped, headFiles);
    const readBefore: ContentChangeReader = async (absolutePath) =>
      headRevision ? await readGitHeadSource(rootPath, absolutePath, headRevision) : undefined;
    const readAfter: ContentChangeReader = async (absolutePath) => branch ? readGitComparisonSource(rootPath, branch, absolutePath) : readWhole(absolutePath); // whole, like the HEAD side
    const review = await attachContentChangeReview(rootPath, items, scoped, readBefore, readAfter, {});
    return { changes: scoped, headFiles, fingerprint, headRevision, review };
  }
}

function collectDirtyOverrides(root: string): Map<string, string> {
  const overrides = new Map<string, string>();
  for (const document of vscode.workspace.textDocuments) {
    if (document.isDirty && document.uri.scheme === 'file' && isContentRelationsSourcePath(root, document.uri.fsPath)) {
      overrides.set(document.uri.fsPath, document.getText());
    }
  }
  return overrides;
}

function inferRelationKind(absolutePath: string): ContentRelationKind {
  const extension = path.extname(absolutePath).toLowerCase();
  if (extension === '.xp') {
    return 'normalization';
  }
  if (extension === '.co') {
    return 'correlation';
  }
  if (extension === '.en') {
    return 'enrichment';
  }
  if (extension === '.agr') {
    return 'aggregation';
  }
  if (extension === '.flt') {
    return 'macro';
  }
  if (extension === '.tl') {
    return 'table';
  }
  throw new AgentError('UNSUPPORTED_CONTENT_TYPE', 'Cannot infer a content kind for the relations request.');
}

function testRecordDto(rootPath: string, record: TestResultRecord): Record<string, unknown> {
  return {
    id: record.id,
    kind: record.test.kind,
    number: record.test.number,
    status: reportedStatus(record),
    ...(reportedStatus(record) === 'warning' ? { sdkStatus: record.result.status } : {}),
    ownerPath: toRelative(rootPath, record.test.rulePath),
    testPath: toRelative(rootPath, record.test.testPath),
    presentation: record.presentation
  };
}

async function readWhole(absolutePath: string): Promise<string | undefined> {
  try { return (await fs.promises.readFile(absolutePath)).toString('utf8'); } catch { return undefined; }
}

/** Above this a side is reported as too large rather than read and diffed. */
const DIFF_SIDE_LIMIT = 4 * 1024 * 1024;

/** The saved working file, whole (or one char over the limit so the caller reports too-large). */
async function readDiffSide(absolutePath: string): Promise<string | undefined> {
  try {
    const stat = await fs.promises.stat(absolutePath);
    if (stat.size > DIFF_SIDE_LIMIT) return 'x'.repeat(DIFF_SIDE_LIMIT + 1);
    return (await fs.promises.readFile(absolutePath)).toString('utf8');
  } catch {
    return undefined;
  }
}

function toRelative(rootPath: string, candidate: string): string {
  return path.relative(path.resolve(rootPath), path.resolve(candidate)).split(path.sep).join('/');
}
