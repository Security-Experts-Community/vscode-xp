import { TaxonomyHelper } from '../../helpers/taxonomyHelper';
import { isAggregateWarning } from '../tests/aggregateHash';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { TestResultsStore, TestResultEntry, TestResultRecord, testResultId } from '../tests/testResultsStore';
import { summarizeTestResult } from '../tests/testResultPresentation';
import { Configuration } from '../configuration';
import { createDiagnosticConfiguration, diagnosticOutputDirectory, isWithinDirectory } from './diagnosticsConfiguration';
import {
  inventoryRepository,
  findAffectedRepositoryTests,
  affectedRepositoryTestsAsync,
  RepositoryInventory,
  IndexedTestCase
} from './repositoryIndex';
import { ReplayCaseResult, SdkTestReplay } from './sdkTestReplay';
import { TestScenario } from '../../helpers/testScenario';
import {
  inspectRepositoryStructure,
  inspectRepositoryObjectIds,
  ObjectIdInspection,
  RepositoryFinding
} from './staticDiagnostics';
import { inspectLocalization, LocalizationInspection } from './sdkLocalizationDiagnostics';
import { localizationOwnerInputs } from './localizationOwnerInputs';
import { withTestReceiverContextFromFile } from '../tests/testReceiverContext';
import {
  DiagnosticsBaseline,
  readBaseline,
  sdkFingerprint,
  writeBaseline
} from './diagnosticsBaseline';
import {
  buildConflictPlan,
  conflictHash,
  conflictPlanFingerprint,
  ConflictPlan,
  ProducerCapture
} from './conflictPlan';
import {
  applyConflictPlan,
  validateConflictPlan,
  ConflictTransactionOptions,
  ConflictValidationResult,
  ConflictTransactionResult
} from './conflictTransaction';
import { diagnosticFileHash } from './diagnosticFileHash';
import { declaredRuleName } from '../../helpers/affectedTestsIndex';
import { RuntimeQueue } from '../siemj/runtimeQueue';
import { buildInTurns } from '../../helpers/indexProgress';
import { contentRelationSteps } from '../contentRelations';

export interface DiagnosticRunOptions {
  selectedPaths?: string[];
  /** Git paths include tests, locales and metadata; resolve their owners after inventory. */
  changedPaths?: string[];
  runSdk?: boolean;
  /** Omitted preserves the legacy structural pass; false performs only the requested SDK phases. */
  checkStructure?: boolean;
  localizations?: boolean;
  /** Undefined keeps the complete unit + integration diagnostic suite. */
  testKinds?: IndexedTestCase['kind'][];
  /** Explicit test selection is reported as partial, never as a whole-KB SDK pass. */
  testPaths?: string[];
  includeUnknownInputs?: boolean;
  /** Targeted scans must not execute unselected sibling integration cases. */
  exactTestSelection?: boolean;
  onProgress?: (message: string) => void;
}
export interface RepositoryDiagnosticFinding extends RepositoryFinding {
  /** Bounded SDK localization text, not a replacement assertion or SDK status. */
  renderedText?: string;
  renderedTextTruncated?: boolean;
  missingFields?: string[];
}
export interface RepositoryDiagnosticReport {
  root: string;
  created: string;
  selectedPaths: string[];
  inventory: { rules: number; tests: number; files: number; completed: boolean };
  selectedTests: number;
  checkedRules: number;
  completedTests: number;
  completed: boolean;
  sdkRequested: boolean;
  /** SDK may run only to obtain events for localization, without checking assertions. */
  sdkExecuted?: boolean;
  partialSdkSelection: boolean;
  testKinds?: IndexedTestCase['kind'][];
  localizationsRequested?: boolean;
  structureRequested?: boolean;
  structureTaxonomyAvailable?: boolean;
  deferredUnknownTests: number;
  objectIds?: Omit<ObjectIdInspection, 'findings'>;
  findings: RepositoryDiagnosticFinding[];
  replays: (ReplayCaseResult & { artifactPath?: string; artifactHash?: string })[];
  localizations: { rulePath: string; inspection: LocalizationInspection; artifactPath?: string }[];
  impact: ReturnType<typeof findAffectedRepositoryTests>['entries'];
  reportPath?: string;
}

const canonical = (file: string) =>
  process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
const isDirty = (file: string) =>
  vscode.workspace.textDocuments.some(
    (document) => document.isDirty && canonical(document.uri.fsPath) === canonical(file)
  );

