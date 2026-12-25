import { BatchExpectationCandidate, BatchExpectationPlan, previewBatchExpectationUpdates } from '../tests/batchExpectationUpdates';
import { contentCheckPathKey } from './contentCheckPathKey';

/** Rebind only changes offered by the snapshot. A rejected result may still signal stale inputs or a shared target. */
export async function previewMrExpectationUpdates(
  snapshot: BatchExpectationPlan,
  candidates: readonly BatchExpectationCandidate[],
  repositoryRoot: string,
  rebind: (candidate: BatchExpectationCandidate) => BatchExpectationCandidate
): Promise<BatchExpectationPlan> {
  const accepted = new Set(snapshot.changes.map(change => change.id));
  const targets = new Set<string>();
  const working: BatchExpectationCandidate[] = [];
  for (const candidate of candidates) {
    const file = candidate.test.expectationPath;
    if (file) {
      const target = contentCheckPathKey(file);
      if (targets.has(target)) throw new Error('Несколько результатов изменяют один файл');
      targets.add(target);
    }
    if (accepted.has(candidate.id)) working.push(rebind(candidate));
    else await candidate.assertFresh();
  }
  const plan = await previewBatchExpectationUpdates(working, { repositoryRoot });
  if (plan.rejections.length) throw new Error(plan.rejections.map(value => value.message).join('\n'));
  return plan;
}
