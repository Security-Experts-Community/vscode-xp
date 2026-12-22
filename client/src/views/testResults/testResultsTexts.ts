import type { TestResultFieldDifference } from '../../models/tests/testResultTypes';

/** Limit the compact row payload while leaving the stored fields available to details. */
export function compactTestResultFields(fields: readonly TestResultFieldDifference[]): TestResultFieldDifference[] {
  const clip = (value: string) => value.length > 300 ? value.slice(0, 300) + '…' : value;
  return fields.slice(0, 3).map(field => ({...field, before: clip(field.before), after: clip(field.after)}));
}

export function testResultsTexts(language: string) {
  const ru = /^ru(?:-|$)/i.test(language);
  return ru ? {
    title: 'Результаты тестов', run: 'Запустить правило', rerun: 'Повторить упавшие',
    rerunPending: 'Повторить тесты', rerunPendingHelp: 'Повторить упавшие тесты и тесты с сохранёнными, но ещё не проверенными ожиданиями.',
    integrationRetryHelp: 'При повторе интеграционных тестов запускается весь набор правила.',
    clear:'Очистить результаты',clearConfirm:'Удалить {0} результатов из выбранного списка? Файлы тестов и SDK не удаляются.',cleared:'Список результатов очищен.',
    scoped:'Только тесты из выбранной проверки',showAll:'Все результаты',
    rerunSelected: 'Повторить выбранные', preview: 'Предпросмотр ожиданий', apply: 'Заменить', applyAndCheck: 'Заменить и проверить',
    applyHelp: 'Сохранить выбранные ожидания на диск без запуска SDK.', applyAndCheckHelp: 'Сохранить выбранные ожидания и повторно запустить тесты через SDK.',
    preserveInputsHelp: 'Входные события и табличные списки сохраняются.',
    runGroup: 'Запуск', updateGroup: 'Обновление ожиданий',
    search: 'Поиск по правилу или тесту', allRoots: 'Все проекты', all: 'Все результаты',
    failedOnly: 'Падения и ошибки', passed: 'Пройден', failed: 'Несовпадение expect',
    differences: 'Отличаются поля', warning: 'Предупреждение', 'no-event': 'Нет ожидаемого события', assertion: 'Не выполнено условие теста',
    before: 'Ожидалось', after: 'Получено', field: 'Поле', missingField: 'Нет поля', moreFields: 'Подробнее об отличиях ({0})',
    shownFields:'Показано {0} из {1} отличий. Полные события и код ожидания - в блоках ниже.',
    fieldCount: 'Отличий: {0}', previewOne: 'Посмотреть замену',
    failureHelp: 'Замена полей expected не исправляет отсутствие события, число сработок или ошибку выполнения.',
    assertionHelp: 'Проверьте условия, количество событий и проверки таблиц. Это не обычная замена значения поля.',
    detailsHelp: 'Полный код и вывод SDK', noFieldDiff: 'Однозначных отличий полей нет.',
    error: 'Ошибка выполнения', cancelled: 'Не выполнен / отменён',
    normalization: 'Нормализация', 'correlation-unit': 'Модульный', integration: 'Интеграционный',
    status: 'Результат', test: 'Тест', source: 'Источник', details: 'Подробности',
    'unit-editor': 'Редактор модульных', 'integration-editor': 'Редактор интеграционных',
    folder: 'Проверка папки', diagnostics: 'Диагностика', 'quick-run': 'Быстрый запуск', agent: 'Агент (MCP)',
    select: 'Выбрать тест', selectVisible: 'Выбрать показанные тесты',
    empty: 'Результатов пока нет. Запустите тесты правила или проверку папки.',
    noMatching: 'Нет результатов по выбранным фильтрам.',
    noSelection: 'Выберите тесты в списке.', oneRoot: 'Для замены выберите тесты одного проекта.',
    noNewResults: 'Эта проверка не дала новых результатов. Предыдущие результаты доступны в общем списке.',
    noTests: 'У правила нет сохранённых тестов выбранного типа.',
    noFailed: 'В выбранном проекте нет упавших тестов.',
    saveFirst: 'Сохраните изменения перед запуском: SDK читает файлы с диска.',
    running: 'Выполняются тесты…', ready: 'Готово', showCode: 'Открыть правило',
    previewTitle: 'Изменения ожиданий', rejected: 'Требуют ручной проверки',
    selectChanges:'Выбрать все замены',fields:'Поля',rawDiff:'Полный патч',truncatedDiff:'Показан фрагмент. Полный diff доступен в редакторе.',
    noUpdates: 'Нет доступных замен для выбранных тестов.',
    confirm: 'Сохранить выбранные ожидания на диск без запуска тестов? Проверьте замену по предпросмотру.',
    confirmAndCheck: 'Сохранить выбранные ожидания на диск и повторно проверить эти тесты?',
    confirmAction: 'Заменить', confirmAndCheckAction: 'Заменить и проверить', updated: 'Ожидания сохранены. Для проверки повторите тесты.',
    updatedAndChecking: 'Ожидания сохранены; запускается повторная проверка.',
    snapshot: 'SDK-результат', expected: 'Ожидание', output: 'Вывод SDK', close: 'Закрыть',
    accepted: 'Обновлён - нужна проверка', browseOnly: 'Для обновления сохраните тест и повторите запуск',
    openDiff: 'Открыть diff', summary: 'Тестов', selected: 'Выбрано',
    chooseRule: 'Откройте код правила или вызовите запуск из дерева контента.',
    busy: 'Дождитесь завершения текущей операции.',
    reportChanged: 'Список результатов изменился. Сформируйте предпросмотр заново.'
  } : {
    title: 'Test results', run: 'Run rule', rerun: 'Rerun failed', rerunSelected: 'Rerun selected',
    rerunPending: 'Rerun tests', rerunPendingHelp: 'Rerun failed tests and tests with saved expectations that have not been verified yet.',
    integrationRetryHelp: 'Rerunning integration tests runs the rule’s full test set.',
    clear:'Clear results',clearConfirm:'Remove {0} results from the selected list? Test files and SDK artifacts are not deleted.',cleared:'Results cleared.',
    scoped:'Only tests from the selected check',showAll:'All results',
    preview: 'Preview expectations', apply: 'Replace', applyAndCheck: 'Replace and check', runGroup: 'Run tests', updateGroup: 'Update expectations',
    applyHelp: 'Save selected expectations to disk without running the SDK.', applyAndCheckHelp: 'Save selected expectations and rerun the tests through the SDK.',
    preserveInputsHelp: 'Input events and tabular lists are preserved.',
    search: 'Search rules or tests', allRoots: 'All projects', all: 'All results', failedOnly: 'Failures and errors',
    passed: 'Passed', failed: 'Expectation mismatch', error: 'Execution error', cancelled: 'Not run / cancelled',
    differences: 'Field differences', warning: 'Warning', 'no-event': 'Expected event missing', assertion: 'Test assertion failed',
    before: 'Expected', after: 'Actual', field: 'Field', missingField: 'Missing', moreFields: 'More differences ({0})',
    shownFields:'Showing {0} of {1} differences. Complete events and expectation code are in the sections below.',
    fieldCount: 'Differences: {0}', previewOne: 'Preview replacement',
    failureHelp: 'Updating expected fields does not fix a missing event, event count or execution error.',
    assertionHelp: 'Review conditions, event counts and table assertions. This is not a simple field-value replacement.',
    detailsHelp: 'Full code and SDK output', noFieldDiff: 'No unambiguous field differences.',
    normalization: 'Normalization', 'correlation-unit': 'Unit', integration: 'Integration',
    status: 'Result', test: 'Test', source: 'Source', details: 'Details',
    'unit-editor': 'Unit editor', 'integration-editor': 'Integration editor', folder: 'Folder check',
    diagnostics: 'Diagnostics', 'quick-run': 'Quick run', agent: 'Agent (MCP)', select: 'Select test', selectVisible: 'Select displayed tests',
    empty: 'No results yet. Run a rule’s tests or check a folder.', noSelection: 'Select tests in the list.',
    noMatching: 'No results match the selected filters.',
    noNewResults: 'This check produced no new results. Previous results are available in the full list.',
    oneRoot: 'Select tests from one project to update expectations.', noTests: 'No saved tests of this type were found.',
    noFailed: 'There are no failed tests in the selected project.',
    saveFirst: 'Save changes before running: the SDK reads files from disk.',
    running: 'Running tests…', ready: 'Ready', showCode: 'Open rule', previewTitle: 'Expectation changes',
    selectChanges:'Select all replacements',fields:'Fields',rawDiff:'Full patch',truncatedDiff:'Showing a fragment. Open the full diff in the editor.',
    rejected: 'Manual review required', noUpdates: 'No updates are available for the selected tests.',
    confirm: 'Save selected expectations to disk without running tests? Review the proposed replacement first.',
    confirmAndCheck: 'Save selected expectations to disk and rerun these tests?',
    confirmAction: 'Replace', confirmAndCheckAction: 'Replace and check', updated: 'Expectations saved. Rerun tests to verify them.',
    updatedAndChecking: 'Expectations saved; rerunning tests.', snapshot: 'SDK result',
    expected: 'Expected', output: 'SDK output', close: 'Close', accepted: 'Updated - verification required',
    browseOnly: 'Save the test and rerun before updating', openDiff: 'Open diff', summary: 'Tests', selected: 'Selected',
    chooseRule: 'Open rule code or run tests from the content tree.', busy: 'Wait for the current operation to finish.',
    reportChanged: 'Test results changed. Prepare the preview again.'
  };
}

