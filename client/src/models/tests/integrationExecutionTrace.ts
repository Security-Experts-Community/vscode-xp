import { subprocessExitCodes } from '../siemj/subprocessExitCodes';
/** Read-only SDK observations. This is not a rule interpreter or a test verdict. */
export interface IntegrationExecutionEvent {
  json: string;
  id?: string;
  name?: string;
  truncated?: boolean;
}

export interface IntegrationExecutionStage {
  id: 'normalization' | 'enrichment' | 'correlation';
  status: 'observed' | 'not-reported';
  count: number;
  /** Explicit normalized:false observations, not a test failure verdict. */
  unrecognizedCount?: number;
  events: IntegrationExecutionEvent[];
  truncated?: boolean;
}

export interface IntegrationExecutionRule {
  name: string;
  count: number;
  role: 'owner' | 'upstream';
  observation: 'emitted' | 'statistics-only' | 'not-observed';
  filters?: { name: string; count: number; uuids?: string[] }[];
}

export interface IntegrationExecutionTrace {
  version: 1;
  outcome: 'passed' | 'failed' | 'error' | 'cancelled';
  reason: 'passed' | 'expectation-differences' | 'assertion-failed' | 'execution-failed' | 'cancelled' | 'unavailable';
  availability: 'available' | 'partial' | 'unavailable';
  stages: IntegrationExecutionStage[];
  rules: IntegrationExecutionRule[];
  errors: string[];
  truncated: boolean;
}

// Only an intact SDK report with an explicit emit count for every observed
// owner key supports this display claim. Older summaries carry no such proof.
const zeroOwnerEmissions = new WeakSet<IntegrationExecutionTrace>();

export function reportsZeroOwnerEmissions(trace: IntegrationExecutionTrace): boolean {
  return zeroOwnerEmissions.has(trace);
}

export interface IntegrationExecutionInput {
  ownerName: string;
  report?: string;
  reportTruncated?: boolean;
  output?: string;
  actualEvents?: readonly (Record<string, unknown> | string)[];
  status: string;
  expected?: string;
  ruleCode?: string;
  error?: string;
}

const MAX_REPORT = 1024 * 1024;
const MAX_OUTPUT = 64 * 1024;
const MAX_RULE_CODE = 64 * 1024;
const MAX_EVENTS = 24;
const MAX_JSON = 8192;
const MAX_TOTAL_JSON = 128 * 1024;
const MAX_ACTUAL_EVENTS = 256;
const MAX_RULES = 64;
const MAX_FILTERS = 32;
const MAX_UUIDS = 32;
const MAX_ERRORS = 8;
const MAX_ERROR = 1024;
const MAX_NAME = 256;
const string = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined;
const name = (value: unknown): string | undefined => string(value)?.slice(0, MAX_NAME);

/** Extract a leading object only. Never mistake later table/expect JSON for a stage event. */
function leadingObject(text: string): string | undefined {
  let start = 0;
  while (start < text.length && /\s/.test(text[start])) start++;
  if (text[start] !== '{') return undefined;
  let depth = 0, quoted = false, escaped = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return text.slice(start, index + 1);
  }
  return undefined;
}

