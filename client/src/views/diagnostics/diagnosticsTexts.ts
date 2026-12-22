/** Panel copy follows the VS Code UI language; SDK report text remains untouched. */
const en = {
  title: 'Repository diagnostics',
  busy: 'Diagnostics are already running.',
  chooseRules: 'Select changed rules',
  scanning: 'XP: checking repository',
  indexing: 'Indexing repository…',
  structuralProgress: 'Structure: {0} rules, {1} tests…',
  preparingGraph: 'Preparing the shared integration-test graph…',
  integrationProgress: 'Integration tests: {0}/{1}; workers: {2}',
  localizationProgress: 'SDK localizations {0}/{1}: {2}',
  passed: 'passed',
  failed: 'failed',
  cancelled: 'cancelled',
  capturing: 'XP: saving SDK results before changes',
  captured: 'SDK results saved: {0}. Change the rule, then check affected tests.',
  scanFirst: 'Run diagnostics first.',
  checkingChanges: 'XP: validating proposed replacements',
  noPlan: 'No validated replacement plan is available.',
  confirmApply: 'Apply {0} validated replacements? Correlation assertions will not change.',
  apply: 'Apply all validated',
  confirm: 'Apply',
  applying: 'XP: applying replacements and rerunning SDK tests',
  applied: 'Files updated: {0}. Backups: {1}',
  proposedInputs: 'proposed inputs',
  errorPrefix: 'XP diagnostics',
  checks: 'Checks',
  targetSection: 'Target',
  checkStructure: 'Structure and syntax',
  checkStructureHelp: 'Inspect metadata, localization structure and saved test syntax without executing tests.',
  checkUnit: 'Unit tests',
  checkUnitHelp: 'Run normalization tests and correlation-style unit scenarios through the SDK.',
  checkIntegration: 'Integration tests',
  selectChecks: 'Select at least one check category.',
  localizationNeedsTests: 'Localization checks require unit or integration tests.',
  structureStatus: 'structure',
  scan: 'Check entire repository',
  start: 'Start check',
  scope: 'Scope',
  affectedScope: 'Affected tests of selected rules',
  target: 'Knowledgebase',
  selectedRules: 'Selected rules',
  noSelectedRules: 'Choose rules before starting.',
  selectBeforeStart: 'Choose rules…',
  uncommitted: 'Uncommitted content',
  noChanges: 'There are no uncommitted changes in this content root.',
  changeActions: 'Git content actions',
  uncommittedAction: 'Check uncommitted content',
  mergeAction: 'Resolve metadata conflicts…',
  uncommittedHelp: 'Staged, unstaged and untracked files, including tests and localizations. Deleted sources cannot be replayed. ObjectId uniqueness is still checked globally.',
  stage: 'SDK test stages',
  allTests: 'Unit and integration tests',
  integrationTests: 'Integration tests only',
  sdk: 'Test assertions (SDK)',
  sdkHelp: 'Run SDK tests and compare their results with saved assertions.',
  localizations: 'Localization checks',
  localizationHelp:
    'Use SDK events to check localization conditions and placeholders, independently of test assertions.',
  affected: 'Affected tests…',
  unknown: 'Include tests with uncertain dependencies',
  unknownHelp:
    'Also replay raw-input tests whose dependency on the selected rule cannot be determined in advance. This can substantially increase check time.',
  updates: 'Update test inputs',
  expectations: 'Preview expectation updates',
  capture: 'Save results before changes…',
  captureHelp:
    'Save full SDK results before editing a rule. They identify changed input events later.',
  preview: 'Preview replacements',
  previewHelp: 'Validate replacements against the original correlation assertions before applying.',
  applyHelp: 'Apply the validated plan with backups, then rerun SDK tests.',
  help: 'How replacements work',
  readOnly:
    'Checks do not modify the knowledgebase. Expectation updates use a fresh SDK result; input-event migration also requires a saved result from before the change.',
  helpText:
    'Only unambiguous input-event matches with passing SDK tests can be replaced. Correlation assertions stay unchanged. Save results before changing a rule, check affected tests, then preview replacements.',
  export: 'Open JSON report',
  dependencies: 'Dependencies',
  results: 'Results',
  clearResults: 'Clear results',
  search: 'Rule, test, code or text…',
  searchLabel: 'Search diagnostic results',
  severity: 'Result severity',
  findingTypes: 'Finding types',
  findingTypesHelp: 'Left click toggles a type; right click selects only that type. Counts include all findings before other filters.',
  allFindingTypes: 'All types',
  resetFindingFilters: 'Reset filters',
  noFindingTypes: 'There are no finding types yet.',
  otherFindingType: 'Other finding',
  problems: 'Errors and warnings',
  allResults: 'All results',
  errors: 'Errors',
  warnings: 'Warnings',
  information: 'Information',
  levelCode: 'Severity / code',
  ruleTest: 'Rule / test',
  description: 'Description',
  more: 'Show 200 more',
  plan: 'Replacement plan',
  limits: 'Matching limitations',
  testWorkspace: 'TEST WORKSPACE, NOT THE WORKING KNOWLEDGEBASE. ',
  ruleCount: 'rules',
  testCount: 'tests',
  checkedRules: 'rules checked',
  sdkEvents: 'SDK test runs',
  sdkAssertions: 'test assertions',
  checked: 'checked',
  notChecked: 'not checked',
  notRun: 'not run',
  stages: 'stages',
  enabled: 'enabled',
  disabled: 'disabled',
  complete: 'complete',
  incomplete: 'INCOMPLETE',
  selectedScope: 'selected scope, not the full SDK test set',
  empty:
    'Choose the scope and checks, then start.',
  relations: 'Dependencies and candidates',
  impactDefinite: 'Static dependency',
  impactCandidate: 'Candidate',
  impactUnknown: 'Unknown dependency',
  deferred: 'raw-event candidates not checked with SDK',
  tests: 'tests',
  resultCount: 'results',
  error: 'Error',
  warning: 'Warning',
  info: 'Information',
  validated: 'SDK validated every replacement against the original assertions.',
  notValidated: 'Replacements are NOT validated',
  openDiff: 'Open diff'
};

