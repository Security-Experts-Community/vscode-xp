# Каталог инструментов MCP

Общие соглашения:

- **Пути** - относительные от корня KB (forward slashes). Абсолютные допускаются только внутри корня.
- **`rootId`** - opaque id из `xp_workspace_status`; несовпадение → `WORKSPACE_CHANGED`.
- **`etag`** - `sha256:<hex>` байтов файла на момент чтения.
- **Эффекты**: Read (без записи), Draft (в памяти), KB-write (исходники/метаданные/локализации/таблицы), Runtime-write (графы/schema/кэш/output), Git-write (индекс).
- **Ошибки** - в-band `{error:{code,message,details}}`; ниже перечислены только специфичные для инструмента.
- **Массивы** в ответе приходят как `{items:[...], total:N}` (ограничение MCP `structuredContent`).
- **Протокол** - MCP `2025-11-25` (SDK 1.32.2, legacy-handshake). `details` в ошибке - свободный объект, не стабильный контракт.
- **Артефакты** - ответы с reportPath/journalPath могут включать `artifacts[{path,ref}]`; только выданные сервером ref принимаются xp_artifacts_read.
- **Пределы**: файл 256 KiB, raw-файл 128 KiB, страница 100 (макс. 500), 8 событий в detail (16 KiB каждое).

## Ядро: статус, контент, тесты

| Инструмент | Аргументы | Результат | Эффект |
|---|---|---|---|
| `xp_workspace_status` | - | `instanceId, rootId, rootPath, product, toolchain{kbtVersion,executionMode,dockerConfigured}, readiness{contentResolver,toolchain,sdk,schema,localizationRuntime,lsp}, contentRevision, capabilities[]` (имена семейств без `xp_`: `content_search`, `tests_run`, …) | Read |
| `xp_content_search` | `query?`, `types?[]` (normalization/correlation/enrichment/aggregation/macro/table), `target?` rules\|folders, `cursor?`, `limit?`, `rootId?` | `items[{kind?,path,name,id}], total, nextCursor, warnings, completed` | Read |
| `xp_content_list` | `types?[]`, `cursor?`, `limit?`, `rootId?` | то же (без query) | Read |
| `xp_content_read` | `path`, `rootId?` | `type(NF/CR/ER/AR/RF/TL), kind, path, ownerDirectory, name, files[{role,path,exists,sizeBytes?,etag?}], content{text,truncated,totalLength}, etag` | Read |
| `xp_content_templates` | `type` normalization\|correlation\|enrichment\|aggregation | `items[{name,type,files[]}], total` | Read |
| `xp_tests_list` | `path` (владелец), `kind?` unit\|integration (без `kind` - все тесты владельца), `rootId?` | `items[{kind,number,testPath,rawPath?,ownerPath}], total` | Read |
| `xp_tests_read` | `path` (файл теста), `rootId?` | `kind, number, testPath, rawPath?, ownerPath, testContent{...}, testEtag, rawContent?, rawEtag?, rawExists` | Read |
| `xp_tests_results` | `rootId?`, `ownerPath?`, `status?` passed\|warning\|failed\|error\|cancelled, `kind?`, `detailId?`, `cursor?`, `limit?` | страница `items[{id,kind,number,status,sdkStatus?,source,ownerPath,testPath,updatedAt,accepted?,presentation,error?,traceAvailability?}]` + `detail` с полями записи и `actualEventCount, actualEvents[], actualEventsTruncated, expected?, scenario?, output?, executionTrace?` | Read |
| `xp_localization_read` | `path`, `rootId?` | `entries[{localizationId,criteria?,ruText,enText}], ruDescription, enDescription, files[{role,path,exists,etag?,content}], etag, parseWarning?` | Read |
| `xp_localization_quick_check` | `draft{RuDescription,EnDescription,Criteria[],RuLocalizations[],EnLocalizations[],LocalizationIds[]}`, `options?{language?,localizable?}` | `issues[{code,severity,target,index?,localizationId?,language?,message}], checkedEntries, taxonomyChecked, complete` | Draft (чистая функция) |
| `xp_tests_run` | `path`, `kind?` unit\|integration\|all (по умолчанию all), `numbers?[]`, `rootId?` | `jobId, state, rootId, ownerPath, requestedTests` | Runtime-write (SDK) |
| `xp_jobs_status` | `jobId?` | snapshot `{jobId,kind,state,progress{phase,completed,total,unit,message},counts,timingsMs,error?,resultAvailable?}` или `{jobs[]}` | Read |
| `xp_jobs_cancel` | `jobId` | `{jobId, cancellationRequested:true}` | - |
| `xp_jobs_results` | `jobId` | результат job (records/counts/presentation); до завершения - прогресс; при `failed` - снимок с `error` | Read |