/** A bare ETW unit input is not evidence that the receiver context is absent in production. */
export function isMissingEtwTestContext(
  missingFields: readonly string[],
  actual: Record<string, unknown>,
  replay: Pick<ReplayCaseResult, 'kind' | 'inputHash'>,
  raw: string
): boolean {
  if (
    replay.kind !== 'normalization' ||
    missingFields.length !== 1 ||
    missingFields[0] !== 'event_src.host'
  )
    return false;
  const fallback = [
    'event_src.fqdn',
    'event_src.hostname',
    'event_src.ip',
    'recv_ipv4',
    'recv_ipv6',
    'recv_host'
  ];
  if (fallback.some((field) => actual[field] !== undefined && actual[field] !== null)) return false;
  if (!replay.inputHash || conflictHash(raw) !== replay.inputHash) return false;
  let input: Record<string, unknown>;
  try {
    input = JSON.parse(raw);
  } catch {
    return false;
  }
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    typeof input.Provider !== 'string' ||
    input.EventID === undefined ||
    !input.EventData ||
    typeof input.EventData !== 'object' ||
    Array.isArray(input.EventData)
  )
    return false;
  // Limit the distinction to the actual bare ETW format. Unknown container/transport fields
  // could carry context we do not understand, so they must not downgrade a finding.
  const bareEtwKeys = new Set([
    'ActivityID',
    'EventData',
    'EventID',
    'Flags',
    'Name',
    'Opcode',
    'OpcodeName',
    'ProcessID',
    'Provider',
    'TaskName',
    'ThreadID',
    'Timestamp',
    'Version'
  ]);
  if (Object.keys(input).some((field) => !bareEtwKeys.has(field))) return false;
  const sourceKeys = new Set([
    'computer',
    'computername',
    'hostname',
    'machinename',
    'host',
    'node',
    ...fallback
  ]);
  return ![input, input.EventData as Record<string, unknown>].some((record) =>
    Object.keys(record).some(
      (field) =>
        sourceKeys.has(field.toLowerCase()) && record[field] !== undefined && record[field] !== null
    )
  );
}

export class RepositoryDiagnostics {
  private inventory?: RepositoryInventory;
  private report?: RepositoryDiagnosticReport;
  private reportSnapshot?: string;
  private reportSdkHash?: string;
  private readonly output: string;
  private readonly scoped: Configuration;

  constructor(
    private readonly config: Configuration,
    public readonly root: string,
    outputDirectory?: string
  ) {
    this.root = path.resolve(root);
    this.output =
      outputDirectory ??
      diagnosticOutputDirectory(
        config, this.root,
        'diagnostics',
        crypto.randomBytes(8).toString('hex')
      );
    this.scoped = createDiagnosticConfiguration(config, this.root, this.output);
  }

  public getOutputDirectory(): string {
    return this.output;
  }

  public async scan(
    options: DiagnosticRunOptions = {},
    token?: vscode.CancellationToken,
    onResult?: (record:TestResultRecord)=>void
  ): Promise<RepositoryDiagnosticReport> {
    const scan = () => this.scanCore(options, token,onResult);
    return options.runSdk || options.localizations === true
      ? RuntimeQueue.run(this.scoped.getBaseOutputDirectoryPath(), scan)
      : scan();
  }

