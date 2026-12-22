import * as fs from 'fs';
import * as path from 'path';

import {
  ConflictChange,
  ConflictPlan,
  conflictHash,
  conflictPlanFingerprint
} from './conflictPlan';
import { ensureDiagnosticOutput, isWithinDirectory } from './diagnosticsConfiguration';
import { publishContentFileCAS } from '../../helpers/contentFilePublisher';
import { withContentWriteLock } from '../../helpers/resourceWriteCoordinator';

/**
 * Replace one KB file from a stage that may live on another volume (default output is in the
 * profile on C: while the KB is elsewhere): rename() failed with EXDEV on the first file, and on
 * one volume it overwrote without a byte fence. CAS against the verified bytes under the writer lock.
 */
async function publishVerified(target: string, staged: string, expected: Buffer, recovery: string): Promise<void> {
  await withContentWriteLock(target, async () => {
    const { backupPath } = await publishContentFileCAS({ target, stagedPath: staged, expectedBytes: expected, recoveryDirectory: recovery });
    // A cross-volume capture lands next to the target; the journal's own backup already holds those bytes.
    if (backupPath && !isWithinDirectory(recovery, backupPath)) await fs.promises.unlink(backupPath).catch(() => undefined);
  });
}

export interface StagedConflictChange {
  change: ConflictChange;
  originalPath: string;
  stagedPath: string;
  backupPath: string;
}

export interface ConflictValidationResult {
  pass: boolean;
  messages?: string[];
}

export interface ConflictTransactionOptions {
  /** Must be outside the repository; staging and retained recovery data never live in the KB. */
  outputDirectory: string;
  getContextHash: () => string | Promise<string>;
  isDirty: (filePath: string) => boolean;
  /** Run the affected SDK tests against staging, retaining all original consumer assertions. */
  validate: (
    files: readonly StagedConflictChange[],
    plan: ConflictPlan
  ) => Promise<ConflictValidationResult>;
}

export interface ConflictTransactionResult {
  applied: number;
  journalPath: string;
  validation: ConflictValidationResult;
}

const pending = new Map<string, Promise<void>>();

function canonical(file: string): string {
  const resolved = path.resolve(file);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWithin(root: string, file: string): boolean {
  const relative = path.relative(canonical(root), canonical(file));
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith('..' + path.sep) &&
    !path.isAbsolute(relative)
  );
}

/** Reject link/reparse traversal, including links introduced after preview. */
async function assertOrdinaryPath(root: string, file: string, directory = false): Promise<void> {
  root = path.resolve(root);
  file = path.resolve(file);
  if (canonical(file) !== canonical(root) && !isWithin(root, file))
    throw new Error(`Путь выходит из репозитория: ${file}`);
  const rootStats = await fs.promises.lstat(root);
  if (
    !rootStats.isDirectory() ||
    rootStats.isSymbolicLink() ||
    canonical(await fs.promises.realpath(root)) !== canonical(root)
  ) {
    throw new Error(`Корень является ссылкой или не обычным каталогом: ${root}`);
  }
  let current = root;
  for (const part of path.relative(root, file).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stats = await fs.promises.lstat(current);
    const last = canonical(current) === canonical(file);
    if (
      stats.isSymbolicLink() ||
      (!last && !stats.isDirectory()) ||
      (last && (directory ? !stats.isDirectory() : !stats.isFile())) ||
      (!directory && last && stats.nlink > 1) ||
      canonical(await fs.promises.realpath(current)) !== canonical(current)
    ) {
      throw new Error(`Отказ от изменения ссылки/специального файла: ${current}`);
    }
  }
}

