import { normalizationImplicitFields, type NormalizationFqdnEvidence } from './normalizationEventPolicy';

/** Generated transport/enrichment bookkeeping is not an untested domain field. */
export const CORRELATION_GENERATED_FIELDS = [
  'body', '_subjects', '_objects', '_rule', 'time', 'taxonomy_version',
  'generator.version', 'generator.type', 'count', 'uuid', 'incident.name',
  'primary_siem_app_id', 'siem_id', 'origin_app_id', 'normalized',
  'subevents', 'subevents.time', '_applied_enrichment_rules'
] as const;

/** Integration labels accumulate in nondeterministic enrichment order; only unit enrichment asserts them by default. */
export function preserveUnitEnrichmentLabels(kind: 'normalization' | 'correlation-unit' | 'integration', rulePath: string): boolean {
  return kind === 'correlation-unit' && /\.en$/i.test(rulePath);
}

export function unassertedEventFields(expected: Record<string, unknown>, actual: Record<string, unknown>,
  correlation: boolean, preserveLabels = false, appendixFqdn: NormalizationFqdnEvidence = false): string[] {
  // An expected drop is reported by the SDK with the discarded event's payload.
  // Only the fields explicitly asserted in expect matter for this outcome.
  if (correlation && expected._dropped === true && actual._dropped === true) return [];
  const ignored = new Set<string>(['_rule', 'system_id', 'uuid', '_applied_enrichment_rules',
    ...(correlation ? CORRELATION_GENERATED_FIELDS : []),
    ...(!correlation ? normalizationImplicitFields(actual, appendixFqdn) : []),
    ...(correlation && !preserveLabels ? ['labels'] : [])]);
  return Object.keys(actual).filter(field => !Object.prototype.hasOwnProperty.call(expected, field) &&
    !ignored.has(field) && !/(?:^|\.)system_id$/.test(field));
}