  private async scanCore(
    options: DiagnosticRunOptions,
    token?: vscode.CancellationToken,
    onResult?: (record:TestResultRecord)=>void
  ): Promise<RepositoryDiagnosticReport> {
    // Keep legacy API defaults: runSdk enables both phases unless explicitly disabled.
    // An explicit localization-only request still needs SDK events, not assertion findings.
    const checkAssertions = !!options.runSdk;
    const checkStructure = options.checkStructure !== false;
    const checkLocalizations = options.localizations === true || (checkAssertions && options.localizations !== false);
    const runSdk = checkAssertions || checkLocalizations;
    options.onProgress?.('Индексирование репозитория…');
    const inventory = (this.inventory = await inventoryRepository(this.root, token, options.onProgress));
    const changed = options.changedPaths?.map(file => path.resolve(file));
    const changedTables = changed ? inventory.files.filter(file => /\.tl$/i.test(file.path) &&
      changed.some(changedPath => isWithinDirectory(path.dirname(file.path), changedPath))) : [];
    const tableConsumers = changedTables.length ? await buildInTurns(contentRelationSteps(this.root, inventory.files, token), token) : undefined;
    const dependentRules = !tableConsumers ? [] : changedTables.flatMap(table => tableConsumers.findConsumers({kind: 'table', path: table.path}).correlations.map(match => match.item.path));
    const selected = [...new Set([...(options.selectedPaths ?? []), ...dependentRules, ...(changed ?? []).flatMap(file => {
      const owners = inventory.rules.filter(rule => isWithinDirectory(rule.directory, file));
      const deepest = Math.max(0, ...owners.map(rule => rule.directory.length));
      if (owners.length) return owners.filter(rule => rule.directory.length === deepest).map(rule => rule.path);
      return /\.(xp|co|en|agr|flt)$/i.test(file) ? [file] : [];
    })].map(file => path.resolve(file)))];
    for (const file of changed ?? [])
      if (!isWithinDirectory(this.root, file)) throw new Error('Git change lies outside this repository.');
    for (const file of selected)
      if (!isWithinDirectory(this.root, file))
        throw new Error('Selected source lies outside this repository.');
    const affected = selected.length && (runSdk || options.checkStructure === undefined)
      ? await affectedRepositoryTestsAsync(inventory, selected, token, !!options.includeUnknownInputs)
      : undefined;
    let tests = affected?.tests ?? (changed ? [] : inventory.tests);
    let deferredUnknownTests = 0;
    if (affected && !options.includeUnknownInputs && !options.testPaths) {
      const known = new Set(
        affected.entries
          .filter((entry) => entry.level !== 'unknown')
          .flatMap((entry) => entry.testPaths)
          .map(canonical)
      );
      const knownTests = tests.filter((test) => known.has(canonical(test.testPath)));
      deferredUnknownTests = tests.length - knownTests.length;
      tests = knownTests;
    }
    if (options.testPaths) {
      const paths = new Set(options.testPaths.map(canonical));
      tests = tests.filter((test) => paths.has(canonical(test.testPath)));
    }
    if (options.testKinds) {
      const kinds = new Set(options.testKinds);
      tests = tests.filter((test) => kinds.has(test.kind));
    }
    if (checkLocalizations && !checkAssertions) {
      tests = tests.filter(test => /\.(xp|co)$/i.test(test.rulePath));
    }
    const scopedSelection = selected.length > 0 || !!options.testPaths || !!changed;
    const rulePaths =
      scopedSelection || (options.checkStructure === undefined && !!options.testKinds) || (!checkStructure && !!options.testKinds)
        ? [...new Set([...selected, ...tests.map((test) => test.rulePath)])]
        : inventory.rules.map((rule) => rule.path);
    const report: RepositoryDiagnosticReport = (this.report = {
      root: this.root,
      created: new Date().toISOString(),
      selectedPaths: selected,
      inventory: {
        rules: inventory.rules.length,
        tests: inventory.tests.length,
        files: inventory.files.length,
        completed: inventory.completed
      },
      selectedTests: tests.length,
      checkedRules: rulePaths.length,
      completedTests: 0,
      completed: inventory.completed,
      sdkRequested: checkAssertions,
      sdkExecuted: runSdk,
      partialSdkSelection: !!options.testPaths || !!selected.length || !!options.testKinds || !!changed,
      testKinds: options.testKinds ? [...new Set(options.testKinds)] : undefined,
      localizationsRequested: checkLocalizations,
      structureRequested: checkStructure,
      deferredUnknownTests,
      findings: [],
      replays: [],
      localizations: [],
      impact: affected?.entries ?? []
    });
    if(checkStructure)options.onProgress?.(
      `Структурная проверка: ${rulePaths.length} правил, ${tests.length} тестов…`
    );
    const selectedTestPaths = new Set(tests.map((test) => canonical(test.testPath)));
    this.reportSnapshot = this.inventorySignature(inventory);
    this.reportSdkHash = undefined;
    if (runSdk && !token?.isCancellationRequested) {
      try { this.reportSdkHash = await sdkFingerprint(this.scoped, token); }
      catch (error) { if (!token?.isCancellationRequested) throw error; }
    }
    if(checkStructure) {
      // Identity is global even for affected-test scans: a collision may be outside the selection.
      const objectIds = await inspectRepositoryObjectIds(
        inventory.files,
        () => !!token?.isCancellationRequested
      );
      report.objectIds = {
        completed: inventory.completed && objectIds.completed,
        metadataFiles: objectIds.metadataFiles,
        checkedFiles: objectIds.checkedFiles
      };
      report.findings.push(...objectIds.findings);
      for (const file of changed ?? []) report.findings.push({code: 'git-change', severity: 'info', path: file,
        message: 'Uncommitted path (staged, working tree or untracked).'});
      for (const file of selected.filter(file => !inventory.rules.some(rule => canonical(rule.path) === canonical(file))))
        report.findings.push({code: 'git-source-unavailable', severity: 'warning', path: file,
          message: 'Source is deleted or has no indexed rule. Its previous dependency graph cannot be reconstructed from the working tree.'});
      const eventContent=rulePaths.some(file=>/\.(xp|co)$/i.test(file));
      const loadedTaxonomy=eventContent&&!token?.isCancellationRequested
        ?await TaxonomyHelper.getTaxonomySignaturesPlain(this.config).catch(()=>undefined):undefined;
      const taxonomy=loadedTaxonomy&&typeof loadedTaxonomy==='object'&&!Array.isArray(loadedTaxonomy)?loadedTaxonomy:undefined;
      if(eventContent&&!token?.isCancellationRequested)report.structureTaxonomyAvailable=!!taxonomy;
      const checkedOwners=new Set(rulePaths.map(file=>canonical(path.dirname(file))));
      report.findings.push(
        ...(await inspectRepositoryStructure(
          rulePaths,
          inventory.files.filter(file => !scopedSelection || selectedTestPaths.has(canonical(file.path)) ||
            options.checkStructure===true && checkedOwners.has(canonical(path.dirname(path.dirname(file.path)))) &&
              ['tests','i18n'].includes(path.basename(path.dirname(file.path)).toLowerCase())),
          () => !!token?.isCancellationRequested,
          taxonomy
        ))
      );
    }
    const warningDirectories=rulePaths.map(file=>canonical(path.dirname(file))+path.sep);
    const inventoryWarnings=!scopedSelection || !inventory.completed ? inventory.warnings :
      inventory.warnings.filter(warning=>warningDirectories.some(directory=>warning.toLowerCase().includes(directory.toLowerCase())));
    for (const warning of [...inventoryWarnings, ...(affected?.warnings ?? [])])
      report.findings.push({
        code: 'index-warning',
        severity: 'warning',
        path: this.root,
        message: warning
      });
    if (deferredUnknownTests)
      report.findings.push({
        code: 'unknown-routing-not-replayed',
        severity: 'info',
        path: this.root,
        message: `${deferredUnknownTests} raw/pipeline-кандидатов имеют неизвестный маршрут. Они перечислены в impact; SDK-прогон всех кандидатов можно включить отдельно.`
      });
    for (const document of vscode.workspace.textDocuments) {
      if (document.isDirty && isWithinDirectory(this.root, document.uri.fsPath))
        report.findings.push({
          code: 'unsaved-buffer',
          severity: 'warning',
          path: document.uri.fsPath,
          message: 'SDK проверяет сохранённую версию; в редакторе есть несохранённые изменения.'
        });
    }
    if (runSdk && !token?.isCancellationRequested) {
      TestResultsStore.get(this.config).beginRun();
      const runner = new SdkTestReplay(this.scoped);
      try {
        options.onProgress?.('Подготовка общего графа интеграционных тестов…');
        await runner.prepareIntegration(tests, token, {
          wholeRepositoryIntegration: !scopedSelection,
          exactTestSelection: options.exactTestSelection ?? scopedSelection,
          onProgress: options.onProgress
        });
        const groups = new Map<string, IndexedTestCase[]>();
        for (const test of tests)
          groups.set(test.rulePath, [...(groups.get(test.rulePath) ?? []), test]);
        const retainActuals = selected.length > 0 || !!options.testPaths;
        const artifactDirectory = path.join(this.output, 'sdk-results');
        await fs.promises.mkdir(artifactDirectory, { recursive: true });
        const observedEmitOwners = new Set<string>();
        for (const group of groups.values()) {
          if (token?.isCancellationRequested) break;
          const offset = report.completedTests;
          const resultStore = TestResultsStore.get(this.config);
          let resultBinding;
          if (checkAssertions) {
            try { resultBinding = await resultStore.capture(this.root,
              group.flatMap(test => [test.rulePath, test.rawPath, test.expectationPath].filter(Boolean)), token); }
            catch { /* Structural/SDK failures must still be reported as results. */ }
          }
          if (token?.isCancellationRequested) break;
          const groupResults = await runner.runMany(
            group,
            {
              exactTestSelection: options.exactTestSelection ?? scopedSelection,
              onProgress: (done, _total, result) => {
                report.completedTests = offset + done;
                options.onProgress?.(
                  `SDK ${report.completedTests}/${tests.length}: ${path.basename(path.dirname(result.rulePath))} - ${result.status}`
                );
              }
            },
            token
          );
          for (const result of groupResults) {
            // Only summarize when a check needs it: assertion coverage, or the NF mandatory-status contract.
            const presentation = (checkAssertions && (result.status === 'passed' || (result.kind === 'integration' && result.status === 'failed'))) ||
              (result.kind === 'normalization' && (result.status === 'passed' || result.status === 'failed'))
              ? summarizeTestResult(result) : undefined;
            // The mandatory NF status is a rule contract, reported even when the expectation also failed.
            if (presentation?.statusIssue) report.findings.push({
              code: 'nf-status-required', severity: 'warning', path: result.rulePath, testPath: result.testPath,
              message: presentation.statusIssue === 'invalid'
                ? 'Недопустимое значение status: ' + (presentation.statusValue ?? '') + '. Разрешены success, failure, ongoing.'
                : 'В нормализованном событии нет обязательного поля status.'
            });
            if (checkAssertions && result.status === 'passed') {
              const coverage = presentation;
              if (coverage.kind === 'warning' && coverage.reason !== 'no-assertion') report.findings.push({
                code: 'sdk-unasserted-fields', severity: 'warning', path: result.rulePath, testPath: result.testPath,
                message: 'Тест пройден, но поля результата отсутствуют в expected: ' + coverage.fields.map(field => field.field).join(', ')
              });
            }
            if (isAggregateWarning(presentation)) {
              report.findings.push({
                code: 'sdk-missing-aggregate-hash', severity: 'warning', path: result.rulePath, testPath: result.testPath,
                message: 'Отсутствует составной хэш ' + presentation.fields[0].field + '. Отдельные хэши совпадают.'
              });
            } else if (result.status !== 'passed' && (checkAssertions || result.status !== 'failed'))
              report.findings.push({
                code: result.status === 'failed' ? 'sdk-test-conflict' : 'sdk-test-error',
                severity: result.status === 'cancelled' ? 'info' : 'error',
                path: result.rulePath,
                testPath: result.testPath,
                message:
                  result.error ||
                  (result.status === 'failed'
                    ? 'Фактический SDK-результат расходится с ожиданиями.'
                    : result.status)
              });
          }
          if (checkLocalizations) {
            const byRule = new Map<string, ReplayCaseResult[]>();
            for (const result of groupResults) {
              if (
                result.status === 'error' ||
                result.status === 'cancelled' ||
                !result.actualEvents.length
              )
                continue;
              byRule.set(result.rulePath, [...(byRule.get(result.rulePath) ?? []), result]);
            }
            let completed = 0;
            for (const [rulePath, results] of byRule) {
              if (token?.isCancellationRequested) break;
              if (!/\.(xp|co)$/i.test(rulePath)) continue;
              // Only the owning producer's emits are localized against this rule. Subrule emits
              // in a main-rule SDK result belong to their own localization sources.
              const source =
                inventory.files.find((file) => canonical(file.path) === canonical(rulePath))
                  ?.code ?? '';
              const declaredName = declaredRuleName(source);
              const name = declaredName ?? path.basename(path.dirname(rulePath));
              // Unit raws have no envelope: NF events get the test receiver like the appendix would.
              const events = (
                await Promise.all(
                  results.map(async (result) =>
                    localizationOwnerInputs(rulePath, declaredName, result.testPath,
                      result.kind === 'normalization'
                        ? (await withTestReceiverContextFromFile(result.actualEvents,
                          inventory.tests.find((test) => canonical(test.testPath) === canonical(result.testPath))?.rawPath)).events
                        : result.actualEvents)
                  )
                )
              ).flat();
              if (!events.length) {
                report.findings.push({
                  code: 'localization-no-owner-events',
                  severity: 'info',
                  path: rulePath,
                  message: 'В результате нет событий самого правила для проверки его локализации.'
                });
                continue;
              }
              options.onProgress?.(`Локализации SDK ${++completed}/${byRule.size}: ${name}`);
              const rawContext = new Map<string, string | undefined>();
              try {
                const inspection = await inspectLocalization(
                  this.scoped,
                  path.dirname(rulePath),
                  events,
                  token
                );
                const artifactPath = path.join(
                  artifactDirectory,
                  conflictHash(rulePath) + '-localizations.json'
                );
                await fs.promises.writeFile(artifactPath, JSON.stringify(inspection, null, 2));
                report.localizations.push({
                  rulePath,
                  inspection: retainActuals ? inspection : { ...inspection, diagnostics: [] },
                  artifactPath
                });
                for (const item of inspection.issues)
                  report.findings.push({
                    code: 'localization-' + item.code,
                    severity: item.code === 'no-criteria' ? 'warning' : 'error',
                    path: rulePath,
                    message: item.message,
                    language: item.language,
                    localizationId: item.localizationId
                  });
                for (const item of inspection.diagnostics) {
                  if (item.status !== 'selected')
                    report.findings.push({
                      code: 'localization-' + item.status,
                      severity: 'error',
                      path: rulePath,
                      testPath: item.testPath,
                      eventIndex: item.eventIndex,
                      language: item.language,
                      localizationId: item.localizationId,
                      renderedText: item.renderedText?.slice(0, 4000),
                      renderedTextTruncated: item.renderedText?.length > 4000,
                      missingFields: item.missingFields,
                      message:
                        item.message ||
                        (item.status === 'fallback'
                          ? 'SDK не выбрал ни одного критерия: системная локализация по умолчанию.'
                          : item.status)
                    });
                  if (item.missingFields.length) {
                    const replay = results.find(
                      (result) => canonical(result.testPath) === canonical(item.testPath)
                    );
                    const actual = replay?.actualEvents[item.eventIndex];
                    let missingTestContext = false;
                    if (
                      actual &&
                      replay.kind === 'normalization' &&
                      item.missingFields.length === 1 &&
                      item.missingFields[0] === 'event_src.host'
                    ) {
                      const test = inventory.tests.find(
                        (test) => canonical(test.testPath) === canonical(item.testPath)
                      );
                      if (test?.rawPath) {
                        if (!rawContext.has(test.rawPath)) {
                          try {
                            rawContext.set(
                              test.rawPath,
                              await fs.promises.readFile(test.rawPath, 'utf8')
                            );
                          } catch {
                            rawContext.set(test.rawPath, undefined);
                          }
                        }
                        const raw = rawContext.get(test.rawPath);
                        missingTestContext =
                          raw !== undefined &&
                          isMissingEtwTestContext(item.missingFields, actual, replay, raw);
                      }
                    }
                    report.findings.push({
                      code: missingTestContext
                        ? 'localization-missing-test-context'
                        : 'localization-empty-placeholder',
                      severity: missingTestContext ? 'warning' : 'error',
                      path: rulePath,
                      testPath: item.testPath,
                      eventIndex: item.eventIndex,
                      language: item.language,
                      localizationId: item.localizationId,
                      renderedText: item.renderedText?.slice(0, 4000),
                      renderedTextTruncated: item.renderedText?.length > 4000,
                      missingFields: item.missingFields,
                      message: missingTestContext
                        ? 'В unit-тесте нет контекста узла-источника/приёмника; SDK оставил event_src.host пустым. Это не доказывает дефект правила в рабочем конвейере.'
                        : `Не заполнены поля выбранной локализации: ${item.missingFields.join(', ')}`
                    });
                  }
                }
                for (const item of inspection.coverage)
                  if (!item.hitCount)
                    report.findings.push({
                      code: 'localization-not-covered',
                      severity: 'info',
                      path: rulePath,
                      language: item.language,
                      localizationId: item.localizationId,
                      message:
                        'Ветка не покрыта этими тестами; это не доказательство недостижимости критерия.'
                    });
              } catch (error) {
                report.findings.push({
                  code: 'localization-sdk-error',
                  severity: 'error',
                  path: rulePath,
                  message: error.message
                });
              }
            }
          }
          const publishedResults: TestResultEntry[] = [];
          for (const result of groupResults) {
            if (result.actualEvents.length) observedEmitOwners.add(canonical(result.rulePath));
            const artifactPath = path.join(
              artifactDirectory,
              conflictHash(result.testPath) + '.json'
            );
            const contents = JSON.stringify(result, null, 2);
            await fs.promises.writeFile(artifactPath, contents);
            const artifactHash = conflictHash(contents);
            if (checkAssertions) {
              const test = group.find(test => canonical(test.testPath) === canonical(result.testPath));
              if (test) {
                const files = new Set([test.rulePath, test.rawPath, test.expectationPath].filter(Boolean));
                publishedResults.push({ test, presentation: summarizeTestResult(result), result: { ...result, actualEvents: [], output: undefined,
                  expected: undefined, scenario: undefined }, artifact: { path: artifactPath, hash: artifactHash },
                  binding: resultBinding ? { ...resultBinding, files: Object.fromEntries(
                    Object.entries(resultBinding.files).filter(([file]) => files.has(file))) } : undefined });
              }
            }
            report.replays.push(
              retainActuals && result.kind !== 'integration'
                ? { ...result, artifactPath, artifactHash }
                : {
                    rulePath: result.rulePath,
                    testPath: result.testPath,
                    kind: result.kind,
                    status: result.status,
                    inputHash: result.inputHash,
                    error: result.error,
                    actualEvents: [],
                    artifactPath,
                    artifactHash
                  }
            );
          }
          if (publishedResults.length) {
            resultStore.publish({ root: this.root, source: 'diagnostics', entries: publishedResults });
            if(onResult)for(const entry of publishedResults){
              const record=resultStore.get(testResultId(this.root,entry.test));
              if(entry.artifact&&record?.artifact?.path===entry.artifact.path&&record.artifact.hash===entry.artifact.hash)onResult(record);
            }
          }
        }
        for (const rulePath of rulePaths.filter(
          (file) => /\.(xp|co)$/i.test(file) && checkLocalizations
        )) {
          if (!observedEmitOwners.has(canonical(rulePath)))
            report.findings.push({
              code: 'localization-no-events',
              severity: 'info',
              path: rulePath,
              message: 'Нет фактических событий SDK для проверки критериев.'
            });
        }
      } finally {
        await runner.disposeIntegration();
      }
    }
    report.completed =
      inventory.completed &&
      (!checkStructure || report.objectIds?.completed === true) &&
      !token?.isCancellationRequested &&
      (!runSdk || report.completedTests === tests.length);
    // A structural result is not an SDK PASS. Persist even partial/cancelled findings.
    report.reportPath = path.join(this.output, 'report.json');
    await fs.promises.writeFile(report.reportPath, JSON.stringify(report, null, 2));
    return report;
  }