/** Literal producer references are not necessarily required branches. Do not infer execution. */
function literalReferences(code: string): string[] {
  const tokens = code.slice(0, MAX_RULE_CODE).match(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\r\n]*|#[^\r\n]*|[A-Za-z_][\w.]*|==|!=|[^\s]/g) || [];
  const live = tokens.filter(token => !token.startsWith('//') && !token.startsWith('/*') && !token.startsWith('#'));
  const names = new Set<string>();
  const add = (token: string) => {
    try {
      const value = token?.startsWith('"') ? JSON.parse(token) : token?.startsWith("'") && token.endsWith("'")
        ? token.slice(1, -1).replace(/\\(['\\])/g, '$1') : undefined;
      if (typeof value === 'string' && value) names.add(value.slice(0, MAX_NAME));
    } catch { /* An unfinished source string is not an authoritative reference. */ }
  };
  for (let index = 0; index < live.length && names.size < MAX_RULES; index++) {
    if (live[index]?.toLowerCase() !== 'correlation_name') continue;
    if (live[index + 1] === '==' && !['+', '-', '*', '/', '%', '.'].includes(live[index + 3])) add(live[index + 2]);
    else if (live[index + 1]?.toLowerCase() === 'in' && live[index + 2] === '[') {
      let cursor = index + 3;
      const literals: string[] = [];
      while (cursor < live.length && live[cursor] !== ']') {
        if (!/^["']/.test(live[cursor])) break;
        literals.push(live[cursor++]);
        if (live[cursor] === ',') cursor++;
        else if (live[cursor] !== ']') break;
      }
      if (live[cursor] === ']') for (const literal of literals) if (names.size < MAX_RULES) add(literal);
    }
  }
  return [...names];
}

/**
 * Parse only data already produced by this test. No filesystem, SDK execution,
 * source traversal, normalization fallback, or inference that a filter failed.
 */
export function summarizeIntegrationExecution(input: IntegrationExecutionInput): IntegrationExecutionTrace {
  const outcome = input.status === 'passed' || input.status === 'Success' ? 'passed'
    : input.status === 'failed' || input.status === 'Failed' ? 'failed'
      : input.status === 'cancelled' ? 'cancelled' : 'error';
  let truncated = !!input.reportTruncated || (input.report?.length || 0) > MAX_REPORT ||
    (input.output?.length || 0) > MAX_OUTPUT || (input.ruleCode?.length || 0) > MAX_RULE_CODE;
  let malformed = false;
  let jsonBudget = MAX_TOTAL_JSON;
  const report = (input.report || '').slice(0, MAX_REPORT), output = (input.output || '').slice(0, MAX_OUTPUT);
  const stages: IntegrationExecutionStage[] = ['normalization', 'enrichment', 'correlation'].map(id => ({
    id: id as IntegrationExecutionStage['id'], status: 'not-reported', count: 0, events: []
  }));
  const stageMap = new Map(stages.map(stage => [stage.id, stage]));
  const rules = new Map<string, IntegrationExecutionRule>();
  const emittedCounts = new Map<string, number>();
  let visibleOwnerOutput = false;
  const isOwnerOutput = (value: Record<string, unknown>) => !!input.ownerName &&
    (value.correlation_name === input.ownerName || value.aggregation_name === input.ownerName);
  const getRule = (ruleName: string): IntegrationExecutionRule | undefined => {
    const key = ruleName.slice(0, MAX_NAME);
    if (key !== ruleName) truncated = true;
    let rule = rules.get(key);
    if (!rule && rules.size < MAX_RULES) {
      rule = { name: key, count: 0, role: key === input.ownerName ? 'owner' : 'upstream', observation: 'not-observed' };
      rules.set(key, rule);
    } else if (!rule) truncated = true;
    return rule;
  };
  if (input.ownerName) getRule(input.ownerName);
  for (const reference of literalReferences(input.ruleCode || '')) getRule(reference);
  const addEvent = (stage: IntegrationExecutionStage, json: string, value: Record<string, unknown>) => {
    stage.status = 'observed'; stage.count++;
    if (stage.id === 'normalization' && value.normalized === false) {
      stage.unrecognizedCount = (stage.unrecognizedCount || 0) + 1;
    }
    if (isOwnerOutput(value)) visibleOwnerOutput = true;
    if (stage.events.length < MAX_EVENTS && jsonBudget > 0) {
      const length = Math.min(MAX_JSON, jsonBudget);
      const event: IntegrationExecutionEvent = { json: json.slice(0, length),
        id: name(value.uuid) || name(value.id), name: name(value.correlation_name) || name(value.aggregation_name) || name(value.id) };
      jsonBudget -= event.json.length;
      if (json.length > length) { event.truncated = true; stage.truncated = truncated = true; }
      stage.events.push(event);
    } else stage.truncated = truncated = true;
    if (stage.id === 'correlation') {
      const ruleName = name(value.correlation_name) || name(value.aggregation_name);
      if (ruleName) {
        const rule = getRule(ruleName);
        if (rule) { rule.count++; rule.observation = 'emitted'; }
      }
    }
  };

  // Every marker owns one leading JSON object, including multiline objects.
  // All stage names delimit the segment so Aggregator/Identifier JSON cannot
  // accidentally be attributed to an adjacent supported stage.
  const marker = /^[\t ]*\[From([A-Za-z]+)\][\t ]*/gm;
  let previous: RegExpExecArray | null = null;
  const consume = (match: RegExpExecArray, end: number) => {
    const id = match[1] === 'Normalizer' ? 'normalization'
      : match[1] === 'Enricher' ? 'enrichment' : match[1] === 'Correlator' ? 'correlation' : undefined;
    if (!id) return;
    const segment = report.slice(match.index + match[0].length, end);
    const json = leadingObject(segment);
    if (!json) { malformed = true; return; }
    try {
      const event = JSON.parse(json);
      if (!event || Array.isArray(event) || typeof event !== 'object') { malformed = true; return; }
      addEvent(stageMap.get(id), json, event);
    } catch { malformed = true; }
  };
  let match: RegExpExecArray | null;
  while ((match = marker.exec(report))) {
    if (previous) consume(previous, match.index);
    previous = match;
  }
  if (previous) consume(previous, report.length);

  // Actual output is a filtered projection and cannot stand in for unreported
  // normalization/enrichment stages. It can still prove an emitted rule event.
  const correlation = stageMap.get('correlation');
  if ((input.actualEvents?.length || 0) > MAX_ACTUAL_EVENTS) truncated = true;
  const reportedCorrelation = !!correlation.count;
  const inspectActuals = (recordEvents: boolean) => {
    for (const event of (input.actualEvents || []).slice(0, MAX_ACTUAL_EVENTS)) {
      let json: string, value: Record<string, unknown>;
      try {
        json = typeof event === 'string' ? event : JSON.stringify(event);
        if (json.length > MAX_REPORT) { truncated = true; continue; }
        value = typeof event === 'string' ? JSON.parse(event) : event;
        if (!value || typeof value !== 'object' || Array.isArray(value) ||
            !(name(value.correlation_name) || name(value.aggregation_name))) continue;
      } catch { malformed = true; continue; }
      if (recordEvents) addEvent(correlation, json, value);
      else if (isOwnerOutput(value)) { visibleOwnerOutput = true; break; }
    }
  };
  if (!reportedCorrelation) inspectActuals(true);

  const statisticsStart = /^Correlation statistics:[\t ]*\r?$/m.exec(report);
  let ownerGroups = 0, explicitOwnerZeroGroups = 0, ownerStatisticsConsistent = true;
  if (statisticsStart) {
    const rest = report.slice(statisticsStart.index + statisticsStart[0].length);
    const end = /^Event conditions:|^Events pipeline:|^Contents of the table lists/m.exec(rest)?.index ?? rest.length;
    let current: IntegrationExecutionRule | undefined;
    let currentFilter: { name: string; count: number; uuids?: string[] } | undefined;
    let ownerGroupHasEmit = false;
    for (const line of rest.slice(0, end).split(/\r?\n/)) {
      const declaration = /^rule\s+(\S+)(?:\s+.*)?$/.exec(line);
      if (declaration) {
        current = getRule(declaration[1]);
        currentFilter = undefined;
        ownerGroupHasEmit = false;
        if (current?.role === 'owner') ownerGroups++;
        continue;
      }
      if (!current) continue;
      const hit = /^\s{4}([^\s:][^:]*):\s*(\d+)\s*$/.exec(line);
      if (hit) {
        const count = Number(hit[2]);
        if (!Number.isSafeInteger(count)) { malformed = true; continue; }
        if (current.observation === 'not-observed') current.observation = 'statistics-only';
        currentFilter = undefined;
        if (hit[1] === 'emit') {
          emittedCounts.set(current.name, Math.min(Number.MAX_SAFE_INTEGER, (emittedCounts.get(current.name) || 0) + count));
          if (current.role === 'owner') {
            if (ownerGroupHasEmit || count !== 0) ownerStatisticsConsistent = false;
            else explicitOwnerZeroGroups++;
            ownerGroupHasEmit = true;
          }
        }
        else {
          const filters = current.filters || (current.filters = []);
          currentFilter = filters.find(filter => filter.name === hit[1]);
          if (currentFilter) currentFilter.count = Math.min(Number.MAX_SAFE_INTEGER, currentFilter.count + count);
          else if (filters.length < MAX_FILTERS) { currentFilter = { name: hit[1].slice(0, MAX_NAME), count }; filters.push(currentFilter); }
          else truncated = true;
        }
        continue;
      }
      const uuid = /^\s{8}UUIDs:\s*(.*)$/.exec(line);
      if (uuid && currentFilter && uuid[1]) {
        const values = new Set(currentFilter.uuids || []);
        for (const value of uuid[1].split(/,\s*/)) {
          const key = value.trim().slice(0, MAX_NAME);
          if (!key || values.has(key)) continue;
          if (values.size >= MAX_UUIDS) { truncated = true; break; }
          values.add(key);
        }
        currentFilter.uuids = [...values];
      }
    }
    for (const [ruleName, count] of emittedCounts) {
      const rule = rules.get(ruleName);
      // Event counts are direct observations; statistics supply counts only
      // when the event section is absent, never add the same emissions twice.
      if (!rule.count) rule.count = count;
      if (rule.count) rule.observation = 'emitted';
    }
  }

  const errors: string[] = [];
  const addError = (value: string) => {
    const clipped = value.slice(0, MAX_ERROR);
    if (!clipped || errors.includes(clipped)) return;
    if (errors.length < MAX_ERRORS) errors.push(clipped); else truncated = true;
    if (value.length > MAX_ERROR) truncated = true;
  };
  if (input.error) addError(input.error);
  for (const line of output.split(/\r?\n/)) {
    const clean = line.replace(/^[A-Z_]+\s*(?:\[Err\])?\s*::\s*/, '');
    if (/^[A-Z_]+\s*\[Err\]\s*::/.test(line) || /^(?:\[ERROR\]|\[Err\]|Error:|Exception:|Unhandled exception|fatal error)/i.test(clean) ||
        subprocessExitCodes(line).some(code => code !== 0 && code !== 1)) addError(clean);
  }
  const ownerGroupsReportZero = ownerStatisticsConsistent && ownerGroups > 0 && ownerGroups === explicitOwnerZeroGroups;
  // If the report contains only sibling emissions, a separately captured owner
  // event can contradict the zero counts. The fallback above and this check are exclusive.
  if (outcome === 'failed' && ownerGroupsReportZero && reportedCorrelation && !visibleOwnerOutput) inspectActuals(false);
  const hasObservations = stages.some(stage => stage.count > 0) || !!statisticsStart;
  const hasDetailedReport = /^Event conditions:|^Events pipeline:|^Correlation statistics:/m.test(report);
  const availability = !hasObservations && !hasDetailedReport ? 'unavailable'
    : truncated || malformed || !report || outcome === 'cancelled' || outcome === 'error' ? 'partial' : 'available';
  const ownerEmitted = rules.get(input.ownerName.slice(0, MAX_NAME))?.observation === 'emitted';
  const reason: IntegrationExecutionTrace['reason'] = outcome === 'passed' ? 'passed' : outcome === 'cancelled' ? 'cancelled'
    : outcome === 'failed' ? ownerEmitted && /^\s*(?:Different|Missing):/m.test(report + '\n' + output) ? 'expectation-differences' : 'assertion-failed'
      : input.status === 'pending' || input.status === 'Unknown' || input.status === 'skipped' ? 'unavailable' : 'execution-failed';
  const trace: IntegrationExecutionTrace = { version: 1, outcome, reason, availability, stages, rules: [...rules.values()], errors, truncated };
  if (outcome === 'failed' && availability === 'available' && errors.length === 0 && !visibleOwnerOutput &&
      ownerGroupsReportZero) zeroOwnerEmissions.add(trace);
  return trace;
}
