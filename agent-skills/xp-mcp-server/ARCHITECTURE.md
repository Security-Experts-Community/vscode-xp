# Архитектура MCP-сервера VSCode-XP

## Слои и файлы

```
client/src/mcp/                          ТРАНСПОРТ (без доменной логики)
  mcpServerController.ts   Жизненный цикл: настройки, trust, порт, токен, start/stop,
                           команда xp.mcp.showEndpoint. Сервер ВЫКЛЮЧЕН по умолчанию.
  transport/httpAuth.ts    Loopback Streamable HTTP: проверки Host/Origin/token, лимит тела,
                           сессии (mcp-session-id → transport+McpServer), 401/400/403/404/405/413.
  toolDefinitions.ts       Регистрация инструментов (52): zod-схемы, annotations, withErrors и общий request coordinator.
  session.ts               Создание сессии, передача инструкций и регистрация инструментов.
  resources.ts             Ресурсы xp://status и xp://jobs, справка xp://docs/.

client/src/agentApi/                     ДОМЕННЫЕ СЕРВИСЫ (переиспользуют seams расширения)
  agentServiceContainer.ts Один контейнер на Extension Host: identity, readiness, resolver,
                           jobs, coordinator, plans + все сервисы. shutdown(): запрет новых
                           запросов → cancel → drain → dispose.
  contracts.ts             XpErrorCode (20 кодов), AgentError, boundedText, pagination, etagOf,
                           toAgentError (маппинг исключений в коды).
  workspaceIdentity.ts     instanceId (GUID окна), rootId (sha256(instance|realpath)), ре-резолв
                           корня на каждый запрос; несовпадение rootId → WORKSPACE_CHANGED.
  readiness.ts             Компонентный readiness: contentResolver/toolchain/sdk/schema/
                           localizationRuntime/lsp. Без скана KB и без запуска бинарей.
  targetResolver.ts        Пути: lexical `..`-запрет → realpath containment (junction/symlink
                           escape → PATH_ESCAPE) → проверка существования предков.
  operationCoordinator.ts  Generation-фенсы (смена KBT/output/product/trust → invalidate),
                           отказ после shutdown; НЕ заменяет RuntimeQueue.
  jobs.ts                  Реестр job'ов: состояния queued…stale, progress/counts/timings,
                           CancellationToken, drain, bounded-история (100).
  planRegistry.ts          Server-owned планы: planId → оригинальный объект, generation/TTL
                           (30 мин), dispose-хук для scratch-каталогов.
  contentService.ts        status/search/list/read/templates/tests_list/tests_read.
  testsService.ts          tests_run (runSavedTestResults + SdkTestReplay), results (TestResultsStore).
  localizationService.ts   read/quickCheck (inspectLocalizationDraft) + preview/apply (как редактор).
  metadataService.ts       describe/read/previewPatch/apply (MetaInfoEditorDocument + etag-фенс).
  tableService.ts          read/validate/apply (saveTableDirectory) + regexCheck (checkXpRegex).
  changesService.ts        discover/diff/check (runContentChangeTests+membership) + relations.
  expectationsService.ts   preview/apply батча ожиданий (batchExpectationUpdates).
  contentAuthoringService.ts create/mutation preview/apply (шаблоны, NameValidator, Trash).
  buildService.ts          build (SiemjManager) + pipeline_run (CorrGraphRunner.runDetailed).
  packagingService.ts      export (PackKbCommand) + import (unpack staging → publishContentFileSet).
  diagnosticsService.ts    legacy scan/baseline/input-migration/metadata-merge.
  languageService.ts       language_status/diagnostics + format_preview.
  environmentService.ts    environment_inspect + artifacts_read (allowlist путей).
```

## Жизненный цикл

```
activate() в extension.ts
  Configuration.init → Logger.init
  agentServices = new AgentServiceContainer(config, Log)   ← один на окно
  mcpController = new McpServerController(config, container, Log)
  mcpController.initialize(context.subscriptions)          ← регистрирует команду и watcher'ы
    └─ applySettings(): enabled && workspace.isTrusted ? startTransport() : stop()

deactivate()
  await agentServices.shutdown(10s)   ← ВСЕГДА, до early-return по отсутствию LSP
```

Activation event - `onStartupFinished` (сервер поднимается при старте окна, а не при открытии `.co`).
Изменения `xpConfig.mcp.enabled`, `xpConfig.mcp.port` и `xpConfig.mcp.token` применяются без перезагрузки окна.
При создании сессии сервер читает `xpConfig.mcp.instructionsEnabled`. По умолчанию он добавляет поле `instructions` в ответ на `initialize` и регистрирует справочные ресурсы `xp://docs/`. Изменение этой настройки действует только на новые сессии и сохраняет порт и токен.

## Транспорт и сессии

- Bind: **только 127.0.0.1** (никогда 0.0.0.0). `port=0` → эфемерный порт.
- Аутентификация: `Authorization: Bearer <token>`; сравнение timing-safe; токен из `xpConfig.mcp.token`
  (≥16 символов) или случайный на каждый старт (показывается только командой, в логи не попадает).
- Проверки: удалённый адрес loopback, `Host` - loopback (DNS-rebinding), `Origin` (если есть) - loopback.
- Тело: ≤4 MiB (иначе 413; поток обрывается после grace-периода).
- Сессии: stateful, один `McpServer` + `StreamableHTTPServerTransport` на `mcp-session-id`
  (`enableJsonResponse: true`). Initialize без session-id создаёт сессию; неизвестный session-id → 404;
  не-initialize POST без session-id → 400; GET (standalone SSE) не поддерживается → 405.