  public async captureBaseline(
    selectedPaths: string[],
    token?: vscode.CancellationToken,
    progress?: (message: string) => void
  ): Promise<string> {
    const inventory = await inventoryRepository(this.root, token);
    const sources = new Set(selectedPaths.map(canonical));
    let own = inventory.tests.filter(
      (test) => sources.has(canonical(test.rulePath)) && test.kind !== 'integration'
    );
    if (!own.length)
      own = (await affectedRepositoryTestsAsync(inventory, selectedPaths, token)).tests.filter(
        (test) => test.kind !== 'integration'
      );
    if (!own.length)
      throw new Error('У выбранных правил нет исполняемых unit-тестов для baseline.');
    const report = await this.scan(
      {
        selectedPaths,
        testPaths: own.map((test) => test.testPath),
        runSdk: true,
        localizations: false,
        onProgress: progress
      },
      token
    );
    if (!report.completed)
      throw new Error('Отменённый/неполный запуск не сохраняется как baseline.');
    const captures = this.captures(report.replays);
    if (!captures.length) throw new Error('SDK не вернул пригодных событий для baseline.');
    await this.assertReportFresh(token);
    const old = await readBaseline(this.config, this.root);
    const hash = await sdkFingerprint(this.scoped, token);
    const producers = new Set(captures.map((capture) => canonical(capture.producerPath)));
    const value: DiagnosticsBaseline = {
      version: 1,
      root: this.root,
      sdkHash: hash,
      created: new Date().toISOString(),
      captures: [
        ...(old?.sdkHash === hash
          ? old.captures.filter((capture) => !producers.has(canonical(capture.producerPath)))
          : []),
        ...captures
      ]
    };
    return writeBaseline(this.config, value);
  }