Особенности:
- Для `xp_tests_results` передайте `id` записи из `items` в параметр `detailId`.
  Отличия ожидаемых и фактических полей находятся в `presentation.fields`. `fieldCount` содержит полное число полей, массив ограничен 50 строками. Тип результата задаёт `presentation.kind`, причина находится в `presentation.reason`.
  `detail` наследует поля записи, включая `presentation`. `xp_jobs_results` возвращает `presentation` для завершённого задания.
- Если в интеграционном тесте отсутствует только составной хэш и отдельные хэши совпали, результат содержит `status: warning`, исходный `sdkStatus: failed` и `presentation.reason: missing-aggregate-hash`. Фактическое событие SDK сохраняется. Для успешного теста с дополнительными непроверяемыми полями статус остаётся `passed`, а `presentation.kind` имеет значение `warning`.
- `xp_tests_run` **никогда не сохраняет грязные редакторы** - участвуют только сохранённые файлы; `numbers` включает `exactTestSelection` (нужен SDK 2).
- `xp_tests_read`: `rawExists=false` - нормально для correlation-unit (`test_N.sc` без raw).
- `xp_localization_quick_check` не читает файлы и не запускает SDK (это не полная проверка).

## Изменения и связи

| Инструмент | Аргументы | Результат | Эффект |
|---|---|---|---|
| `xp_changes_discover` | `scope` uncommitted\|local-mr\|branch, `targetRef?` (MR/branch), `sourceRef?` (branch, по умолч. HEAD), `rootId?` | `fingerprint, headRevision?, items[{id,relativePath,name,kind,status,meaningful,files[{path,category,status,meaningful,problem?,ignoredReason?}]}], ignoredItems, warnings, completed` | Read |
| `xp_changes_diff` | `file`, `context?` 0..16, `rootId?`, `scope?` uncommitted\|local-mr\|branch, `targetRef?`, `sourceRef?` | `lines[], hunks[], added, removed, truncated, problem?, path` | Read |
| `xp_changes_check` | `scope?` uncommitted\|local-mr\|branch (как в discover, по умолчанию uncommitted), `targetRef?` (обязателен для local-mr/branch), `sourceRef?` (только branch), `mode` own\|using, `ids?[]` \| `paths?[]`, `structure?`, `unit?`, `integration?`, `fingerprint?`, `rootId?` | `{jobId, state}`; результат job: `scope, checkedContent, counts{matchedSources,skipped,unknown,tests}, findings[], records[], warnings`. local-mr - сохранённая рабочая копия против merge base; branch - неизменяемый снимок ветки, результаты в отдельном хранилище. Изменение набора во время прогона → `WORKSPACE_CHANGED`, результаты отброшены | Runtime-write (SDK) |
| `xp_relations_find` | `path`, `kind?`, `useDirtyOverride?`, `rootId?` | `selected[], correlations[{path,name,id,confidence,origin?,direct,chain[],evidence[]}], testOwners?, warnings, completed` | Read |

Особенности:
- `meaningful=false` с `ignoredReason: format-only | metadata-relations-only` - изменение есть, но смыслового диффа нет (не путать с «нет изменений»).
- `fingerprint` из `discover` обязателен для `check`, если набор изменений мог поменяться → иначе `WORKSPACE_CHANGED`.
- `relations_find` отвечает «кто зависит», `changes_check using` - «какие тесты реально используют входы» (membership через SDK).

## Preview/apply: ожидания тестов (планы)

| Инструмент | Аргументы | Результат | Эффект |
|---|---|---|---|
| `xp_expectations_preview` | `resultIds[]` (id из `xp_tests_results`), `rootId?` | `planId, rootId, changes[{id,testPath,diff,fieldChanges[{field,before,after}]}], rejections[{id,testPath,message}]` | Draft |
| `xp_expectations_apply` | `planId`, `selectedIds[]`, `rootId?` | `updatedIds, updatedFiles[], rulePaths[], journalPath` | KB-write (транзакция) |

Предпросмотр использует свежие расхождения ожиданий или дополнительные непроверяемые поля успешного теста. Проверка составного хэша сохраняется в expect; отсутствие только этого поля не разрешает Replace. Сырые события, таблицы и структура сценария сохраняются. После принятия ожиданий запустите тест для проверки. Блокировки, резервные копии и журнал защищают обновление, временные файлы находятся вне KB.

## Метаданные

| Инструмент | Аргументы | Результат | Эффект |
|---|---|---|---|
| `xp_metadata_describe` | `path`, `rootId?` | `profile{kind, generalFields[], dataSources, attacks, macro, readOnly[]}` | Read |
| `xp_metadata_read` | `path`, `rootId?` | `metaInfo{}, etag, profile, metaInfoPath, ownerDirectory` | Read |
| `xp_metadata_preview` | `path`, `patch{}`, `rootId?` | `diff, after{text,truncated}, etag, patchApplied, profile, metaInfo` | Draft |
| `xp_metadata_apply` | `path`, `patch{}`, `expectedEtag`, `rootId?` | `saved:true, newEtag` | KB-write |