const ru: typeof en = {
  title: 'Диагностика репозитория',
  busy: 'Диагностика уже выполняется.',
  chooseRules: 'Выбрать изменённые правила',
  scanning: 'XP: проверка репозитория',
  indexing: 'Индексирование репозитория…',
  structuralProgress: 'Структура: {0} правил, {1} тестов…',
  preparingGraph: 'Подготовка общего графа интеграционных тестов…',
  integrationProgress: 'Интеграционные тесты: {0}/{1}; процессов: {2}',
  localizationProgress: 'Локализации SDK {0}/{1}: {2}',
  passed: 'пройден',
  failed: 'не пройден',
  cancelled: 'отменён',
  capturing: 'XP: сохранение SDK-результатов до правки',
  captured: 'SDK-результаты сохранены: {0}. Измените правило и проверьте затронутые тесты.',
  scanFirst: 'Сначала запустите диагностику.',
  checkingChanges: 'XP: проверка предлагаемых замен',
  noPlan: 'Нет проверенного плана замен.',
  confirmApply: 'Применить {0} проверенных замен? Ожидания корреляций не будут изменены.',
  apply: 'Применить все проверенные',
  confirm: 'Применить',
  applying: 'XP: применение и повторная SDK-проверка',
  applied: 'Изменено файлов: {0}. Резервные копии: {1}',
  proposedInputs: 'предлагаемые входы',
  errorPrefix: 'Диагностика XP',
  checks: 'Проверки',
  targetSection: 'Цель',
  checkStructure: 'Структура и синтаксис',
  checkStructureHelp: 'Проверить метаданные, структуру локализаций и синтаксис сохранённых тестов без их выполнения.',
  checkUnit: 'Модульные',
  checkUnitHelp: 'Прогнать тесты нормализаций и модульные сценарии корреляций через SDK.',
  checkIntegration: 'Интеграционные',
  selectChecks: 'Выберите хотя бы одну категорию проверки.',
  localizationNeedsTests: 'Для проверки локализаций выберите модульные или интеграционные тесты.',
  structureStatus: 'структура',
  scan: 'Проверить весь репозиторий',
  start: 'Начать проверку',
  scope: 'Область',
  affectedScope: 'Затронутые тесты выбранных правил',
  target: 'База знаний',
  selectedRules: 'Выбранные правила',
  noSelectedRules: 'Перед запуском выберите правила.',
  selectBeforeStart: 'Выбрать правила…',
  uncommitted: 'Незакоммиченный контент',
  noChanges: 'В этой папке контента нет незакоммиченных изменений.',
  changeActions: 'Действия с изменениями Git',
  uncommittedAction: 'Проверить незакоммиченный контент',
  mergeAction: 'Разрешить конфликты меты…',
  uncommittedHelp: 'Изменения staged, unstaged и untracked, включая тесты и локализации. Удалённые исходники нельзя прогнать. Уникальность ObjectId по-прежнему проверяется глобально.',
  stage: 'Этапы SDK',
  allTests: 'Модульные и интеграционные тесты',
  integrationTests: 'Только интеграционные тесты',
  sdk: 'Ожидания тестов (SDK)',
  sdkHelp: 'Запустить SDK-тесты и сравнить результат с сохранёнными ожиданиями.',
  localizations: 'Проверка локализаций',
  localizationHelp:
    'Проверить условия локализаций и плейсхолдеры на SDK-событиях независимо от сравнения с ожиданиями тестов.',
  affected: 'Затронутые тесты…',
  unknown: 'Включить тесты с неясной зависимостью',
  unknownHelp:
    'Дополнительно прогнать через SDK тесты с сырым входом, связь которых с выбранным правилом нельзя определить заранее. Это может значительно увеличить время проверки.',
  updates: 'Обновление входных событий тестов',
  expectations: 'Обновить ожидания…',
  capture: 'Запомнить результаты до правки…',
  captureHelp:
    'Сохранить полные SDK-результаты перед изменением правила для последующего сопоставления событий.',
  preview: 'Предпросмотр замен',
  previewHelp: 'Проверить замены с прежними ожиданиями корреляций перед применением.',
  applyHelp: 'Применить проверенный план с резервными копиями и повторно запустить SDK-тесты.',
  help: 'Как работают замены',
  readOnly: 'Проверки не меняют базу знаний. Для ожиданий нужен свежий результат SDK; для переноса входных событий дополнительно нужен снимок до правки.',
  helpText:
    'Заменяются только однозначно сопоставленные входные события при успешной SDK-проверке. Ожидания корреляций сохраняются. Сначала запомните результаты, затем измените правило, проверьте затронутые тесты и откройте предпросмотр замен.',
  export: 'Открыть JSON-отчёт',
  dependencies: 'Зависимости',
  results: 'Результаты',
  clearResults: 'Очистить результаты',
  search: 'Правило, тест, код или текст…',
  searchLabel: 'Поиск результатов диагностики',
  severity: 'Уровень результатов',
  findingTypes: 'Типы замечаний',
  findingTypesHelp: 'ЛКМ - переключить тип; ПКМ - выбрать только этот тип. Количество указано до остальных фильтров.',
  allFindingTypes: 'Все типы',
  resetFindingFilters: 'Сбросить фильтры',
  noFindingTypes: 'Типов замечаний пока нет.',
  otherFindingType: 'Другое замечание',
  problems: 'Ошибки и предупреждения',
  allResults: 'Все результаты',
  errors: 'Ошибки',
  warnings: 'Предупреждения',
  information: 'Информация',
  levelCode: 'Уровень / код',
  ruleTest: 'Правило / тест',
  description: 'Описание',
  more: 'Ещё 200',
  plan: 'План замен',
  limits: 'Ограничения сопоставления',
  testWorkspace: 'ТЕСТОВАЯ ОБЛАСТЬ, НЕ РАБОЧАЯ БАЗА ЗНАНИЙ. ',
  ruleCount: 'правил',
  testCount: 'тестов',
  checkedRules: 'проверено правил',
  sdkEvents: 'SDK-прогоны тестов',
  sdkAssertions: 'ожидания тестов',
  checked: 'проверены',
  notChecked: 'не проверялись',
  notRun: 'не запускался',
  stages: 'этапы',
  enabled: 'включены',
  disabled: 'выключены',
  complete: 'завершено',
  incomplete: 'НЕПОЛНЫЙ запуск',
  selectedScope: 'выбранная область, не весь SDK-набор',
  empty:
    'Выберите область и проверки, затем запустите анализ.',
  relations: 'Связи и кандидаты',
  impactDefinite: 'Статическая зависимость',
  impactCandidate: 'Кандидат',
  impactUnknown: 'Неопределённая зависимость',
  deferred: 'кандидатов по сырым событиям без SDK',
  tests: 'тестов',
  resultCount: 'результатов',
  error: 'Ошибка',
  warning: 'Предупреждение',
  info: 'Информация',
  validated: 'SDK подтвердил все замены с прежними ожиданиями.',
  notValidated: 'Замены НЕ проверены',
  openDiff: 'Открыть diff'
};