const resultMessages: readonly (readonly [string, string])[] = [
  ['Корень репозитория проходит через ссылку', 'The repository root traverses a link.'],
  ['JSON содержит число, которое нельзя заменить без потери точности', 'The JSON contains a number that cannot be replaced without losing precision.'],
  ['Ожидается одно JSON-событие', 'Expected one JSON event.'],
  ['Фактическое событие содержит число, которое нельзя заменить без потери точности', 'The actual event contains a number that cannot be replaced without losing precision.'],
  ['Не удалось определить имя проверяемого правила', 'Could not determine the tested rule name.'],
  ['Пустой expect не определяет событие обогащения', 'An empty expect does not identify an enrichment event.'],
  ['Событие этапа, указанного в expect, отсутствует', 'The event from the stage specified in expect is missing.'],
  ['Событие не нормализовано; замена ожидания не исправит правило', 'The event was not normalized; updating the expectation will not fix the rule.'],
  ['План изменён после предпросмотра', 'The plan changed after the preview.'],
  ['Фактический результат изменился после предпросмотра', 'The actual result changed after the preview.'],
  ['План не соответствует исходному ожиданию', 'The plan does not match the original expectation.'],
  ['Повторный идентификатор результата', 'Duplicate result identifier.'],
  ['Обновлять можно только несовпавшие ожидания завершённого теста', 'Only expectation mismatches from a completed test can be updated.'],
  ['Фактический результат относится к другому тесту', 'The actual result belongs to another test.'],
  ['Тип правила не поддерживает обновление ожиданий', 'This rule type does not support expectation updates.'],
  ['Цель не является отдельным файлом ожиданий этого правила', 'The target is not a separate expectation file for this rule.'],
  ['Несколько результатов изменяют один файл', 'Multiple results would change the same file.'],
  ['Проверки количества сработок нужно редактировать вручную; число expect не изменяется', 'Edit event-count assertions manually; the expect count is not changed.'],
  ['Пустое ожидание не содержит проверяемых полей для обновления', 'The empty expectation has no asserted fields to update.'],
  ['Проверяемые поля не изменились; причина падения не исправляется заменой expect', 'The asserted fields have not changed; updating expect will not fix this failure.'],
  ['Локальный временный файл изменён извне', 'The local staging file was changed externally.'],
  ['План изменён или не принадлежит текущему предпросмотру', 'The plan changed or does not belong to the current preview.'],
  ['Выберите неповторяющиеся изменения из текущего предпросмотра', 'Select distinct changes from the current preview.'],
  ['Временный файл или резервная копия изменены извне', 'The staging file or backup was changed externally.'],
  ['Файл изменён извне; автоматический откат не перезаписывает его', 'The file was changed externally; automatic rollback will not overwrite it.'],
  ['Недоверенный путь к SDK-результату.', 'Untrusted test artifact path.'],
  ['SDK-результат изменился после запуска теста.', 'SDK artifact changed after the test run.'],
  ['SDK-результат относится к другому запуску теста.', 'SDK artifact belongs to another test run.'],
  ['Есть более новый результат. Сформируйте предпросмотр заново.', 'A newer result exists. Prepare the preview again.'],
  ['Сохраните тест и повторите запуск перед обновлением ожиданий.', 'Save the test and rerun it before updating expectations.'],
  ['Исходники или SDK изменились после запуска теста. Повторите тест.', 'Sources or SDK changed after this test run. Rerun the test.'],
  ['SDK не вернул результат этого теста.', 'SDK did not return this test.'],
  ['Автообновление поддерживает одну положительную expect-проверку. Несколько проверок, not, 0, any и проверки таблиц нужно редактировать явно.',
    'Automatic updates support one positive expect assertion. Edit multiple assertions, not, 0, any and table assertions manually.']
];