Профили: CR/ER - KnowledgeHolders/Usecases/Falsepositives/Improvements/References (+DataSources; ATT&CK только CR);
NF/CR/ER/TL - ContentLabels; RF - Tags + Filter.Name/Description ru/en + Args.*.Name.
Read-only: NF - EventDescriptions/EventCategories, AR - EventDescriptions, TL - Whitelisting/Declarations.
Неизвестные поля и комментарии YAML сохраняются; `Updated` меняется только там, где уже был.

## Локализации (запись)

| Инструмент | Аргументы | Результат | Эффект |
|---|---|---|---|
| `xp_localization_preview` | `path`, `draft{6 полей}`, `rootId?` | `files[{file,etag,before,after,diff}], etag (combined), quickCheck` | Draft |
| `xp_localization_apply` | `path`, `draft`, `expectedEtag`, `rootId?` | `savedFiles[]` | KB-write (metainfo + i18n_ru/en) |

Запись - как в редакторе: критерии/LocalizationId/языковые массивы связаны; многофайловая транзакция с CAS.

## Табличные списки и XP regex

| Инструмент | Аргументы | Результат | Эффект |
|---|---|---|---|
| `xp_table_read` | `path` (table.tl или каталог), `rootId?` | `view{name,fillType,type,ttl,maxSize,typicalSize,userCanEditContent,fields[],metainfo{ruDescription,enDescription,objectId},defaults,compositeKey?}, supported{supported,reason?}, etag, content` | Read |
| `xp_table_preview` | `view`, `rootId?` | `{valid:true}` или ошибка валидации | Draft |
| `xp_table_apply` | `path?` \| `parentDirectory?`, `view`, `expectedEtag`, `rootId?` | `saved:true, ownerDirectory, retainedBackup?` | KB-write (staged transaction) |
| `xp_regex_check` | `patterns[]` (≤1000), `sample` (≤8192) | `{jobId,state}`; результат: `results[{pattern,valid,match?,error?}], summary{valid,invalid,matched}, limits` | Runtime-write (XP engine) |

Валидация таблицы = как в редакторе: имя, описания, размеры/TTL, имена колонок, PK/composite, PT+LOC.
Неподдерживаемое (AssetGrid/чужие defaults) → `UNSUPPORTED_CONTENT_TYPE` (без «урезанной» записи).
Regex - **настоящий XP-движок** (не JS RegExp), таймаут 30 с, отмена.

## Авторинг: создание и мутации

| Инструмент | Аргументы | Результат | Эффект |
|---|---|---|---|
| `xp_content_create_preview` | `parentDirectory`, `type` package\|normalization\|correlation\|enrichment\|aggregation\|macro\|folder, `name`, `template?`, `rootId?` | `created[{path,kind}], objectId?, parentDirectory` | Draft |
| `xp_content_create_apply` | то же | `created, objectId?` | KB-write |
| `xp_content_mutation_preview` | `path`, `operation` rename\|copy\|delete, `newName?`, `rootId?` | `affected[{path,kind}], ownerDirectory, newName?`, для delete также `total, etag` | Draft |
| `xp_content_mutation_apply` | те же аргументы, для delete обязателен `expectedEtag` | `result: renamed\|copied\|deleted, retainedBackup?` | KB-write / Trash |

Перед удалением покажи пользователю весь список `affected` и число файлов `total`. После подтверждения передай `etag` из этого предпросмотра в `expectedEtag`. При `CONTENT_CONFLICT` заново запроси предпросмотр и подтверждение.

Ограничения: copy - только CR; NF rename меняет производные event ID и связанные expected/локализации; delete - **корзина ОС** (рекурсивное перемещение каталога в корзину, не безвозвратное удаление);
корни контента мутировать нельзя; шаблоны - только из `content_templates` (см. `xp_content_templates`).

## Сборка и пайплайн

| Инструмент | Аргументы | Результат | Эффект |
|---|---|---|---|
| `xp_build` | `stage` all\|normalizations\|localizations\|wld, `rootId?` | `{jobId,state}`; результат: `{stage, roots[{root,status,diagnostics,diagnosticItems[{path,line,column,severity,message}]}], completed}`; диагностика также публикуется в Problems | Runtime-write |
| `xp_pipeline_run` | `correlationsPath`, `rawEvents?` (JSONL, ≤128 KiB) \| `rawEventsFilePath?`, `includeLocalizations?`, `rootId?` | `{jobId}`; результат: `stages[{stage,eventCount,events[],eventsTruncated,ruCount,enCount}], chain[], warnings[], notNormalized[], trace?` | Runtime-write |