async function assertFresh(plan: ConflictPlan, options: ConflictTransactionOptions): Promise<void> {
  if (!plan.contextHash || plan.id !== conflictPlanFingerprint(plan))
    throw new Error('План изменён после предпросмотра');
  if ((await options.getContextHash()) !== plan.contextHash)
    throw new Error('Конфигурация или исходные правила изменились после предпросмотра');
  const unique = new Set<string>();
  for (const change of plan.changes) {
    if (unique.has(canonical(change.path)))
      throw new Error(`Повторная цель замены: ${change.path}`);
    unique.add(canonical(change.path));
    if (!change.replacements.length || conflictHash(change.before) !== change.sourceHash)
      throw new Error(`Некорректный план для ${change.path}`);
    await assertOrdinaryPath(plan.repositoryRoot, change.path);
    if (options.isDirty(change.path))
      throw new Error(`Открыт несохранённый документ: ${change.path}`);
    if (conflictHash(await fs.promises.readFile(change.path)) !== change.sourceHash)
      throw new Error(`Файл изменился после предпросмотра: ${change.path}`);
  }
}

async function createStage(
  plan: ConflictPlan,
  options: ConflictTransactionOptions
): Promise<string> {
  const output = path.resolve(options.outputDirectory);
  const repo = path.resolve(plan.repositoryRoot);
  if (canonical(output) === canonical(repo) || isWithin(repo, output) || isWithin(output, repo)) {
    throw new Error('Каталог транзакции должен быть вне репозитория и не содержать репозиторий');
  }
  ensureDiagnosticOutput(repo, output);
  // Ancestor aliases/junctions must not redirect temporary data back into the source tree.
  if (canonical(await fs.promises.realpath(output)) !== canonical(output))
    throw new Error('Каталог транзакции проходит через ссылку');
  await assertOrdinaryPath(output, output, true);
  return fs.promises.mkdtemp(path.join(output, 'conflict-'));
}

async function stageChanges(plan: ConflictPlan, stage: string): Promise<StagedConflictChange[]> {
  const files: StagedConflictChange[] = [];
  for (const [index, change] of plan.changes.entries()) {
    const stagedPath = path.join(stage, `${index}-new`);
    const backupPath = path.join(stage, `${index}-original`);
    const mode = (await fs.promises.stat(change.path)).mode;
    await fs.promises.writeFile(stagedPath, change.after, { encoding: 'utf8', flag: 'wx', mode });
    await fs.promises.writeFile(backupPath, change.before, { encoding: 'utf8', flag: 'wx', mode });
    files.push({ change, originalPath: change.path, stagedPath, backupPath });
  }
  return files;
}

async function assertStage(stage: string, files: readonly StagedConflictChange[]): Promise<void> {
  for (const file of files) {
    await assertOrdinaryPath(stage, file.stagedPath);
    await assertOrdinaryPath(stage, file.backupPath);
    if (
      conflictHash(await fs.promises.readFile(file.stagedPath)) !==
        conflictHash(file.change.after) ||
      conflictHash(await fs.promises.readFile(file.backupPath)) !== file.change.sourceHash
    ) {
      throw new Error(`Проверка изменила staged-файл или резервную копию: ${file.originalPath}`);
    }
  }
}

async function underLock<T>(root: string, action: () => Promise<T>): Promise<T> {
  const key = canonical(root);
  const previous = pending.get(key) ?? Promise.resolve();
  let release: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => {}).then(() => gate);
  pending.set(key, tail);
  await previous.catch(() => {});
  try {
    return await action();
  } finally {
    release();
    if (pending.get(key) === tail) pending.delete(key);
  }
}

/** SDK validation on isolated replacement files. It never writes a repository source. */
export async function validateConflictPlan(
  plan: ConflictPlan,
  options: ConflictTransactionOptions
): Promise<ConflictValidationResult> {
  return underLock(plan.repositoryRoot, async () => {
    await assertFresh(plan, options);
    const stage = await createStage(plan, options);
    try {
      const files = await stageChanges(plan, stage);
      const result = await options.validate(files, plan);
      await assertStage(stage, files);
      await assertFresh(plan, options);
      return result;
    } finally {
      // Only this freshly-created and verified owned directory may be removed.
      await assertOrdinaryPath(path.dirname(stage), stage, true);
      await fs.promises.rm(stage, { recursive: true, force: true });
    }
  });
}

