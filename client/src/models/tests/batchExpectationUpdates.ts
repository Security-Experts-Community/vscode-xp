import { missingAggregate } from './aggregateHash';
import { matchesEnrichmentStage } from './eventAssertionPolicy';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { isDeepStrictEqual } from 'util';
import { createPatch } from 'diff';
import { declaredRuleName } from '../../helpers/affectedTestsIndex';
import { hasLosslessJsonNumbers } from '../../helpers/jsonNumberSafety';
import { TestHelper } from '../../helpers/testHelper';
import { TestScenario } from '../../helpers/testScenario';
import { ensureDiagnosticOutput, isWithinDirectory } from '../diagnostics/diagnosticsConfiguration';
import type { IndexedTestCase } from '../diagnostics/repositoryIndex';
import type { ReplayCaseResult } from '../diagnostics/sdkTestReplay';
import { ContentFileConflictError, publishContentFileCAS } from '../../helpers/contentFilePublisher';
import { withContentWriteLocks } from '../../helpers/resourceWriteCoordinator';
import { preserveUnitEnrichmentLabels, unassertedEventFields } from './expectationFieldCoverage';
import { preserveJsonExpectationLayout } from '../../helpers/jsonExpectationLayout';
import { normalizationComparableEvent } from './normalizationEventPolicy';
import { eventAssertionFields, preserveServiceExpectationFields } from './eventAssertionPolicy';

export interface BatchExpectationCandidate {
  id: string;
  test: IndexedTestCase;
  result: ReplayCaseResult;
  /** Verify the producer, SDK/config and this case's saved inputs, never other cases' expectations. */
  assertFresh: () => Promise<void>;
}

export interface BatchExpectationFieldChange {
  field: string;
  before: unknown;
  after: unknown;
  beforeMissing?: boolean;
  afterMissing?: boolean;
}

export interface BatchExpectationChange {
  id: string;
  test: IndexedTestCase;
  filePath: string;
  before: string;
  after: string;
  diff: string;
  fieldChanges: BatchExpectationFieldChange[];
}

export interface BatchExpectationRejection {
  id: string;
  test: IndexedTestCase;
  message: string;
}

export interface BatchExpectationPlan {
  id: string;
  repositoryRoot: string;
  changes: BatchExpectationChange[];
  rejections: BatchExpectationRejection[];
}

export interface BatchExpectationPreviewOptions {
  repositoryRoot: string;
  isDirty?: (filePath: string) => boolean;
}

export interface BatchExpectationApplyOptions {
  /** Recovery files and journal must be outside the source repository. */
  outputDirectory: string;
  isDirty?: (filePath: string) => boolean;
  /** Shared source/SDK fence, checked at transaction boundaries rather than once per test. */
  assertContextFresh?: (phase: 'before' | 'published') => Promise<void>;
}

export interface BatchExpectationApplyResult {
  updatedIds: string[];
  updatedFiles: string[];
  rulePaths: string[];
  journalPath: string;
}

interface FileIdentity {
  source: string;
  identity: string;
}

interface PreparedChange {
  candidate: BatchExpectationCandidate;
  resultHash: string;
  files: Map<string, FileIdentity>;
}

const preparedPlans = new WeakMap<BatchExpectationPlan, Map<string, PreparedChange>>();
const canonical = (file: string) => process.platform === 'win32'
  ? path.resolve(file).toLowerCase() : path.resolve(file);
const hash = (value: string | Buffer) => crypto.createHash('sha256').update(value).digest('hex');
const fingerprint = (plan: BatchExpectationPlan) => hash(JSON.stringify({
  root: plan.repositoryRoot, changes: plan.changes, rejections: plan.rejections
}));
const defaultIsDirty = (file: string) => vscode.workspace.textDocuments.some(document =>
  document.isDirty && document.uri.scheme === 'file' && canonical(document.uri.fsPath) === canonical(file));