export function getDiagnosticsTexts(language: string): typeof en {
  return /^ru(?:-|$)/i.test(language) ? ru : en;
}

const findingTypeNames: Record<string, readonly [en: string, ru: string]> = {
  'duplicate-object-id': ['Duplicate ObjectId', 'Повторный ObjectId'],
  'object-id-not-checked': ['ObjectId check incomplete', 'ObjectId не проверен'],
  'missing-metainfo': ['Missing metadata', 'Отсутствуют метаданные'],
  'invalid-metadata': ['Invalid metadata', 'Некорректные метаданные'],
  'invalid-test-syntax': ['Invalid test syntax', 'Некорректный синтаксис теста'],
  'nonstandard-test-json': ['Non-standard JSON in test', 'Нестандартный JSON теста'],
  'index-warning': ['Indexing warning', 'Предупреждение индексирования'],
  'git-change': ['Uncommitted change', 'Незакоммиченное изменение'],
  'git-source-unavailable': ['Unavailable changed source', 'Недоступный изменённый исходник'],
  'unsaved-buffer': ['Unsaved editor changes', 'Несохранённые изменения редактора'],
  'unknown-routing-not-replayed': ['Uncertain inputs not checked', 'Неясные входы не проверены'],
  'sdk-missing-aggregate-hash': ['Missing combined hash', 'Нет составного хэша'],
  'sdk-test-conflict': ['Test expectation mismatch', 'Несовпадение ожидания теста'],
  'sdk-test-error': ['SDK test error', 'Ошибка SDK-теста'],
  'test-without-expectation': ['No active expect assertion', 'Нет активной проверки expect'],
  'sdk-unasserted-fields': ['New fields not asserted by tests', 'Новые поля не проверяются тестами'],
  'nf-status-required': ['Mandatory status field', 'Обязательное поле status'],
  'invalid-localization-id': ['Invalid localization ID', 'Некорректный ID локализации'],
  'duplicate-localization-id': ['Duplicate localization ID', 'Повторный ID локализации'],
  'duplicate-localization-text': ['Duplicate localization text', 'Повторный текст локализации'],
  'missing-criteria': ['Missing localization criterion', 'Отсутствует критерий локализации'],
  'missing-language': ['Missing localization language', 'Отсутствует язык локализации'],
  'missing-localization-text': ['Missing localization text', 'Отсутствует текст локализации'],
  'orphan-localization-text': ['Localization text without a criterion', 'Текст локализации без критерия'],
  'placeholder-language-difference': ['Different RU/EN placeholders', 'Различаются плейсхолдеры RU/EN'],
  'localization-template-placeholder': ['Unfilled localization template', 'Не заполнен шаблон локализации'],
  'invalid-localization-yaml': ['Invalid localization YAML', 'Некорректный YAML локализации'],
  'localization-fallback': ['Default system localization', 'Системная локализация по умолчанию'],
  'localization-empty-placeholder': ['No value', 'Нет значения'],
  'localization-unknown-field': ['Unknown field', 'Неизвестное поле'],
  'localization-missing-text': ['Missing selected localization text', 'Отсутствует выбранный текст локализации'],
  'localization-missing-test-context': ['Missing localization test context', 'Недостаточно контекста теста локализации'],
  'localization-not-covered': ['Localization branch not covered', 'Ветка локализации не покрыта'],
  'localization-no-owner-events': ['No events from the localization owner', 'Нет событий владельца локализации'],
  'localization-no-events': ['No events for localization', 'Нет событий для локализации'],
  'localization-invalid-metadata': ['Invalid localization metadata', 'Некорректные метаданные локализации'],
  'localization-no-criteria': ['No localization criteria', 'Не заданы критерии локализации'],
  'localization-sdk-error': ['SDK localization error', 'Ошибка локализации SDK'],
  'localization-duplicate-id': ['Duplicate localization identity', 'Повторный идентификатор локализации'],
  'localization-orphan-id': ['Localization text without metadata', 'Текст локализации без метаданных'],
  'missing-baseline': ['Missing previous SDK result', 'Отсутствует прежний результат SDK'],
  'missing-current': ['Missing current SDK result', 'Отсутствует текущий результат SDK'],
  'ambiguous-emits': ['Ambiguous emitted events', 'Неоднозначные выходные события'],
  'ambiguous-event': ['Ambiguous event origin', 'Неоднозначное происхождение события'],
  'invalid-source': ['Unsupported input source', 'Неподдерживаемый источник входов'],
  'missing-field': ['Missing or incompatible assertion field', 'Отсутствующее или несовместимое поле проверки'],
  'unmapped-input': ['Input could not be matched', 'Не удалось сопоставить вход'],
  'validation-failed': ['Replacement validation failed', 'Проверка замен не пройдена']
};