  private captures(results: ReplayCaseResult[]): ProducerCapture[] {
    return results
      .filter(
        (result) =>
          result.kind !== 'integration' &&
          (result.status === 'passed' || result.status === 'failed') &&
          result.inputHash &&
          result.actualEvents.length
      )
      .map((result) => ({
        producerPath: result.rulePath,
        samplePath: result.testPath,
        inputHash: result.inputHash,
        events: result.actualEvents
      }));
  }

  public async previewConflicts(
    token?: vscode.CancellationToken
  ): Promise<{ plan: ConflictPlan; validation: ConflictValidationResult }> {
    if (!this.report?.sdkRequested || !this.inventory)
      throw new Error('Сначала выполните SDK-диагностику затронутых тестов.');
    if (!this.report.completed || token?.isCancellationRequested)
      throw new Error('Неполный запуск нельзя использовать для массовой замены.');
    const baseline = await readBaseline(this.config, this.root);
    if (!baseline)
      throw new Error(
        'Нет baseline полных SDK-событий. До изменения правила выполните «Запомнить результаты до правки». Совпадение только ID/UUID не доказывает происхождение входа.'
      );
    if (baseline.sdkHash !== (await sdkFingerprint(this.scoped, token)))
      throw new Error('SDK или taxonomy изменились относительно baseline. Снимите новый baseline.');
    await this.assertReportFresh(token);
    const baselineProducers = new Set(
      baseline.captures.map((capture) => canonical(capture.producerPath))
    );
    const results: ReplayCaseResult[] = [];
    for (const summary of this.report.replays) {
      if (summary.kind === 'integration' || !baselineProducers.has(canonical(summary.rulePath)))
        continue;
      if (summary.actualEvents.length) {
        results.push(summary);
        continue;
      }
      if (
        !summary.artifactPath ||
        !summary.artifactHash ||
        !isWithinDirectory(this.output, summary.artifactPath)
      )
        throw new Error('Missing trusted SDK artifact for conflict preview.');
      const contents = await fs.promises.readFile(summary.artifactPath, 'utf8');
      if (conflictHash(contents) !== summary.artifactHash)
        throw new Error('SDK artifact changed after replay; run diagnostics again.');
      const result = JSON.parse(contents) as ReplayCaseResult;
      if (
        result.rulePath !== summary.rulePath ||
        result.testPath !== summary.testPath ||
        result.inputHash !== summary.inputHash ||
        result.status !== summary.status ||
        !Array.isArray(result.actualEvents)
      )
        throw new Error('SDK artifact does not belong to this replay.');
      results.push(result);
    }
    const current = this.captures(results);
    if (!current.length)
      throw new Error(
        'Для выбранной области нет SDK-событий со снимком до правки. Сохраните снимок нужного производителя перед изменением.'
      );
    const producers = new Set(current.map((capture) => canonical(capture.producerPath)));
    const plan = buildConflictPlan({
      repositoryRoot: this.root,
      contextHash: 'pending',
      previous: baseline.captures.filter((capture) =>
        producers.has(canonical(capture.producerPath))
      ),
      current,
      scenarios: this.inventory.files
        .filter((file) => /\.sc$/i.test(file.path))
        .map((file) => ({ path: file.path, source: file.code })),
      normalizationExpectations: results
        .filter((result) => result.kind === 'normalization' && result.inputHash)
        .map((result) => ({
          path: result.testPath,
          source:
            this.inventory.files.find((file) => canonical(file.path) === canonical(result.testPath))
              ?.code ?? '',
          producerPath: result.rulePath,
          samplePath: result.testPath,
          inputHash: result.inputHash
        }))
    });
    // A broken consumer must not hide independent, SDK-confirmed replacements.
    const verified: ConflictPlan['changes'] = [];
    for (const change of plan.changes) {
      if (token?.isCancellationRequested) throw new Error('Проверка замен отменена.');
      const single = { ...plan, changes: [change] };
      single.contextHash = await this.contextFingerprint([change.path], token);
      single.id = conflictPlanFingerprint(single);
      const result = await validateConflictPlan(single, this.transactionOptions(single, token));
      if (result.pass) verified.push(change);
      else
        plan.diagnostics.push({
          code: 'validation-failed',
          path: change.path,
          message: `Требуется изменение логики/ожиданий вручную: ${(result.messages ?? []).join('; ')}`
        });
    }
    plan.changes = verified;
    await this.assertReportFresh(token);
    plan.contextHash = await this.contextFingerprint(
      plan.changes.map((change) => change.path),
      token
    );
    plan.id = conflictPlanFingerprint(plan);
    const validation = plan.changes.length
      ? await validateConflictPlan(plan, this.transactionOptions(plan, token))
      : {
          pass: false,
          messages: [
            'Нет однозначных замен, прошедших прежние проверки; см. ограничения соответствия событий.'
          ]
        };
    await this.assertReportFresh(token);
    await fs.promises.writeFile(
      path.join(this.output, 'conflicts.json'),
      JSON.stringify({ plan, validation }, null, 2)
    );
    return { plan, validation };
  }