`xp_build` = манифестные команды Compile All без диалогов (тот же порядок билдера, `SiemjManager`).
`xp_pipeline_run` - исследование пайплайна (`runDetailed`), **не** assertion сохранённого интеграционного теста.

## Упаковка .kb

| Инструмент | Аргументы | Результат | Эффект |
|---|---|---|---|
| `xp_package_export_preview` | `packagePath`, `destination` (.kb **вне** KB), `rootId?` | `files, packagePath, destination` | Read |
| `xp_package_export_run` | то же | `{jobId}` | Runtime-write (staging→kbpack→атомарная публикация) |
| `xp_package_import_preview` | `kbFilePath`, `destinationDirectory`, `rootId?` | `planId, files[{path,status:create\|replace\|unchanged}], collisions[]` | Runtime-write (scratch) |
| `xp_package_import_apply` | `planId`, `approveOverwrite?[]`, `rootId?` | `written[]` | KB-write (CAS, journal) |

Импорт: распаковка в scratch, проверка дерева (symlink/выход за корень), коллизии требуют **явного** `approveOverwrite`
(неавторизованная коллизия → `CONTENT_CONFLICT`). `destination` внутри KB → `PATH_ESCAPE`.

## Диагностика, baseline, миграция, metadata merge

| Инструмент | Аргументы | Результат | Эффект |
|---|---|---|---|
| `xp_diagnostics_scan` | `selectedPaths?`, `changedPaths?`, `runSdk?`, `checkStructure?`, `localizations?`, `testKinds?`, `testPaths?`, `exactTestSelection?`, `rootId?` | `{jobId}`; результат: `inventory, findings[], replays[], localizations[], impact[], reportPath, completed` | Runtime-write (SDK) |
| `xp_baseline_capture` | `paths[]`, `rootId?` | `{jobId}` → `{baselinePath}` | Runtime-write |
| `xp_input_migration_preview` | `paths[]`, `rootId?` | `{jobId}` → `{planId, changes[{path,kind,diff}], diagnostics[], validation}` | Runtime-write |
| `xp_input_migration_apply` | `planId`, `rootId?` | `{applied, journalPath, validation}` | KB-write (all-or-rollback) |
| `xp_metadata_merge_preview` | `paths?[]`, `rootId?` | `{planId, files[{file,etag,blocks,ambiguities[{key,mappings[]}],issues[],after?}]}` | Read |
| `xp_metadata_merge_apply` | `planId`, `choices?{file:{key:[mappingIds]}}`, `rootId?` | `{saved[], unresolved[]}` | KB-write (CAS) |
| `xp_metadata_merge_stage` | `files[]`, `rootId?` | `{staged[], failed[]}` | Git-write (только точные файлы) |

`diagnostics_scan` - legacy RepositoryDiagnostics (шире и дороже targeted `changes_check`). Пути `selectedPaths`/`changedPaths`/`testPaths` - относительно корня KB (или абсолютные внутри него); выход за корень - `PATH_ESCAPE`, несуществующий выбранный путь - `INVALID_ARGUMENT`.
Metadata merge: только metainfo.yaml с git-маркерами; plan/resolve/save/stage - **разные** операции;
неоднозначные маппинги решает пользователь через `choices`.

## Язык, среда, артефакты

| Инструмент | Аргументы | Результат | Эффект |
|---|---|---|---|
| `xp_language_status` | - | `{lsp, schema{path?,fingerprint?}}` | Read |
| `xp_language_diagnostics` | `file`, `rootId?` | `diagnostics[{severity,message,source?,code?,line,character,endLine,endCharacter}], indexingPossible, dirty, version?, total, truncated` | Read |
| `xp_format_preview` | `text`, `language?` xp\|en\|co\|agr\|flt | `formatted{text,truncated}, changed, edits` | Draft (временная копия) |
| `xp_environment_inspect` | - | `product, kbt{version?,baseDirectory?,versionsDirectory,executionMode,docker{...}}, output, lsp, correlatorTimeoutSeconds, workspaceTrusted` | Read |
| `xp_artifacts_read` | `ref`, `offset?` | `content{text,truncated,totalLength}, offset` | Read (только выданные сервером пути) |

Диагностики отражают панель Problems, которая обновляется асинхронно. Поля `dirty` и `version` описывают текущее состояние открытого текста. При `dirty=true` результат может отличаться от сохранённой версии. Позиции начинаются с 1, конец диапазона не включается. Если `truncated=true`, показаны первые 500 из `total` сообщений.

`indexingPossible: true` при пустом списке диагностик ≠ «правило чистое» - LSP может ещё индексировать.