/** A human caption is presentation only; the exact finding code remains visible and filterable. */
export function getDiagnosticFindingTypeLabel(code: string, language: string): string {
  return findingTypeNames[code]?.[/^ru(?:-|$)/i.test(language) ? 1 : 0] ??
    getDiagnosticsTexts(language).otherFindingType;
}

export function diagnosticsText(
  language: string,
  key: keyof typeof en,
  ...args: unknown[]
): string {
  return getDiagnosticsTexts(language)[key].replace(/\{(\d+)\}/g, (_, index: string) =>
    String(args[Number(index)] ?? '')
  );
}

/** Translate only extension-authored progress; SDK output and report messages stay literal. */
export function localizeDiagnosticProgress(message: string, language: string): string {
  if (message === 'Индексирование репозитория…') return diagnosticsText(language, 'indexing');
  if (message === 'Подготовка общего графа интеграционных тестов…')
    return diagnosticsText(language, 'preparingGraph');
  const structural = /^Структурная проверка: (\d+) правил, (\d+) тестов…$/.exec(message);
  if (structural) return diagnosticsText(language, 'structuralProgress', structural[1], structural[2]);
  const integration = /^Интеграционные тесты: (\d+)\/(\d+); процессов: (\d+)$/.exec(message);
  if (integration) return diagnosticsText(language, 'integrationProgress', ...integration.slice(1));
  const localization = /^Локализации SDK (\d+)\/(\d+): ([\s\S]*)$/.exec(message);
  if (localization) return diagnosticsText(language, 'localizationProgress', ...localization.slice(1));
  const sdk = /^(SDK \d+\/\d+: [\s\S]* (?:-|\u2014) )(passed|failed|error|cancelled)$/.exec(message);
  if (sdk) return sdk[1] + getDiagnosticsTexts(language)[sdk[2] as 'passed' | 'failed' | 'error' | 'cancelled'];
  return message;
}