  public async apply(
    plan: ConflictPlan,
    token?: vscode.CancellationToken
  ): Promise<ConflictTransactionResult> {
    if (token?.isCancellationRequested) throw new Error('Применение отменено.');
    // An MCP apply uses a new service. Resolve owners from a verified inventory
    // before SDK validation, keeping the complete transaction context checks.
    if (!this.inventory) {
      const inventory = await inventoryRepository(this.root, token);
      if (!inventory.completed) throw new Error('Cannot validate a migration with an incomplete inventory.');
      this.inventory = inventory;
    }
    const result = await applyConflictPlan(plan, this.transactionOptions(plan, token));
    this.config.invalidateContent();
    return result;
  }

  private transactionOptions(
    plan: ConflictPlan,
    token?: vscode.CancellationToken
  ): ConflictTransactionOptions {
    return {
      outputDirectory: path.join(this.output, 'transactions'),
      getContextHash: async () => {
        if (token?.isCancellationRequested) throw new Error('Применение отменено.');
        const hash = await this.contextFingerprint(
          plan.changes.map((change) => change.path),
          token
        );
        if (token?.isCancellationRequested) throw new Error('Применение отменено.');
        return hash;
      },
      isDirty,
      validate: async (files) => {
        const messages: string[] = [];
        const replay = new SdkTestReplay(this.scoped);
        for (const file of files) {
          if (token?.isCancellationRequested)
            return { pass: false, messages: ['SDK-проверка отменена.'] };
          const test = this.inventory?.tests.find(
            (test) => canonical(test.testPath) === canonical(file.originalPath)
          );
          if (!test) {
            messages.push(`Не найден владелец теста: ${file.originalPath}`);
            continue;
          }
          const result = await replay.run(
            test,
            file.change.kind === 'scenario-input'
              ? { scenarioPathOverride: file.stagedPath }
              : { normalizationExpectationOverride: file.change.after },
            token
          );
          if (result.status !== 'passed')
            messages.push(`${file.originalPath}: ${result.error ?? result.status}`);
        }
        return { pass: !messages.length, messages };
      }
    };
  }

