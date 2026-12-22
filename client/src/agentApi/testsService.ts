import { reportedStatus } from '../models/tests/aggregateHash';
import * as fs from 'fs';
import * as path from 'path';
import { isWithinAgentRoot as isWithinRoot } from '../helpers/repositoryPaths';

import { Configuration } from '../models/configuration';
import { IndexedTestCase, IndexedTestKind } from '../models/diagnostics/repositoryIndex';
import {
  runSavedTestResults,
  savedRuleTests
} from '../models/tests/testResultsRunner';
import { TestResultsStore, TestResultRecord } from '../models/tests/testResultsStore';
import { ReplayCaseResult } from '../models/diagnostics/sdkTestReplay';
import { IntegrationExecutionTrace } from '../models/tests/integrationExecutionTrace';
import { TestResultSummary } from '../models/tests/testResultPresentation';
import {
  AgentError,
  boundedText,
  clampLimit,
  OUTPUT_LIMITS,
  Page,
  paginate,
  parseCursor
} from './contracts';
import { AgentJobSnapshot, AgentJobRegistry } from './jobs';
import { OperationCoordinator } from './operationCoordinator';
import { TargetResolver, TargetRequest } from './targetResolver';

export interface RunTestsRequest {
  target: TargetRequest;
  /** 'unit' | 'integration' | 'all' (default: everything saved for the owner). */
  kind?: 'unit' | 'integration' | 'all';
  /** Exact saved test numbers; omitted means every case of the selected kind. */
  numbers?: number[];
}

export interface RunTestsJobResult {
  jobId: string;
  state: AgentJobSnapshot['state'];
  rootId: string;
  ownerPath: string;
  requestedTests: number;
}

export interface TestResultRecordDto {
  id: string;
  kind: IndexedTestKind;
  number: number;
  status: ReplayCaseResult['status'] | 'warning';
  sdkStatus?: ReplayCaseResult['status'];
  source: string;
  ownerPath: string;
  testPath: string;
  updatedAt: string;
  accepted?: boolean;
  presentation?: TestResultSummary;
  error?: string;
  traceAvailability?: IntegrationExecutionTrace['availability'];
}

export interface TestResultDetailDto extends TestResultRecordDto {
  actualEventCount: number;
  expected?: ReturnType<typeof boundedText>;
  scenario?: ReturnType<typeof boundedText>;
  output?: ReturnType<typeof boundedText>;
  executionTrace?: IntegrationExecutionTrace;
  /** Bounded inlined actual events; the full payload stays in the store. */
  actualEvents: { index: number; json: ReturnType<typeof boundedText> }[];
  actualEventsTruncated: boolean;
}

export interface TestsResultsRequest {
  rootId?: string;
  /** Filter by owner source path (relative to the KB root). */
  ownerPath?: string;
  status?: ReplayCaseResult['status'] | 'warning';
  kind?: IndexedTestKind;
  /** Full detail of one record id (same store the UI results panel reads). */
  detailId?: string;
  cursor?: string | null;
  limit?: number;
}

export interface TestsResultsResult extends Page<TestResultRecordDto> {
  detail?: TestResultDetailDto;
}

/**
 * Saved-test execution shared by UI and MCP (xp_tests_run /
 * xp_tests_results).
 *
 * Runs go through `runSavedTestResults` so UI and MCP see the very same
 * TestResultsStore, RuntimeQueue serialization and binding fences. The run
 * never silently saves a dirty editor: only saved files participate
 * (inputMode 'saved'), and exact case selection is requested whenever
 * specific numbers are named.
 */
export class TestsService {
  constructor(
    private readonly config: Configuration,
    private readonly resolver: TargetResolver,
    private readonly jobs: AgentJobRegistry,
    private readonly coordinator: OperationCoordinator
  ) {}

