import { unassertedEventFields } from '../../../../src/models/tests/expectationFieldCoverage';
import { TestScenario } from '../../../../src/helpers/testScenario';
import type { RuleType, UnitTest } from '~/types';

/** Result fields absent from expected (the same check the shared results use), when computable locally. */
export function unassertedFieldsOf(test: UnitTest, ruleType: RuleType): string[] {
  if (test.feedback || !['Success', 'Failed'].includes(test.status)) return [];
  try {
    const actual = JSON.parse(test.actualData);
    const expected = JSON.parse(ruleType === 'normalization' ? test.expectationData :
      new TestScenario(test.expectationData).getExpectedEvent());
    if (actual && expected && typeof actual === 'object' && !Array.isArray(actual) &&
        typeof expected === 'object' && !Array.isArray(expected))
      return unassertedEventFields(expected, actual, ruleType !== 'normalization');
  } catch { /* Incomplete output or a complex assertion cannot authorize a field replacement. */ }
  return [];
}

/**
 * A passed test that still needs attention: new unasserted fields or a missing/invalid NF status.
 * The tab shows it as a Warning, like the shared results and the Object Tree do.
 */
export function hasPassingWarning(test: UnitTest, ruleType: RuleType): boolean {
  if (test.status !== 'Success') return false;
  const summary = test.feedback?.summary;
  if (summary) return summary.kind === 'warning' || !!summary.statusIssue;
  return unassertedFieldsOf(test, ruleType).length > 0;
}
