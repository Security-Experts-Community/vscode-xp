/** SDK pipeline bookkeeping is not an event assertion, even when authored in expect. */
export function isEventAssertionField(field: string): boolean {
  return field !== '_rule';
}

export function eventAssertionFields(event: Record<string, unknown>): string[] {
  return Object.keys(event).filter(isEventAssertionField);
}

/**
 * An unqualified enrichment assertion addresses the normalized event.
 * Never redirect a replacement to the sole event of a downstream rule.
 */
export function matchesEnrichmentStage(event: Record<string, unknown>, expected: Record<string, unknown>): boolean {
  if (expected.correlation_name) return event.correlation_name === expected.correlation_name;
  if (expected.aggregation_name) return event.aggregation_name === expected.aggregation_name;
  return !event.correlation_name && !event.aggregation_name;
}

/** Automatic expectation updates must not delete or rewrite authored service metadata. */
export function preserveServiceExpectationFields(expected: Record<string, unknown>,
  replacement: Record<string, unknown>): Record<string, unknown> {
  const result = { ...replacement };
  if (Object.prototype.hasOwnProperty.call(expected, '_rule')) result._rule = expected._rule;
  else delete result._rule;
  return result;
}