  /**
   * Starts a background job that runs saved tests of one owner.
   * Returns immediately with the job handle; poll via jobs tools.
   */
  public async runTests(request: RunTestsRequest): Promise<RunTestsJobResult> {
    this.coordinator.assertAcceptingRequests();
    const resolved = this.resolver.resolveExisting(request.target);
    const owner = this.resolveOwnerSource(resolved.root.rootPath, resolved.absolutePath);

    const kind = request.kind ?? 'all';
    const cases = await this.selectCases(owner.sourcePath, kind, request.numbers, owner.extension);
    if (cases.length === 0) {
      throw new AgentError('INVALID_ARGUMENT', 'No saved tests match the request for this owner.', {
        ownerPath: toRelative(resolved.root.rootPath, owner.sourcePath),
        kind
      });
    }
    const exactTestSelection = Array.isArray(request.numbers) && request.numbers.length > 0;

    const root = resolved.root;
    const ownerRelative = toRelative(root.rootPath, owner.sourcePath);
    const job = this.jobs.start(`xp_tests_run`, `Run saved tests: ${ownerRelative}`, async (handle) => {
      const startedAt = Date.now();
      handle.update({
        state: 'running',
        progress: { phase: 'prepare-sdk', total: cases.length, completed: 0, unit: 'test' },
        counts: { requested: cases.length }
      });
      const records = await runSavedTestResults(this.config, root.rootPath, cases, {
        source: 'agent',
        token: handle.token,
        exactTestSelection,
        onProgress: (message) => {
          handle.update({ progress: { phase: 'replay', message, unit: 'test', ...parseProgressMessage(message) } });
        }
      });
      handle.addTiming('replay', Date.now() - startedAt);
      const counts = countStatuses(records);
      handle.update({ counts: { requested: cases.length, ...counts } });
      return {
        rootId: root.rootId,
        ownerPath: ownerRelative,
        requested: cases.length,
        counts,
        records: records.map((record) => this.toRecordDto(root.rootPath, record))
      };
    });

    return {
      jobId: job.jobId,
      state: job.snapshot().state,
      rootId: root.rootId,
      ownerPath: ownerRelative,
      requestedTests: cases.length
    };
  }

  /**
   * Lists the latest stored results (one record per saved test) with optional
   * filters; `detailId` loads one full record through the store's verified
   * artifact path via `loadResult`, which also handles inline results.
   */
  public async results(request: TestsResultsRequest): Promise<TestsResultsResult> {
    this.coordinator.assertAcceptingRequests();
    const store = TestResultsStore.get(this.config);
    const rootPath = this.resolver.resolveRoot(request.rootId).rootPath;
    const cursor = parseCursor(request.cursor);
    const limit = clampLimit(request.limit, OUTPUT_LIMITS.pageDefault, OUTPUT_LIMITS.pageMax);

    let records = store.list(rootPath);
    if (request.ownerPath) {
      const ownerFilter = path.resolve(rootPath ?? this.resolver.resolveRoot().rootPath, request.ownerPath).toLowerCase();
      records = records.filter((record) => path.resolve(record.test.rulePath).toLowerCase() === ownerFilter);
    }
    if (request.status) {
      records = records.filter((record) => reportedStatus(record) === request.status);
    }
    if (request.kind) {
      records = records.filter((record) => record.test.kind === request.kind);
    }
    records = [...records].sort(
      (a, b) => a.test.rulePath.localeCompare(b.test.rulePath) || a.test.number - b.test.number
    );

    const page = paginate(
      records.map((record) => this.toRecordDto(rootPath ?? this.resolver.resolveRoot().rootPath, record)),
      cursor,
      limit
    );

    let detail: TestResultDetailDto | undefined;
    if (request.detailId) {
      const record = store.get(request.detailId);
      if (!record) {
        throw new AgentError('INVALID_ARGUMENT', `Unknown test result id: ${request.detailId}`);
      }
      if (path.relative(rootPath, record.root) !== '')
        throw new AgentError('WORKSPACE_CHANGED', 'The result belongs to a different knowledgebase root.');
      detail = await this.toDetailDto(record);
    }
    return { ...page, ...(detail ? { detail } : {}) };
  }

