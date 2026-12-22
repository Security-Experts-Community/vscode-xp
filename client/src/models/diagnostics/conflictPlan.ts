import * as crypto from 'crypto';
import * as path from 'path';
import { createPatch } from 'diff';

import { TestScenario } from '../../helpers/testScenario';

export type DiagnosticEvent = Record<string, unknown>;

/** These are SDK outputs, not expected subsets or events inferred from an ID/UUID. */
export interface ProducerCapture {
  producerPath: string;
  samplePath: string;
  inputHash: string;
  events: DiagnosticEvent[];
  /** Caller-proven stable emit identities. Ordinals alone are not sufficient for multiple emits. */
  emitKeys?: string[];
}

export interface ConflictDiagnostic {
  code:
    | 'missing-baseline'
    | 'missing-current'
    | 'ambiguous-emits'
    | 'ambiguous-event'
    | 'invalid-source'
    | 'unmapped-input'
    | 'missing-field'
    | 'validation-failed';
  message: string;
  path?: string;
}

export interface ConflictReplacement {
  start: number;
  end: number;
  before: string;
  after: string;
  producerPath: string;
  samplePath: string;
  inputHash: string;
  emitKey: string;
}

export interface ConflictChange {
  path: string;
  kind: 'scenario-input' | 'normalization-expectation';
  before: string;
  after: string;
  sourceHash: string;
  diff: string;
  replacements: ConflictReplacement[];
}

export interface ConflictPlan {
  id: string;
  repositoryRoot: string;
  contextHash: string;
  changes: ConflictChange[];
  diagnostics: ConflictDiagnostic[];
}

export interface ConflictSource {
  path: string;
  source: string;
}
export interface NormalizationExpectationSource extends ConflictSource {
  producerPath: string;
  samplePath: string;
  inputHash: string;
}

export interface ConflictPlanOptions {
  repositoryRoot: string;
  /** SDK/config/taxonomy/source revision fingerprint, rechecked before applying. */
  contextHash: string;
  previous: ProducerCapture[];
  current: ProducerCapture[];
  scenarios: ConflictSource[];
  normalizationExpectations?: NormalizationExpectationSource[];
}

interface EventMapping {
  previous: DiagnosticEvent;
  current: DiagnosticEvent;
  capture: ProducerCapture;
  emitKey: string;
}