  private async contextFingerprint(
    exclude: string[],
    token?: vscode.CancellationToken
  ): Promise<string> {
    const excluded = new Set(exclude.map(canonical));
    const inventory = await inventoryRepository(this.root, token);
    if (
      !inventory.completed ||
      inventory.warnings.some((warning) => /Not indexed|EACCES|EPERM/.test(warning))
    )
      throw new Error('Не удалось проверить актуальность полного контекста.');
    const parts = [await sdkFingerprint(this.scoped, token)];
    for (const file of inventory.files)
      if (!excluded.has(canonical(file.path)))
        parts.push(file.path, file.hash || (await diagnosticFileHash(file.path, token)));
    return conflictHash(JSON.stringify(parts));
  }

  private inventorySignature(inventory: RepositoryInventory): string {
    return conflictHash(
      JSON.stringify(inventory.files.map((file) => [file.path, file.hash, file.size]))
    );
  }

  private async assertReportFresh(token?: vscode.CancellationToken): Promise<void> {
    const current = await inventoryRepository(this.root, token);
    if (
      !current.completed ||
      this.inventorySignature(current) !== this.reportSnapshot ||
      (await sdkFingerprint(this.scoped, token)) !== this.reportSdkHash
    )
      throw new Error(
        'Репозиторий/SDK изменились после или во время диагностики. Выполните её заново.'
      );
    for (const result of this.report.replays) {
      if (!result.inputHash || result.kind === 'integration') continue;
      const test = this.inventory.tests.find(
        (test) => canonical(test.testPath) === canonical(result.testPath)
      );
      if (!test) throw new Error('Изменился набор тестов после диагностики.');
      const raw = await fs.promises.readFile(
        test.kind === 'normalization' ? test.rawPath : test.testPath,
        'utf8'
      );
      const input = test.kind === 'normalization' ? raw : new TestScenario(raw).getInput();
      if (conflictHash(input) !== result.inputHash)
        throw new Error(`Вход изменился после диагностики: ${test.testPath}`);
    }
  }
}
