import { isDeepStrictEqual } from 'util';

import { extractJsonObjects, parseSiemj2Events } from '../../helpers/siemj2EventsParser';
import { hasLosslessJsonNumbers } from '../../helpers/jsonNumberSafety';
import { UNSAFE_JSON_NUMBER_MESSAGE } from '../../helpers/losslessJson';
import { eventAssertionFields } from './eventAssertionPolicy';

/** Object-based consumers fail closed; raw SDK numeric tokens remain inspectable. */
export function analyzableSdkEvents(events: string[]): {
  actualEvents: Record<string, unknown>[]; actualEventJson?: string[]; error?: string;
} {
  if (events.some(event => !hasLosslessJsonNumbers(event)))
    return { actualEvents: [], actualEventJson: events, error: UNSAFE_JSON_NUMBER_MESSAGE };
  return { actualEvents: events.map(event => JSON.parse(event)) };
}

export type SdkTestResultKind =
  | 'success'
  | 'assertion-failure'
  | 'backend-error'
  | 'parse-error'
  | 'cancelled';

export interface SdkTestExecution {
  output: string;
  exitCode: number | null;
  isInterrupted?: boolean;
}

export interface SdkTestResult {
  kind: SdkTestResultKind;
  events: string[];
  /** A successful assertion may intentionally produce no events. */
  noEvents: boolean;
  message?: string;
}

const SUCCESS = /^[\t ]*(?:SUCCESS!|Test success[!.]?)[\t ]*$/im;
const EMPTY_SUCCESS = /You wanted nothing and you've got nothing!/i;
const NO_EVENTS = /Got no resulting events/i;
const ASSERTION_FAILURE =
  /^[\t ]*(?:FAIL(?:ED|URE)?[!.]?|Test fail(?:ed|ure)?[!.]?|(?:The )?[Ee]xpected results (?:are |for the events were )?not obtained\.?|Different:.*|Expect(?:ed)?\s+\d+,\s*got\s+\d+.*)[\t ]*$/im;
const BACKEND_ERROR =
  /^(?:[\t ]*\[ERROR\]|\[[^\r\n]+\][\t ]+(?:\d+[\t ]+)?(?:ERROR|FATAL)\b|[^\r\n]*(?:Compilation failed|Failed to compile graph|Must exit due to some critical errors|Normalization failed at))/im;