- `isInitializeRequest` - из SDK; `sessionId` назначается **внутри** `handleRequest(initialize)`,
  поэтому регистрация сессии - после `handleRequest`.

## Jobs и координация

- Долгие операции возвращают `jobId` немедленно; исполнение - в фоне (`AgentJobRegistry.start`).
- Job: `queued → preparing|running → completed|failed|cancelled|stale`; `cancelling` при отмене.
- Отмена: `xp_jobs_cancel` или abort стартового MCP-запроса (`extra.signal` → `jobs.cancel`).
  Отмена **дренирует**: SDK-процессы закрываются, writers дожидаются, уже записанное не «откатывается молча».
- Координация с UI: `RuntimeQueue` внутри seams (`runSavedTestResults`, `SiemjManager`, `CorrGraphRunner`)
  сериализует по ключу output-каталога - UI-run и MCP-run идут через одну очередь.
  `OperationCoordinator` добавляет generation-фенсы и drain, но не дублирует очередь.
- Смена KBT/output/product/trust → `coordinator.invalidate()` → все активные jobs → `stale`, планы → `STALE_PLAN`.

## Preview → apply (запись)

```
fresh results + exact scope → preview (сервер считает план)
   → planId + diff (+ etag/combined etag)
   → apply(planId, selectedIds/expectedEtag)
   → повторная проверка root/generation/etag/dirty
   → locks + staging + journal + CAS (внутри существующих транзакций)
   → saved result (НЕ PASS теста)
```

Клиент **не может** прислать свой план как полномочие: планы живут в `PlanRegistry`, JSON-round-trip
даёт `STALE_PLAN`. Etag-фенс защищает от внешних правок между preview и apply (`CONTENT_CONFLICT`).

## Безопасность

- untrusted workspace → сервер не стартует (даже если `enabled=true`).
- Только loopback; токен в памяти; в Output/логи не пишется; в KB не сохраняется.
- Никаких shell/executable/произвольных путей от клиента: только allowlisted доменные операции.
- Чтение артефактов - только по ref, выданным сервером (`artifacts_read`).
- Вывод ограничен (bounded) и всегда с флагом `truncated`; lossless JSON чисел не округляется.

## Маппинг ошибок

`toAgentError`: `AgentError` - как есть; отмена (`OperationCanceledException`/`AbortError`) → `CANCELLED`;
`XpException` → `CAPABILITY_NOT_READY`; «База знаний не открыта» → `ROOT_NOT_ALLOWED`;
`Exact integration test selection requires SDK 2` → `TOOLCHAIN_UNAVAILABLE`; остальное → `INTERNAL_ERROR`.
Массивы payload'а оборачиваются в `{items,total}` (MCP требует record в `structuredContent`).

## Где брать доменные seams (не дублировать!)

| Область | Seam |
|---|---|
| Контент/поиск | `createExplorerBackend` (`views/contentTree/contentExplorerBackend.ts`) |
| Модели/загрузка владельца | `ContentTreeProvider.loadContentElement`, `RuleBaseItem`, `FileSystemHelper.ruleFilePathToDirectory` |
| Тесты | `savedRuleTests`, `runSavedTestResults`, `SdkTestReplay`, `TestResultsStore`, `summarizeTestResult` |
| Изменения | `readGitChangeSnapshot/readGitLocalComparison/readGitBranchComparison`, `changedContentItems`, `attachContentChangeReview`, `runContentChangeTests` |
| Связи | `buildContentRelationsIndex().findConsumers` |
| Метаданные | `MetaInfoEditorDocument.apply/save`, `MetaInfo`, `YamlHelper.patchPreservingComments` |
| Локализации | `Localization`, `RuleBaseItem.saveMetaInfoAndLocalizations`, `publishContentFileSet` |
| Таблицы | `saveTableDirectory`, `TableView`, `getUnsupportedTableEditorReason`, `checkXpRegex` |
| Ожидания | `previewBatchExpectationUpdates` / `applyBatchExpectationUpdates` |
| Сборка | `SiemjManager`, `SiemjConfigHelper`, `SiemJOutputParser`, `CorrGraphRunner.runDetailed` |
| Упаковка | `PackKbCommand`, `inspectUnpackedTree`, `publishContentFileSet` |
| Диагностика | `RepositoryDiagnostics`, `planMetadataMerge`, `stageMergedMetadata` |
| Форматирование | `XpDocumentFormattingProvider.provideDocumentFormattingEdits` |
| Запись/защита | `withContentWriteLock(s)`, `publishContentFileCAS`, `publishContentFileSet`, `EditorDocumentSession` |

## Сборка и проверка

```bash
npm run typecheck                                    # tsc client+server, noEmit
npx eslint "client/src/{agentApi,mcp}/**/*.ts"       # 0 ошибок обязательно
node ./esbuild.js                                    # быстрый бандл (без webview)
npm run compile                                      # полный: esbuild + webview + mitre
npx @vscode/vsce package --no-dependencies --out ./xp.vsix   # NODE_ENV=production
```

Версия SDK: `@modelcontextprotocol/sdk@1.32.2`, `zod@4.x`; протокол MCP `2025-11-25` (legacy-handshake);
Основной бандл собирается для `node18`, SDK и Zod - отдельно для `node20`. Extension Host загружает отдельный бандл только при запуске включённого MCP в доверенном окне. Для MCP необходим Node.js 20 или новее в Extension Host. После установки нового VSIX перезагрузите окно.
`structuredContent` обязан быть объектом; `registerTool` принимает zod-raw-shape в `inputSchema`.
