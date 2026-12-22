import * as path from 'path';

import { Configuration } from '../models/configuration';
import { diagnosticOutputDirectory } from '../models/diagnostics/diagnosticsConfiguration';
import {
  applyBatchExpectationUpdates,
  previewBatchExpectationUpdates,
  BatchExpectationCandidate,
  BatchExpectationPlan
} from '../models/tests/batchExpectationUpdates';
import { TestResultsStore } from '../models/tests/testResultsStore';
import { AgentError, OUTPUT_LIMITS } from './contracts';
import { OperationCoordinator } from './operationCoordinator';
import { PlanRegistry } from './planRegistry';
import { TargetResolver } from './targetResolver';

export interface ExpectationsPreviewRequest {
  rootId?: string;
  /** Test result record ids from xp_tests_results (latest, one per saved test). */
  resultIds: string[];
}

export interface ExpectationChangeDto {
  id: string;
  testPath: string;
  diff: string;
  fieldChanges: { field: string; before: unknown; after: unknown }[];
}

export interface ExpectationsPreviewResult {
  planId: string;
  rootId: string;
  changes: ExpectationChangeDto[];
  rejections: { id: string; testPath: string; message: string }[];
}

export interface ExpectationsApplyRequest {
  planId: string;
  /** Explicit change ids selected from the preview; never "all" implicitly. */
  selectedIds: string[];
  rootId?: string;
}

export interface ExpectationsApplyResult {
  updatedIds: string[];
  updatedFiles: string[];
  rulePaths: string[];
  journalPath: string;
}

/**
 * Batch expectation replacement
 * (xp_expectations_preview / xp_expectations_apply).
 *
 * The preview/apply seam is `batchExpectationUpdates`: only assertion
 * failures with fresh actuals become changes, raw/table/scenario structure
 * is preserved, and the multi-file transaction runs under locks with
 * staging/journal/rollback outside the KB. The prepared state lives in a
 * WeakMap keyed by the original plan object, so this service keeps the plan
 * server-side and issues an opaque planId.
 */
export class ExpectationsService {
  constructor(
    private readonly config: Configuration,
    private readonly resolver: TargetResolver,
    private readonly plans: PlanRegistry,
    private readonly coordinator: OperationCoordinator
  ) {}

  public async preview(request: ExpectationsPreviewRequest): Promise<ExpectationsPreviewResult> {
    this.coordinator.assertAcceptingRequests();
    if (!request.resultIds || request.resultIds.length === 0) {
      throw new AgentError('INVALID_ARGUMENT', 'resultIds are required.');
    }
    if (request.resultIds.length > OUTPUT_LIMITS.pageMax) throw new AgentError('OUTPUT_LIMIT', `Preview supports at most ${OUTPUT_LIMITS.pageMax} result ids per request.`);
    const root = this.resolver.resolveRoot(request.rootId);
    const store = TestResultsStore.get(this.config);
    const candidates: BatchExpectationCandidate[] = [];
    for (const resultId of request.resultIds.slice(0, OUTPUT_LIMITS.pageMax)) {
      const record = store.get(resultId);
      if (!record) {
        throw new AgentError('INVALID_ARGUMENT', `Unknown test result id: ${resultId}`);
      }
      if (path.relative(root.rootPath, record.root) !== '') {
        throw new AgentError('STALE_PLAN', `Result ${resultId} belongs to a different root.`);
      }
      const loaded = await store.loadResult(record);
      await store.assertFresh(record);
      candidates.push({
        id: record.id,
        test: record.test,
        result: loaded,
        // Verify the producer, SDK/config and this case's saved inputs.
        assertFresh: async () => {
          await store.loadResult(record);
          await store.assertFresh(record);
        }
      });
    }

    const plan = await previewBatchExpectationUpdates(candidates, { repositoryRoot: root.rootPath });
    const planId = this.plans.register(plan, {
      kind: 'expectations',
      rootId: root.rootId,
      description: `${plan.changes.length} change(s), ${plan.rejections.length} rejection(s)`
    });
    return {
      planId,
      rootId: root.rootId,
      changes: plan.changes.slice(0, OUTPUT_LIMITS.pageMax).map((change) => ({
        id: change.id,
        testPath: toRelative(root.rootPath, change.filePath),
        diff: change.diff,
        fieldChanges: change.fieldChanges
      })),
      rejections: plan.rejections.slice(0, OUTPUT_LIMITS.pageMax).map((rejection) => ({
        id: rejection.id,
        testPath: toRelative(root.rootPath, rejection.test.testPath),
        message: rejection.message
      }))
    };
  }

  /**
   * Applies explicitly selected changes through the guarded transaction.
   * The plan object itself never round-trips through the client.
   */
  public async apply(request: ExpectationsApplyRequest): Promise<ExpectationsApplyResult> {
    this.coordinator.assertAcceptingRequests();
    if (!request.selectedIds || request.selectedIds.length === 0) {
      throw new AgentError('INVALID_ARGUMENT', 'selectedIds are required; acceptance is never implicit.');
    }
    const root = this.resolver.resolveRoot(request.rootId);
    const registered = this.plans.acquire<BatchExpectationPlan>(request.planId, { rootId: root.rootId, kind: 'expectations' });
    try {
    const store = TestResultsStore.get(this.config);
    const selected = registered.plan.changes.filter(change => request.selectedIds.includes(change.id))
      .map(change => ({ change, record: store.get(change.id) }));
    const result = await applyBatchExpectationUpdates(registered.plan, request.selectedIds, {
      outputDirectory: diagnosticOutputDirectory(this.config, root.rootPath, 'expectation-updates'),
      assertContextFresh: async phase => {
        this.coordinator.assertAcceptingRequests();
        for (const { change, record } of selected) {
          if (!record) throw new AgentError('STALE_PLAN', 'The test result is no longer available; run the test and preview again.');
          await store.loadResult(record);
          await store.assertFresh(record, undefined, phase === 'published' ? change : undefined);
        }
        this.coordinator.assertAcceptingRequests();
      }
    });
    store.markAccepted(selected.filter(({ record }) => record && store.get(record.id) === record)
      .map(({ change }) => change.id));
    this.plans.consume(request.planId);
    return {
      updatedIds: result.updatedIds,
      updatedFiles: result.updatedFiles.map((file) => toRelative(root.rootPath, file)),
      rulePaths: result.rulePaths.map((rulePath) => toRelative(root.rootPath, rulePath)),
      journalPath: result.journalPath
    };
    } finally { registered.release(); }
  }

}

function toRelative(rootPath: string, candidate: string): string {
  return path.relative(path.resolve(rootPath), path.resolve(candidate)).split(path.sep).join('/');
}
