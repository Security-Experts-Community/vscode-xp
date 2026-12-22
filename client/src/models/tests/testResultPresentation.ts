import { isDeepStrictEqual } from 'util';
import type { ReplayCaseResult } from '../diagnostics/sdkTestReplay';
import { TestScenario } from '../../helpers/testScenario';
import { matchesAggregate } from './aggregateHash';
import { hasLosslessJsonNumbers, compactJsonLiterals, preservesJsonMembers } from '../../helpers/jsonNumberSafety';
import { preserveUnitEnrichmentLabels, unassertedEventFields } from './expectationFieldCoverage';
import { eventAssertionFields, isEventAssertionField } from './eventAssertionPolicy';
import { normalizationComparableEvent, normalizationStatusIssue } from './normalizationEventPolicy';

import {TestResultFieldDifference, TestResultSummary} from './testResultTypes';
export type {TestResultFieldDifference, TestResultSummary} from './testResultTypes';
const MAX_FIELDS = 50;
const MAX_SOURCE = 1024 * 1024;
const own = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const object = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const display = (value: unknown): string => value === undefined ? '<undefined>' : JSON.stringify(value);

/** Locate a balanced literal without interpreting numeric tokens or arrows inside quoted strings. */
function jsonEnd(source: string, start: number): number | undefined {
  const stack: string[] = [];
  let quoted = false, escaped = false;
  for (let index = start; index < source.length; index++) {
    const char = source[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{' || char === '[') stack.push(char);
    else if (char === '}' || char === ']') {
      if (stack.pop() !== (char === '}' ? '{' : '[')) return undefined;
      if (!stack.length) return index + 1;
    }
  }
  return undefined;
}

function protocolOutput(source: string): string {
  return source.replace(/^[\t ]*TEST_PIPELINE ::[\t ]?/gm, '');
}

/** Preserve line offsets while excluding JSON payloads from SDK protocol recognition. */
function maskPayloads(source: string): string {
  const starts = /^[\t ]*(?:Event[\t ]*|\[From[A-Za-z]+\][\t ]*)?([\[{])/gm;
  let result = '', cursor = 0, match: RegExpExecArray;
  while ((match = starts.exec(source))) {
    const start = match.index + match[0].length - 1;
    const end = jsonEnd(source, start);
    if (end === undefined) continue;
    try { JSON.parse(source.slice(start, end)); } catch { continue; }
    result += source.slice(cursor, start) + source.slice(start, end).replace(/[^\r\n]/g, ' ');
    cursor = end;
    starts.lastIndex = end;
  }
  return result + source.slice(cursor);
}

function arrowValues(source: string): [string, string] | undefined {
  let quoted = false, escaped = false, depth = 0, arrow = -1;
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{' || char === '[') depth++;
    else if (char === '}' || char === ']') { if (--depth < 0) return undefined; }
    else if (!depth && char === '=' && source[index + 1] === '>') {
      if (arrow !== -1) return undefined;
      arrow = index++;
    }
  }
  if (quoted || depth || arrow < 0) return undefined;
  const values = [source.slice(0, arrow).trim(), source.slice(arrow + 2).trim()];
  if (values.some(value => !value)) return undefined;
  return values.map(value => {
    try { JSON.parse(value); return compactJsonLiterals(value); } catch { return value; }
  }) as [string, string];
}

function sdkDetails(output: string): { fields: TestResultFieldDifference[]; counts: { expected: number; actual: number }[] } {
  const source = protocolOutput(output.length > MAX_SOURCE ? output.slice(0, MAX_SOURCE) : output);
  const lines = source.split(/\r?\n/), masked = maskPayloads(source).split(/\r?\n/);
  const fields: TestResultFieldDifference[] = [], counts: { expected: number; actual: number }[] = [];
  const fieldStart = /^[\t ]*([A-Za-z_][A-Za-z0-9_.]*(?:\[\d+\])?)[\t ]*:[\t ]*(.*)$/;
  let active = false;
  for (let index = 0; index < lines.length; index++) {
    const count = /^[\t ]*Expect(?:ed)?[\t ]+(\d+),[\t ]*got[\t ]+(\d+)\b/i.exec(masked[index]);
    if (count && Number.isSafeInteger(Number(count[1])) && Number.isSafeInteger(Number(count[2])))
      counts.push({ expected: Number(count[1]), actual: Number(count[2]) });
    const marker = /^[\t ]*Different:[\t ]*(.*)$/.exec(masked[index]);
    let line = lines[index];
    if (marker) { active = true; line = line.slice(line.indexOf('Different:') + 10); }
    if (!active || !line.trim()) continue;
    const field = fieldStart.exec(line);
    if (!field || (!marker && !fieldStart.test(masked[index]))) { active = false; continue; }
    let body = field[2], values = arrowValues(body), end = index;
    while (!values && end + 1 < lines.length && end - index < 256) {
      const next = lines[end + 1];
      if (fieldStart.test(masked[end + 1]) || /^[\t ]*(?:Event\b|Expect(?:ed)?\b|Different:|Got\b|Statistics:|\[From)/.test(masked[end + 1])) break;
      body += '\n' + next;
      end++;
      values = arrowValues(body);
    }
    if (values) {
      fields.push({ field: field[1], before: values[0], after: values[1] });
      index = end;
    } else active = false;
  }
  return { fields: fields.filter(field => isEventAssertionField(field.field)), counts };
}

function expectation(result: ReplayCaseResult): { value?: Record<string, unknown>; reason?: string; isolated?: boolean } {
  const source = result.expected || result.scenario || '';
  if (!source || source.length > MAX_SOURCE) return { reason: 'unreadable-expectation' };
  try {
    let json = source;
    let isolated = false;
    if (result.kind !== 'normalization') {
      const scenario = new TestScenario(source);
      const assertions = scenario.directives.filter(directive => directive.kind === 'expectation');
      if (assertions.length !== 1) return { reason: assertions.length > 1 ? 'multiple-assertions' : 'unreadable-expectation' };
      const assertion = assertions[0];
      if (assertion.cardinality !== '1') return { reason: /^\d+$/.test(assertion.cardinality || '') && Number(assertion.cardinality) > 1
        ? 'count-mismatch' : 'non-positive-assertion' };
      if (assertion.jsonStart === undefined) return { reason: 'unreadable-expectation' };
      json = source.slice(assertion.jsonStart, assertion.jsonEnd);
      if (result.kind === 'integration' && result.status === 'failed' && json.includes('.hash"'))
        isolated = TestScenario.inputOnly(source.slice(0, assertion.start)) &&
          TestScenario.inputOnly(source.slice(assertion.jsonEnd));
    }
    const value = JSON.parse(json);
    if (!object(value)) return { reason: 'unreadable-expectation' };
    return hasLosslessJsonNumbers(json) ? { value,
      isolated: isolated && preservesJsonMembers(json, JSON.stringify(value)) } : { reason: 'unsafe-numbers' };
  } catch { return { reason: 'unreadable-expectation' }; }
}

function preciseNumbers(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
  return !value || typeof value !== 'object' || Object.values(value).every(preciseNumbers);
}

function reportedEvents(output: string): Record<string, unknown>[] {
  const source = protocolOutput(output.slice(0, MAX_SOURCE)), events: Record<string, unknown>[] = [];
  const marker = /^[\t ]*Event[\t ]*(?=\{)/gm;
  let match: RegExpExecArray;
  while ((match = marker.exec(source))) {
    const start = match.index + match[0].length, end = jsonEnd(source, start);
    if (end === undefined) continue;
    try {
      const event = JSON.parse(source.slice(start, end));
      if (object(event)) events.push(event);
    } catch { /* An incomplete report is not positive candidate evidence. */ }
    marker.lastIndex = end;
  }
  return events;
}

function candidates(result: ReplayCaseResult, expected: Record<string, unknown>): Record<string, unknown>[] {
  const savedEvents = (result.actualEvents || []).filter(object);
  // A failed SDK comparison may report its candidate without writing an actual-events file.
  // Only explicitly marked Event objects count; expected JSON and pipeline inputs never do.
  const events = savedEvents.length ? savedEvents : reportedEvents(result.output || '');
  if (result.kind === 'normalization') return events;
  // event_src.rule can be an asserted payload field of an otherwise identifiable correlation.
  // Do not require every possible identity field to match: that would hide its own field mismatch.
  const identity = ['correlation_name', 'aggregation_name', 'event_src.rule']
    .find(field => typeof expected[field] === 'string' && expected[field] !== '');
  if (identity) return events.filter(event => event[identity] === expected[identity]);
  const parts = result.rulePath.replace(/\\/g, '/').split('/');
  const filename = parts.pop() || '', owner = parts.pop();
  if (/\.co$/i.test(filename)) return events.filter(event => event.correlation_name === owner ||
    (!event.correlation_name && event['event_src.rule'] === owner));
  if (/\.agr$/i.test(filename)) return events.filter(event => event.aggregation_name === owner);
  return events.filter(event => !event.correlation_name && !event.aggregation_name);
}

/** A failed assertion is not necessarily a missing emit or an SDK crash. Never choose a "closest" event. */
export function integrationCountLabel(output: string, language: string): string | undefined {
  const { counts } = sdkDetails(output || '');
  if (counts.length !== 1) return;
  const { expected, actual } = counts[0];
  if (expected === actual || (expected === 1 && actual === 0)) return;
  return language.startsWith('ru')
    ? 'Ожидалось совпадений ' + expected + ', получено ' + actual
    : 'Expected ' + expected + ' matches, got ' + actual;
}

export function summarizeTestResult(result: ReplayCaseResult, options?: { allFields?: boolean }): TestResultSummary {
  const summary = summarizeOutcome(result, options);
  // The mandatory-status check judges the single emitted NF event; it never changes kind, so Replace stays scoped to expectations.
  if (result.kind !== 'normalization' || (result.status !== 'passed' && result.status !== 'failed')) return summary;
  const savedEvents = (result.actualEvents || []).filter(object);
  // Passed results never rescan a potentially large SDK log; a failed comparison may only report its candidate there.
  const events = savedEvents.length || result.status === 'passed' ? savedEvents : reportedEvents(result.output || '');
  if (events.length !== 1) return summary;
  const issue = normalizationStatusIssue(events[0]);
  return issue ? { ...summary, statusIssue: issue, ...(issue === 'invalid' ? { statusValue: display(events[0].status).slice(0, 200) } : {}) } : summary;
}

function summarizeOutcome(result: ReplayCaseResult, options?: { allFields?: boolean }): TestResultSummary {
  const clip = (value: string) => !options?.allFields && value.length > 4096 ? value.slice(0, 4096) + '…' : value;
  const summary = (kind: TestResultSummary['kind'], fields: TestResultFieldDifference[] = [], reason?: string): TestResultSummary => ({
    kind, fields: (options?.allFields ? fields : fields.slice(0, MAX_FIELDS)).map(field => ({ field: field.field, before: clip(field.before), after: clip(field.after) })),
    ...(!options?.allFields && (fields.length > MAX_FIELDS || fields.some(field => field.before.length > 4096 || field.after.length > 4096)) ? {truncated:true} : {}),
    fieldCount: fields.length, ...(reason ? { reason } : {})
  });
  if (result.status === 'cancelled') return summary('cancelled');
  if (result.status === 'error') return summary('error', [],
    result.actualEventJson?.some(event => !hasLosslessJsonNumbers(event)) ? 'unsafe-numbers' : 'execution-error');
  const parsed = expectation(result);
  if (result.status === 'passed') {
    if (result.kind === 'integration' && TestScenario.inputOnly(result.expected))
      return summary('warning', [], 'no-assertion');
    if (!parsed.value) return summary('passed');
    const selected = candidates(result, parsed.value);
    if (selected.length !== 1) return summary('passed');
    const added = unassertedEventFields(parsed.value, selected[0], result.kind !== 'normalization', preserveUnitEnrichmentLabels(result.kind, result.rulePath), result.appendixFqdn);
    return added.length ? summary('warning', added.map(field => ({ field, before: '<missing>', after:
      preciseNumbers(selected[0][field]) ? display(selected[0][field]) : '<unsafe number>' })),
      'unasserted-fields') : summary('passed');
  }
  const sdk = sdkDetails(result.output || '');
  const counts = sdk.counts.length === 1 ? { expectedCount: sdk.counts[0].expected, actualCount: sdk.counts[0].actual } : {};
  const answer = (kind: TestResultSummary['kind'], fields: TestResultFieldDifference[] = [], reason?: string) => ({ ...summary(kind, fields, reason), ...counts });
  if (!parsed.value) return answer('assertion', sdk.fields, parsed.reason);
  if (sdk.counts.length > 1 || sdk.counts.some(count => count.expected !== 1 || count.actual > 1))
    return answer('assertion', sdk.fields, 'count-mismatch');
  const selected = candidates(result, parsed.value);
  if (selected.length > 1) return answer('assertion', sdk.fields, 'ambiguous-events');
  if (!selected.length) return sdk.fields.length && !result.actualEvents?.length
    ? answer('assertion', sdk.fields, 'candidate-unavailable') : answer('no-event', [], 'event-not-produced');
  // NF follows the runner's comparison policy: time/recv_time and appendix host aliases are not
  // compared, and an omitted importance means "info" (a failure caused by it must stay visible).
  const normalization = result.kind === 'normalization';
  const expected = normalization ? (eventAssertionFields(parsed.value).length ? normalizationComparableEvent(parsed.value, Boolean, parsed.value) : {}) : parsed.value;
  const actual = normalization ? normalizationComparableEvent(selected[0], Boolean, expected) : selected[0];
  if (!eventAssertionFields(expected).every(field => preciseNumbers(actual[field]))) return answer('assertion', sdk.fields, 'unsafe-numbers');
  const fields = eventAssertionFields(expected).filter(field => !own(actual, field) || !isDeepStrictEqual(expected[field], actual[field]))
    .map(field => ({ field, before: own(parsed.value, field) ? display(parsed.value[field]) : '<missing>', after: own(actual, field) ? display(actual[field]) : '<missing>' }));
  // Evaluate the explicit assertion before offering any newly observed fields.
  // Never downgrade a protocol error, an ambiguous event or a guessed match from a log.
  if (fields.length === 1 && parsed.isolated && !result.error && result.actualEvents?.includes(actual) &&
      typeof expected.correlation_name === 'string' && expected.correlation_name !== '' &&
      !own(expected, '_rule') && sdk.fields.length === 0 &&
      sdk.counts.every(count => count.expected === 1 && count.actual === 0) &&
      matchesAggregate(fields[0].field, expected[fields[0].field], actual)) {
    return answer('warning', fields, 'missing-aggregate-hash');
  }
  if (fields.length) for (const field of unassertedEventFields(expected, actual, !normalization, preserveUnitEnrichmentLabels(result.kind, result.rulePath), result.appendixFqdn))
    fields.push({ field, before: '<missing>', after: preciseNumbers(actual[field]) ? display(actual[field]) : '<unsafe number>' });
  return fields.length ? answer('differences', fields) : answer('assertion', [], 'no-field-differences');
}

function prettyJson(source: string, eol: string, base: string): string {
  JSON.parse(source);
  const tokens = source.match(/"(?:[^"\\]|\\[\s\S])*"|true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}\[\],:]/g) || [];
  let result = '', depth = 0;
  const newline = () => eol + base + '  '.repeat(depth);
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === '{' || token === '[') {
      result += token;
      if (tokens[index + 1] === (token === '{' ? '}' : ']')) result += tokens[++index];
      else { depth++; result += newline(); }
    } else if (token === '}' || token === ']') { depth--; result += newline() + token; }
    else if (token === ',') result += ',' + newline();
    else if (token === ':') result += ': ';
    else result += token;
  }
  return result;
}

/** Display only. JSON tokens (including overprecision numbers), comments and unknown text are preserved. */
export function prettyTestResultCode(source: string): string {
  if (!source || source.length > MAX_SOURCE) return source;
  try {
    const eol = source.includes('\r\n') ? '\r\n' : '\n';
    const trimmed = source.trim();
    if (trimmed[0] === '[') {
      const value = JSON.parse(trimmed);
      if (Array.isArray(value)) return source.slice(0, source.indexOf(trimmed)) + prettyJson(trimmed, eol, '') + source.slice(source.indexOf(trimmed) + trimmed.length);
    }
    const scenario = new TestScenario(source);
    let result = '', cursor = 0;
    for (const directive of scenario.directives) {
      if (directive.jsonStart === undefined) continue;
      const start = directive.jsonStart, end = directive.jsonEnd;
      const lineStart = source.lastIndexOf('\n', start - 1) + 1;
      const indentation = /^[\t ]*/.exec(source.slice(lineStart))[0];
      result += source.slice(cursor, start) + prettyJson(source.slice(start, end), eol, indentation);
      cursor = end;
    }
    return result + source.slice(cursor);
  } catch { return source; }
}