const resultMessagePrefixes: readonly (readonly [string, string])[] = [
  ['Файл вне выбранного репозитория: ', 'File is outside the selected repository: '],
  ['Ссылки и специальные файлы нельзя обновить: ', 'Links and special files cannot be updated: '],
  ['Открыт несохранённый документ: ', 'An unsaved document is open: '],
  ['Файл изменился во время чтения: ', 'File changed while being read: '],
  ['Проверяемое поле отсутствует в результате: ', 'An asserted field is missing from the result: '],
  ['Нужно одно однозначное событие проверяемого этапа, получено: ', 'Expected one unambiguous event from the tested stage; received: '],
  ['Файл изменился после предпросмотра: ', 'File changed after the preview: '],
  ['Временный файл изменён извне и сохранён: ', 'The staging file was changed externally and retained: '],
  ['Тестовый файл вне репозитория: ', 'Test file is outside the repository: '],
  ['Несохранённый документ: ', 'Unsaved document: '],
  ['Файл изменился после запуска теста: ', 'File changed after this test run: ']
];

/** Localize only messages owned by these test workflows, never SDK output or path contents. */
export function formatTestResultMessage(message: string, language: string): string {
  const hashField = /^В событии нет поля ([\w.]+)\. Ожидание сохранено\.$/.exec(message);
  if (hashField && !language.startsWith('ru')) return 'The event has no ' + hashField[1] + ' field. The expectation was kept.';
  const nested=/^Автоматическая замена не воспроизводит проверяемое поле ([\s\S]*); нужна ручная проверка$/.exec(message);
  if(nested&&!/^ru(?:-|$)/i.test(language))return `Automatic replacement does not reproduce the asserted field ${nested[1]}; manual review required.`;
  const nestedEn=/^Automatic replacement does not reproduce the asserted field ([\s\S]*); manual review required\.$/.exec(message);
  if(nestedEn&&/^ru(?:-|$)/i.test(language))return `Автоматическая замена не воспроизводит проверяемое поле ${nestedEn[1]}; нужна ручная проверка`;
  const target = /^ru(?:-|$)/i.test(language) ? 0 : 1;
  const source = target === 0 ? 1 : 0;
  for (const pair of resultMessages) if (message === pair[source]) return pair[target];
  for (const pair of resultMessagePrefixes) {
    if (message.startsWith(pair[source])) return pair[target] + message.slice(pair[source].length);
  }
  // Field names are data too: replace only the fixed envelope surrounding them.
  const structure = target === 1
    ? /^(Изменилась структура массива |Изменилась структура поля )([\s\S]*); нужна ручная проверка$/
    : /^(Array structure changed: |Field structure changed: )([\s\S]*); manual review required\.$/;
  const match = structure.exec(message);
  if (match) {
    const array = match[1] === (target === 1 ? 'Изменилась структура массива ' : 'Array structure changed: ');
    return target === 1
      ? `${array ? 'Array' : 'Field'} structure changed: ${match[2]}; manual review required.`
      : `Изменилась структура ${array ? 'массива' : 'поля'} ${match[2]}; нужна ручная проверка`;
  }
  return message;
}

