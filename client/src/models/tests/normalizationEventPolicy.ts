/** A failed control permits no new FQDN assertion, without claiming appendix provenance. */
export type NormalizationFqdnEvidence = boolean | 'unverified';

const APPENDIX_HOST_INPUTS: Readonly<Record<string, readonly string[]>> = {
  'event_src.host': ['event_src.fqdn', 'event_src.hostname', 'event_src.ip', 'recv_ipv4', 'recv_ipv6', 'recv_host'],
  'src.host': ['src.fqdn', 'src.hostname', 'src.ip', 'src.mac'],
  'dst.host': ['dst.fqdn', 'dst.hostname', 'dst.ip', 'dst.mac'],
  'external_src.host': ['external_src.fqdn', 'external_src.hostname', 'external_src.ip'],
  'external_dst.host': ['external_dst.fqdn', 'external_dst.hostname', 'external_dst.ip']
};

/** The existing NF comparison contract, not a blanket ignore list for integration output. */
export function normalizationIgnoredFields(event: Record<string, unknown>, isTruthy: (value: unknown) => boolean = Boolean): string[] {
  const truthy = (field: string) => Object.prototype.hasOwnProperty.call(event, field) && isTruthy(event[field]);
  return [
    ...['recv_time', 'time'].filter(truthy),
    ...Object.keys(APPENDIX_HOST_INPUTS).filter(field => APPENDIX_HOST_INPUTS[field].some(truthy))
  ];
}

/** Keep SDK actuals intact; comparison alone neutralizes service metadata, appendix aliases and default importance. */
export function normalizationComparableEvent(event: Record<string, unknown>, isTruthy: (value: unknown) => boolean = Boolean,
  checkedExpected?: Record<string, unknown>): Record<string, unknown> {
  const result = { ...event };
  delete result._rule;
  for (const field of normalizationIgnoredFields(event, isTruthy)) {
    // Preserve a direct host assertion which survived expected-side filtering.
    // The SDK may return extra host components absent from the expected subset.
    if (checkedExpected && Object.prototype.hasOwnProperty.call(APPENDIX_HOST_INPUTS, field) &&
        Object.prototype.hasOwnProperty.call(checkedExpected, field)) continue;
    delete result[field];
  }
  if (!isTruthy(result.importance)) result.importance = 'info';
  return result;
}

/** Generated NF expectations omit implicit fields only when not explicitly asserted already. */
export function normalizationImplicitFields(event: Record<string, unknown>, appendixFqdn: NormalizationFqdnEvidence = false): string[] {
  return [...normalizationIgnoredFields(event), ...(appendixFqdn ? ['event_src.fqdn'] : []), ...(event.importance === 'info' ? ['importance'] : [])];
}

// The appendix can replace a direct host assignment with null. Do not delete the authored check.
export function missingNormalizationHost(expected: Record<string, unknown>, actual: Record<string, unknown>): string | undefined {
  return [...Object.keys(APPENDIX_HOST_INPUTS), 'event_src.fqdn'].find(key =>
    Object.prototype.hasOwnProperty.call(expected, key) && !Object.prototype.hasOwnProperty.call(actual, key));
}

export const NORMALIZATION_STATUS_VALUES: readonly string[] = ['success', 'failure', 'ongoing'];
export type NormalizationStatusIssue = 'missing' | 'invalid';

/**
 * `status` is a mandatory normalized field (the KB pipeline rejects events without it).
 * Only the emitted event is judged: an expectation cannot repair a rule that never assigns it.
 */
export function normalizationStatusIssue(event: Record<string, unknown>): NormalizationStatusIssue | undefined {
  const status = Object.prototype.hasOwnProperty.call(event, 'status') ? event.status : undefined;
  if (status === undefined || status === null || (typeof status === 'string' && !status.trim())) return 'missing';
  return typeof status === 'string' && NORMALIZATION_STATUS_VALUES.includes(status) ? undefined : 'invalid';
}