  /** Result payload of a finished job (bounded by construction). */
  public jobResult(jobId: string): unknown {
    this.coordinator.assertAcceptingRequests();
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new AgentError('INVALID_ARGUMENT', `Unknown job id: ${jobId}`);
    }
    const snapshot = job.snapshot();
    if (snapshot.state !== 'completed' && snapshot.state !== 'failed' && snapshot.state !== 'cancelled' && snapshot.state !== 'stale') {
      return { jobId, state: snapshot.state, progress: snapshot.progress, counts: snapshot.counts };
    }
    // A failed/stale job has no result payload; its cause must be here too, not only in xp_jobs_status.
    return { jobId, state: snapshot.state, ...(snapshot.error ? { error: snapshot.error } : {}), ...(job.resultSnapshot() as object) };
  }

  private async selectCases(
    sourcePath: string,
    kind: 'unit' | 'integration' | 'all',
    numbers: number[] | undefined,
    ownerExtension: string
  ): Promise<IndexedTestCase[]> {
    // NF is not an integration test owner; AR has no supported unit editor
    // route - both are explicit unsupported, never a silent
    // "Method not implemented" leak.
    if (ownerExtension === '.xp' && kind === 'integration') {
      throw new AgentError('UNSUPPORTED_CONTENT_TYPE', 'Normalization rules are not integration test owners.');
    }
    if (ownerExtension === '.agr' && kind === 'unit') {
      throw new AgentError(
        'UNSUPPORTED_CONTENT_TYPE',
        'Aggregation rules have no supported unit test workflow; run integration tests instead.'
      );
    }

    let cases: IndexedTestCase[] = [];
    if (ownerExtension === '.xp') {
      // .xp owners only ever have normalization unit tests.
      cases = await savedRuleTests(sourcePath);
    } else if (kind === 'all') {
      const unit = await savedRuleTests(sourcePath, 'unit');
      const integration = await savedRuleTests(sourcePath);
      cases = [...unit, ...integration];
    } else if (kind === 'unit') {
      cases = await savedRuleTests(sourcePath, 'unit');
    } else {
      cases = await savedRuleTests(sourcePath);
    }

    if (numbers && numbers.length > 0) {
      const wanted = new Set(numbers);
      const exact = cases.filter((testCase) => wanted.has(testCase.number));
      if ([...wanted].some(number => !exact.some(testCase => testCase.number === number))) {
        const found = new Set(exact.map((testCase) => testCase.number));
        const missing = [...wanted].filter((number) => !found.has(number));
        throw new AgentError('INVALID_ARGUMENT', 'Some requested test numbers do not exist for this owner.', {
          missing
        });
      }
      return exact;
    }
    return cases;
  }

  private resolveOwnerSource(rootPath: string, absolutePath: string): {
    sourcePath: string;
    extension: string;
  } {
    const extension = path.extname(absolutePath).toLowerCase();
    const known: Record<string, true> = { '.xp': true, '.co': true, '.en': true, '.agr': true };
    if (known[extension]) {
      return { sourcePath: absolutePath, extension };
    }
    // A directory or an owner file (metainfo/i18n/test) maps to the rule source.
    const ownerDirectory = this.resolver.ownerDirectoryOf(absolutePath);
    if (ownerDirectory && isWithinRoot(rootPath, ownerDirectory)) {
      let names: string[];
      try {
        names = fs.readdirSync(ownerDirectory);
      } catch {
        names = [];
      }
      for (const name of names) {
        const candidate = path.extname(name).toLowerCase();
        if (known[candidate]) {
          const checked = this.resolver.resolveExisting({path: path.join(ownerDirectory, name)});
          return { sourcePath: checked.absolutePath, extension: candidate };
        }
      }
    }
    throw new AgentError(
      'UNSUPPORTED_CONTENT_TYPE',
      'Test owners must be normalization, correlation, enrichment or aggregation rules.',
      { path: toRelative(rootPath, absolutePath) }
    );
  }

  private toRecordDto(rootPath: string, record: TestResultRecord): TestResultRecordDto {
    return {
      id: record.id,
      kind: record.test.kind,
      number: record.test.number,
      status: reportedStatus(record),
      ...(reportedStatus(record) === 'warning' ? { sdkStatus: record.result.status } : {}),
      source: record.source,
      ownerPath: toRelative(rootPath, record.test.rulePath),
      testPath: toRelative(rootPath, record.test.testPath),
      updatedAt: record.updatedAt,
      ...(record.accepted ? { accepted: record.accepted } : {}),
      ...(record.presentation ? { presentation: record.presentation } : {}),
      ...(record.result.error ? { error: record.result.error } : {}),
      ...(record.result.executionTrace ? { traceAvailability: record.result.executionTrace.availability } : {})
    };
  }

  private async toDetailDto(record: TestResultRecord): Promise<TestResultDetailDto> {
    // loadResult honors hash-verified artifacts.
    const result = await TestResultsStore.get(this.config).loadResult(record);
    const rootPath = this.resolver.resolveRoot().rootPath;
    const events = result.actualEvents ?? [];
    const inlined = events.slice(0, OUTPUT_LIMITS.detailEvents).map((event, index) => ({
      index,
      json: boundedText(JSON.stringify(event, null, 2), OUTPUT_LIMITS.detailEventChars)
    }));
    return {
      ...this.toRecordDto(rootPath, record),
      actualEventCount: events.length,
      ...(result.expected ? { expected: boundedText(result.expected, OUTPUT_LIMITS.fileChars) } : {}),
      ...(result.scenario ? { scenario: boundedText(result.scenario, OUTPUT_LIMITS.fileChars) } : {}),
      ...(result.output ? { output: boundedText(result.output, OUTPUT_LIMITS.rawFileChars) } : {}),
      ...(result.executionTrace ? { executionTrace: result.executionTrace } : {}),
      actualEvents: inlined,
      actualEventsTruncated: events.length > inlined.length
    };
  }
}

/** "3/10: Rule #5 - passed" style progress messages from the replay seam. */
function parseProgressMessage(message: string): { completed?: number; total?: number } {
  const match = /^(\d+)\/(\d+):/.exec(message);
  if (!match) {
    return {};
  }
  return { completed: Number(match[1]), total: Number(match[2]) };
}

function countStatuses(records: TestResultRecord[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const record of records) {
    const status = reportedStatus(record);
    counts[status] = (counts[status] ?? 0) + 1;
  }
  return counts;
}

function toRelative(rootPath: string, candidate: string): string {
  return path.relative(path.resolve(rootPath), path.resolve(candidate)).split(path.sep).join('/');
}
