(function () {
  'use strict';
  const vscode = acquireVsCodeApi(), bootstrap = window.XpChangeTestsBootstrap || {};
  const suppliedText = bootstrap.text || {}, language = suppliedText.language || suppliedText.locale || bootstrap.language;
  const russian = language ? String(language).startsWith('ru') : /[А-Яа-яЁё]/.test(suppliedText.title || '');
  const labels = russian ? {
    reload: 'Обновить список',
    own: 'Измененный контент', using: 'Тесты с измененными правилами',
    run: 'Начать проверку', cancel: 'Отменить', target: 'Цель', checks: 'Проверки',
    checkStructure: 'Структура и синтаксис', checkUnit: 'Модульные тесты', checkIntegration: 'Интеграционные тесты',
    checkStructureHelp: 'Проверить метаданные, локализации и синтаксис тестов без запуска',
    checkUnitHelp: 'Запустить модульные тесты нормализаций и корреляций через SDK',
    localizationNeedsTests: 'Выберите модульные или интеграционные тесты', localizations: 'Локализации', sources: 'Контент для проверки', selectAll: 'Выбрать все', selected: 'Выбрано',
    noSources: 'Измененный контент не найден.', noEligibleSources: 'Нет измененного контента для проверки зависимых тестов.',
    noResults: 'Нет результатов тестов.', noMatchingResults: 'Нет результатов по этому фильтру.',
    search: 'Найти правило или тест', status: 'Результат', all: 'Все результаты', failedOnly: 'Только непройденные тесты',
    passed: 'Пройден', failed: 'Не пройден', error: 'Ошибка', cancelled: 'Отменен', skipped: 'Пропущен', pending: 'Ожидание',
    differences:'Отличаются поля',fieldWarning:'Предупреждение','no-event':'Нет ожидаемого события',assertion:'Не выполнено условие теста',
    sdkDetails:'Показать данные SDK',rawResult:'Показать исходный результат SDK',missingField:'Нет поля',
    retry: 'Повторить непройденные тесты', preview: 'Показать замены', clear: 'Очистить результаты', rule: 'Правило', test: 'Тест', details: 'Подробности', showDetails: 'Показать подробности', showLocalizations: 'Показать локализации',
    retryPending: 'Повторить тесты', retryPendingHelp: 'Повторить непройденные тесты и тесты с обновленными ожиданиями',
    selectFailed: 'Выбрать показанные объекты тесты с отличиями или новыми полями', checked: 'Проверено', matched: 'Подходящих', unknown: 'Не определено',
    previewTitle: 'Замена ожиданий', apply: 'Заменить', applyAndCheck: 'Заменить и проверить',
    applyHelp: 'Сохранить выбранные ожидания без запуска тестов', applyAndCheckHelp: 'Сохранить выбранные ожидания и повторить тесты через SDK',
    accepted: 'Обновлен, требуется проверка', selectChanges: 'Выбрать все замены', openDiff: 'Открыть сравнение',
    before:'Ожидалось',after:'Получено',field:'Поле',rawDiff:'Полный патч',
    rejected: 'Без автоматической замены', noChanges: 'Нет доступных замен.', fields: 'Поля', ready: 'Готово к проверке',
    disabledRelated: 'Для этого объекта нет доступных зависимых тестов',
    normalization: 'Нормализации', correlation: 'Корреляции', enrichment: 'Обогащения', aggregation: 'Агрегации',
    filter: 'Макросы', table: 'Табличные списки', other: 'Другой контент', modified: 'Изменен', added: 'Добавлен', deleted: 'Удален', renamed: 'Переименован',
    load: 'Загрузка', discovery: 'Поиск тестов', build: 'Сборка', testing: 'Проверка', preparing: 'Подготовка замен', applying: 'Применение',
    truncatedDiff: 'Показана часть изменений. Все изменения доступны в редакторе.', previous: 'Предыдущая страница', next: 'Следующая страница',
    modular: 'Модульный', localization: 'Локализация', failedSelected: 'Выбрано непройденных тестов', sourceCount: 'контента',
    'correlation-unit': 'Модульный снимок', snapshotHelp: 'Модульный тест использует сохраненные нормализованные входы. Новую нормализацию проверяет интеграционный тест.',
    inputs: 'Входные события', provenance: 'События корреляции', tests: 'Тесты', done: 'Завершено',
    contentChecked: 'Проверено элементов', findings: 'Замечаний', warning: 'Предупреждение', info: 'Информация',
    structureIncomplete: 'Структурная проверка завершена не полностью.', noSavedTests: 'Нет сохраненных тестов выбранного типа.',
    file: 'Файл', findingMessage: 'Замечание', cancelling: 'Отмена…',
    normalizationTest: 'Нормализация', integrationTest: 'Интеграционный', structure: 'Структура', previewPhase: 'Подготовка замен', applyPhase: 'Применение',
    localizationCriteria: 'Критерии локализации', localizationEvents: 'События', localizationEvent: 'Событие',
    localizationIssues: 'С замечаниями локализации', sdkPassed: 'SDK: пройдено'
  } : {
    reload: 'Refresh list',
    own: 'Changed content', using: 'Tests using changed rules',
    run: 'Start check', cancel: 'Cancel', target: 'Target', checks: 'Checks',
    checkStructure: 'Structure and syntax', checkUnit: 'Unit tests', checkIntegration: 'Integration tests',
    checkStructureHelp: 'Check metadata, localizations and test syntax without running tests',
    checkUnitHelp: 'Run normalization and correlation unit tests through the SDK',
    localizationNeedsTests: 'Select unit or integration tests', localizations: 'Localizations', sources: 'Content to check', selectAll: 'Select all', selected: 'Selected',
    noSources: 'No changed content found.', noEligibleSources: 'No modified content is available for checking dependent tests.',
    noResults: 'No test results.', noMatchingResults: 'No results match this filter.',
    search: 'Find a rule or test', status: 'Result', all: 'All results', failedOnly: 'Failed only',
    passed: 'Passed', failed: 'Failed', error: 'Error', cancelled: 'Cancelled', skipped: 'Skipped', pending: 'Pending',
    differences:'Field differences',fieldWarning:'Warning','no-event':'Expected event missing',assertion:'Test assertion failed',
    sdkDetails:'Show SDK details',rawResult:'Show original SDK result',missingField:'Missing',
    retry: 'Rerun failed tests', preview: 'Preview expectation updates', clear: 'Clear results', rule: 'Rule', test: 'Test', details: 'Details', showDetails: 'Show details', showLocalizations: 'Show localizations',
    retryPending: 'Rerun tests', retryPendingHelp: 'Rerun failed tests and tests with updated expectations',
    selectFailed: 'Select visible tests with differences or new fields', checked: 'Checked', matched: 'Matched', unknown: 'Unknown',
    previewTitle: 'Replace expectations', apply: 'Replace', applyAndCheck: 'Replace and check',
    applyHelp: 'Save selected expectations without running tests', applyAndCheckHelp: 'Save selected expectations and rerun tests through the SDK',
    accepted: 'Updated - verification required', selectChanges: 'Select all replacements', openDiff: 'Open diff',
    before:'Expected',after:'Actual',field:'Field',rawDiff:'Full patch',
    rejected: 'Not replaced automatically', noChanges: 'No replacements available.', fields: 'Fields', ready: 'Ready to check',
    disabledRelated: 'No dependent tests are available for this item',
    normalization: 'Normalizations', correlation: 'Correlations', enrichment: 'Enrichments', aggregation: 'Aggregations',
    filter: 'Macros', table: 'Table lists', other: 'Other content', modified: 'Modified', added: 'Added', deleted: 'Deleted', renamed: 'Renamed',
    load: 'Loading', discovery: 'Finding tests', build: 'Building', testing: 'Testing', preparing: 'Preparing replacements', applying: 'Applying',
    truncatedDiff: 'Only part of this diff is shown. Open the full diff in the editor.', previous: 'Previous page', next: 'Next page',
    modular: 'Modular', localization: 'Localization', failedSelected: 'Failed selected', sourceCount: 'items',
    'correlation-unit': 'Unit snapshot', snapshotHelp: 'Unit tests use their saved normalized inputs. Integration tests exercise the new normalization.',
    inputs: 'Input events', provenance: 'Correlation events', tests: 'Tests', done: 'Completed',
    contentChecked: 'Content checked', findings: 'Findings', warning: 'Warning', info: 'Information',
    structureIncomplete: 'The structural check is incomplete.', noSavedTests: 'No saved tests of the selected kind.',
    file: 'File', findingMessage: 'Finding', cancelling: 'Cancelling…',
    normalizationTest: 'Normalization', integrationTest: 'Integration', structure: 'Structure', previewPhase: 'Preparing replacements', applyPhase: 'Applying',
    localizationCriteria: 'Localization criteria', localizationEvents: 'Events', localizationEvent: 'Event',
    localizationIssues: 'With localization issues', sdkPassed: 'SDK passed'
  };
  const reviewLabels = russian ? {
    sourceBranch:'Исходная ветка',targetBranch:'Целевая ветка',useCurrent:'Выбрать текущую ветку',loadComparison:'Сравнить',sourceMode:'Сравнивать',localSource:'Локальное состояние (сохраненные файлы)',localRef:'локальная',remoteRef:'удаленная',tagRef:'тег',ambiguousRef:'Выберите ветку из списка или укажите полное имя ссылки',
    comparisonPending:'Выберите источник и целевую ветку, затем загрузите сравнение.',comparisonChanged:'Источник или ветка изменены. Загрузите сравнение перед проверкой.',findContent:'Найти контент или файл',allStatuses:'Все изменения',allCategories:'Все компоненты',noCategories:'Компоненты не выбраны',categoryFilter:'Компоненты',categoryHint:'Левая клавиша мыши меняет выбор, правая оставляет один компонент',sourceCategory:'Исходный код',metadataCategory:'Метаданные',testsCategory:'Тесты',localizationCategory:'Локализации',tableConfigCategory:'Конфигурация таблиц',otherCategory:'Прочие файлы',
    selectVisible:'Выбрать показанные объекты',hiddenSelected:'Выбрано вне фильтра (не запускаются)',noMatchingContent:'Нет контента по выбранным фильтрам.',missingComponents:'Отсутствуют обязательные компоненты',noFileDetails:'Список измененных файлов недоступен.',nonMeaningful:'Нефункциональное изменение',
    loadingChange:'Загрузка изменений файла…',loadChange:'Нажмите имя файла, чтобы загрузить изменения.',openCodeDiff:'Открыть сравнение в VS Code',showFileDiff:'Показать изменения',openFile:'Открыть файл',openAll:'Развернуть все',closeAll:'Свернуть все',openAllHelp:'Показать измененные файлы для объектов из текущего списка',closeAllHelp:'Скрыть измененные файлы для объектов из текущего списка',noChangedLines:'Нет различий в строках.',oldLine:'Было',newLine:'Стало',lineContent:'Строки изменений',
    dependencyNote:'Подбор тестов по статическим зависимостям.',
    ignoredChanges:'Показаны только значимые изменения; пропущено изменений форматирования или одних связей'
  } : {
    sourceBranch:'Source branch',targetBranch:'Target branch',useCurrent:'Use current branch',loadComparison:'Compare',sourceMode:'Compare',localSource:'Local state (saved files)',localRef:'local',remoteRef:'remote',tagRef:'tag',ambiguousRef:'Choose a branch from the list or enter its full ref name',
    comparisonPending:'Choose a source and target branch, then load the comparison.',comparisonChanged:'Source or branch changed. Load the comparison before checking.',findContent:'Find content or a file',allStatuses:'All changes',allCategories:'All components',noCategories:'No components selected',categoryFilter:'Components',categoryHint:'Left-click to toggle, right-click to select only this component',sourceCategory:'Source code',metadataCategory:'Metadata',testsCategory:'Tests',localizationCategory:'Localizations',tableConfigCategory:'Table configuration',otherCategory:'Other files',
    selectVisible:'Select visible items',hiddenSelected:'Selected outside this filter (not run)',noMatchingContent:'No content matches these filters.',missingComponents:'Missing required components',noFileDetails:'Changed-file details are unavailable.',nonMeaningful:'Non-functional change',
    loadingChange:'Loading file changes…',loadChange:'Choose the file name to load its changes.',openCodeDiff:'Open diff in VS Code',showFileDiff:'Show diff',openFile:'Open file',openAll:'Expand all',closeAll:'Collapse all',openAllHelp:'Expand changed files for visible items',closeAllHelp:'Collapse changed files for visible items',noChangedLines:'No changed lines.',oldLine:'Before',newLine:'After',lineContent:'Changed lines',
    dependencyNote:'Tests selected by static dependencies.',
    ignoredChanges:'Only meaningful changes; ignored formatting or relation-only changes'
  };
  const text = { ...labels, ...reviewLabels, ...suppliedText };
  const shared = russian ? {
    title:'Проверка контента', scope:'Область', repository:'Весь репозиторий', uncommitted:'Незакоммиченные правки',
    mr:'Сравнение с веткой', affected:'Выбрать вручную', paths:'Пути, по одному на строку', add:'Добавить',
    files:'Выбрать файлы', folders:'Выбрать папки или пакеты', remove:'Убрать путь', advanced:'Дополнительные действия',
    baseline:'Сохранить исходные результаты', migration:'Проверить перенос тестовых данных', apply:'Применить перенос',
    previousResults:'Открыть результаты SDK', export:'Открыть отчет', repeat:'Повторить проверку', findings:'Замечания',
    findingTypes:'Типы замечаний', allTypes:'Выбрать все типы', reset:'Сбросить фильтры', allLevels:'Все уровни',
    problemLevels:'Ошибки и предупреждения', passedCount:'Пройдено', failedCount:'Не пройдено', warningCount:'Предупреждений',
    findingSearch:'Найти файл или замечание', resultSearch:'Поиск по результатам',
    migrateReady:'Перенос проверен', migrateFailed:'Проверка переноса не пройдена', moreEvents:'Остальные события см. в отчете.',
    localizationOmitted:'Текст сокращен. Полный текст см. в отчете.', results:'Результаты', copyPath:'Копировать путь',
    unavailableResults:'Подробности отдельных тестов см. в отчете. Недоступно строк',
    selectedContent:'Выбранный контент', relatedTests:'Связанные тесты', selectGroup:'Выбрать группу',
    levels:{error:'Ошибка',warning:'Предупреждение',info:'Информация'}, severity:'Уровень', status:'Статус теста',
    branchLocal:'Текущая ветка и рабочие файлы', branchPinned:'Снимки двух веток', fetchRefs:'Получить изменения из Git',
    reloadRefs:'Обновить список веток', localization:'Локализации'
  } : {
    title:'Content checks', scope:'Scope', repository:'Whole repository', uncommitted:'Uncommitted changes',
    mr:'Compare with a branch', affected:'Choose manually', paths:'Paths, one per line', add:'Add',
    files:'Choose files', folders:'Choose folders or packages', remove:'Remove path', advanced:'Advanced actions',
    baseline:'Save baseline results', migration:'Validate test input migration', apply:'Apply migration',
    previousResults:'Open SDK results', export:'Open report', repeat:'Run check again', findings:'Findings',
    findingTypes:'Finding types', allTypes:'Select all types', reset:'Reset filters', allLevels:'All levels',
    problemLevels:'Errors and warnings', passedCount:'Passed', failedCount:'Failed', warningCount:'Warnings',
    findingSearch:'Find a file or finding', resultSearch:'Search results',
    migrateReady:'Migration verified', migrateFailed:'Migration validation failed', moreEvents:'See the report for the remaining events.',
    localizationOmitted:'Text limited. See the report for the full text.', results:'Results', copyPath:'Copy path',
    unavailableResults:'See the report for test details. Rows unavailable',
    selectedContent:'Selected content', relatedTests:'Related tests', selectGroup:'Select group',
    levels:{error:'Error',warning:'Warning',info:'Information'}, severity:'Severity', status:'Test status',
    branchLocal:'Current branch and working files', branchPinned:'Snapshots of two branches', fetchRefs:'Fetch from remote',
    reloadRefs:'Refresh branch list', localization:'Localizations'
  };
  const checksText=russian?{
    taxonomyUnavailable:'Проверка полей локализации по таксономии недоступна.', localizationUnavailable:'Для выбранного контента проверка локализации недоступна', unavailable:'Недоступно', skipped:'Пропущено',
    changedInputs:'Входные файлы изменились', staleResults:'Результаты устарели', unsaved:'Есть несохраненные файлы',
    changedRefs:'Состояние Git изменилось.', changedSdk:'Параметры SDK изменились.', newerResults:'Есть более новые результаты тестов.',
    openFullTest:'Открыть текст теста', openTestPreview:'Открыть тест с заменами',
    unitTests:'Модульные тесты', integrationTests:'Интеграционные тесты', sourceChoice:'Включить',
    changes:'Измененные файлы', closeFullTest:'Закрыть', copyFullTest:'Копировать исходный текст', fullTestCopied:'Исходный текст скопирован', fullTestCopyFailed:'Не удалось скопировать исходный текст',
    unknownField:'Неизвестное поле', noValues:'Нет значения', staleReplacement:'Повторите проверку, чтобы заменить ожидания.'
  }:{
    taxonomyUnavailable:'Taxonomy checks for localization fields are unavailable.', localizationUnavailable:'Localization is unavailable for the selected content', unavailable:'Unavailable', skipped:'Skipped',
    changedInputs:'Input files have changed', staleResults:'Results are out of date', unsaved:'There are unsaved files',
    changedRefs:'Git state has changed.', changedSdk:'SDK settings have changed.', newerResults:'Newer test results are available.',
    openFullTest:'Open full test', openTestPreview:'Open full test with replacements',
    unitTests:'Unit tests', integrationTests:'Integration tests', sourceChoice:'Include',
    changes:'Changed files', closeFullTest:'Close', copyFullTest:'Copy source text', fullTestCopied:'Source text copied', fullTestCopyFailed:'Could not copy the source text',
    unknownField:'Unknown field', noValues:'No value', staleReplacement:'Run the check again to replace expectations.'
  };
  const viewLabels=russian?{view:'Вид',list:'Список',tree:'Дерево',added:'Добавлено',modified:'Изменено',renamed:'Переименовано',deleted:'Удалено'}:
    {view:'View',list:'List',tree:'Tree',added:'Added',modified:'Modified',renamed:'Renamed',deleted:'Deleted'};
  const fileProblems=russian?{'unreadable':'Не удалось прочитать','too-large':'Файл слишком большой',binary:'Двоичный файл',
    'invalid-yaml':'Некорректный YAML','invalid-json':'Некорректный JSON',cancelled:'Чтение отменено'}:
    {'unreadable':'Cannot read file','too-large':'File too large',binary:'Binary file',
      'invalid-yaml':'Invalid YAML','invalid-json':'Invalid JSON',cancelled:'Reading cancelled'};
  let state = bootstrap, mode = state.selectionMode ?? (state.mode === 'affected' ? 'using' : 'own');
  let page = 0, findingPage = 0, lastRunId = state.runId, previewKey = '', cancelRequested = false;
  let selectedFindingCodes, findingTypes = new Map(), pendingPaths=false;
  const expandedChanges=new Set();let fullTestRequest=0;
  const defaultResultChoices=new Set();let previewVisible=new Set(),previewRequested=false;
  const expandedOwners = new Set();
  const sourceRows = new Map();
  const sourceFolders = new Map(), sourceGroups = new Map(), sourceGroupChoices=new Map(), folderExpansion = new Map();
  const closedSourceFolders = new Set(), closedSourceGroups = new Set();
  let treeInventory;
  let expandedVisibleOwners = 0;
  const sectionKeys = new Map();
  let activeFile, fileRequestPending=false, fileRequestId=0, comparisonRefs, comparisonKey, comparisonOptionsKey, comparisonSourceMode;
  let refChoices = [];
  const groupExpansion = new Map();
  const sources = { own: new Set(), using: new Set() }, knownSources = new Set(), selected = new Set(), changes = new Set();
  const byId = id => document.getElementById(id), send = (type, extra = {}) => {
    const revision=state.scopeRevision===undefined?{}:{scopeRevision:state.scopeRevision,runId:state.runId};
    vscode.postMessage({type,...revision,...extra});
  };
  const openFullTest=(id,preview=false)=>send('full-test',{id,preview,requestId:++fullTestRequest});
  const label = (id, value) => { byId(id).textContent = value == null ? '' : String(value); };
  const scope=()=>state.comparison?'mr':state.mode||'uncommitted';
  const wholeRepository=()=>scope()==='repository';
  const saved = vscode.getState() || {};
  const sameScope = saved.scope === `${state.mode}:${state.root}`;
  if(sameScope&&Array.isArray(saved.findingFilters?.codes))selectedFindingCodes=new Set(saved.findingFilters.codes);
  let sourceView = sameScope && saved.sourceView === 'tree' ? 'tree' : 'list';
  let unlimitedLists=sameScope&&saved.unlimitedLists===true;
  let previewPreferences=sameScope&&saved.previewPreferences||{view:'list'};
  if (sameScope) {
    if (state.mode !== 'affected' && ['own', 'using'].includes(saved.mode)) mode = saved.mode;
    for (const kind of ['own', 'using']) for (const id of saved[kind] || []) sources[kind].add(id);
    for (const id of saved.known || []) knownSources.add(id);
  }
  const checkNames = ['structure', 'unit', 'integration'];
  const selectedChecks = () => checkNames.filter(category => byId(`check-${category}`).checked);
  const previousChecks = sameScope && Array.isArray(saved.checks) ? saved.checks : state.checks;
  const initialChecks = checkNames.filter(category => (previousChecks || checkNames).includes(category));
  for (const category of checkNames) byId(`check-${category}`).checked = initialChecks.includes(category);
  let localizationPreference = sameScope ? saved.localizationPreference ?? saved.localizations === true : false;
  const save = () => vscode.setState({ scope: `${state.mode}:${state.root}`, mode, own: [...sources.own], using: [...sources.using],
    known: [...knownSources], checks: selectedChecks(), localizationPreference, localizations: byId('localizations').checked, sourceView,unlimitedLists,previewPreferences,
    findingFilters:{codes:selectedFindingCodes?[...selectedFindingCodes]:null,search:byId('search').value,severity:byId('severity').value,
      status:byId('status').value},
    sourceFilters: {search:byId('source-search').value,status:byId('source-status').value,categories:categoryKeys.filter(category=>sourceCategories.has(category))} });
  const button = (caption, action, className = '') => {
    const value = document.createElement('button'); value.type='button'; value.textContent = caption; value.className = className;
    value.addEventListener('click', action); return value;
  };
  const scrollToPreview=()=>{
    const preview=byId('preview');if(preview.hidden)return;
    preview.tabIndex=-1;preview.focus({preventScroll:true});
    preview.scrollIntoView({behavior:window.matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth',block:'start'});
  };
  const previewReady=button('',scrollToPreview,'preview-ready');
  previewReady.hidden=true;previewReady.setAttribute('aria-controls','preview');byId('run').parentElement.append(previewReady);
  const writablePreviewChanges=()=> (state.preview?.changes||[]).filter(change=>!change.stale&&previewVisible.has(change.id));
  const selectedChangeIds=()=>writablePreviewChanges().filter(change=>changes.has(change.id)).map(change=>change.id);
  const kindOf = value => ({ NF: 'normalization', CR: 'correlation', ER: 'enrichment', AR: 'aggregation', RF: 'filter', TL: 'table',
    Normalization: 'normalization', Correlation: 'correlation', Enrichment: 'enrichment', Aggregation: 'aggregation', Macro: 'filter', TableList: 'table',
    macro: 'filter', table_list: 'table', 'table-list': 'table', normalizations: 'normalization', correlations: 'correlation' }[value] || value || 'other');
  // Static, code-owned SVG paths: no remote images/fonts or markup from content.
  const iconPaths={
    folder:'M1.5 13.5v-11h5l2 2h6v9z',
    normalization:'M5 3 1 8l4 5m6-10 4 5-4 5M9 2 7 14',
    correlation:'M5 4h6M5 12h6M3 6v4m10-4v4M1 2h4v4H1zm10 0h4v4h-4zM1 10h4v4H1zm10 0h4v4h-4z',
    enrichment:'M8 2v12M2 8h12M3 3l2 2m6 6 2 2',aggregation:'M13 2H3l5 6-5 6h10',
    filter:'M1 2h14L9 8v6l-2-1V8z',table:'M1 2h14v12H1zm0 4h14M6 2v12',
    metadata:'M1 4h14M1 12h14M5 2v4m6 4v4',
    localization:'M1 8h14M8 1c-5 4-5 10 0 14 5-4 5-10 0-14M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1',
    tests:'M5 1h6M6 1v5l-4 7q0 2 2 2h8q2 0 2-2l-4-7V1M4 10h8',
    raw:'M3 1h7l3 3v11H3zM9 1v4h4M5 8h6m-6 3h4',
    other:'M3 1h7l3 3v11H3zM9 1v4h4'
  };
  function reviewIcon(kind){
    const key=Object.hasOwn(iconPaths,kind)?kind:'other',span=document.createElement('span');
    span.className=`review-icon icon-${key}`;span.dataset.icon=key;span.setAttribute('aria-hidden','true');
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg'),shape=document.createElementNS('http://www.w3.org/2000/svg','path');
    svg.setAttribute('viewBox','0 0 16 16');svg.setAttribute('focusable','false');
    shape.setAttribute('d',iconPaths[key]);svg.append(shape);
    if(key==='folder'){
      shape.setAttribute('class','folder-closed-shape');const opened=document.createElementNS('http://www.w3.org/2000/svg','path');
      opened.setAttribute('class','folder-open-shape');opened.setAttribute('d','M1.5 13.5v-11h5l2 2h5v2M1.5 13.5l2-7h12l-2 7z');svg.append(opened);
    }
    span.append(svg);return span;
  }
  const changedFileIcon=(file,item)=>fileCategory(file)==='source'?kindOf(item.kind):fileCategory(file)==='tests'&&/(?:^|[\\/])raw_.*\.txt$/i.test(file.path)?'raw':fileCategory(file)==='table-config'?'table':fileCategory(file);
  const eligible = item => item.exists !== false && (mode === 'own' || item.relatedEligible === true);
  const items = () => Array.isArray(state.items) ? state.items : [];
  const records = () => Array.isArray(state.results) ? state.results : [];
  const hasWarning = record => !record.accepted && (record.status === 'warning' || record.presentation?.kind === 'warning' ||
    !!record.presentation?.statusIssue || record.localization?.some(problem => problem.severity === 'warning') === true);
  const replaceable = record => !record.stale && record.canUpdate !== false && !record.aggregateWarning && !record.accepted &&
    (record.status === 'failed' || record.presentation?.kind === 'warning');
  const retryable = record => record.accepted || ['failed', 'error', 'cancelled'].includes(record.status);
  const categoryNames = {'source':'sourceCategory','metadata':'metadataCategory','tests':'testsCategory','localization':'localizationCategory','table-config':'tableConfigCategory','other':'otherCategory'};
  const categoryKeys = Object.keys(categoryNames);
  const savedCategories = sameScope && saved.sourceFilters;
  // Migrate the old single-select without treating an intentional empty array as "all".
  const sourceCategories = new Set(Array.isArray(savedCategories?.categories)
    ? categoryKeys.filter(category=>savedCategories.categories.includes(category))
    : categoryKeys.includes(savedCategories?.category) ? [savedCategories.category] : categoryKeys);
  const fileCategory = file => Object.hasOwn(categoryNames,file.category) ? file.category : 'other';
  const visibleCategory = file => sourceCategories.has(fileCategory(file));
  const visibleSources = () => {
    const manual=scope()==='affected';
    const query = byId('source-search').value.trim().toLocaleLowerCase(), status = manual?'':byId('source-status').value;
    const allCategories = manual||sourceCategories.size===categoryKeys.length;
    return items().filter(item => (!status || item.status === status) && (allCategories || (item.files || []).some(file => visibleCategory(file) && file.meaningful !== false)) &&
      (!query || [item.name,item.relativePath,item.sourcePath,...(item.files || []).flatMap(file => [file.path,file.previousPath])].filter(Boolean).join(' ').toLocaleLowerCase().includes(query)));
  };
  const selectedSourceIds = () => visibleSources().filter(item => eligible(item) && sources[mode].has(item.id)).map(item => item.id);
  const sourceMode = () => byId('branch-source-mode').value === 'local' ? 'local' : 'branch';
  const loadedSourceMode = () => state.comparison?.sourceMode === 'local' ? 'local' : 'branch';
  const shortRef = ref => String(ref || '').replace(/^refs\/(?:heads|remotes)\//,'').replace(/^refs\/tags\//,'');
  const refLabel = ref => refChoices.find(choice => choice.ref === ref)?.label || shortRef(ref);
  const branchValue = side => {
    const input=byId(`branch-${side}`),value=input.value.trim();
    if(value===input.dataset.refLabel)return input.dataset.refValue;
    if(value.startsWith('refs/'))return value;
    const exact=refChoices.find(choice=>choice.label===value);
    if(exact)return exact.ref;
    const short=refChoices.filter(choice=>shortRef(choice.ref)===value);
    return short.length>1 ? undefined : short[0]?.ref || value;
  };
  const setBranchValue = (side,ref) => {
    const input=byId(`branch-${side}`);input.value=refLabel(ref);
    input.dataset.refValue=ref||'';input.dataset.refLabel=input.value;
  };
  const comparisonDirty = () => !!state.comparison && (sourceMode()!==loadedSourceMode() ||
    (sourceMode()==='branch'&&branchValue('source')!==state.comparison.sourceRef) || branchValue('target')!==state.comparison.targetRef);
  const reloadRefsOnly = () => scope()==='mr'&&(!state.comparison?.loaded||comparisonDirty());
  const sourceSupportsLocalization=()=>wholeRepository()||mode==='using'||
    visibleSources().some(item=>sources[mode].has(item.id)&&['normalization','correlation'].includes(kindOf(item.kind)));
  const selectedResultIds = () => filtered().filter(record => replaceable(record) && selected.has(record.id)).map(record => record.id);
  const filtered = () => {
    const query = byId('search').value.trim().toLocaleLowerCase(), status = byId('status').value;
    return records().filter(record => (!status || (status==='warning' ? hasWarning(record) : record.status === status)) && (!query ||
      `${record.rule} ${record.testPath} ${record.number} ${record.error || ''}`.toLocaleLowerCase().includes(query)));
  };
  const setCheck = (element, available, collection) => {
    const count = available.filter(item => collection.has(item.id)).length;
    element.checked = available.length > 0 && count === available.length;
    element.indeterminate = count > 0 && count < available.length;
    element.disabled = !!state.busy || !available.length;
  };
  const toggleAll = (collection, available, checked) => {
    for (const item of available) checked ? collection.add(item.id) : collection.delete(item.id);
  };
  for (const [id, value] of Object.entries({ reload: text.reload, 'mode-own': text.own, 'mode-using': text.using,
    run: text.run, cancel: text.cancel, 'target-title': text.target, 'checks-title': text.checks,
    'check-structure-label': text.checkStructure, 'check-unit-label': text.checkUnit, 'check-integration-label': text.checkIntegration,
    'localizations-label': shared.localization,
    'sources-title': text.sources, 'select-sources-label': text.selectVisible, 'expand-sources':text.openAll,'collapse-sources':text.closeAll,'results-title': shared.results,
    'source-title':shared.scope,'scope-paths-label':shared.paths,
    'scope-add-paths':shared.add,'scope-pick-files':shared.files,'scope-pick-folders':shared.folders,
    'advanced-title':shared.advanced,'repository-capture':shared.baseline,'repository-preview':shared.migration,
    'repository-apply':shared.apply,'repository-results':shared.previousResults,'repository-export':shared.export,
    'finding-type-caption':shared.findingTypes,'all-finding-types':shared.allTypes,'reset-finding-filters':shared.reset,
    'branch-source-mode-label':text.sourceMode,'branch-source-label':text.sourceBranch,'branch-target-label':text.targetBranch,'branch-source-current':text.useCurrent,'branch-target-current':text.useCurrent,
    'branch-load':text.loadComparison,'branch-fetch':shared.fetchRefs,'change-open-diff':text.openCodeDiff,
    clear: text.clear, retry: text.retry, prepare: text.preview, 'rule-heading': text.rule, 'test-heading': text.test,
    'status-heading': text.status, 'details-heading': text.details, 'preview-title': text.previewTitle,
    apply: text.apply, 'apply-check': text.applyAndCheck, 'select-changes-label': text.selectChanges })) label(id, value);
  for (const [id, value] of Object.entries({ 'structure-title': shared.findings, 'finding-severity-heading': shared.severity,
    'finding-file-heading': text.file, 'finding-message-heading': text.findingMessage })) label(id, value);
  document.documentElement.lang = russian ? 'ru' : 'en';
  byId('search').placeholder = text.search; byId('search').setAttribute('aria-label', text.search);
  byId('select-failed').setAttribute('aria-label', text.selectFailed);
  label('select-failed-label', text.selectFailed);
  byId('previous').setAttribute('aria-label', text.previous); byId('next').setAttribute('aria-label', text.next);
  byId('findings-previous').setAttribute('aria-label', text.previous);byId('findings-next').setAttribute('aria-label', text.next);
  byId('scope').replaceChildren(...['repository','uncommitted','mr','affected'].map(value=>new Option(shared[value],value)));
  byId('severity').setAttribute('aria-label',shared.severity);
  byId('severity').replaceChildren(...[['',shared.allLevels],['problems',shared.problemLevels],['error',text.error],
    ['warning',text.warning],['info',text.info]].map(([value,caption])=>new Option(caption,value)));
  byId('status').setAttribute('aria-label', shared.status);
  byId('status').replaceChildren(...[['', text.all], ['failed', text.failedOnly], ['warning', text.fieldWarning], ['passed', text.passed], ['error', text.error],
    ['cancelled', text.cancelled], ['skipped', text.skipped], ['pending', text.accepted]].map(([value, caption]) => new Option(caption, value)));
  byId('severity').value=sameScope&&typeof saved.findingFilters?.severity==='string'?
    saved.findingFilters.severity:wholeRepository()?'problems':'';
  if(sameScope&&saved.findingFilters){
    byId('search').value=saved.findingFilters.search||'';byId('status').value=saved.findingFilters.status||'';
  }
  byId('apply').title = text.applyHelp; byId('apply-check').title = text.applyAndCheckHelp;
  byId('structure-option').title = text.checkStructureHelp;
  byId('unit-option').title = text.checkUnitHelp;
  byId('source-search').placeholder = text.findContent; byId('source-search').setAttribute('aria-label',text.findContent);
  byId('source-status').setAttribute('aria-label',text.allStatuses);
  byId('source-status').replaceChildren(...[['',text.allStatuses],...['added','modified','deleted','renamed'].map(value=>[value,text[value]])].map(([value,caption])=>new Option(caption,value)));
  label('source-view-label',viewLabels.view);
  byId('source-view').replaceChildren(...['list','tree'].map(value=>new Option(viewLabels[value],value)));
  byId('source-view').value=sourceView;
  label('source-category-all-label',text.allCategories);label('source-category-hint',text.categoryHint);
  const categoryChoices = new Map();
  for(const category of categoryKeys) {
    const option=document.createElement('label');option.className='category-option';
    const input=document.createElement('input');input.type='checkbox';input.value=category;
    const caption=document.createElement('span');caption.textContent=text[categoryNames[category]];
    option.append(input,caption);byId('source-category-options').append(option);categoryChoices.set(category,input);
    input.addEventListener('change',()=>{
      if(state.busy){renderCategoryFilter();return;}
      input.checked?sourceCategories.add(category):sourceCategories.delete(category);changeCategoryFilter();
    });
    option.addEventListener('contextmenu',event=>{
      event.preventDefault();if(state.busy)return;
      sourceCategories.clear();sourceCategories.add(category);changeCategoryFilter();input.focus();
    });
  }
  for(const side of ['source','target']) byId(`branch-${side}-current`).setAttribute('aria-label',`${text.useCurrent}: ${text[side==='source'?'sourceBranch':'targetBranch']}`);
  byId('branch-source-mode').replaceChildren(new Option(shared.branchLocal,'local'),new Option(shared.branchPinned,'branch'));
  byId('file-review-lines').setAttribute('aria-label',text.lineContent);
  byId('expand-sources').title=text.openAllHelp;byId('collapse-sources').title=text.closeAllHelp;
  if(sameScope && saved.sourceFilters) for(const [key,id] of [['search','source-search'],['status','source-status']]) byId(id).value=saved.sourceFilters[key]||'';

  function setCategoryMenu(open,focus) {
    byId('source-category-menu').hidden=!open;byId('source-category').setAttribute('aria-expanded',String(open));
    if(focus)focus.focus();
  }
  function renderCategoryFilter() {
    const selected=categoryKeys.filter(category=>sourceCategories.has(category)),all=selected.length===categoryKeys.length;
    const caption=all?text.allCategories:!selected.length?text.noCategories:selected.map(category=>text[categoryNames[category]]).join(', ');
    label('source-category-caption',caption);
    byId('source-category').setAttribute('aria-label',`${text.categoryFilter}: ${caption}`);
    byId('source-category').title=caption;
    const allChoice=byId('source-category-all');allChoice.checked=all;allChoice.indeterminate=!!selected.length&&!all;allChoice.disabled=!!state.busy;
    for(const [category,input] of categoryChoices){input.checked=sourceCategories.has(category);input.disabled=!!state.busy;}
    if(state.busy)setCategoryMenu(false);
  }
  function changeCategoryFilter() {
    renderCategoryFilter();renderSources();renderFileReview();updateButtons();save();
  }
  byId('source-category').addEventListener('click',()=>{if(!state.busy)setCategoryMenu(byId('source-category-menu').hidden);});
  byId('source-category').addEventListener('keydown',event=>{
    if(!state.busy&&['ArrowDown','ArrowUp'].includes(event.key)){
      event.preventDefault();setCategoryMenu(true,categoryChoices.get(event.key==='ArrowDown'?categoryKeys[0]:categoryKeys.at(-1)));
    }
  });
  byId('source-category-all').addEventListener('change',event=>{
    if(state.busy){renderCategoryFilter();return;}
    sourceCategories.clear();if(event.target.checked)for(const category of categoryKeys)sourceCategories.add(category);
    changeCategoryFilter();
  });
  byId('source-category-filter').addEventListener('keydown',event=>{
    if(event.key==='Escape'&&!byId('source-category-menu').hidden){event.preventDefault();setCategoryMenu(false,byId('source-category'));}
    else if(event.key==='Enter'&&event.target.matches('input[type=checkbox]')){event.preventDefault();if(!state.busy)event.target.click();}
  });
  byId('source-category-filter').addEventListener('focusout',event=>{
    if(event.relatedTarget&&!byId('source-category-filter').contains(event.relatedTarget))setCategoryMenu(false);
  });
  document.addEventListener('click',event=>{if(!byId('source-category-filter').contains(event.target))setCategoryMenu(false);});

  function renderComparison() {
    const comparison = state.comparison;
    byId('branch-comparison').hidden = !comparison;
    // Progress updates do not change branch choices. A full KB may carry
    // thousands of refs; rebuilding that datalist on every tick wastes UI work.
    const allRefs=[...new Set([...(comparison?.refs||[]),comparison?.sourceRef,comparison?.targetRef].filter(Boolean))];
    const optionsKey=JSON.stringify(allRefs);
    if(optionsKey!==comparisonOptionsKey){
      comparisonOptionsKey=optionsKey;
      const counts=new Map();for(const ref of allRefs)counts.set(shortRef(ref),(counts.get(shortRef(ref))||0)+1);
      refChoices=allRefs.map(ref=>{
        const short=shortRef(ref),duplicates=counts.get(short)>1;
        const kind=ref.startsWith('refs/tags/')?text.tagRef:ref.startsWith('refs/remotes/')?text.remoteRef:text.localRef;
        return {ref,label:ref.startsWith('refs/tags/')||duplicates?`${short} (${kind})`:short};
      });
      byId('branch-refs').replaceChildren(...refChoices.map(choice=>new Option(choice.label,choice.label)));
    }
    const refs = comparison && [comparison.sourceRef,comparison.targetRef];
    for(const [index,side] of ['source','target'].entries()) {
      const input=byId(`branch-${side}`);
      if(!refs || !comparisonRefs || refs[index]!==comparisonRefs[index] ||
        (input.value===input.dataset.refLabel&&input.dataset.refValue===refs[index])) setBranchValue(side,refs?.[index]||'');
    }
    comparisonRefs=refs;
    const nextMode=loadedSourceMode();
    if(!comparisonSourceMode || comparisonSourceMode!==nextMode)byId('branch-source-mode').value=nextMode;
    comparisonSourceMode=nextMode;
    const key=JSON.stringify(comparison && [comparison.sourceMode,comparison.sourceRef,comparison.targetRef,comparison.sourceCommit,comparison.targetCommit,comparison.mergeBase,comparison.loaded]);
    if(key!==comparisonKey) {comparisonKey=key;activeFile=undefined;fileRequestPending=false;expandedOwners.clear();folderExpansion.clear();}
  }

  function renderFileReview() {
    const item=items().find(item=>item.id===activeFile?.itemId), file=item?.files?.find(file=>file.id===activeFile.fileId);
    const visible=!!file&&visibleCategory(file)&&visibleSources().some(candidate=>candidate.id===item.id);
    const details=state.changeDetails,matching=!!file&&!!details&&!fileRequestPending&&details.itemId===item.id&&details.fileId===file.id&&
      (activeFile.requestId===undefined||details.requestId===activeFile.requestId);
    const loading=!matching&&fileRequestPending;
    const sourceNote=details?.source==='saved'?(russian?'База сравнения → сохраненный файл на момент открытия. Для запуска и замен обновите список после правок.':'Comparison baseline → saved file at open. Refresh the list after edits before checks or replacements.'):
      details?.source==='commit'?(russian?'Снимки коммитов загруженного сравнения.':'Pinned commits of the loaded comparison.'):'';
    const note=matching?[sourceNote,details.error|| (details.truncated?text.truncatedDiff:'')].filter(Boolean).join(' '):
      loading?text.loadingChange:state.changeDisplay?.error|| (state.progress?.phase==='cancelled'?text.cancelled:text.loadChange);
    const key=JSON.stringify([activeFile,visible,item?.name,file,matching?details:[loading,note]]);
    if(sectionKeys.get('file-review')===key)return;
    sectionKeys.set('file-review',key);
    byId('file-review').hidden=!visible;
    if(!visible)return;
    const fullPath=file.previousPath ? `${file.previousPath} → ${file.path}` : file.path;
    const leaf=value=>String(value).split(/[\\/]/).pop();
    const oldLeaf=file.previousPath&&leaf(file.previousPath),newLeaf=leaf(file.path);
    label('file-review-title',`${item.name} / ${oldLeaf&&oldLeaf!==newLeaf?`${oldLeaf} → `:''}${newLeaf}`);
    byId('file-review-title').title=fullPath;
    const lines=byId('file-review-lines');lines.replaceChildren();
    label('file-review-note',note);byId('file-review-note').hidden=!note;
    lines.setAttribute('aria-busy',String(loading));
    if(matching) for(const line of details.lines||[]) {
      const row=document.createElement('div');row.className=`review-line review-${['added','removed'].includes(line.kind)?line.kind:'context'}`;
      for(const [value,className] of [[line.oldLine,'review-number'],[line.newLine,'review-number'],[line.kind==='added'?'+':line.kind==='removed'?'−':' ','review-sign'],[line.text,'review-text']]) {
        const cell=document.createElement('span');cell.className=className;
        // Render only plain data, never HTML. Old payloads and malformed or
        // excessive fragment arrays retain the complete original line.
        const parts=className==='review-text'&&['added','removed'].includes(line.kind)&&Array.isArray(line.parts)&&line.parts.length<=4096&&
          line.parts.every(part=>part&&typeof part.text==='string'&&typeof part.changed==='boolean')&&line.parts.map(part=>part.text).join('')===line.text?line.parts:undefined;
        if(parts)for(const part of parts){const fragment=document.createElement('span');fragment.textContent=part.text;if(part.changed)fragment.className='review-fragment-changed';cell.append(fragment);}
        else cell.textContent=value==null?'':String(value);
        row.append(cell);
      }
      lines.append(row);
    }
    if(matching&&!details.lines?.length&&!details.error){const empty=document.createElement('p');empty.className='muted review-empty';empty.textContent=text.noChangedLines;lines.append(empty);}
  }

  function renderSourceDetails(item,row) {
    row.querySelector('.source-detail')?.remove();
    const badge=row.querySelector('.source-status'),open=expandedOwners.has(item.id);
    badge.setAttribute('aria-expanded',String(open));badge.querySelector('.source-arrow').textContent=open?'▾':'▸';
    if(!expandedOwners.has(item.id))return;
    const detail=document.createElement('div');detail.className='source-detail';detail.id=row.dataset.detailId;
    if(item.missing?.length){const missing=document.createElement('p');missing.className='missing-components';missing.textContent=`${text.missingComponents}: ${item.missing.join(', ')}`;detail.append(missing);}
    const fileGroups=new Map();for(const file of item.files||[]){if(!visibleCategory(file))continue;const category=fileCategory(file);const group=fileGroups.get(category)||[];group.push(file);fileGroups.set(category,group);}
    for(const category of Object.keys(categoryNames)) if(fileGroups.has(category)) {
      const group=document.createElement('div');group.className='file-category';const title=document.createElement('h3');title.className='file-category-title';title.append(reviewIcon(category==='source'?kindOf(item.kind):category==='table-config'?'table':category),document.createTextNode(`${text[categoryNames[category]]} (${fileGroups.get(category).length})`));group.append(title);
      for(const file of fileGroups.get(category)) {
        const entry=document.createElement('div');entry.className='changed-file';const status=document.createElement('span');status.className='badge';status.textContent=text[file.status]||file.status||'';
        const open=button(file.previousPath?`${file.previousPath} → ${file.path}`:file.path,()=>{activeFile={itemId:item.id,fileId:file.id,requestId:++fileRequestId};fileRequestPending=true;renderFileReview();updateButtons();byId('file-review-lines').focus();send('change-detail',activeFile);},'link change-file');
        const actions=document.createElement('div');actions.className='changed-file-actions';
        for(const [caption,type,className] of [[text.showFileDiff,'change-open-diff','file-show-diff'],[text.openFile,'change-open-file','file-open']]){
          const action=button(caption,()=>{fileRequestPending=false;send(type,{itemId:item.id,fileId:file.id});},className);actions.append(action);
        }
        entry.append(reviewIcon(changedFileIcon(file,item)),status,open,actions);if(file.problem){const note=document.createElement('span');note.className='file-problem error';note.textContent=fileProblems[file.problem]||fileProblems.unreadable;entry.append(note);}
        else if(file.meaningful===false){const note=document.createElement('span');note.className='muted';note.textContent=text.nonMeaningful;entry.append(note);}group.append(entry);
      }
      detail.append(group);
    }
    if(!item.files?.length&&!item.missing?.length){const empty=document.createElement('p');empty.className='muted';empty.textContent=text.noFileDetails;detail.append(empty);}
    row.append(detail);
  }

  function updateSourceExpansionButtons() {
    byId('expand-sources').disabled=state.busy||(!sourceRows.size)||
      (expandedVisibleOwners===sourceRows.size&&!closedSourceFolders.size&&!closedSourceGroups.size);
    byId('collapse-sources').disabled=state.busy||(expandedVisibleOwners===0&&closedSourceFolders.size===sourceFolders.size);
  }

  function setSourceExpanded(item,row,open) {
    if(expandedOwners.has(item.id)===open)return;
    open?expandedOwners.add(item.id):expandedOwners.delete(item.id);
    expandedVisibleOwners+=open?1:-1;
    renderSourceDetails(item,row);
  }

  function expandVisibleSources(open) {
    if(state.busy)return;
    // Only rows already matching the filters are touched. This never requests
    // file contents, changes selections, or replaces sibling/result DOM.
    for(const {item,row} of sourceRows.values())setSourceExpanded(item,row,open);
    for(const [key,folder]of sourceFolders){folder.open=open;folderExpansion.set(key,open);open?closedSourceFolders.delete(key):closedSourceFolders.add(key);}
    if(open)for(const [kind,group]of sourceGroups){group.open=true;groupExpansion.set(kind,true);closedSourceGroups.delete(kind);}
    updateSourceExpansionButtons();
    updateListLayout();
  }

  function createSourceRow(item,sourceIndexes) {
    const row = document.createElement('div'); row.className = `source${eligible(item) ? '' : ' unavailable'}`;row.dataset.itemId=item.id;row.dataset.detailId=`source-files-${sourceIndexes.get(item.id)}`;
    const line=document.createElement('div');line.className='source-row';
    const check = document.createElement('input'); check.className='source-choice';check.type = 'checkbox'; check.checked = eligible(item) && sources[mode].has(item.id);
    check.id=`source-choice-${sourceIndexes.get(item.id)}`;
    check.dataset.unavailable=String(!eligible(item));
    check.disabled = !!state.busy || !eligible(item); check.setAttribute('aria-label', item.name);
    check.addEventListener('change', () => { if(state.busy)return;check.checked ? sources[mode].add(item.id) : sources[mode].delete(item.id); updateSourceSelection(); updateButtons(); save(); });
    if (!eligible(item)) row.title = text.disabledRelated;
    const content = document.createElement('div'), name = document.createElement('label'); name.className = 'source-name'; name.append(reviewIcon(kindOf(item.kind)),document.createTextNode(item.name));name.htmlFor=check.id;
    const path = document.createElement('div'); path.className = 'source-path muted'; path.textContent = item.relativePath || item.sourcePath || '';
    if(scope()==='affected'){
      const jumps=document.createElement('div');jumps.className='source-jumps';
      const open=button(item.name,()=>send('scope-open',{id:item.id}),'link source-name');
      open.prepend(reviewIcon(kindOf(item.kind)));open.title=item.relativePath;
      jumps.append(open);check.setAttribute('aria-label',checksText.sourceChoice+' '+item.name);
      const kind=kindOf(item.kind);
      if(kind==='normalization'||kind==='correlation'){
        const caption=kind==='normalization'?checksText.unitTests:checksText.integrationTests;
        const tests=button(caption,()=>send('scope-open',{id:item.id,tests:true}),'link');
        tests.setAttribute('aria-label',caption+' - '+item.name);jumps.append(tests);
      }
      content.append(jumps,path);line.classList.add('manual-content');
      line.append(check,content);row.append(line);sourceRows.set(item.id,{item,row});return row;
    }
    content.append(name, path);
    const badge = button('',()=>{
      setSourceExpanded(item,row,!expandedOwners.has(item.id));updateSourceExpansionButtons();updateListLayout();
    },'badge source-status');
    const arrow=document.createElement('span');arrow.className='source-arrow';arrow.setAttribute('aria-hidden','true');
    badge.append(arrow,document.createTextNode(text[item.status] || item.status || text.details));
    badge.setAttribute('aria-expanded',String(expandedOwners.has(item.id)));badge.setAttribute('aria-controls',`source-files-${sourceIndexes.get(item.id)}`);
    line.append(check, content, badge);row.append(line);
    sourceRows.set(item.id,{item,row});if(expandedOwners.has(item.id))expandedVisibleOwners++;
    renderSourceDetails(item,row);
    return row;
  }

  function sourceParentPath(item) {
    let value=String(item.relativePath||'').replace(/\\/g,'/');
    if(!value){
      const root=String(state.root||'').replace(/\\/g,'/').replace(/\/$/,'');
      const absolute=String(item.sourcePath||'').replace(/\\/g,'/');
      if(root&&absolute.toLocaleLowerCase().startsWith(root.toLocaleLowerCase()+'/'))value=absolute.slice(root.length+1);
    }
    // Keep the tree repository-relative and bounded. The leaf already names
    // the content directory; do not repeat it as another folder above itself.
    const segments=value.split('/').filter(Boolean);
    return !value.startsWith('/')&&!/^[a-z]:/i.test(value)&&segments.length<=64&&!segments.some(part=>part==='.'||part==='..')?segments.slice(0,-2):[];
  }

  function appendSourceTree(list,kind,group,sourceIndexes) {
    const root={folders:new Map(),items:[],path:[]};
    for(const item of group){
      let node=root;
      for(const segment of sourceParentPath(item)){
        if(!node.folders.has(segment))node.folders.set(segment,{folders:new Map(),items:[],path:[...node.path,segment]});
        node=node.folders.get(segment);
      }
      node.items.push(item);
    }
    const append=(container,node)=>{
      for(const [name,initial]of node.folders){
        let child=initial,names=[name];
        // Compact common unary prefixes to keep deep KB paths readable.
        while(!child.items.length&&child.folders.size===1){const [name,next]=[...child.folders][0];names.push(name);child=next;}
        const key=JSON.stringify([kind,...child.path]);
        const folder=document.createElement('details');folder.className='source-folder';folder.dataset.folderKey=key;folder.open=folderExpansion.get(key)!==false;
        folderExpansion.set(key,folder.open);
        if(!folder.open)closedSourceFolders.add(key);
        const summary=document.createElement('summary'),title=document.createElement('span');title.className='source-folder-title';title.textContent=names.join(' / ');summary.append(reviewIcon('folder'),title);folder.append(summary);
        folder.addEventListener('toggle',()=>{
          // A bulk update already committed this state. Its queued native
          // notification must not measure the whole list again for each folder.
          if(folder.isConnected===false||folderExpansion.get(key)===folder.open)return;
          folderExpansion.set(key,folder.open);
          folder.open?closedSourceFolders.delete(key):closedSourceFolders.add(key);
          updateSourceExpansionButtons();updateListLayout();
        });
        const content=document.createElement('div');content.className='source-folder-content';append(content,child);folder.append(content);container.append(folder);sourceFolders.set(key,folder);
      }
      for(const item of node.items)container.append(createSourceRow(item,sourceIndexes));
    };
    append(list,root);
  }

  function renderSources() {
    const current = items(), currentIds = new Set(current.map(item => item.id));
    const sourceIndexes = new Map(current.map((item,index)=>[item.id,index]));
    const nextInventory=JSON.stringify(current.map(item=>[item.id,item.relativePath,item.sourcePath]));
    if(nextInventory!==treeInventory){treeInventory=nextInventory;folderExpansion.clear();}
    for(const id of expandedOwners)if(!currentIds.has(id))expandedOwners.delete(id);
    for (const group of Object.values(sources)) for (const id of group) if (!currentIds.has(id)) group.delete(id);
    for (const item of current) if (!knownSources.has(item.id)) {
      if (item.exists !== false) sources.own.add(item.id);
      if (item.exists !== false && item.relatedEligible === true) sources.using.add(item.id);
      knownSources.add(item.id);
    }
    const visible=visibleSources(),visibleIds=new Set(visible.map(item=>item.id)), groups = new Map(), order = ['normalization', 'correlation', 'enrichment', 'aggregation', 'filter', 'table'];
    for (const item of visible) {
      const kind = kindOf(item.kind), group = groups.get(kind) || []; group.push(item); groups.set(kind, group);
    }
    const container = byId('sources'); container.dataset.view=sourceView;container.replaceChildren();sourceRows.clear();sourceFolders.clear();sourceGroups.clear();sourceGroupChoices.clear();closedSourceFolders.clear();closedSourceGroups.clear();expandedVisibleOwners=0;
    for (const kind of [...order.filter(value => groups.has(value)), ...[...groups.keys()].filter(value => !order.includes(value))]) {
      const group = groups.get(kind), section = document.createElement('details'); section.className = 'source-group'; section.open = groupExpansion.get(kind) !== false;
      groupExpansion.set(kind,section.open);
      sourceGroups.set(kind,section);
      if(!section.open)closedSourceGroups.add(kind);
      section.addEventListener('toggle', () => {
        if(section.isConnected===false||groupExpansion.get(kind)===section.open)return;
        groupExpansion.set(kind,section.open);
        section.open?closedSourceGroups.delete(kind):closedSourceGroups.add(kind);
        updateSourceExpansionButtons();updateListLayout();
      });
      const title = document.createElement('summary'),caption=document.createElement('span');caption.className='source-group-title';caption.textContent = `${text[kind] || text.other} (${group.length})`;title.append(reviewIcon(kind),caption);
      const counts=new Map();for(const item of group)counts.set(item.status,(counts.get(item.status)||0)+1);
      const summary=document.createElement('span');summary.className='source-group-summary';
      for(const status of ['added','modified','renamed','deleted'])if(counts.has(status)){
        const count=document.createElement('span');count.dataset.changeStatus=status;count.textContent=`${viewLabels[status]}: ${counts.get(status)}`;summary.append(count);
      }
      if(scope()!=='affected')title.append(summary);
      section.append(title);
      if(groups.size>1){
        const bar = document.createElement('div'); bar.className = 'group-bar';
        const selectLabel = document.createElement('label'); selectLabel.className = 'select-label';
        const select = document.createElement('input'); select.type = 'checkbox'; const available = group.filter(eligible);
        select.dataset.unavailable=String(!available.length);
        select.setAttribute('aria-label',`${shared.selectGroup}: ${text[kind] || text.other}`);
        setCheck(select, available, sources[mode]);
        sourceGroupChoices.set(kind,{select,available});
        select.addEventListener('change', () => { if(state.busy)return;toggleAll(sources[mode], available, select.checked); updateSourceSelection(); updateButtons(); save(); });
        selectLabel.append(select, document.createTextNode(shared.selectGroup)); bar.append(selectLabel); section.append(bar);
      }
      const list = document.createElement('div'); list.className = 'source-list';
      if(sourceView==='tree')appendSourceTree(list,kind,group,sourceIndexes);
      else for(const item of group)list.append(createSourceRow(item,sourceIndexes));
      section.append(list); container.append(section);
    }
    byId('sources-empty').hidden = visible.length > 0 && (mode === 'own' || visible.some(item => item.relatedEligible));
    label('sources-empty',state.comparison&&!state.comparison.loaded?text.comparisonPending:!visible.length&&current.length?text.noMatchingContent:mode === 'using' ? text.noEligibleSources : text.noSources);
    updateSourceSelection();
    const ignored=Number(state.ignoredChanges)||0;byId('ignored-changes').hidden=ignored<=0;label('ignored-changes',`${text.ignoredChanges}: ${ignored}`);
    updateSourceExpansionButtons();
  }

  function updateSourceSelection(){
    // A choice is not new content: retain rows, editor selections, focus and
    // both page/internal scroll rather than rebuilding the owner inventory.
    for(const {item,row} of sourceRows.values())row.querySelector('.source-choice').checked=eligible(item)&&sources[mode].has(item.id);
    for(const {select,available} of sourceGroupChoices.values())setCheck(select,available,sources[mode]);
    const current=items(),visible=visibleSources(),visibleIds=new Set(visible.map(item=>item.id));
    setCheck(byId('select-sources'), visible.filter(eligible), sources[mode]);
    label('source-count', `· ${text.selected}: ${selectedSourceIds().length} / ${visible.filter(eligible).length}`);
    const hiddenSelected=current.filter(item=>eligible(item)&&sources[mode].has(item.id)&&!visibleIds.has(item.id)).length;
    byId('hidden-source-count').hidden=!hiddenSelected;label('hidden-source-count',`${text.hiddenSelected}: ${hiddenSelected}`);
  }

  function resultCell(heading, className = '') {
    const cell = document.createElement('td');
    cell.setAttribute('role', 'cell');
    cell.setAttribute('headers', heading);
    cell.className = className;
    return cell;
  }

  function renderResults() {
    const all = records(), visible = filtered(), pageCount = Math.ceil(visible.length / 100);
    for(const record of all)if(replaceable(record)&&(['differences','warning'].includes(record.presentation?.kind)||record.status==='failed'&&!record.presentation)&&!defaultResultChoices.has(record.id)){
      selected.add(record.id);defaultResultChoices.add(record.id);
    }
    page = Math.max(0, Math.min(page, Math.max(0, pageCount - 1)));
    const liveIds = new Set(all.filter(replaceable).map(record => record.id));
    for (const id of selected) if (!liveIds.has(id)) selected.delete(id);
    const rows = byId('rows'); rows.replaceChildren();
    for (const record of visible.slice(page * 100, page * 100 + 100)) {
      const row = document.createElement('tr'); row.dataset.resultId = record.id;
      row.setAttribute('role', 'row');
      const choice = resultCell('selection-heading', 'select-cell');
      if (replaceable(record)) {
        const check = document.createElement('input'); check.type = 'checkbox'; check.checked = selected.has(record.id); check.disabled = !!state.busy;
        check.setAttribute('aria-label', `${text.selected}: ${record.rule} #${record.number}`);
        check.addEventListener('change', () => { check.checked ? selected.add(record.id) : selected.delete(record.id); updateButtons(); }); choice.append(check);
      }
      const rule = resultCell('rule-heading', 'result-identity result-rule');
      const openRule = button(record.rule, () => send('open', { id: record.id, rule: true }), 'link');
      const ruleParts = record.rule.split(/(?<=[\\/])/);
      if (ruleParts.length > 1) {
        openRule.replaceChildren(ruleParts[0]);
        for (const part of ruleParts.slice(1)) openRule.append(document.createElement('wbr'), part);
      }
      rule.append(openRule);
      const testKind = ({normalization:text.normalizationTest,integration:text.integrationTest})[record.kind] || text[record.kind] || record.kind || text.test;
      const test = resultCell('test-heading', 'result-identity');
      const openTest = button(`${testKind} #${record.number}`, () => send('open', { id: record.id }), 'link');
      const testDescription = [record.testPath, record.kind === 'correlation-unit' ? text.snapshotHelp : undefined].filter(Boolean).join('\n');
      if (testDescription) openTest.setAttribute('aria-description', testDescription);
      test.append(openTest);
      test.title = testDescription;
      const status = resultCell('status-heading', record.status === 'error' ? 'error-status' : record.presentation?.kind==='warning' ? 'warning' : record.status);
      const primary = record.status === 'error' ? 'error' : record.presentation?.kind || record.status;
      status.textContent = record.accepted ? text.accepted : primary==='warning' ? text.fieldWarning : text[primary] || record.status;
      if(!record.accepted&&record.sdkStatus&&record.status!=='warning'&&(record.sdkStatus!==record.status||record.presentation?.kind==='warning')){
        const sdk=document.createElement('div');sdk.className='sdk-status muted';sdk.textContent=`SDK: ${text[record.sdkStatus]||record.sdkStatus}`;status.append(sdk);
      }
      if(record.stale){
        const note=document.createElement('span');note.className='result-stale';note.textContent=checksText.staleResults;status.append(note);
      }
      const details = resultCell('details-heading', 'test-description');
      details.classList.toggle('aggregate-hash-warning',record.aggregateWarning===true);
      details.classList.toggle('unasserted-fields',record.kind==='integration'&&record.presentation?.kind==='warning'&&!record.aggregateWarning);
      const fields = record.presentation?.fields?.slice(0, 3);
      if (fields?.length) details.append(window.XpExpectationPreview.fieldTable(fields, text, { maxLength: 250, tinted: true }));
      // Show both: an error (e.g. localization) must not hide the NF status Warning or another note.
      for (const text of [...new Set([record.aggregateWarning?undefined:record.error,record.presentation?.reason].filter(Boolean))]) {
        const note=document.createElement('div');note.textContent=text;details.append(note);
      }
      const actions=document.createElement('div');actions.className='result-detail-actions';
      actions.append(button(record.sdkStatus&&record.sdkStatus!==record.status?text.sdkDetails:text.showDetails,()=>send('details',{id:record.id}),'link'));
      actions.append(button(checksText.openFullTest,()=>openFullTest(record.id),'link'));
      if(record.aggregateWarning)actions.append(button(text.rawResult,()=>send('raw-result',{id:record.id}),'link'));
      details.append(actions);
      if(record.localizationUnavailable||record.localizationSkipped){
        const incomplete=document.createElement('div');incomplete.className='localization-check-state';
        incomplete.textContent=text.localization+' - '+(record.localizationUnavailable?checksText.unavailable:checksText.skipped);
        const reason=document.createElement('div');reason.textContent=record.localizationUnavailable||record.localizationSkipped;
        incomplete.append(reason);details.append(incomplete);
      }
      if(record.localizationCount){
        actions.append(button(text.showLocalizations+' ('+record.localizationCount+')',()=>{
          byId('search').value=record.testPath;byId('severity').value='';
          selectedFindingCodes=undefined;findingPage=0;renderFindingTypes();renderStructure();
          const findings=byId('structure');findings.tabIndex=-1;findings.focus({preventScroll:true});
          findings.scrollIntoView({block:'start'});
        },'link'));
      }
      row.append(choice, rule, test, status, details); rows.append(row);
    }
    byId('results-content').hidden = !all.length;
    const unavailable=state.repository?.unavailable;
    const emptyMessage=unavailable?`${shared.unavailableResults}: ${unavailable}`:all.length?visible.length?'':text.noMatchingResults:
      state.testsRequested===false?'':state.noSavedTests?text.noSavedTests:state.testsRequested?text.noResults:'';
    byId('results-empty').hidden=!emptyMessage;
    label('results-empty',emptyMessage);
    byId('rows').parentElement.parentElement.hidden = !visible.length;
    label('page', `${pageCount ? page + 1 : 0} / ${pageCount}`);
    byId('previous').disabled = !!state.busy || !page;
    byId('next').disabled = !!state.busy || page + 1 >= pageCount;
    const summary = state.summary || {}, counts = all.reduce((result, record) => ({ ...result, [record.status]: (result[record.status] || 0) + 1 }), {});
    const parts = [`${text.checked}: ${state.repository?.checked ?? summary.checked ?? all.length}`, `${shared.passedCount}: ${summary.passed ?? counts.passed ?? 0}`,
      `${shared.failedCount}: ${summary.failed ?? counts.failed ?? 0}`];
    if (counts.error) parts.push(`${text.error}: ${counts.error}`);
    const warnings=all.filter(hasWarning).length;
    if(warnings)parts.push(`${shared.warningCount}: ${warnings}`);
    if (summary.localizationIssues) {
      parts.push(`${text.localizationIssues}: ${summary.localizationIssues}`);
      if(summary.sdkPassed!==undefined)parts.push(`${text.sdkPassed}: ${summary.sdkPassed}`);
    }
    if (summary.pending || counts.pending) parts.push(`${text.accepted}: ${summary.pending ?? counts.pending}`);
    if (summary.skipped) parts.push(checksText.skipped+': '+summary.skipped);
    if (summary.unknown) parts.push(text.unknown+': '+summary.unknown);
    const unavailableTests=[];
    if(state.testCounts?.normalization===0&&state.testCounts?.['correlation-unit']===0)unavailableTests.push(text.checkUnit);
    if(state.testCounts?.integration===0)unavailableTests.push(text.checkIntegration);
    if(unavailableTests.length&&!summary.skipped&&!summary.unknown)parts.push(checksText.unavailable+': '+unavailableTests.join(', '));
    label('summary',state.testsRequested&&(all.length||unavailableTests.length||summary.skipped||summary.unknown)?parts.join(' · '):
      state.repository?.checked?text.checked+': '+state.repository.checked:'');
  }

  function fieldTags(caption,values){
    const wrapper=document.createElement('div'), label=document.createElement('strong'), fields=document.createElement('div');
    label.textContent=caption; fields.className='field-tags';
    for(const value of values){const field=document.createElement('code');field.textContent=value;fields.append(field);}
    if(caption)wrapper.append(label);
    wrapper.append(fields);return wrapper;
  }

  function renderFreshness(){
    const freshness=state.freshness||{}, run=byId('run-freshness'), findings=byId('finding-freshness');
    const fill=(element,files,count,title,reasons)=>{
      const key=JSON.stringify([files,count,title,reasons]);if(element.dataset.value===key)return;
      element.dataset.value=key;element.hidden=!title;element.replaceChildren();
      if(!title)return;
      const status=document.createElement('div');status.setAttribute('role','status');
      status.textContent=[title,...reasons].filter(Boolean).join(' ');element.append(status);
      if(!files?.length)return;
      const more=document.createElement('details'), caption=document.createElement('summary'), list=document.createElement('ul');
      caption.textContent=checksText.changes+' ('+count+')';
      for(const path of files){const item=document.createElement('li');item.textContent=path;list.append(item);}
      if(count>files.length){const item=document.createElement('li');item.textContent='+'+(count-files.length);list.append(item);}
      more.append(caption,list);element.append(more);
    };
    const reasons=[freshness.referencesChanged?checksText.changedRefs:'',freshness.environmentStale?checksText.changedSdk:'',
      freshness.replacedResults?checksText.newerResults:''];
    const dirty=freshness.dirtyCount>0, stale=freshness.stale;
    const inputChanged=freshness.inputCount>0||freshness.referencesChanged;
    fill(run,dirty?freshness.dirtyFiles:inputChanged?freshness.inputFiles:freshness.resultFiles,
      dirty?freshness.dirtyCount:inputChanged?freshness.inputCount:freshness.resultCount,
      dirty?checksText.unsaved:inputChanged?checksText.changedInputs:stale?checksText.staleResults:'',reasons);
    fill(findings,stale?freshness.resultFiles:freshness.dirtyFiles,stale?freshness.resultCount:freshness.dirtyCount,
      stale?checksText.staleResults:dirty?checksText.unsaved:'',
      [freshness.referenceStale?checksText.changedRefs:'',...reasons.slice(1)]);
  }

  function renderStructure() {
    const structure = state.structure;
    byId('structure').hidden = !structure;
    const findings = structure?.findings || [], rows = byId('findings');
    rows.replaceChildren();
    if (!structure) return;
    const checked=Number.isFinite(structure.checkedContent)?`${text.contentChecked}: ${structure.checkedContent} · `:'';
    const findingsCount=checked+text.findings+': '+findings.length;
    label('structure-summary',[findingsCount,structure.completed===false&&checked?text.structureIncomplete:'',
      structure.taxonomyAvailable===false?checksText.taxonomyUnavailable:''].filter(Boolean).join(' · '));
    const query=byId('search').value.trim().toLocaleLowerCase(), level=byId('severity').value;
    const shown=findings.filter(finding=>(!selectedFindingCodes||selectedFindingCodes.has(finding.code))&&
      (!level||level==='problems'&&finding.severity!=='info'||finding.severity===level)&&
      (!query||[finding.file,finding.testPath,finding.typeLabel,finding.code,finding.message,finding.localizationId,
        finding.language,finding.renderedText,finding.unknownFields?.join(' '),finding.placeholderDifference?.ruOnly.join(' '),
        finding.placeholderDifference?.enOnly.join(' ')].join(' ').toLocaleLowerCase().includes(query)));
    const groups=new Map(), rendered=[];
    for (const finding of shown) {
      if(!finding.code.startsWith('localization-')||!Number.isInteger(finding.eventIndex)||finding.eventIndex<0){
        rendered.push(finding);continue;
      }
      const key=JSON.stringify([finding.code,finding.file,finding.testPath,finding.language,finding.localizationId,finding.message]);
      if(!groups.has(key)){
        const group={...finding,events:[]};groups.set(key,group);rendered.push(group);
      }
      groups.get(key).events.push(finding);
    }
    const pageCount=Math.ceil(rendered.length/100);
    findingPage=Math.max(0,Math.min(findingPage,pageCount-1));
    for (const finding of rendered.slice(findingPage*100,findingPage*100+100)) {
      const row = document.createElement('tr'), severity = resultCell('finding-severity-heading');
      row.setAttribute('role', 'row');
      const tone=['error','warning','info'].includes(finding.severity)?finding.severity:'info';
      const level=document.createElement('span');level.className=`finding-level finding-level-${tone}`;
      level.textContent=shared.levels[tone];
      severity.append(level);
      severity.title=finding.typeLabel||finding.code;
      const file = resultCell('finding-file-heading', 'finding-file');
      file.append(button(finding.file, () => send('open-finding', {id:finding.id}), 'link'));
      if(finding.testPath&&finding.testPath!==finding.file){
        const test=document.createElement('p');
        test.append(button(finding.testPath,()=>send('open-finding',{id:finding.id,target:'test'}),'link'));file.append(test);
      }
      if(finding.code.startsWith('localization-')&&/\.(?:xp|co)$/i.test(finding.file)){
        const criteria=document.createElement('p');
        criteria.append(button(text.localizationCriteria,()=>send('open-finding',{id:finding.id,target:'criteria'}),'link'));file.append(criteria);
      }
      const message = resultCell('finding-message-heading', 'test-description');
      const findingText=finding.unknownFields?.length?checksText.unknownField:finding.message;
      message.textContent=[finding.language?.toUpperCase(),findingText,finding.localizationId].filter(Boolean).join(' · ');
      if(finding.unknownFields?.length)message.append(fieldTags('',finding.unknownFields));
      if(finding.placeholderDifference){
        const {ruOnly,enOnly}=finding.placeholderDifference;
        const languages=document.createElement('div');languages.className='field-pair';
        for(const [caption,fields,tone] of [['RU',ruOnly,'expected'],['EN',enOnly,'actual']]){
          const column=document.createElement('div');column.className='field-'+tone;
          column.append(fieldTags(caption,fields.length?fields:['-']));languages.append(column);
        }
        message.append(languages);
      }
      if(finding.events?.length){
        const details=document.createElement('details'),title=document.createElement('summary');
        details.className='localization-details';title.textContent=`${text.localizationEvents} (${finding.events.length})`;details.append(title);
        details.addEventListener('toggle',()=>{
          if(!details.open||details.childElementCount>1)return;
          for(const event of finding.events.slice(0,20)){
            const block=document.createElement('section'),ordinal=document.createElement('strong');
            ordinal.textContent=`${text.localizationEvent} #${event.eventIndex+1}`;block.append(ordinal);
            if(event.renderedText){
              const output=document.createElement('pre');output.className='localization-output';output.textContent=event.renderedText;block.append(output);
            }
            if(event.missingFields?.length)block.append(fieldTags(checksText.noValues,event.missingFields));
            if(event.renderedTextOmitted){const note=document.createElement('p');note.textContent=shared.localizationOmitted;block.append(note);}
            details.append(block);
          }
          if(finding.events.length>20){const note=document.createElement('p');note.textContent=shared.moreEvents;details.append(note);}
        });
        message.append(details);
      }
      row.append(severity,file,message); rows.append(row);
    }
    byId('findings-table').hidden = !rendered.length;
    byId('finding-pages').hidden=pageCount<2;
    label('finding-page',`${pageCount?findingPage+1:0} / ${pageCount}`);
    byId('findings-previous').disabled=findingPage<=0;
    byId('findings-next').disabled=findingPage+1>=pageCount;
    label('finding-count',shown.length!==findings.length?`${shown.length} / ${findings.length}`:'');
  }

  function setFindingMenu(open, restoreFocus=false){
    byId('finding-type-popup').hidden=!open;
    byId('finding-types').setAttribute('aria-expanded',String(open));
    if(restoreFocus)byId('finding-types').focus();
  }

  function syncFindingTypes(){
    const selected=[...findingTypes.keys()].filter(code=>!selectedFindingCodes||selectedFindingCodes.has(code));
    label('finding-type-count',`${selected.length}/${findingTypes.size}`);
    for(const [code,input] of findingTypes){
      input.checked=!selectedFindingCodes||selectedFindingCodes.has(code);input.disabled=state.busy;
    }
  }

  function renderFindingTypes(){
    const choices=new Map();
    for(const finding of state.structure?.findings||[]){
      const item=choices.get(finding.code)||{label:finding.typeLabel||finding.code,count:0};
      item.count++;choices.set(finding.code,item);
    }
    const list=byId('finding-type-options');list.replaceChildren();findingTypes=new Map();
    for(const [code,item] of [...choices].sort((a,b)=>a[1].label.localeCompare(b[1].label))){
      const option=document.createElement('label'),input=document.createElement('input'),caption=document.createElement('span');
      option.className='category-option';input.type='checkbox';input.value=code;input.title=code;
      caption.textContent=`${item.label} (${item.count})`;
      function change(only){
        if(state.busy)return;
        selectedFindingCodes=only?new Set([code]):selectedFindingCodes||new Set(findingTypes.keys());
        if(!only){if(input.checked)selectedFindingCodes.add(code);else selectedFindingCodes.delete(code);}
        findingPage=0;syncFindingTypes();renderStructure();save();
      }
      input.addEventListener('change',()=>change(false));
      option.addEventListener('contextmenu',event=>{event.preventDefault();change(true);input.focus();});
      option.append(input,caption);list.append(option);findingTypes.set(code,input);
    }
    syncFindingTypes();
  }

  function renderManualPaths(){
    const paths=state.selectedPaths||[],list=byId('scope-active-paths');
    list.replaceChildren();list.hidden=!paths.length;
    for(const [index,path] of paths.entries()){
      const row=document.createElement('li'),name=document.createElement('span');
      const parts=path.match(/[^\\/]*[\\/]|[^\\/]+$/g)||[path];
      const fileName=document.createElement('span');
      fileName.className='scope-path-name';fileName.textContent=parts.pop();
      for(const part of parts)name.append(part,document.createElement('wbr'));
      name.append(fileName);
      name.className='scope-path';name.tabIndex=0;
      name.title=path+'\n'+shared.copyPath+' (Ctrl+C / ⌘C)';
      name.setAttribute('aria-keyshortcuts','Control+C Meta+C');
      name.addEventListener('keydown',event=>{
        if(event.key.toLowerCase()!=='c'||!event.ctrlKey&&!event.metaKey||window.getSelection?.()?.isCollapsed===false)return;
        event.preventDefault();send('scope-copy-path',{index});
      });
      const remove=button(shared.remove,()=>send('scope-remove-path',{index}));
      remove.setAttribute('aria-label',`${shared.remove}: ${path}`);
      row.append(name,remove);list.append(row);
    }
  }

  function renderRepositoryPreview(){
    const preview=state.repositoryPreview, container=byId('repository-plan');
    container.hidden=!preview;container.replaceChildren();
    if(!preview)return;
    const status=document.createElement('p');status.textContent=preview.pass?shared.migrateReady:shared.migrateFailed;container.append(status);
    for(const entry of [...(preview.messages||[]),...preview.diagnostics]){
      const note=document.createElement('p');note.textContent=entry;container.append(note);
    }
    for(const change of preview.changes){
      const item=document.createElement('details'),title=document.createElement('summary');
      title.textContent=change.file;
      const open=button(text.openCodeDiff,()=>send('repository-diff',{index:change.index}),'link');
      item.append(title,open);container.append(item);
      item.addEventListener('toggle',()=>{
        if(!item.open||item.childElementCount>2)return;
        const diff=document.createElement('pre');diff.textContent=change.diff;item.append(diff);
      });
    }
  }

  function renderPreview() {
    const preview = state.preview; byId('preview').hidden = !preview;
    const blocked=preview?.applyBlocked||state.applyBlocked||(preview?.changes?.length&&preview.changes.every(change=>change.stale)?checksText.staleReplacement:'');
    byId('apply-blocked').hidden=!blocked;label('apply-blocked',blocked||'');
    if (!preview) { changes.clear(); expandedChanges.clear(); previewKey = ''; return; }
    const available = preview.changes || [], key = JSON.stringify(available.map(change => [change.id, change.diff]));
    if (previewKey !== key) { changes.clear(); expandedChanges.clear();for(const change of available){expandedChanges.add(change.id);if(!change.stale)changes.add(change.id);} previewKey = key; }
    const container = byId('changes'); container.replaceChildren();
    const entries=available.map(change=>({change,element:window.XpExpectationPreview.render(change,{...text,select:text.selected},{
        checked:!change.stale&&changes.has(change.id),busy:!!state.busy,blocked:change.stale?checksText.staleReplacement:'',
        tintedFields:true,fullTestLabel:checksText.openTestPreview,openFullTest:()=>openFullTest(change.id,true),
        open:expandedChanges.has(change.id),
        expanded:open=>open?expandedChanges.add(change.id):expandedChanges.delete(change.id),
        select:checked=>{checked?changes.add(change.id):changes.delete(change.id);updateButtons();},
        openDiff:()=>send('diff',{id:change.id})})}));
    container.append(window.XpExpectationPreview.collection(entries,{...previewPreferences,visible:ids=>{previewVisible=new Set(ids);updateButtons();},preferences:value=>{previewPreferences=value;save();}}));
    if (!available.length) { const empty = document.createElement('p'); empty.className = 'muted'; empty.textContent = text.noChanges; container.append(empty); }
    const rejections = byId('rejections'); rejections.replaceChildren();
    if ((preview.rejections || []).length) {
      const title = document.createElement('h3'); title.textContent = text.rejected; rejections.append(title);
      for (const rejection of preview.rejections) {
        const item = document.createElement('p'); item.className = 'rejection muted'; item.textContent = `${rejection.file || ''}: ${rejection.message}`; rejections.append(item);
      }
    }
    setCheck(byId('select-changes'), writablePreviewChanges(), changes);
    if(previewRequested){previewRequested=false;requestAnimationFrame(scrollToPreview);}
  }

  function renderProgress() {
    const progress = state.progress || {};
    const loading = ['load','loading'].includes(progress.phase), idleLoading = loading && !state.busy && !state.error;
    const phase = loading ? text.load : ({apply:text.applyPhase,preview:text.previewPhase})[progress.phase] || text[progress.phase] || progress.phase || '';
    const message = idleLoading ? text.ready : progress.message || (state.busy ? text.testing : text.ready);
    const loadingPrefix = loading && String(message).toLocaleLowerCase().startsWith(String(phase).toLocaleLowerCase());
    label('progress-phase', idleLoading||loadingPrefix||['done','cancelled'].includes(progress.phase)||progress.message===phase ? '' : phase);
    const numbers = !idleLoading && Number.isFinite(progress.total) && progress.total > 0 && Number.isFinite(progress.completed)
      ? ` (${progress.completed} / ${progress.total})` : '';
    label('progress-message', `${message}${numbers}`);
    const bar = byId('progress-bar'); bar.hidden = !state.busy;
    if (Number.isFinite(progress.total) && progress.total > 0 && Number.isFinite(progress.completed)) {
      bar.max = progress.total; bar.value = Math.min(progress.total, Math.max(0, progress.completed));
      bar.setAttribute('aria-valuetext', `${progress.completed} / ${progress.total}`);
    } else { bar.removeAttribute('value'); bar.removeAttribute('aria-valuetext'); }
    byId('error').hidden = !state.error; label('error', state.error || '');
  }

  function updateButtons() {
    renderCategoryFilter();
    const busy = !!state.busy;
    byId('source-unlimited').checked=unlimitedLists;
    label('source-unlimited-label',russian?'Показывать списки целиком':'Show full lists');
    byId('source-unlimited').title=russian?'Отключить внутреннюю прокрутку списков':'Remove internal list scrolling';
    document.body.classList.toggle('unlimited-lists',unlimitedLists);
    const comparison=state.comparison, dirty=comparisonDirty();
    label('reload',reloadRefsOnly()?shared.reloadRefs:text.reload);
    const local=sourceMode()==='local';
    label('comparison-summary',comparison?.loaded ? dirty ? text.comparisonChanged : `${loadedSourceMode()==='local'?text.localSource:refLabel(comparison.sourceRef)} → ${refLabel(comparison.targetRef)}` : text.comparisonPending);
    for (const id of ['mode-own','mode-using','reload','search','status','severity','source-search','source-status','source-category','source-view',
      'scope','scope-paths','scope-pick-files','scope-pick-folders','branch-source-mode','branch-target','branch-fetch',
      'all-finding-types','reset-finding-filters','source-unlimited']) byId(id).disabled = busy;
    byId('scope-add-paths').disabled=busy||!byId('scope-paths').value.trim();
    for(const entry of byId('scope-active-paths').querySelectorAll('button'))entry.disabled=busy;
    byId('finding-types').disabled=busy||!findingTypes.size;
    syncFindingTypes();
    if(busy)setFindingMenu(false);
    byId('source-view').value=sourceView;
    byId('branch-source-field').hidden=local;byId('branch-source').disabled=busy||local;
    for(const side of ['source','target']) byId(`branch-${side}-current`).disabled=busy||!comparison?.currentBranch||(side==='source'&&local);
    for(const side of ['source','target'])byId(`branch-${side}`).title=byId(`branch-${side}`).value.trim()&&branchValue(side)===undefined?text.ambiguousRef:'';
    byId('branch-load').disabled=busy||(!local&&!branchValue('source'))||!branchValue('target');
    const help=comparison&&!local?(russian?'Проверка снимка без переключения ветки':'Check a snapshot without switching branches'):'';
    byId('update-help').hidden=!help;label('update-help',help);
    byId('change-open-diff').disabled=!activeFile;
    const checks = selectedChecks(), tests = checks.includes('unit') || checks.includes('integration');
    for (const category of checkNames) byId(`check-${category}`).disabled = busy;
    byId('toggle-checks').disabled=busy;
    const supportsLocalization=sourceSupportsLocalization();
    const availableLocalization=tests&&supportsLocalization;
    const allChecks=checks.length===checkNames.length&&(!supportsLocalization||localizationPreference);
    byId('toggle-checks').textContent=allChecks?(russian?'Отменить выбор':'Deselect all'):text.selectAll;
    byId('localizations').checked = availableLocalization&&localizationPreference;
    byId('localizations').disabled = busy||!availableLocalization;
    byId('localizations-option').title = !supportsLocalization?checksText.localizationUnavailable:tests?text.localizations:text.localizationNeedsTests;
    label('localizations-label',!supportsLocalization?text.localizations+' ('+checksText.unavailable+')':text.localizations);
    byId('localizations').setAttribute('aria-description',availableLocalization?'':byId('localizations-option').title);
    byId('run').disabled = busy || state.scopeReady===false || !checks.length || !wholeRepository()&&
      (state.comparison?.loaded===false || dirty || !selectedSourceIds().length || scope()==='affected'&&!!byId('scope-paths').value.trim());
    byId('cancel').hidden = !(state.cancellable??busy); byId('cancel').disabled = !busy || cancelRequested;
    byId('cancel').textContent = cancelRequested ? text.cancelling : text.cancel;
    byId('clear').disabled = busy || (!records().length && !state.preview && !state.error && !state.structure);
    byId('prepare').disabled = busy || !selectedResultIds().length;
    byId('prepare').hidden = !filtered().some(replaceable);
    const ready=state.preview?.applyBlocked||state.applyBlocked?0:state.preview?.changes?.filter(change=>!change.stale).length||0;
    previewReady.hidden=!state.preview;
    previewReady.textContent=ready?(russian?'Перейти к заменам: ':'Go to replacements: ')+ready+' ↓':text.preview+' ↓';
    byId('retry').hidden = wholeRepository()?!state.repository:!records().some(retryable);
    byId('retry').disabled = busy || (wholeRepository()?!state.repository:!records().some(retryable));
    const pendingRetry = records().some(record => record.accepted || record.status === 'pending');
    byId('retry').textContent = wholeRepository()?shared.repeat:pendingRetry ? text.retryPending : text.retry;
    byId('retry').title = pendingRetry ? text.retryPendingHelp : '';
    byId('prepare').textContent = `${text.preview}${selectedResultIds().length ? ` (${selectedResultIds().length})` : ''}`;
    const visibleChanges=selectedChangeIds().length;
    byId('apply').disabled = busy || !!(state.preview?.applyBlocked||state.applyBlocked) || !visibleChanges;
    byId('apply').textContent = `${text.apply}${visibleChanges ? ` (${visibleChanges})` : ''}`;
    byId('apply-check').disabled = busy || !!(state.preview?.applyBlocked||state.applyBlocked) || !visibleChanges;
    byId('apply-check').textContent = `${text.applyAndCheck}${visibleChanges ? ` (${visibleChanges})` : ''}`;
    byId('repository-capture').hidden=!wholeRepository()&&scope()!=='affected';
    byId('repository-capture').disabled=busy||scope()==='affected'&&!selectedSourceIds().length;
    byId('repository-preview').hidden=!state.repository?.canPreview;
    byId('repository-preview').disabled=busy||!state.repository?.canPreview;
    byId('repository-apply').hidden=!state.repositoryPreview?.changes?.length;
    byId('repository-apply').disabled=busy||!state.repositoryPreview?.pass;
    byId('repository-results').hidden=!wholeRepository()||!records().length;
    byId('repository-results').disabled=busy;
    byId('repository-export').hidden=!state.repository?.canExport;
    byId('advanced').hidden=!state.repositoryPreview&&
      ['repository-capture','repository-preview','repository-apply','repository-results'].every(id=>byId(id).hidden);
    setCheck(byId('select-failed'), filtered().filter(replaceable), selected);
    setCheck(byId('select-changes'), writablePreviewChanges(), changes);
    setCheck(byId('select-sources'),visibleSources().filter(eligible),sources[mode]);
    updateSourceExpansionButtons();
    // Busy/progress updates retain section DOM. Update availability without
    // relying on re-creating rows (including ineligible dependent content).
    for(const input of document.querySelectorAll('#sources input'))input.disabled=busy||input.dataset.unavailable==='true';
    for(const input of document.querySelectorAll('#rows input, #changes input'))input.disabled=busy||input.dataset.blocked==='true';
    const pageCount=Math.ceil(filtered().length/100);
    byId('previous').disabled=busy||!page;
    byId('next').disabled=busy||page+1>=pageCount;
    for (const button of document.querySelectorAll('#rows button, #findings button')) button.disabled = false;
    for (const button of document.querySelectorAll('#changes button')) button.disabled = busy&&button.dataset.readOnly!=='true';
    label('change-display-status',state.changeDisplay?.error||'');byId('change-display-status').hidden=!state.changeDisplay?.error;
    updateListLayout();
  }

  function renderSection(name,value,action) {
    // Messages are serialized: object identity changes even when this section
    // did not. Compare only its render inputs, never progress or the full state.
    const key=JSON.stringify(value);
    if(sectionKeys.has(name)&&sectionKeys.get(name)===key)return;
    sectionKeys.set(name,key);action();
  }

  function render() {
    label('title',shared.title);label('root',state.root||'');
    byId('scope').value=scope();
    const manual=scope()==='affected', showSources=scope()==='uncommitted'||scope()==='mr'&&!!state.comparison?.loaded||
      manual&&((state.selectedPaths?.length??0)>0||items().length>0);
    byId('manual-scope').hidden=!manual;
    byId('source-status').hidden=manual;
    byId('source-category-filter').hidden=manual;
    for(const id of ['expand-sources','collapse-sources'])byId(id).hidden=manual;
    byId('reload').hidden=!(scope()==='uncommitted'||scope()==='mr'||manual&&showSources);
    byId('source-selection').hidden=!showSources;
    byId('target-options').hidden=!showSources;
    const showResults=!!state.structure||!!state.repository||!!records().length||state.testsRequested!==undefined;
    byId('results').hidden=!showResults;
    byId('search').hidden=!state.structure?.findings.length&&!records().length;
    const searchLabel=state.structure?(records().length?shared.resultSearch:shared.findingSearch):text.search;
    byId('search').placeholder=searchLabel;byId('search').setAttribute('aria-label',searchLabel);
    byId('status').hidden=!records().length;
    for(const id of ['severity','finding-type-picker','reset-finding-filters'])byId(id).hidden=!state.structure?.findings.length;
    byId('mode-own').setAttribute('aria-checked', String(mode === 'own'));
    byId('mode-using').setAttribute('aria-checked', String(mode === 'using'));
    byId('mode-own').tabIndex = mode === 'own' ? 0 : -1;
    byId('mode-using').tabIndex = mode === 'using' ? 0 : -1;
    label('mode-own',manual?shared.selectedContent:text.own);
    label('mode-using',manual?shared.relatedTests:text.using);
    byId('dependency-note').hidden=mode!=='using'||!state.dependencyOnly;label('dependency-note',text.dependencyNote);
    label('results-title',shared.results);
    renderComparison();
    renderSection('sources',[state.root,mode,sourceView,comparisonKey,state.items,state.ignoredChanges],renderSources);
    renderFileReview();
    renderSection('manual',state.selectedPaths,renderManualPaths);
    renderSection('structure',state.structure,()=>{renderFindingTypes();renderStructure();});
    renderSection('results',[state.runId,state.results,state.summary,state.testsRequested,state.testCounts,state.noSavedTests],renderResults);
    renderSection('preview',[state.runId,state.preview,state.applyBlocked],renderPreview);
    renderSection('repository-preview',state.repositoryPreview,renderRepositoryPreview);
    renderFreshness();renderProgress();updateButtons();save();
  }

  function updateListLayout(){
    const scrollable=[...document.querySelectorAll('#sources .source-list, #results .scroll')]
      .some(list=>list.clientHeight>0&&list.scrollHeight>list.clientHeight+1);
    byId('source-layout-options').hidden=!(scrollable||unlimitedLists&&!byId('source-selection').hidden);
  }

  function changeMode(value) {
    if (state.busy || mode === value) return;
    mode = value; state = { ...state, preview: undefined }; changes.clear(); render();
  }
  byId('mode-own').addEventListener('click', () => changeMode('own'));
  byId('mode-using').addEventListener('click', () => changeMode('using'));
  for (const id of ['mode-own', 'mode-using']) byId(id).addEventListener('keydown', event => {
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
      event.preventDefault(); const next = event.key === 'Home' ? 'own' : event.key === 'End' ? 'using' : mode === 'own' ? 'using' : 'own';
      changeMode(next); byId(`mode-${next}`).focus();
    }
  });
  byId('reload').addEventListener('click',()=>{if(!state.busy)send('reload',reloadRefsOnly()?{refsOnly:true}:undefined);});
  byId('scope').addEventListener('change',()=>{if(!state.busy)send('scope',{scope:byId('scope').value});});
  byId('scope-paths').addEventListener('input',updateButtons);
  byId('scope-add-paths').addEventListener('click',()=>{
    pendingPaths=true;send('scope-add-paths',{paths:byId('scope-paths').value});
  });
  byId('scope-paths').addEventListener('keydown',event=>{
    if(event.key==='Enter'&&(event.ctrlKey||event.metaKey)&&!byId('scope-add-paths').disabled){
      event.preventDefault();byId('scope-add-paths').click();
    }
  });
  for(const id of ['scope-pick-files','scope-pick-folders','repository-preview','repository-apply',
    'repository-results','repository-export'])byId(id).addEventListener('click',()=>send(id));
  byId('repository-capture').addEventListener('click',()=>send('repository-capture',{ids:scope()==='affected'?selectedSourceIds():undefined}));
  const branchPickers=new Map();
  function closeBranchChoices(){for(const {input,popup} of branchPickers.values()){popup.hidden=true;input.setAttribute('aria-expanded','false');input.removeAttribute('aria-activedescendant');}}
  function showBranchChoices(side,typed=false){
    const picker=branchPickers.get(side);if(state.busy||!picker||document.activeElement!==picker.input)return;
    const {input,popup}=picker,query=!typed&&input.value===input.dataset.refLabel?'':input.value.trim().toLocaleLowerCase();
    closeBranchChoices();popup.replaceChildren();picker.active=-1;
    picker.choices=refChoices.filter(choice=>!query||`${choice.label} ${choice.ref}`.toLocaleLowerCase().includes(query)).slice(0,200);
    if(typed&&picker.choices.length===1&&[picker.choices[0].label,picker.choices[0].ref].some(value=>value.toLocaleLowerCase()===query))return;
    picker.buttons=[];
    const choose=choice=>{if(state.busy)return;setBranchValue(side,choice.ref);closeBranchChoices();updateButtons();};
    picker.choose=choose;
    for(const [index,choice] of picker.choices.entries()){
      const option=button(choice.label,()=>choose(choice),'branch-option');option.type='button';option.id=`branch-${side}-option-${index}`;
      option.setAttribute('role','option');option.setAttribute('aria-selected','false');option.title=choice.ref;
      // Keep keyboard focus in the combobox; selecting never sends a Git/SDK command.
      option.addEventListener('pointerdown',event=>event.preventDefault());popup.append(option);picker.buttons.push(option);
    }
    if(picker.choices.length===200){const hint=document.createElement('p');hint.className='muted';hint.textContent=russian?'Показаны первые 200. Уточните поиск.':'First 200 shown. Type to narrow the list.';popup.append(hint);}
    popup.hidden=!picker.choices.length;input.setAttribute('aria-expanded',String(!popup.hidden));
  }
  for(const side of ['source','target']) {
    const input=byId(`branch-${side}`),popup=document.createElement('div');popup.id=`branch-${side}-options`;popup.className='branch-options';popup.hidden=true;popup.setAttribute('role','listbox');
    input.parentElement.append(popup);input.removeAttribute('list');input.setAttribute('role','combobox');input.setAttribute('aria-autocomplete','list');input.setAttribute('aria-expanded','false');input.setAttribute('aria-controls',popup.id);
    branchPickers.set(side,{input,popup,active:-1,choices:[],buttons:[]});
    input.addEventListener('input',()=>{updateButtons();showBranchChoices(side,true);});
    input.addEventListener('focus',()=>showBranchChoices(side));input.addEventListener('click',()=>showBranchChoices(side));
    input.addEventListener('blur',closeBranchChoices);
    input.addEventListener('keydown',event=>{
      const picker=branchPickers.get(side);
      if(event.key==='Escape'||event.key==='Tab'){if(event.key==='Escape'&&!popup.hidden)event.preventDefault();closeBranchChoices();return;}
      if(['ArrowDown','ArrowUp'].includes(event.key)){
        event.preventDefault();if(popup.hidden)showBranchChoices(side);if(!picker.choices.length)return;
        picker.active=(picker.active+(event.key==='ArrowDown'?1:picker.active<0?0:-1)+picker.choices.length)%picker.choices.length;
        picker.buttons.forEach((button,index)=>button.setAttribute('aria-selected',String(index===picker.active)));
        const option=picker.buttons[picker.active];input.setAttribute('aria-activedescendant',option.id);option.scrollIntoView({block:'nearest'});
      }else if(event.key==='Enter'&&!popup.hidden&&picker.active>=0){event.preventDefault();picker.choose(picker.choices[picker.active]);}
    });
    byId(`branch-${side}-current`).addEventListener('click',()=>{
      if(state.busy||!state.comparison?.currentBranch||(side==='source'&&sourceMode()==='local'))return;
      const current=state.comparison.currentBranch;
      setBranchValue(side,refChoices.some(choice=>choice.ref===`refs/heads/${current}`)?`refs/heads/${current}`:current);
      updateButtons();send('branch-current',{side});
    });
  }
  document.addEventListener('pointerdown',event=>{if(!event.target.closest?.('.branch-input'))closeBranchChoices();});
  byId('branch-source-mode').addEventListener('change',updateButtons);
  byId('branch-load').addEventListener('click',()=>{
    if(state.busy)return;
    const selectedMode=sourceMode(),sourceRef=branchValue('source'),targetRef=branchValue('target');
    if((selectedMode==='local'||sourceRef)&&targetRef)send('branch-load',{sourceMode:selectedMode,sourceRef:sourceRef||state.comparison?.sourceRef||'',targetRef});
  });
  byId('branch-fetch').addEventListener('click',()=>{if(!state.busy)send('branch-fetch');});
  byId('change-open-diff').addEventListener('click',()=>{if(activeFile&&!byId('file-review').hidden){fileRequestPending=false;send('change-open-diff',activeFile);}});
  byId('expand-sources').addEventListener('click',()=>expandVisibleSources(true));
  byId('collapse-sources').addEventListener('click',()=>expandVisibleSources(false));
  byId('source-view').addEventListener('change',()=>{
    if(state.busy){byId('source-view').value=sourceView;return;}
    sourceView=byId('source-view').value==='tree'?'tree':'list';render();
  });
  byId('source-unlimited').addEventListener('change',()=>{unlimitedLists=byId('source-unlimited').checked;updateButtons();save();});
  for(const [id,event] of [['source-search','input'],['source-status','change']]) byId(id).addEventListener(event,()=>{
    if(state.busy)return;renderSources();renderFileReview();updateButtons();save();
  });
  byId('run').addEventListener('click', () => {
    if(byId('run').disabled)return;
    selected.clear(); changes.clear(); send('run', { mode, ids: selectedSourceIds(), checks: selectedChecks(),
      localizations: byId('localizations').checked });
  });
  byId('cancel').addEventListener('click', () => { cancelRequested = true; updateButtons(); send('cancel'); });
  byId('clear').addEventListener('click', () => { selected.clear(); changes.clear(); send('clear'); });
  for (const category of checkNames) byId(`check-${category}`).addEventListener('change', () => {
    updateButtons(); save();
  });
  byId('toggle-checks').addEventListener('click',()=>{
    if(state.busy)return;
    const supportsLocalization=sourceSupportsLocalization();
    const checked=selectedChecks().length!==checkNames.length||supportsLocalization&&!localizationPreference;
    for(const category of checkNames)byId(`check-${category}`).checked=checked;
    localizationPreference=checked&&supportsLocalization;
    updateButtons();save();
  });
  byId('localizations').addEventListener('change', () => { localizationPreference = byId('localizations').checked; save(); });
  byId('select-sources').addEventListener('change', () => {
    if(state.busy)return;
    toggleAll(sources[mode], visibleSources().filter(eligible), byId('select-sources').checked); updateSourceSelection(); updateButtons(); save();
  });
  byId('status').addEventListener('change', () => { page = 0; renderResults(); updateButtons(); save(); });
  byId('search').addEventListener('input', () => { page = 0;findingPage=0;renderResults();renderStructure();updateButtons();save(); });
  byId('severity').addEventListener('change',()=>{findingPage=0;renderStructure();save();});
  byId('finding-types').addEventListener('click',()=>{
    if(state.busy)return;
    const open=byId('finding-type-popup').hidden;setFindingMenu(open);
    if(open)(findingTypes.values().next().value||byId('all-finding-types')).focus();
  });
  byId('finding-type-picker').addEventListener('keydown',event=>{
    if(event.key==='Escape'&&!byId('finding-type-popup').hidden){event.preventDefault();setFindingMenu(false,true);}
  });
  byId('finding-type-picker').addEventListener('focusout',event=>{
    if(event.relatedTarget&&!byId('finding-type-picker').contains(event.relatedTarget))setFindingMenu(false);
  });
  document.addEventListener('click',event=>{if(!byId('finding-type-picker').contains(event.target))setFindingMenu(false);});
  byId('all-finding-types').addEventListener('click',()=>{selectedFindingCodes=undefined;findingPage=0;syncFindingTypes();renderStructure();save();});
  byId('reset-finding-filters').addEventListener('click',()=>{
    selectedFindingCodes=undefined;byId('severity').value=wholeRepository()?'problems':'';byId('search').value='';byId('status').value='';
    page=0;findingPage=0;renderResults();syncFindingTypes();renderStructure();updateButtons();save();
  });
  byId('findings-previous').addEventListener('click',()=>{findingPage--;renderStructure();});
  byId('findings-next').addEventListener('click',()=>{findingPage++;renderStructure();});
  byId('previous').addEventListener('click', () => { page--; renderResults(); updateButtons(); });
  byId('next').addEventListener('click', () => { page++; renderResults(); updateButtons(); });
  byId('select-failed').addEventListener('change', () => {
    toggleAll(selected, filtered().filter(replaceable), byId('select-failed').checked);
    for(const row of byId('rows').querySelectorAll('[data-result-id]')){const check=row.querySelector('input');if(check)check.checked=selected.has(row.dataset.resultId);}
    updateButtons();
  });
  byId('retry').addEventListener('click', () => send('retry', { ids: records().filter(retryable).map(record => record.id) }));
  byId('prepare').addEventListener('click', () => {if(byId('prepare').disabled)return;previewRequested=true;send('preview', { ids: selectedResultIds() });});
  byId('select-changes').addEventListener('change', () => {
    toggleAll(changes, writablePreviewChanges(), byId('select-changes').checked);
    for(const card of byId('changes').querySelectorAll('.change')){
      const checkbox=card.querySelector('summary input');
      checkbox.checked=checkbox.dataset.blocked!=='true'&&changes.has(card.dataset.changeId);
    }
    updateButtons();
  });
  byId('apply').addEventListener('click', () => {if(!state.busy&&!state.preview?.applyBlocked&&!state.applyBlocked)send('apply', { ids: selectedChangeIds() });});
  byId('apply-check').addEventListener('click', () => {if(!state.busy&&!state.preview?.applyBlocked&&!state.applyBlocked)send('apply-and-check', { ids: selectedChangeIds() });});
  const fullTestDialog=byId('full-test-dialog'), fullTestSource=byId('full-test-source');
  let visibleFullTest;
  label('close-full-test',checksText.closeFullTest);
  label('copy-full-test-source',checksText.copyFullTest);
  byId('close-full-test').addEventListener('click',()=>fullTestDialog.close());
  byId('copy-full-test-source').addEventListener('click', async () => {
    const snapshot = visibleFullTest;
    if (!snapshot) return;
    let message = checksText.fullTestCopied;
    try { await navigator.clipboard.writeText(snapshot.source); }
    catch { message = checksText.fullTestCopyFailed; }
    if (fullTestDialog.open && visibleFullTest === snapshot) label('full-test-copy-status', message);
  });
  fullTestDialog.addEventListener('close', () => {
    if (fullTestDialog.open) return;
    visibleFullTest = undefined;
    fullTestSource.replaceChildren();
    label('full-test-copy-status', '');
  });
  window.addEventListener('message', event => {
    if(event.data?.type==='full-test'){
      const {scopeRevision,runId,file,source,requestId}=event.data;
      if(scopeRevision!==state.scopeRevision||runId!==state.runId||requestId!==fullTestRequest)return;
      visibleFullTest = { source };
      const nameStart = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) + 1;
      label('full-test-title',file.slice(nameStart));
      byId('full-test-title').title = file;
      label('full-test-path',file.slice(0, nameStart));
      byId('full-test-path').title = file;
      label('full-test-copy-status', '');
      const display = window.XpTestOutput.formatFullTest(source);
      window.XpExpectationPreview.highlight(fullTestSource, display);
      if(!fullTestDialog.open)fullTestDialog.showModal();
      fullTestSource.scrollTop = 0;
      return;
    }
    if (event.data?.type !== 'state') return;
    const incoming = event.data;
    if(!incoming.busy&&(incoming.error||incoming.progress?.phase==='cancelled')&&!incoming.preview)previewRequested=false;
    if (incoming.runId !== undefined && incoming.runId !== lastRunId) {
      selected.clear();defaultResultChoices.clear();changes.clear();previewKey='';page=0;findingPage=0;
      if(fullTestDialog.open)fullTestDialog.close();
    }
    if(incoming.selectionRevision!==state.selectionRevision)mode=incoming.selectionMode==='using'?'using':'own';
    if(incoming.mode!==state.mode||incoming.root!==state.root){
      mode=incoming.selectionMode==='using'?'using':'own';
      for(const set of [sources.own,sources.using,knownSources,expandedOwners,closedSourceFolders,closedSourceGroups])set.clear();
      activeFile=undefined;fileRequestPending=false;fileRequestId++;
      byId('source-search').value='';byId('source-status').value='';byId('search').value='';
      selectedFindingCodes=undefined;
      byId('severity').value=incoming.mode==='repository'?'problems':'';byId('status').value='';byId('scope-paths').value='';
      byId('advanced').open=false;
    }
    if(pendingPaths&&!incoming.busy){
      if(!incoming.error&&incoming.progress?.phase!=='cancelled')byId('scope-paths').value='';pendingPaths=false;
    }
    if (!incoming.busy) cancelRequested = false;
    if(incoming.changeDisplay?.requestId===activeFile?.requestId&&incoming.changeDisplay?.busy===false ||
      incoming.changeDetails?.requestId===activeFile?.requestId&&incoming.changeDetails?.fileId===activeFile?.fileId ||
      !incoming.changeDisplay&&!incoming.changeDetails&&!incoming.busy)fileRequestPending=false;
    lastRunId = incoming.runId; state = incoming; render();
  });
  window.addEventListener('resize',updateListLayout);
  render(); send('ready');
})();
