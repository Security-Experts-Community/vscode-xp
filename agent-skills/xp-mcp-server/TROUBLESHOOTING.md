# Эксплуатация и диагностика

## 1. Включение сервера

Для MCP нужен Node.js 20 или новее в Extension Host. Если команда показа адреса сообщает о старой версии, обновите VS Code. Системная установка Node.js не меняет среду Extension Host.

```jsonc
// User settings. Секретный token не хранить в workspace / KB.
{
  "xpConfig.mcp.enabled": true,
  "xpConfig.mcp.port": 3939,            // 0 = случайный
  "xpConfig.mcp.token": "<≥16 символов>" // пусто = случайный на каждый старт
}
```

После установки нового VSIX перезагрузите окно. Изменения настроек MCP применяются без перезагрузки окна.
Команда **XP: Show MCP Server Endpoint** показывает адрес сервера. Чтобы скопировать адрес и токен в буфер обмена, нажмите кнопку копирования в уведомлении.

Проверка: `curl -i -X POST http://127.0.0.1:3939/mcp` → **401** (это норма: сервер жив, токен обязателен).

## 2. Подключение клиентов

**opencode** (`~/.config/opencode/opencode.jsonc`):

```jsonc
{
  "mcp": { "servers": { "xp": {
    "type": "remote",
    "url": "http://127.0.0.1:3939/mcp",
    "headers": { "Authorization": "Bearer <token>" },
    "oauth": false,
    "timeout": { "startup": 30000, "catalog": 30000, "execution": 600000 }
  } } }
}
```

**Claude Code**: `claude mcp add --transport http xp http://127.0.0.1:3939/mcp --header "Authorization: Bearer <token>"`.
**VS Code**: команда «MCP: Add Server» → HTTP.
SDK-прогоны возвращают jobId сразу; опрашивайте статус отдельно. Обрыв HTTP не означает завершение фонового job - для него есть xp_jobs_cancel.

## 3. Типовые поломки (по симптомам)

### Агент видит инструменты, но не получает инструкции

Проверьте, включён ли `xpConfig.mcp.instructionsEnabled`, и переподключите клиент. В ответе на `initialize` должно быть поле `instructions`, а в `resources/list` — документы `xp://docs/`. Клиент сам решает, как передать эти материалы агенту. Если настройка выключена, доступны только инструменты и ресурсы `xp://status` и `xp://jobs`.

### «Сервер не поднимается, порт пуст»

`connection refused` = на порту **никто не слушает** (в отличие от `401` - сервер жив, токен обязателен).
Проверяйте по порядку:

1. **Профили VS Code.** Настройки и **расширения** у профилей свои. Если окно работает в кастомном профиле:
   - настройки писать в `%APPDATA%\Code\User\profiles\<id>\settings.json` (id → `storage.json` → `userDataProfiles`);
   - VSIX ставить **в профиль**: `code --profile "Имя профиля" --install-extension ./xp.vsix --force`.
   Иначе окно грузит старую версию расширения (без MCP) - проверка: в XP Output логе
   `Extension activation <версия> has started` (должна быть актуальная).
2. **Не активировалось расширение.** Оно стартует по `onStartupFinished`; убедитесь, что версия установлена
   (папка `~/.vscode/extensions/securityexpertscommunity.xp-<версия>` и запись в `extensions.json`).
3. **Workspace не доверен** (`workspace.isTrusted=false`) → сервер намеренно не стартует.
4. **Порт занят** другим окном/процессом. Один порт = одно окно. Симптом в логе:
   `EADDRINUSE`. Решения: закрыть лишние окна, либо `port: 0` + адрес из команды, либо разные порты в workspace-settings.
   При `port: 0` программного способа узнать порт нет - только команда **XP: Show MCP Server Endpoint**
   (порт и токен берутся из памяти живого сервера, на диск не пишутся).
5. **Токен короче 16 символов** - игнорируется (в логе предупреждение), сервер берёт случайный.

### «401 даже с токеном»

- Токен в клиенте ≠ токену в настройках окна (при пустом `xpConfig.mcp.token` он меняется на каждом старте).
- Заголовок должен быть именно `Authorization: Bearer <token>`.

### «404 / 400 на запросах»

- `404` - неизвестный `mcp-session-id` (сессия умерла/окно перезапущено) → переподключить клиента.
- `400` - POST не-initialize без `mcp-session-id` (клиент не завершил initialize).
- `405` на GET - standalone SSE не поддерживается; используйте `xp://jobs` / `xp_jobs_status`.

### «Инструмент вернул `STALE_PLAN` / `CONTENT_CONFLICT`»

- `STALE_PLAN` - план протух (30 мин), либо изменились KBT/output/product/trust, либо planId из другого окна.
  Пересоберите preview.
