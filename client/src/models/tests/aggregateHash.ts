import type { ReplayStatus } from '../diagnostics/sdkTestReplay';
import type { TestResultSummary } from './testResultTypes';

type Event = Record<string, unknown>;

// Components in the order used by the SIEM normalization appendix.
const components = [['imphash', 32], ['md5', 32], ['sha1', 40], ['sha256', 64]] as const;
const aggregate = /^(?:object|(?:object|subject)\.process(?:\.parent)?)\.hash$/;

export function missingAggregate(expected: Event, actual: Event): string | undefined {
  return Object.keys(expected).find(field => aggregate.test(field) &&
    !Object.prototype.hasOwnProperty.call(actual, field));
}

/** A missing aggregate is explainable only if the emitted components recreate it exactly. */
export function matchesAggregate(field: string, value: unknown, actual: Event): boolean {
  if (!aggregate.test(field) || typeof value !== 'string' || Object.prototype.hasOwnProperty.call(actual, field))
    return false;
  const parts: string[] = [];
  for (const [name, length] of components) {
    const key = field + '.' + name;
    if (!Object.prototype.hasOwnProperty.call(actual, key)) continue;
    const digest = actual[key];
    if (typeof digest !== 'string' || digest.length !== length || !/^[a-fA-F0-9]+$/.test(digest)) return false;
    parts.push(name.toUpperCase() + ':' + digest);
  }
  return parts.length > 0 && value === parts.join(' ');
}

export function isAggregateWarning(summary?: Pick<TestResultSummary, 'kind' | 'reason'>): boolean {
  return summary?.kind === 'warning' && summary.reason === 'missing-aggregate-hash';
}

/** Keep the SDK result intact for freshness checks, reruns and export. */
export function reportedStatus(record: {
  result: { status: ReplayStatus };
  presentation?: TestResultSummary;
}): ReplayStatus | 'warning' {
  return record.result.status === 'failed' && isAggregateWarning(record.presentation) ? 'warning' : record.result.status;
}
