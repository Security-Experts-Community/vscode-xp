import { TestScenario } from '../../../helpers/testScenario';

/** Unlike Replace, a read-only comparison can inspect a negative or an any assertion. */
export function integrationViewAssertion(source: string): { event?: string; negative?: boolean; compound?: boolean } {
  const tests = new TestScenario(source).directives.filter(d => d.kind === 'expectation');
  if (tests.length > 1 || tests.some(d => d.cardinality === 'table_list')) return { compound: true };
  const entry = tests[0];
  if (!entry || entry.jsonStart === undefined || entry.jsonEnd === undefined) return {};
  // The scenario parser has already validated this object, including the
  // SDK's one-line trailing comma convention. Preserve all numeric lexemes.
  const event = source.slice(entry.jsonStart, entry.jsonEnd).replace(/,[\t ]*\}$/, '}');
  return { event,
    negative: entry.cardinality === 'not' || entry.cardinality === '0' };
}