type FindingCopy = readonly [code: string, ru: string, en: string];
// Only messages authored by the extension are translated, and only for their owning finding code.
// Parser errors, SDK logs, rule text, IDs and paths are evidence, not prose to rewrite.
const findingCopy: FindingCopy[] = [
  ['missing-metainfo', 'Отсутствует metainfo.yaml.', 'metainfo.yaml is missing.'],
  ['invalid-localization-id', 'В критерии отсутствует LocalizationId.', 'The criterion has no LocalizationId.'],
  ['invalid-localization-id', 'В тексте отсутствует LocalizationId.', 'The text has no LocalizationId.'],
  ['duplicate-localization-id', 'Повторный LocalizationId в критериях.', 'Duplicate LocalizationId in criteria.'],
  ['missing-criteria', 'Не задан критерий локализации.', 'The localization criterion is missing.'],
  ['duplicate-localization-text', 'Повторный текст для LocalizationId.', 'Duplicate text for LocalizationId.'],
  ['missing-localization-text', 'Пустой EventDescription.', 'EventDescription is empty.'],
  ['orphan-localization-text', 'Для текста нет критерия в metainfo.', 'The text has no criterion in metainfo.'],
  ['placeholder-language-difference', 'RU и EN используют разные поля; проверьте, что это намеренно.', 'RU and EN use different fields; check that this is intentional.'],
  ['placeholder-language-difference', 'Наборы подстановок RU/EN различаются.', 'RU/EN placeholder sets differ.'],
  ['localization-unknown-field', 'В таксономии отсутствуют поля подстановки.', 'The placeholder fields are absent from the taxonomy.'],
  ['localization-template-placeholder', 'В описании локализации осталась незаполненная заглушка из шаблона.', 'The localization description still contains an unfinished authoring-template placeholder.'],
  ['localization-template-placeholder', 'В тексте события осталась незаполненная заглушка из шаблона.', 'The event text still contains an unfinished authoring-template placeholder.'],
  ['invalid-localization-yaml', 'EventDescriptions должен быть массивом.', 'EventDescriptions must be an array'],
  ['invalid-test-syntax', 'Ожидается JSON-объект.', 'A JSON object is required.'],
  ['nonstandard-test-json', 'Лишняя запятая в конце объекта expect. Совместимость зависит от SDK, автозамена недоступна.',
    'Trailing comma in the expect object. SDK support varies and automatic replacement is unavailable.'],
  ['sdk-test-conflict', 'Фактический SDK-результат расходится с ожиданиями.', 'The actual SDK result differs from the test assertions.'],
  ['nf-status-required', 'В нормализованном событии нет обязательного поля status.', 'The normalized event has no mandatory status field.'],
  ['sdk-test-error', 'отменён', 'cancelled'],
  ['sdk-test-error', 'ошибка', 'error'],
  ['unsaved-buffer', 'SDK проверяет сохранённую версию; в редакторе есть несохранённые изменения.', 'SDK checks the saved version; the editor has unsaved changes.'],
  ['localization-no-owner-events', 'В результате нет событий самого правила для проверки его локализации.', 'The result has no events emitted by this rule to check its localization.'],
  ['localization-fallback', 'SDK не выбрал ни одного критерия: системная локализация по умолчанию.', 'SDK selected no criterion and used the default system localization.'],
  ['localization-missing-text', 'Текст локализации отсутствует.', 'The localization text is missing.'],
  ['localization-missing-test-context', 'В unit-тесте нет контекста узла-источника/приёмника; SDK оставил event_src.host пустым. Это не доказывает дефект правила в рабочем конвейере.', 'The unit test has no source/receiver context, so SDK left event_src.host empty. This does not prove a rule defect in the production pipeline.'],
  ['localization-not-covered', 'Ветка не покрыта этими тестами; это не доказательство недостижимости критерия.', 'These tests do not cover the branch; this does not prove the criterion is unreachable.'],
  ['localization-no-events', 'Нет фактических событий SDK для проверки критериев.', 'There are no actual SDK events to check localization criteria.'],
  ['localization-invalid-metadata', 'Отсутствует LocalizationId или Criteria.', 'LocalizationId or Criteria is missing.'],
  ['localization-no-criteria', 'Критерии EventDescriptions не заданы; выбор ветки SDK не проверялся. Для технических событий это может быть намеренно.', 'No EventDescriptions criteria are defined; SDK branch selection was not checked. This may be intentional for technical events.'],
  ['localization-sdk-error', 'Неоднозначные или некорректные метаданные локализации.', 'Ambiguous or invalid localization metadata.'],
  ['localization-sdk-error', 'EventDescriptions в метаданных должен быть списком.', 'Metadata EventDescriptions must be a list.'],
  ['localization-sdk-error', 'Проверка локализаций отменена.', 'Localization diagnostics cancelled.'],
  ['localization-sdk-error', 'Вывод локализации SDK не является событием.', 'SDK localization output is not an event.'],
  ['missing-current', 'Нет пары полных SDK-результатов с тем же producer, исходным примером и хешем входа', 'There is no pair of full SDK results with the same producer, source example and input hash.'],
  ['missing-baseline', 'Нет пары полных SDK-результатов с тем же producer, исходным примером и хешем входа', 'There is no pair of full SDK results with the same producer, source example and input hash.'],
  ['ambiguous-emits', 'Неоднозначные или некорректные SDK-захваты', 'SDK captures are ambiguous or invalid.'],
  ['ambiguous-emits', 'Для нескольких/изменившихся emit нет доказанного однозначного соответствия', 'A unique match has not been established for multiple or changed emitted events.'],
  ['ambiguous-event', 'Вход совпал с несколькими источниками; происхождение не доказано', 'The input matched multiple sources; its origin has not been established.'],
  ['invalid-source', 'Автозамена входов поддерживает только .sc', 'Automatic input replacement supports only .sc files.'],
  ['missing-field', 'Нет единственного результата с доказанным происхождением этой проверки', 'There is no single result with an established origin for this assertion.'],
  ['missing-field', 'Проверка не является подмножеством прежнего SDK-результата', 'The assertion is not a subset of the previous SDK result.'],
  ['missing-field', 'Изменилась форма массива проверки', 'The assertion array shape has changed.'],
  ['missing-field', 'Изменилась форма JSON-проверки', 'The JSON assertion shape has changed.'],
  ['impact-reason', 'В выбранном файле нет проиндексированного объявления.', 'Selected source has no indexed declaration.'],
  ['impact-reason', 'Цепочка содержит идентификатор источника из нормализованного входного события теста; транзитивная связь остаётся кандидатом, а не доказанным маршрутом выполнения.', 'Dependency chain includes a producer identifier from normalized test input; transitive impact remains a candidate, not runtime provenance.'],
  ['impact-reason', 'Правило-владелец теста связано статической зависимостью; влияние при выполнении не подтверждено.', 'Test owner is linked by a literal static dependency; runtime impact is not established.'],
  ['impact-reason', 'Связь указана в метаданных контента; влияние на результат нужно проверить SDK.', 'Declared in production metadata; SDK replay must establish runtime impact.'],
  ['impact-reason', 'Кандидат найден по production-зависимостям в индексе связей; влияние на результат нужно проверить SDK.', 'Production dependency candidate from the Relations index; SDK replay must establish runtime impact.'],
  ['index-warning', 'Индекс зависимостей неполный; часть затронутых тестов может отсутствовать.', 'The dependency index is incomplete; affected tests may be missing.'],
  ['impact-reason', 'Идентификатор источника входного события совпал с затронутым правилом; это не доказывает маршрут выполнения.', 'Input producer identifier matches an affected source; this is not runtime provenance.'],
  ['impact-reason', 'Не удалось проиндексировать сценарий.', 'Scenario could not be indexed.'],
  ['impact-reason', 'Маршрут обработки может использовать изменённую нормализацию, обогащение или агрегацию; нужен SDK-прогон.', 'Pipeline routing may use the changed normalization/enrichment/aggregation; requires SDK replay.'],
  ['impact-reason', 'Динамическое или неподдерживаемое условие источника; статическая цепочка зависимостей неполна.', 'Dynamic or unsupported producer predicate; static dependency closure is incomplete.']
];

