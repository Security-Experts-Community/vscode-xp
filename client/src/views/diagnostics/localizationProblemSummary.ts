import type { LocalizationDiagnostic, LocalizationFileIssue } from '../../models/diagnostics/sdkLocalizationDiagnostics';
import { localizeDiagnosticFindingMessage } from './diagnosticsTexts';

export interface LocalizationProblem {
  language?: string;
  status: string;
  severity: 'error'|'warning'|'info';
  localizationId?: string;
  message: string;
  eventIndexes: number[];
  events: { eventIndex: number; renderedText?: string; missingFields: string[] }[];
}

export function noOwnerLocalizationProblem(language:string):LocalizationProblem {
  return {status:'no-owner-events',severity:'info',eventIndexes:[],events:[],
    message:localizeDiagnosticFindingMessage({code:'localization-no-owner-events',
      message:'В результате нет событий самого правила для проверки его локализации.'},language)};
}

/** Keep SDK branch results separate from SDK test assertions; group repeats, not event identity. */
export function summarizeLocalizationProblems(
  diagnostics: LocalizationDiagnostic[], issues: LocalizationFileIssue[], language: string,
  contextualEvents: ReadonlySet<number> = new Set()
): LocalizationProblem[] {
  const groups = new Map<string, LocalizationProblem>();
  for (const diagnostic of diagnostics) {
    const missingFields = diagnostic.missingFields ?? [];
    if (diagnostic.status === 'selected' && !missingFields.length) continue;
    const status = diagnostic.status === 'selected'
      ? contextualEvents.has(diagnostic.eventIndex)&&missingFields.length===1&&missingFields[0]==='event_src.host'
        ? 'missing-test-context' : 'empty-placeholder' : diagnostic.status;
    const message = localizeDiagnosticFindingMessage({ code: 'localization-' + status,
      message: diagnostic.message || (status === 'fallback'
        ? 'SDK не выбрал ни одного критерия: системная локализация по умолчанию.'
        : status === 'empty-placeholder'
          ? `Не заполнены поля выбранной локализации: ${missingFields.join(', ')}`
          : status === 'missing-test-context'
            ? 'В unit-тесте нет контекста узла-источника/приёмника; SDK оставил event_src.host пустым. Это не доказывает дефект правила в рабочем конвейере.' : status) }, language);
    const key = JSON.stringify([diagnostic.language, status, diagnostic.localizationId, message]);
    let group = groups.get(key);
    if (!group) {
      group = { language: diagnostic.language, status, severity: status==='missing-test-context'?'warning':'error',localizationId: diagnostic.localizationId,
        message, eventIndexes: [], events: [] }; groups.set(key, group);
    }
    if (Number.isInteger(diagnostic.eventIndex) && diagnostic.eventIndex>=0 && !group.eventIndexes.includes(diagnostic.eventIndex)) {
      group.eventIndexes.push(diagnostic.eventIndex);
      group.events.push({ eventIndex: diagnostic.eventIndex, missingFields,
        renderedText: diagnostic.renderedText?.slice(0, 4000) });
    }
  }
  for (const issue of issues) {
    const message = localizeDiagnosticFindingMessage({ code: 'localization-' + issue.code, message: issue.message }, language);
    const key = JSON.stringify([issue.language, issue.code, issue.localizationId, message]);
    if (!groups.has(key)) groups.set(key, { language: issue.language, status: issue.code, severity: issue.code==='no-criteria'?'warning':'error',
      localizationId: issue.localizationId, message, eventIndexes: [], events: [] });
  }
  return [...groups.values()];
}