function inside(root: string, file: string): boolean {
  const relative = path.relative(canonical(root), canonical(file));
  return !!relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function ordinaryFile(root: string, file: string): Promise<fs.Stats> {
  if (!inside(root, file)) throw new Error(`Файл вне выбранного репозитория: ${file}`);
  const rootStat = await fs.promises.lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || canonical(await fs.promises.realpath(root)) !== canonical(root))
    throw new Error('Корень репозитория проходит через ссылку');
  let current = root;
  for (const segment of path.relative(root, file).split(path.sep)) {
    current = path.join(current, segment);
    const stat = await fs.promises.lstat(current);
    const last = canonical(current) === canonical(file);
    if (stat.isSymbolicLink() || (!last && !stat.isDirectory()) ||
        (last && (!stat.isFile() || stat.nlink > 1)) || canonical(await fs.promises.realpath(current)) !== canonical(current))
      throw new Error(`Ссылки и специальные файлы нельзя обновить: ${current}`);
  }
  return fs.promises.stat(file);
}

function identity(stat: fs.Stats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}

async function readStable(root: string, file: string, isDirty: (file: string) => boolean): Promise<FileIdentity> {
  if (isDirty(file)) throw new Error(`Открыт несохранённый документ: ${file}`);
  const before = await ordinaryFile(root, file);
  const source = await fs.promises.readFile(file, 'utf8');
  const after = await ordinaryFile(root, file);
  if (isDirty(file) || identity(before) !== identity(after)) throw new Error(`Файл изменился во время чтения: ${file}`);
  return { source, identity: identity(after) };
}

function readJson(text: string): Record<string, unknown> {
  if (!hasLosslessJsonNumbers(text)) throw new Error('JSON содержит число, которое нельзя заменить без потери точности');
  const value = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Ожидается одно JSON-событие');
  return value;
}

function assertActualNumbers(value: unknown): void {
  if (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))))
    throw new Error('Фактическое событие содержит число, которое нельзя заменить без потери точности');
  if (value && typeof value === 'object') Object.values(value).forEach(assertActualNumbers);
}

/** Keep nested assertions conservative; missing members are explicit previewed deletions. */
function project(existing: unknown, actual: unknown, field = ''): unknown {
  if (Array.isArray(existing)) {
    if (!Array.isArray(actual) || existing.length !== actual.length)
      throw new Error(`Изменилась структура массива ${field}; нужна ручная проверка`);
    return existing.map((value, index) => project(value, actual[index], `${field}[${index}]`));
  }
  if (existing && typeof existing === 'object') {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual))
      throw new Error(`Изменилась структура поля ${field}; нужна ручная проверка`);
    return Object.fromEntries(Object.entries(existing)
      .filter(([key]) => Object.prototype.hasOwnProperty.call(actual, key))
      .map(([key, value]) => [key, project(value, actual[key], field ? field + '.' + key : key)]));
  }
  if (actual && typeof actual === 'object')
    throw new Error(`Изменилась структура поля ${field}; нужна ручная проверка`);
  return actual;
}