- `CONTENT_CONFLICT` - файл изменился между preview и apply. Перечитайте (`*_read`), повторите preview.

### «`INTERNAL_ERROR` с `e.replace is not a function`»

Кривой `metainfo.yaml`: дата в ISO-формате (`2026-10-26T...`) парсится YAML как Date.
Production-формат: `Created: 07.06.2024` (точечный). Для остальных ошибок метаданных сервис теперь
возвращает `INVALID_ARGUMENT` с причиной парсинга.

### «Тесты = `error`, а не `passed/failed`»

`error` - сбой исполнения (компиляция/нормализация), не assertion. Смотрите `xp_tests_results` с `detailId`
→ поле `error` и `output.text` (хвост SDK-лога). Частые причины:
- `Filter 'X' not defined` - в тестовой KB нет `common/rules_filters`;
- `Table 'Y' not defined in schema` - нет `tabular_lists` (например, в `packages/system`);
- `unexpected '/'` - неверный синтаксис правила (комментарии в XP - `#`, не `//`);
- пустой KB без нормализаций → события не нормализуются.

Тестовая KB должна содержать `packages/`, `common/rules_filters`, нужные `tabular_lists` и свои нормализации.

### Долгая пауза перед первым результатом интеграционного теста

`SIEMJ :: Section elapsed time` показывает длительность секции SIEMJ. В журнале `evt-tests` сравните время `Tests started` и первого `Test start`. В `running.log` найдите первый `[FromCorrelator]` и ближайший **предшествующий** ему `[FromEnricher]`. Для следующего теста эти этапы повторяются.

Чтобы проверить влияние расширения, повторите `evt-tests` напрямую с тем же KBT, графами, схемой, табличными данными и сохраненными тестами. Зафиксируйте версии из `kbt/properties`. Для сравнения двух наборов входов чередуйте их, выделяйте каждому запуску пустые рабочий и временный каталоги, дождитесь завершения предыдущего запуска. Сверяйте результаты всех тестов вместе со временем. Отдельный повтор с теми же каталогами позволяет оценить эффект прогрева.

При проверке задержки учитывайте данные общих таблиц. Строки для других правил тоже могут влиять на время подготовки теста. Проверяйте это на копиях данных и сравнивайте результаты повторных запусков.

### «Результаты не видны в UI»

`xp_tests_run` пишет в тот же `TestResultsStore` (source `agent`), что и панель Test results;
фильтр панели «Только тесты из выбранной проверки» может скрывать их - переключите на «Все результаты».

## 4. Сборка и установка VSIX

Выполните команды из корня проекта. Если исходные данные MITRE ATT&CK ещё не загружены, после установки зависимостей выполните `npm run mitre-attack:fetch`. Для сборки предварительной версии добавьте к команде упаковки `--pre-release`.

```bash
npm ci
npx @vscode/vsce package --no-dependencies --out ./xp.vsix
code --install-extension ./xp.vsix --force                       # default profile
code --profile "Имя" --install-extension ./xp.vsix --force       # каждый используемый профиль
```

Проверка установленного: в `~/.vscode/extensions/securityexpertscommunity.xp-<v>/package.json`
должны быть `activationEvents: ["onStartupFinished"]` и настройка `xpConfig.mcp.token`.

**Код расширения не hot-reload:** после установки VSIX нужен reload окна (настройки `xpConfig.mcp.*` - нет, их ловит watcher).

## 5. Диагностика по логам

```
%APPDATA%\Code\logs\<session>\window<N>\exthost\output_logging_*\*-eXtraction and Processing.log
```

Ищите: `Extension activation <ver>`, `XP MCP server is listening on 127.0.0.1:<port>`,
`XP MCP server is enabled but will not start: <cause>`, `EADDRINUSE`, ошибки активации.
`window<N>` - окна сессии; свежее окно = больший номер.

## 6. Откат на предыдущее расширение

Если вы сохранили VSIX предыдущей версии, выберите в VS Code команду **Extensions: Install from VSIX…**, укажите этот файл и перезагрузите окно. В окне нужного профиля проверьте версию VSCode-XP.

## 7. Smoke-проверка подключения

```bash
XP_MCP_URL=http://127.0.0.1:3939/mcp XP_MCP_TOKEN=<token> node scripts/e2e-smoke.js
```

Печатает: 401 без токена, `initialize` (имя/версия сервера), число инструментов, `xp_workspace_status`
(rootId/product/readiness), список jobs. Коды возврата: `0` - всё прошло; `1` - сервер недоступен / неверный токен /
проваленная проверка; `2` - не задан `XP_MCP_TOKEN`.
Опционально `XP_MCP_PATH=<path владельца>` добавляет проверку `xp_content_read` + `xp_tests_list`.
`XP_MCP_URL` по умолчанию `http://127.0.0.1:3939/mcp`.