/** Stable classifier keys are UI copy, not raw SDK messages. */
export function testResultReason(reason: string | undefined, language: string, kind?: string): string | undefined {
  const expectation = kind === 'integration' ? 'expect' : 'expected';
  const reasons: Record<string, [string, string]> = {
    'missing-aggregate-hash': ['Составной хэш отсутствует. Отдельные хэши совпадают с ожиданием.',
      'The combined hash is missing. Its components match the expectation.'],
    'no-assertion': ['SDK выполнил тест без активной проверки expect.', 'The SDK ran the test without an active expect assertion.'],
    'unasserted-fields': [`Тест пройден. Новые поля результата не проверяются в ${expectation}.`,
      `The test passed. New result fields are not asserted in ${expectation}.`],
    'execution-error': ['SDK не смог выполнить тест.', 'The SDK could not execute the test.'],
    'unreadable-expectation': ['Не удалось разобрать ожидание. Проверьте код теста.', 'The expectation could not be parsed. Review the test code.'],
    'multiple-assertions': ['В тесте несколько независимых expect. Нужна проверка всех условий.', 'The test has multiple independent expect assertions. Review all conditions.'],
    'count-mismatch': ['Проверка количества событий не выполнена; замена значений полей недостаточна.', 'The event-count assertion failed; updating field values is insufficient.'],
    'non-positive-assertion': ['Отрицательная проверка, any или проверка таблицы требует отдельного разбора.', 'A negative, any or table assertion requires a separate review.'],
    'unsafe-numbers': ['Числовые значения нельзя сравнить без риска потери точности.', 'Numeric values cannot be compared without risking precision loss.'],
    'ambiguous-events': ['Получено несколько событий; однозначное сравнение полей невозможно.', 'Multiple candidate events were received; an unambiguous field comparison is unavailable.'],
    'candidate-unavailable': ['SDK сообщил отличия, но полное событие для сравнения недоступно.', 'The SDK reported differences, but the complete candidate event is unavailable.'],
    'event-not-produced': ['Событие проверяемого этапа не получено.', 'No event from the tested stage was received.'],
    'no-field-differences': ['Проверяемые поля совпадают. Причина падения - в других условиях теста.', 'The asserted fields match. Another test condition caused the failure.']
  };
  return reason ? reasons[reason]?.[/^ru(?:-|$)/i.test(language) ? 0 : 1] ?? reason : undefined;
}