const findingCopyBySource = new Map<string, FindingCopy>();
for (const entry of findingCopy) {
  findingCopyBySource.set(`${entry[0]}\0${entry[1]}`, entry);
  findingCopyBySource.set(`${entry[0]}\0${entry[2]}`, entry);
}

/** Presentation only: callers keep the original finding and JSON report unchanged. */
export function localizeDiagnosticFindingMessage(
  finding: { code: string; message: string },
  language: string
): string {
  const { code, message } = finding;
  const ru = /^ru(?:-|$)/i.test(language);
  const fixed = findingCopyBySource.get(`${code}\0${message}`);
  if (fixed) return fixed[ru ? 1 : 2];
  let match: RegExpExecArray | null;
  if (code === 'sdk-missing-aggregate-hash' && (match = /^Отсутствует составной хэш ([\w.]+)\. /.exec(message)))
    return ru ? message : 'Missing combined hash ' + match[1] + '. Its components match.';
  if (code === 'test-without-expectation') return ru ? message : 'There is no active expect assertion.';
  if (code === 'sdk-unasserted-fields' && (match = /^Тест пройден, но поля результата отсутствуют в expected: ([\s\S]*)$/.exec(message)))
    return ru ? message : 'The test passed, but result fields are absent from expected: ' + match[1];
  if (code === 'nf-status-required' && (match = /^Недопустимое значение status: ([\s\S]*)\. Разрешены success, failure, ongoing\.$/.exec(message)))
    return ru ? message : `Invalid status value: ${match[1]}. Allowed values are success, failure, ongoing.`;
  if (code === 'localization-missing-text' && message === 'missing-text')
    return ru ? 'Текст локализации отсутствует.' : 'The localization text is missing.';
  if (code === 'missing-language' && (match = /^Отсутствует файл (RU|EN)\.$/.exec(message)))
    return ru ? message : `The ${match[1]} localization file is missing.`;
  if (code === 'missing-localization-text' && (match = /^Для критерия нет текста (RU|EN)\.$/.exec(message)))
    return ru ? message : `The criterion has no ${match[1]} text.`;
  if (code === 'duplicate-object-id' && (match = /^ObjectId ([\s\S]*?) повторяется в (\d+) определениях:\n([\s\S]*)$/.exec(message)))
    return ru ? message : `ObjectId ${match[1]} is repeated in ${match[2]} definitions:\n${match[3]}`;
  if (code === 'object-id-not-checked' && (match = /^Не удалось проверить ObjectId: ([\s\S]*)$/.exec(message))) {
    if (ru) return message;
    const known: Record<string, string> = {
      'Содержимое метаданных не было прочитано индексатором.': 'The indexer did not read the metadata contents.',
      'Корень metainfo.yaml должен быть объектом.': 'The root of metainfo.yaml must be an object.',
      'ObjectId должен быть строкой.': 'ObjectId must be a string.'
    };
    return `Could not check ObjectId: ${known[match[1]] ?? match[1]}`;
  }
  if (code === 'unknown-routing-not-replayed' && (match = /^(\d+) raw\/pipeline-кандидатов имеют неизвестный маршрут\. Они перечислены в impact; SDK-прогон всех кандидатов можно включить отдельно\.$/.exec(message)))
    return ru ? message : `${match[1]} raw-event/pipeline candidates have unknown routing. They are listed in dependencies; SDK replay of all candidates can be enabled separately.`;
  if (code === 'localization-empty-placeholder' && (match = /^Не заполнены поля выбранной локализации: ([\s\S]*)$/.exec(message)))
    return ru ? 'В событии нет значений для полей локализации.' : 'The event has no values for localization fields.';
  if (code === 'unmapped-input' && (match = /^Входное событие (\d+) относится к кандидату, но не совпадает с полным прежним SDK-результатом; происхождение не доказано$/.exec(message)))
    return ru ? message : `Input event ${match[1]} is a candidate but does not match the full previous SDK result; its origin has not been established.`;
  if (code === 'validation-failed' && (match = /^Требуется изменение логики\/ожиданий вручную: ([\s\S]*)$/.exec(message)))
    return ru ? message : `Logic or assertions require manual changes: ${match[1]}`;
  if (code === 'missing-field' && (match = /^В новом результате отсутствует проверяемое поле ([\s\S]*)$/.exec(message)))
    return ru ? message : `The new result is missing the asserted field ${match[1]}`;
  if (code === 'impact-reason' && ru && /^(?:(?:Ambiguous|Missing) (?:macro|producer) [A-Za-z0-9_]+\.\s*)+$/.test(message))
    return message.replace(/(Ambiguous|Missing) (macro|producer) ([A-Za-z0-9_]+)\./g, (_, status: string, kind: string, name: string) =>
      `${status === 'Missing' ? 'Не найден' : 'Неоднозначен'} ${kind === 'macro' ? 'макрос' : 'источник'} ${name}.`);

  if (code === 'localization-duplicate-id') {
    if ((match = /^Duplicate metadata LocalizationId: ([\s\S]*)$/.exec(message)))
      return ru ? `Повторный LocalizationId в метаданных: ${match[1]}` : message;
    if ((match = /^Duplicate (ru|en) LocalizationId: ([\s\S]*)$/.exec(message)))
      return ru ? `Повторный LocalizationId в ${match[1].toUpperCase()}: ${match[2]}` : message;
  }
  if (code === 'localization-orphan-id' && (match = /^LocalizationId has no metadata criterion: ([\s\S]*)$/.exec(message)))
    return ru ? `Для LocalizationId нет критерия в метаданных: ${match[1]}` : message;
  if (code === 'localization-missing-language' && (match = /^Missing (i18n_(?:ru|en)\.yaml)$/.exec(message)))
    return ru ? `Отсутствует ${match[1]}` : message;
  if (code === 'localization-missing-text') {
    if ((match = /^Missing (ru|en) event text for ([\s\S]*)$/.exec(message)))
      return ru ? `Отсутствует текст ${match[1].toUpperCase()} для ${match[2]}` : message;
    if ((match = /^Missing (i18n_(?:ru|en)\.yaml); no SDK branch is claimed\.$/.exec(message)))
      return ru ? `Отсутствует ${match[1]}; выбор ветки SDK не подтверждён.` : message;
  }
  if (code === 'localization-sdk-error') {
    if ((match = /^Invalid localization document: ([\s\S]*)$/.exec(message)))
      return ru ? `Некорректный файл локализации: ${match[1]}` : message;
    if ((match = /^SDK localization failed \((-?\d+)\): ([\s\S]*)$/.exec(message)))
      return ru ? `Ошибка локализации SDK (${match[1]}): ${match[2]}` : message;
    if ((match = /^SDK localization returned (\d+) events for (\d+) inputs\.$/.exec(message)))
      return ru ? `Локализация SDK вернула ${match[1]} событий для ${match[2]} входных событий.` : message;
    if ((match = /^SDK localization changed or reordered event (\d+)\.$/.exec(message)))
      return ru ? `Локализация SDK изменила событие ${match[1]} или порядок событий.` : message;
  }
  if (code === 'index-warning') {
    if ((match = /^Root resolves through a symbolic link\/junction; indexing was not started: ([\s\S]*)$/.exec(message)))
      return ru ? `Корневой путь проходит через символическую ссылку/junction; индексирование не запущено: ${match[1]}` : message;
    if ((match = /^Skipped symbolic link\/junction: ([\s\S]*)$/.exec(message)))
      return ru ? `Пропущена символическая ссылка/junction: ${match[1]}` : message;
    if ((match = /^Not indexed \(larger than 16 MiB\): ([\s\S]*)$/.exec(message)))
      return ru ? `Файл больше 16 МиБ не проиндексирован: ${match[1]}` : message;
    if ((match = /^Test has (\d+) possible owners: ([\s\S]*)$/.exec(message)))
      return ru ? `Возможных правил-владельцев теста: ${match[1]}; файл: ${match[2]}` : message;
    if ((match = /^Missing input: ([\s\S]*)$/.exec(message)))
      return ru ? `Отсутствует входной файл: ${match[1]}` : message;
  }
  return message;
}