/** Interpret the process outcome before treating any JSON as a successful test. */
export function parseSdkTestResult(
  execution: SdkTestExecution,
  mode: 'correlation' | 'normalization',
  allowEmptyEvents = false
): SdkTestResult {
  const output = execution.output || '';
  const result = (
    kind: SdkTestResultKind,
    events: string[] = [],
    message?: string
  ): SdkTestResult => ({
    kind,
    events,
    noEvents: events.length === 0,
    message
  });

  if (execution.isInterrupted) {
    return result('cancelled', [], 'Выполнение теста отменено');
  }
  if (!output.trim()) {
    return result('backend-error', [], 'Утилита SDK не вернула результат');
  }

  // Status words inside an event string are data, not protocol messages.
  let statusOutput = output;
  for (const event of extractJsonObjects(output, undefined, true)) {
    statusOutput = statusOutput.replace(event, '');
  }
  const assertionFailure = mode === 'correlation' && ASSERTION_FAILURE.test(statusOutput);
  if(mode==='normalization'&&/^[\t ]*FAIL[\t ]*$/im.test(statusOutput))
    return result('backend-error',[],`SDK завершил нормализацию со статусом FAIL (код ${execution.exitCode}).`+
      (/^<No debug information was found>/im.test(statusOutput)
        ? ' SDK не сообщил причину или место ошибки. Проверьте входные условия формулы и формат сырого события; полный ответ SDK доступен ниже'
        : ' Фактическое событие не получено; подробности - в диагностике и выводе SDK'));
  // KBT uses exit 1 for an assertion mismatch as well as for some backend failures.
  // It is only an assertion failure when the output explicitly identifies it as such.
  if (
    BACKEND_ERROR.test(statusOutput) ||
    (execution.exitCode !== 0 && !(assertionFailure && execution.exitCode === 1))
  ) {
    // Name the SDK's own cause (e.g. "jrpc error -32602 Invalid params" from malformed raw JSON):
    // the bare exit code (4294967295 = -1) told the user nothing outside the Output channel.
    const cause = statusOutput.split(/\r?\n/).map(line => line.trim())
      .find(line => line.length < 2000 && /\b(?:error|exception|invalid|failed)\b/i.test(line));
    return result('backend-error', [], `Ошибка выполнения SDK (код ${execution.exitCode})` +
      (cause ? `: ${cause.length > 300 ? cause.slice(0, 300) + '…' : cause}` : ''));
  }

  const resultsMarker = /^[\t ]*Got (?:these )?results:[\t ]*\r?$/im.exec(output);
  let eventOutput = output;
  if (resultsMarker) {
    eventOutput = output.substring(resultsMarker.index + resultsMarker[0].length);
    const nextSection = /^[\t ]*(?:Statistics:|Detailed report:|Actual events:)/im.exec(
      eventOutput
    );
    if (nextSection) {
      eventOutput = eventOutput.substring(0, nextSection.index);
    }
  }

  const hasReportedEvents = /^[\t ]*(?:Event[\t ]*\{|\[From[A-Za-z]+\])/m.test(output);
  const events =
    assertionFailure && !resultsMarker && !hasReportedEvents ? [] : parseSiemj2Events(eventOutput);
  if (
    mode === 'correlation' &&
    !assertionFailure &&
    !SUCCESS.test(statusOutput) &&
    !EMPTY_SUCCESS.test(statusOutput)
  ) {
    return result('parse-error', events, 'Вывод SDK не содержит распознаваемого результата теста');
  }

  if (mode === 'normalization' || resultsMarker || hasReportedEvents) {
    // Do not silently accept one valid event followed by a truncated/malformed one.
    let remainder = eventOutput;
    for (const event of extractJsonObjects(eventOutput, undefined, true)) {
      // Preserve lines so a JSON-bearing line with trailing garbage is detectable too.
      remainder = remainder.replace(event, event.replace(/[^\r\n]/g, ' '));
    }
    const remainderLines = remainder.split(/\r?\n/);
    const malformedNormalizationStream =
      mode === 'normalization' &&
      eventOutput.split(/\r?\n/).some((line, index) => {
        // Unmarked normalizer stdout may contain log lines (including brace text),
        // but object/array payload lines must be entirely consumed as valid JSON.
        if (/^[\t ]*\[\d{4}[.-]\d{2}[.-]\d{2}[ T]/.test(line)) return false;
        const jsonPayloadLine =
          /^[\t ]*(?:[{}\]]|\[(?=[\t ]*(?:$|[\[{\]"0-9-]|true\b|false\b|null\b)))/.test(line);
        return jsonPayloadLine && remainderLines[index].trim().length > 0;
      });
    if (
      ((resultsMarker || hasReportedEvents) && /[{}]/.test(remainder)) ||
      malformedNormalizationStream
    ) {
      return result('parse-error', events, 'Фактические события содержат некорректный JSON');
    }
  }

  if (assertionFailure) {
    return result('assertion-failure', events, 'Ожидаемые результаты теста не получены');
  }

  if (mode === 'normalization' && events.length !== 1) {
    return result('parse-error', events, 'Нормализатор должен вернуть ровно одно JSON-событие');
  }
  if (mode === 'normalization' && JSON.parse(events[0]).normalized === false) {
    return result('backend-error', events, 'Нормализация не завершена: SDK вернул normalized=false');
  }
  if (
    mode === 'correlation' &&
    events.length === 0 &&
    !allowEmptyEvents &&
    !EMPTY_SUCCESS.test(output) &&
    !NO_EVENTS.test(output)
  ) {
    return result('parse-error', [], 'Фактические события не найдены в выводе SDK');
  }
  return result('success', events);
}

/** Top-level asserted subset, excluding _rule metadata; values, including arrays/objects/null, match exactly. */
export function matchesExpectedEventSubset(
  expected: Record<string, unknown>,
  actual: Record<string, unknown>
): boolean {
  return eventAssertionFields(expected).every(
    (field) =>
      Object.prototype.hasOwnProperty.call(actual, field) &&
      isDeepStrictEqual(expected[field], actual[field])
  );
}