/** Mandatory NF `status` warning; shown next to the outcome, never as an expectation to Replace. */
export function normalizationStatusWarning(summary: { statusIssue?: string; statusValue?: string } | undefined, language: string): string | undefined {
  if (!summary?.statusIssue) return undefined;
  const ru = /^ru(?:-|$)/i.test(language);
  if (summary.statusIssue === 'invalid') return ru
    ? `Warning: недопустимое значение status ${summary.statusValue ?? ''}; разрешены success, failure, ongoing. Исправьте формулу нормализации.`
    : `Warning: invalid status value ${summary.statusValue ?? ''}; allowed values are success, failure, ongoing. Fix the normalization formula.`;
  return ru
    ? 'Warning: в нормализованном событии нет обязательного поля status. Задайте его в формуле нормализации.'
    : 'Warning: the normalized event has no mandatory status field. Assign it in the normalization formula.';
}

/** Outcome reason plus independent NF contract warnings, as one display string. */
export function testResultNotes(summary: { reason?: string; statusIssue?: string; statusValue?: string } | undefined, language: string, kind?: string): string | undefined {
  const notes = [testResultReason(summary?.reason, language, kind), normalizationStatusWarning(summary, language)].filter(Boolean);
  return notes.length ? notes.join(' ') : undefined;
}