export function conflictHash(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function canonicalEvent(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalEvent).join(',') + ']';
  if (value && typeof value === 'object') {
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map((key) => JSON.stringify(key) + ':' + canonicalEvent(value[key]))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(value);
}

function captureKey(
  capture: Pick<ProducerCapture, 'producerPath' | 'samplePath' | 'inputHash'>
): string {
  const normalize = (file: string) =>
    process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
  return JSON.stringify([
    normalize(capture.producerPath),
    normalize(capture.samplePath),
    capture.inputHash
  ]);
}

function isEvent(value: unknown): value is DiagnosticEvent {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const replayIdentifiers = ['uuid', 'subevents'];
function eventContract(value: DiagnosticEvent): DiagnosticEvent {
  if (typeof value.correlation_name !== 'string' || !value.correlation_name) return value;
  return Object.fromEntries(
    Object.entries(value).filter(([field]) => !replayIdentifiers.includes(field))
  );
}
function eventKey(value: DiagnosticEvent): string {
  return canonicalEvent(eventContract(value));
}

function formatLike(value: unknown, original: string): string {
  if (!original.includes('\n')) return JSON.stringify(value);
  const indent = /\n([\t ]+)\S/.exec(original)?.[1] ?? '  ';
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  return JSON.stringify(value, null, indent).replace(/\n/g, eol);
}

function projectSubset(template: unknown, actual: unknown): unknown {
  if (Array.isArray(template)) {
    if (!Array.isArray(actual) || actual.length !== template.length)
      throw new Error('Изменилась форма массива проверки');
    return template.map((value, index) => projectSubset(value, actual[index]));
  }
  if (isEvent(template)) {
    if (!isEvent(actual)) throw new Error('Изменилась форма JSON-проверки');
    return Object.fromEntries(
      Object.keys(template).map((key) => {
        if (!Object.prototype.hasOwnProperty.call(actual, key))
          throw new Error(`В новом результате отсутствует проверяемое поле ${key}`);
        return [key, projectSubset(template[key], actual[key])];
      })
    );
  }
  return actual;
}

function isSubset(template: unknown, actual: unknown): boolean {
  try {
    return canonicalEvent(template) === canonicalEvent(projectSubset(template, actual));
  } catch {
    return false;
  }
}

/** Produce an immutable-by-hash preview. No disk writes or expectation acceptance happen here. */
export function buildConflictPlan(options: ConflictPlanOptions): ConflictPlan {
  const plan: ConflictPlan = {
    id: '',
    repositoryRoot: path.resolve(options.repositoryRoot),
    contextHash: options.contextHash,
    changes: [],
    diagnostics: []
  };
  const previous = new Map<string, ProducerCapture[]>();
  const current = new Map<string, ProducerCapture[]>();
  for (const capture of options.previous)
    previous.set(captureKey(capture), [...(previous.get(captureKey(capture)) ?? []), capture]);
  for (const capture of options.current)
    current.set(captureKey(capture), [...(current.get(captureKey(capture)) ?? []), capture]);
  const mappings: EventMapping[] = [];
  for (const key of new Set([...previous.keys(), ...current.keys()])) {
    const old = previous.get(key);
    const next = current.get(key);
    const capture = old?.[0] ?? next?.[0];
    if (!old || !next) {
      plan.diagnostics.push({
        code: old ? 'missing-current' : 'missing-baseline',
        path: capture.samplePath,
        message:
          'Нет пары полных SDK-результатов с тем же producer, исходным примером и хешем входа'
      });
      continue;
    }
    if (
      old.length !== 1 ||
      next.length !== 1 ||
      !capture.inputHash ||
      !old[0].events.every(isEvent) ||
      !next[0].events.every(isEvent)
    ) {
      plan.diagnostics.push({
        code: 'ambiguous-emits',
        path: capture.samplePath,
        message: 'Неоднозначные или некорректные SDK-захваты'
      });
      continue;
    }
    if (old[0].events.length === 1 && next[0].events.length === 1) {
      mappings.push({
        previous: old[0].events[0],
        current: next[0].events[0],
        capture,
        emitKey: 'single'
      });
      continue;
    }
    const oldKeys = old[0].emitKeys;
    const newKeys = next[0].emitKeys;
    if (
      !oldKeys ||
      !newKeys ||
      oldKeys.length !== old[0].events.length ||
      newKeys.length !== next[0].events.length ||
      oldKeys.some((key) => !key) ||
      newKeys.some((key) => !key) ||
      new Set(oldKeys).size !== oldKeys.length ||
      new Set(newKeys).size !== newKeys.length ||
      oldKeys.length !== newKeys.length ||
      oldKeys.some((key) => !newKeys.includes(key))
    ) {
      plan.diagnostics.push({
        code: 'ambiguous-emits',
        path: capture.samplePath,
        message: 'Для нескольких/изменившихся emit нет доказанного однозначного соответствия'
      });
      continue;
    }
    oldKeys.forEach((emitKey, index) =>
      mappings.push({
        previous: old[0].events[index],
        current: next[0].events[newKeys.indexOf(emitKey)],
        capture,
        emitKey
      })
    );
  }

  const addChange = (
    source: ConflictSource,
    kind: ConflictChange['kind'],
    replacements: ConflictReplacement[]
  ) => {
    if (!replacements.length) return;
    let after = source.source;
    for (const replacement of [...replacements].sort((a, b) => b.start - a.start)) {
      after = after.slice(0, replacement.start) + replacement.after + after.slice(replacement.end);
    }
    if (after === source.source) return;
    plan.changes.push({
      path: path.resolve(source.path),
      kind,
      before: source.source,
      after,
      sourceHash: conflictHash(source.source),
      diff: createPatch(source.path, source.source, after),
      replacements
    });
  };
  const byPreviousEvent = new Map<string, EventMapping[]>();
  const byCapture = new Map<string, EventMapping[]>();
  for (const mapping of mappings) {
    const key = eventKey(mapping.previous);
    byPreviousEvent.set(key, [...(byPreviousEvent.get(key) ?? []), mapping]);
    const provenanceKey = captureKey(mapping.capture);
    byCapture.set(provenanceKey, [...(byCapture.get(provenanceKey) ?? []), mapping]);
  }
  const hintFields = ['id', 'event_src.rule', 'correlation_name'];
  const hints = new Map(hintFields.map((field) => [field, new Set<string>()]));
  for (const capture of [...options.previous, ...options.current]) {
    for (const event of capture.events) {
      if (!isEvent(event)) continue;
      for (const field of hintFields)
        if (typeof event[field] === 'string' && event[field] !== '')
          hints.get(field).add(event[field] as string);
    }
  }
  for (const source of options.scenarios) {
    const replacements: ConflictReplacement[] = [];
    try {
      if (!/\.sc$/i.test(source.path)) throw new Error('Автозамена входов поддерживает только .sc');
      const scenario = new TestScenario(source.source);
      let eventIndex = 0;
      for (const directive of scenario.directives) {
        // table_list is an input directive too; only a bare JSON event is eligible.
        if (
          directive.kind !== 'input' ||
          directive.jsonStart === undefined ||
          source.source.slice(directive.start, directive.jsonStart).trim()
        )
          continue;
        eventIndex++;
        const text = source.source.slice(directive.jsonStart, directive.jsonEnd);
        const event = JSON.parse(text);
        const candidates = byPreviousEvent.get(eventKey(event)) ?? [];
        if (!candidates.length) {
          // An ID is only a candidate hint. It never authorizes replacement.
          const relevant =
            isEvent(event) &&
            hintFields.some((field) => hints.get(field).has(event[field] as string));
          if (relevant)
            plan.diagnostics.push({
              code: 'unmapped-input',
              path: source.path,
              message: `Входное событие ${eventIndex} относится к кандидату, но не совпадает с полным прежним SDK-результатом; происхождение не доказано`
            });
          continue;
        }
        if (candidates.length !== 1) {
          plan.diagnostics.push({
            code: 'ambiguous-event',
            path: source.path,
            message: 'Вход совпал с несколькими источниками; происхождение не доказано'
          });
          continue;
        }
        const mapping = candidates[0];
        if (eventKey(mapping.previous) === eventKey(mapping.current)) continue;
        const replacement = { ...mapping.current };
        if (typeof event.correlation_name === 'string' && event.correlation_name) {
          // The SDK creates fresh event/parent UUIDs on every replay. They are not
          // semantic producer provenance. Retain the consumer fixture's existing
          // identities/links, including deliberate absence, rather than breaking
          // links to other inputs by importing IDs from this diagnostic run.
          for (const field of replayIdentifiers) {
            if (Object.prototype.hasOwnProperty.call(event, field))
              replacement[field] = event[field];
            else delete replacement[field];
          }
        }
        replacements.push({
          start: directive.jsonStart,
          end: directive.jsonEnd,
          before: text,
          after: formatLike(replacement, text),
          producerPath: mapping.capture.producerPath,
          samplePath: mapping.capture.samplePath,
          inputHash: mapping.capture.inputHash,
          emitKey: mapping.emitKey
        });
      }
      addChange(source, 'scenario-input', replacements);
    } catch (error) {
      plan.diagnostics.push({ code: 'invalid-source', path: source.path, message: error.message });
    }
  }
  for (const source of options.normalizationExpectations ?? []) {
    try {
      const candidates = byCapture.get(captureKey(source)) ?? [];
      if (candidates.length !== 1)
        throw new Error('Нет единственного результата с доказанным происхождением этой проверки');
      const expected = JSON.parse(source.source);
      const mapping = candidates[0];
      if (!isEvent(expected) || !isSubset(expected, mapping.previous))
        throw new Error('Проверка не является подмножеством прежнего SDK-результата');
      const projected = projectSubset(expected, mapping.current);
      if (canonicalEvent(expected) === canonicalEvent(projected)) continue;
      addChange(source, 'normalization-expectation', [
        {
          start: 0,
          end: source.source.length,
          before: source.source,
          after: formatLike(projected, source.source) + (/\r?\n$/.exec(source.source)?.[0] ?? ''),
          producerPath: mapping.capture.producerPath,
          samplePath: mapping.capture.samplePath,
          inputHash: mapping.capture.inputHash,
          emitKey: mapping.emitKey
        }
      ]);
    } catch (error) {
      plan.diagnostics.push({ code: 'missing-field', path: source.path, message: error.message });
    }
  }
  const byPath = new Map<string, ConflictChange>();
  for (const change of plan.changes) {
    const key = process.platform === 'win32' ? change.path.toLowerCase() : change.path;
    if (byPath.has(key)) throw new Error(`Повторная цель замены: ${change.path}`);
    byPath.set(key, change);
  }
  plan.id = conflictPlanFingerprint(plan);
  return plan;
}

export function conflictPlanFingerprint(plan: ConflictPlan): string {
  return conflictHash(
    canonicalEvent({
      repositoryRoot: plan.repositoryRoot,
      contextHash: plan.contextHash,
      changes: plan.changes,
      diagnostics: plan.diagnostics
    })
  );
}