/** Verified all-or-rollback in this process; a retained journal is not a crash-atomic guarantee. */
export async function applyConflictPlan(
  plan: ConflictPlan,
  options: ConflictTransactionOptions
): Promise<ConflictTransactionResult> {
  return underLock(plan.repositoryRoot, async () => {
    await assertFresh(plan, options);
    if (!plan.changes.length) throw new Error('В плане нет подтверждённых замен');
    const stage = await createStage(plan, options);
    const journalPath = path.join(stage, 'journal.json');
    const files: StagedConflictChange[] = [];
    const applied: StagedConflictChange[] = [];
    let validation: ConflictValidationResult;
    const journal = {
      planId: plan.id,
      state: 'staging',
      files: [] as { target: string; backup: string; state: string }[]
    };
    const saveJournal = () =>
      fs.promises.writeFile(journalPath, JSON.stringify(journal, null, 2), 'utf8');
    try {
      files.push(...(await stageChanges(plan, stage)));
      journal.files = files.map((file) => ({
        target: file.originalPath,
        backup: file.backupPath,
        state: 'pending'
      }));
      await saveJournal();
      validation = await options.validate(files, plan);
      if (!validation?.pass)
        throw new Error(`SDK-проверка не прошла: ${(validation?.messages ?? []).join('; ')}`);
      await assertStage(stage, files);
      await assertFresh(plan, options);
      journal.state = 'applying';
      await saveJournal();
      for (const file of files) {
        // Recheck each source immediately before publishing, not just before the batch.
        await assertOrdinaryPath(plan.repositoryRoot, file.originalPath);
        const sourceBytes = await fs.promises.readFile(file.originalPath);
        if (
          options.isDirty(file.originalPath) ||
          (await options.getContextHash()) !== plan.contextHash ||
          conflictHash(sourceBytes) !== file.change.sourceHash
        ) {
          throw new Error(`Источник изменился во время применения: ${file.originalPath}`);
        }
        await assertOrdinaryPath(stage, file.stagedPath);
        if (
          conflictHash(await fs.promises.readFile(file.stagedPath)) !==
          conflictHash(file.change.after)
        )
          throw new Error('Staged-файл изменился');
        await publishVerified(file.originalPath, file.stagedPath, sourceBytes, stage);
        applied.push(file);
        journal.files.find((row) => row.target === file.originalPath).state = 'applied';
        await saveJournal();
      }
      journal.state = 'complete';
      await saveJournal();
      return { applied: applied.length, journalPath, validation };
    } catch (error) {
      const rollbackErrors: string[] = [];
      for (const file of [...applied].reverse()) {
        try {
          await assertOrdinaryPath(plan.repositoryRoot, file.originalPath);
          await assertOrdinaryPath(stage, file.backupPath);
          const appliedBytes = await fs.promises.readFile(file.originalPath);
          if (
            options.isDirty(file.originalPath) ||
            conflictHash(appliedBytes) !== conflictHash(file.change.after) ||
            conflictHash(await fs.promises.readFile(file.backupPath)) !== file.change.sourceHash
          ) {
            throw new Error('Файл изменён извне; автоматический откат не перезаписывает его');
          }
          await publishVerified(file.originalPath, file.backupPath, appliedBytes, stage);
          journal.files.find((row) => row.target === file.originalPath).state = 'rolled-back';
        } catch (rollbackError) {
          rollbackErrors.push(`${file.originalPath}: ${rollbackError.message}`);
        }
      }
      journal.state = rollbackErrors.length ? 'recovery-required' : 'rolled-back';
      try {
        await saveJournal();
      } catch (journalError) {
        rollbackErrors.push(journalError.message);
      }
      throw new Error(
        `${error.message}. Журнал и резервные копии: ${journalPath}` +
          (rollbackErrors.length
            ? `. Требуется ручное восстановление: ${rollbackErrors.join('; ')}`
            : '')
      );
    }
  });
}