function fields(before: unknown, after: unknown, prefix = ''): BatchExpectationFieldChange[] {
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  if (before && typeof before === 'object' && after && typeof after === 'object')
    return [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .flatMap(key => fields(before[key], after[key], prefix ? `${prefix}.${key}` : key));
  return [{ field: prefix, before, after, ...(before === undefined ? { beforeMissing: true } : {}),
    ...(after === undefined ? { afterMissing: true } : {}) }];
}

function selectActual(candidate: BatchExpectationCandidate, source: string, expected: string): Record<string, unknown> {
  const { test, result } = candidate;
  if (result.actualEventJson?.some(event => !hasLosslessJsonNumbers(event)))
    throw new Error('Фактическое событие содержит число, которое нельзя заменить без потери точности');
  // Verify numeric precision before a cleaner can round or discard a tested value.
  const events = result.actualEvents.map(event => {
    assertActualNumbers(event);
    return readJson(JSON.stringify(event));
  });
  const extension = path.extname(test.rulePath).toLowerCase();
  let selected = events;
  if (extension === '.co' || extension === '.agr') {
    const owner = declaredRuleName(source);
    if (!owner) throw new Error('Не удалось определить имя проверяемого правила');
    selected = extension === '.agr'
      ? events.filter(event => event.aggregation_name === owner)
      : events.filter(event => event.correlation_name === owner ||
        (!event.correlation_name && event['event_src.rule'] === owner));
  } else if (extension === '.en') {
    // Do not use closest-field scoring or the empty-expect "last event" fallback.
    const condition = readJson(expected);
    if (!eventAssertionFields(condition).length) throw new Error('Пустой expect не определяет событие обогащения');
    selected = events.filter(event => matchesEnrichmentStage(event, condition));
    if ((condition.correlation_name || condition.aggregation_name) && !selected.length)
      throw new Error('Событие этапа, указанного в expect, отсутствует');
  }
  if (selected.length !== 1) throw new Error(`Нужно одно однозначное событие проверяемого этапа, получено: ${selected.length}`);
  if (test.kind === 'normalization' && selected[0].normalized === false)
    throw new Error('Событие не нормализовано; замена ожидания не исправит правило');
  return selected[0];
}

async function assertPrepared(plan: BatchExpectationPlan, change: BatchExpectationChange,
  prepared: PreparedChange, isDirty: (file: string) => boolean): Promise<void> {
  if (plan.id && plan.id !== fingerprint(plan)) throw new Error('План изменён после предпросмотра');
  if (hash(JSON.stringify(prepared.candidate.result)) !== prepared.resultHash)
    throw new Error('Фактический результат изменился после предпросмотра');
  await prepared.candidate.assertFresh();
  if (hash(JSON.stringify(prepared.candidate.result)) !== prepared.resultHash)
    throw new Error('Фактический результат изменился после предпросмотра');
  for (const [file, expected] of prepared.files) {
    const current = await readStable(plan.repositoryRoot, file, isDirty);
    if (current.source !== expected.source || current.identity !== expected.identity)
      throw new Error(`Файл изменился после предпросмотра: ${file}`);
  }
  if (change.before !== prepared.files.get(change.filePath)?.source)
    throw new Error('План не соответствует исходному ожиданию');
}

/** Explicit preview for field differences or untested new fields, never execution failures. */
export async function previewBatchExpectationUpdates(candidates: readonly BatchExpectationCandidate[],
  options: BatchExpectationPreviewOptions): Promise<BatchExpectationPlan> {
  const plan: BatchExpectationPlan = { id: '', repositoryRoot: path.resolve(options.repositoryRoot), changes: [], rejections: [] };
  const prepared = new Map<string, PreparedChange>();
  const ids = new Set<string>(), targets = new Set<string>();
  const isDirty = options.isDirty ?? defaultIsDirty;
  for (const candidate of candidates) {
    const test = { ...candidate.test };
    try {
      if (!candidate.id || ids.has(candidate.id)) throw new Error('Повторный идентификатор результата');
      ids.add(candidate.id);
      if (!['failed', 'passed'].includes(candidate.result.status) || candidate.result.error)
        throw new Error('Обновлять можно только несовпавшие ожидания завершённого теста');
      if (canonical(candidate.result.rulePath) !== canonical(test.rulePath) ||
          canonical(candidate.result.testPath) !== canonical(test.testPath) || candidate.result.kind !== test.kind)
        throw new Error('Фактический результат относится к другому тесту');
      if (!['.xp', '.co', '.en', '.agr'].includes(path.extname(test.rulePath).toLowerCase()))
        throw new Error('Тип правила не поддерживает обновление ожиданий');
      const filePath = path.resolve(test.expectationPath);
      const normalization = test.kind === 'normalization';
      if (path.dirname(filePath) !== path.join(path.dirname(path.resolve(test.rulePath)), 'tests') ||
          !(normalization ? /^norm_\d+\.js$/ : /^(?:test_\d+\.sc|test_conds_\d+\.tc)$/).test(path.basename(filePath)) ||
          (test.rawPath && canonical(test.rawPath) === canonical(filePath)))
        throw new Error('Цель не является отдельным файлом ожиданий этого правила');
      if (targets.has(canonical(filePath))) throw new Error('Несколько результатов изменяют один файл');
      targets.add(canonical(filePath));
      await candidate.assertFresh();
      const observed = new Map<string, FileIdentity>();
      for (const file of [...new Set([test.rulePath, test.rawPath, filePath].filter(Boolean).map(file => path.resolve(file)))])
        observed.set(file, await readStable(plan.repositoryRoot, file, isDirty));
      const before = observed.get(filePath).source;
      const scenario = normalization ? undefined : new TestScenario(before);
      const directive = scenario?.getSinglePositiveExpectation();
      if (directive && Number(directive.cardinality) !== 1)
        throw new Error('Проверки количества сработок нужно редактировать вручную; число expect не изменяется');
      const expectedText = scenario ? scenario.getExpectedEvent() : before;
      const expected = readJson(expectedText);
      if (!eventAssertionFields(expected).length && (candidate.result.status!=='passed'||/\.en$/i.test(test.rulePath)))
        throw new Error('Пустое ожидание не содержит проверяемых полей для обновления');
      const actual = selectActual(candidate, observed.get(path.resolve(test.rulePath)).source, expectedText);
      const absent = test.kind === 'integration' && missingAggregate(expected, actual);
      if (absent) throw new Error('В событии нет поля ' + absent + '. Ожидание сохранено.');
      const checkedExpected = normalization && eventAssertionFields(expected).length ? normalizationComparableEvent(expected, Boolean,
        candidate.result.status === 'failed' ? expected : undefined) : expected;
      const checkedActual = normalization ? normalizationComparableEvent(actual, Boolean, checkedExpected) : actual;
      if (candidate.result.status === 'failed' && eventAssertionFields(checkedExpected).every(field =>
          Object.prototype.hasOwnProperty.call(checkedActual, field) && isDeepStrictEqual(checkedExpected[field], checkedActual[field])))
        throw new Error('Проверяемые поля не изменились; причина падения не исправляется заменой expect');
      const preserveLabels = preserveUnitEnrichmentLabels(test.kind, test.rulePath);
      const additions = unassertedEventFields(expected, actual, !normalization, preserveLabels, candidate.result.appendixFqdn);
      const passed = candidate.result.status === 'passed';
      let projected: Record<string, unknown>;
      if (passed) {
        if (!additions.length) throw new Error('В результате нет новых непроверяемых полей для добавления');
        // Use the runner's NF comparison policy, not raw appendix/time values.
        // A Passed update only adds members; even ignored legacy assertions stay byte-for-byte intact.
        const mismatches = eventAssertionFields(checkedExpected).filter(field =>
          !isDeepStrictEqual(checkedExpected[field], checkedActual[field]));
        if (mismatches.length) throw new Error(
          `Результат Passed противоречит проверяемым полям: ${mismatches.slice(0,5).join(', ')}. Повторите прогон перед заменой`);
        projected = { ...expected };
      } else {
        const cleaned = normalization
          ? TestHelper.cleanNormalizationExpectedEvent(JSON.stringify(actual), expectedText, candidate.result.appendixFqdn)
          : TestHelper.cleanSortFormatExpectedEventTestCode(JSON.stringify(actual), expectedText,
            test.kind === 'integration' ? 'existing' : preserveLabels);
        // A generated-field filter never removes an assertion explicitly written by the user.
        projected = project(expected, preserveServiceExpectationFields(expected,
          { ...actual, ...readJson(cleaned) })) as Record<string, unknown>;
      }
      for (const field of additions) Object.defineProperty(projected, field,
        { value: actual[field], enumerable: true, writable: true, configurable: true });
      // NF assertions are top-level subsets, but every asserted value is deep-exact.
      // Do not publish a nested projection (or retained volatile ID) that cannot match the actual value.
      if (normalization && !passed) for (const field of eventAssertionFields(projected)) {
        if ((field === 'time' || field === 'recv_time') && expected[field] && isDeepStrictEqual(projected[field], expected[field])) continue;
        if (!isDeepStrictEqual(projected[field], actual[field]))
          throw new Error(`Автоматическая замена не воспроизводит проверяемое поле ${field}; нужна ручная проверка`);
      }
      const fieldChanges = fields(expected, projected);
      if (!fieldChanges.length) throw new Error('Проверяемые поля не изменились; причина падения не исправляется заменой expect');
      const replacement = JSON.stringify(projected);
      const after = scenario ? scenario.replaceExpectedEvent(replacement)
        : preserveJsonExpectationLayout(before, replacement, { multilineEmptyObject: true });
      const change: BatchExpectationChange = { id: candidate.id, test, filePath, before, after,
        diff: createPatch(filePath, before, after), fieldChanges };
      const state = { candidate, resultHash: hash(JSON.stringify(candidate.result)), files: observed };
      await assertPrepared(plan, change, state, isDirty);
      prepared.set(candidate.id, state);
      plan.changes.push(change);
    } catch (error) {
      plan.rejections.push({ id: candidate.id, test, message: error.message });
    }
  }
  plan.id = fingerprint(plan);
  preparedPlans.set(plan, prepared);
  return plan;
}

/** Explicit user selection only. Actuals are not recomputed and a write is not an SDK PASS. */
export async function applyBatchExpectationUpdates(plan: BatchExpectationPlan, selectedIds: readonly string[],
  options: BatchExpectationApplyOptions): Promise<BatchExpectationApplyResult> {
  const owners = plan.changes.filter(change => selectedIds.includes(change.id)).map(change => path.dirname(change.test.rulePath));
  return withContentWriteLocks(owners, async () => {
    const prepared = preparedPlans.get(plan);
    if (!prepared || fingerprint(plan) !== plan.id) throw new Error('План изменён или не принадлежит текущему предпросмотру');
    if (!selectedIds.length || new Set(selectedIds).size !== selectedIds.length || selectedIds.some(id => !prepared.has(id)))
      throw new Error('Выберите неповторяющиеся изменения из текущего предпросмотра');
    const changes = plan.changes.filter(change => selectedIds.includes(change.id));
    const isDirty = options.isDirty ?? defaultIsDirty;
    for (const change of changes) await assertPrepared(plan, change, prepared.get(change.id), isDirty);
    ensureDiagnosticOutput(plan.repositoryRoot, options.outputDirectory);
    const output = await fs.promises.mkdtemp(path.join(path.resolve(options.outputDirectory), 'expectations-'));
    const journalPath = path.join(output, 'journal.json');
    const journal = { planId: plan.id, state: 'staging', recoveryPaths: [] as string[],
      files: [] as { id: string; target: string; backup: string; staged: string; captured?: string; state: string }[] };
    const saveJournal = () => fs.promises.writeFile(journalPath, JSON.stringify(journal, null, 2), 'utf8');
    const applied: BatchExpectationChange[] = [];
    try {
      for (const [index, change] of changes.entries()) {
        const backup = path.join(output, `${index}.original`), staged = path.join(output, `${index}.new`);
        const mode = (await ordinaryFile(plan.repositoryRoot, change.filePath)).mode;
        await fs.promises.writeFile(backup, change.before, { encoding: 'utf8', flag: 'wx', mode });
        await fs.promises.writeFile(staged, change.after, { encoding: 'utf8', flag: 'wx', mode });
        journal.files.push({ id: change.id, target: change.filePath, backup, staged, state: 'pending' });
      }
      journal.state = 'applying';
      await options.assertContextFresh?.('before');
      await saveJournal();
      for (const change of changes) {
        await assertPrepared(plan, change, prepared.get(change.id), isDirty);
        const file = journal.files.find(file => file.id === change.id);
        await ordinaryFile(output, file.staged);
        await ordinaryFile(output, file.backup);
        if ((await fs.promises.readFile(file.staged, 'utf8')) !== change.after ||
            (await fs.promises.readFile(file.backup, 'utf8')) !== change.before)
          throw new Error('Временный файл или резервная копия изменены извне');
        for (const source of prepared.get(change.id).files.keys())
          if (isDirty(source)) throw new Error(`Открыт несохранённый документ: ${source}`);
        // The target-adjacent fallback is exclusive, temporary and not a content source.
        // The retained journal provides in-process rollback, not crash-atomic multi-file writes.
        // Compare the bytes actually captured at publication, not just the
        // pathname checked before the last asynchronous backup/stage read.
        const published = await publishContentFileCAS({ target: change.filePath,
          expectedBytes: Buffer.from(change.before, 'utf8'), stagedPath: file.staged, recoveryDirectory: output });
        file.captured = published.backupPath;
        applied.push(change);
        file.state = 'applied';
        await saveJournal();
      }
      await options.assertContextFresh?.('published');
      // A concurrent editor must not turn a successful transaction into an accepted stale result.
      for (const change of changes) {
        const published = await readStable(plan.repositoryRoot, change.filePath, isDirty);
        if (published.source !== change.after) throw new Error('Файл изменился после записи: ' + change.filePath);
      }
      journal.state = 'complete';
      await saveJournal();
      preparedPlans.delete(plan);
      // On a cross-volume output the CAS capture lands next to the test (tests/.test_N.xp-captured-*);
      // the journal backup in the output already holds those bytes, so do not leave them in the KB.
      for (const file of journal.files) {
        if (file.captured && !isWithinDirectory(output, file.captured))
          await fs.promises.unlink(file.captured).catch(() => undefined);
      }
      return { updatedIds: changes.map(change => change.id), updatedFiles: changes.map(change => change.filePath),
        rulePaths: [...new Set(changes.map(change => change.test.rulePath))], journalPath };
    } catch (error) {
      if (error instanceof ContentFileConflictError) journal.recoveryPaths.push(...error.recoveryPaths);
      const rollbackErrors: string[] = [];
      for (const change of [...applied].reverse()) {
        const file = journal.files.find(file => file.id === change.id);
        try {
          const current = await readStable(plan.repositoryRoot, change.filePath, isDirty);
          await ordinaryFile(output, file.backup);
          if (current.source !== change.after || (await fs.promises.readFile(file.backup, 'utf8')) !== change.before)
            throw new Error('Файл изменён извне; автоматический откат не перезаписывает его');
          await publishContentFileCAS({ target: change.filePath, expectedBytes: Buffer.from(change.after, 'utf8'),
            stagedPath: file.backup, recoveryDirectory: output });
          file.state = 'rolled-back';
        } catch (rollbackError) { rollbackErrors.push(`${change.filePath}: ${rollbackError.message}`); }
      }
      journal.state = rollbackErrors.length || journal.recoveryPaths.length ? 'recovery-required' : 'rolled-back';
      try { await saveJournal(); } catch (journalError) { rollbackErrors.push(journalError.message); }
      preparedPlans.delete(plan);
      throw new Error(`${error.message}. Журнал и резервные копии: ${journalPath}` +
        (rollbackErrors.length ? `. Нужно ручное восстановление: ${rollbackErrors.join('; ')}` : ''));
    }
  });
}
