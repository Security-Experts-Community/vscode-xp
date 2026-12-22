import {
    addTestTable, isBlockingTestTableIssue, parseTestTables, readTestTableNumber, removeTestTable, updateTestTable, validateTestTables,
    TestTableBlock, TestTableIssue, TestTablePhase, TestTableSchema
} from '../../helpers/testTableModel';
import { formatChangedTableBlocks, highlightTestCode } from './testCodePresentation';

export const TEST_TABLES_DEFAULT_TRANSLATIONS: Record<string, string> = {
    TestTablesText: 'Text', TestTablesTables: 'Tables', TestTablesAddTable: 'Add table',
    TestTablesWhitelisting: 'Whitelisting', TestTablesWhitelistingHint: 'Replace only this test code with a whitelisting fixture. Raw events are not changed.',
    TestTablesTableName: 'Table name', TestTablesPhase: 'Purpose', TestTablesBefore: 'Before test', TestTablesExpected: 'Expected table',
    TestTablesExcluded: 'Rows that must be absent',
    TestTablesExcludedHint: 'None of these rows should match. Only specified fields are compared.',
    TestTablesAdd: 'Add', TestTablesCancel: 'Cancel', TestTablesRemoveTable: 'Remove table',
    TestTablesAddRow: 'Add row', TestTablesRemoveRow: 'Remove row', TestTablesNull: 'NULL',
    TestTablesMissing: 'Missing (omit)', TestTablesValue: 'Value', TestTablesRequired: 'Required',
    TestTablesUnknownColumn: 'Unknown column', TestTablesRemoveColumn: 'Remove column', TestTablesColumnName: 'Column name',
    TestTablesNoTables: 'No table fixtures yet. Add a table or edit the test as text.',
    TestTablesRemainingCode: 'Full test code (read-only)',
    TestTablesReadOnly: 'Some table directives cannot be edited here. They are preserved below; use Text to edit them.',
    TestTablesLoading: 'Loading table definitions…', TestTablesLoadFailed: 'Could not load table definitions.',
    TestTablesIssues: 'Table checks', TestTablesEmptyTable: 'No rows. The empty table is preserved.',
    TestTablesUnixSeconds: 'Unix seconds', TestTablesLiteralHint: 'Strings and regular expressions are literal values; no escaping or conversion is added.',
    TestTablesExpectedHint: 'Expected rows are partial assertions. Missing fields are omitted; NULL is an explicit value.',
    TestTablesInvalidName: 'Use a table name starting with a letter or underscore, followed by letters, digits, underscores or dots (up to 64 characters).',
    TestTablesInvalidData: 'Invalid table JSON or rows. Use Text to correct this directive.',
    TestTablesAmbiguousTable: 'More than one table definition matches this name.',
    TestTablesVirtualColumn: 'Virtual composite columns are not row values.', TestTablesDateTimeFormat: 'Datetime values use numeric Unix seconds.',
    TestTablesOperationFailed: 'The table could not be changed. Use Text to inspect the directive.',
    TestTablesTypeError: 'Value does not match the column type.', TestTablesRequiredError: 'A required value is missing or NULL.',
    TestTablesUnknownTable: 'Table definition was not found.', TestTablesUnsupportedType: 'This column type is not supported by the table editor.',
    TestTablesDuplicateTable: 'This table already exists in this phase.', TestTablesStaleEdit: 'The code changed while this action was pending. Try again.'
};

export interface TestTablesEditorOptions {
    getCode(): string;
    setCode(code: string): void;
    listNames(): Promise<string[]>;
    getSchemas(names: string[]): Promise<{ schemas: TestTableSchema[]; issues: TestTableIssue[] }>;
    onModeChange?(mode: 'text' | 'tables'): void;
    getWhitelistingCode?(): Promise<string | undefined>;
    allowedPhases?: TestTablePhase[];
    translations: Record<string, string>;
}

export interface TestTablesEditor {
    refresh(): Promise<void>;
    validate(): Promise<TestTableIssue[]>;
    showIssues(issues: TestTableIssue[]): void;
    setMode(mode: 'text' | 'tables'): void;
    dispose(): void;
}

let nextEditorId = 0;

/** A DOM-only editor shared by the legacy and React test editors. No VS Code or global listeners. */
export function createTestTablesEditor(container: HTMLElement, options: TestTablesEditorOptions): TestTablesEditor {
    const doc = container.ownerDocument;
    const id = `test-tables-${++nextEditorId}`;
    const phases = options.allowedPhases?.length ? [...new Set(options.allowedPhases)] : ['input', 'expectation'] as TestTablePhase[];
    const t = (key: string) => options.translations?.[key] || TEST_TABLES_DEFAULT_TRANSLATIONS[key] || key;
    const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] => {
        const node = doc.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    };
    const button = (key: string, action: () => void, className?: string) => {
        const node = el('button', className, t(key));
        node.type = 'button'; node.addEventListener('click', action);
        return node;
    };
    let mode: 'text' | 'tables' = 'text';
    let disposed = false;
    let generation = 0;
    let revision = 0;
    let latestRefresh = 0;
    let schemas: TestTableSchema[] = [];
    let schemaIssues: TestTableIssue[] = [];
    let issues: TestTableIssue[] = [];
    let observedCode = options.getCode();
    let parsed = parseTestTables(observedCode);
    let tableNames: string[] = [];
    let namesRequest: Promise<string[]> | undefined;
    let namesLoaded = false;
    const cells = new Map<string, HTMLElement>();
    const root = el('section', 'test-tables-editor');
    root.setAttribute('aria-label', t('TestTablesTables'));
    const toolbar = el('div', 'test-tables-toolbar');
    const modes = el('div', 'test-tables-modes');
    modes.setAttribute('role', 'group'); modes.setAttribute('aria-label', t('TestTablesTables'));
    const textButton = button('TestTablesText', () => setMode('text'));
    const tablesButton = button('TestTablesTables', () => { setMode('tables'); void refresh(); });
    modes.append(textButton, tablesButton);
    const addButton = button('TestTablesAddTable', () => {
        form.hidden = !form.hidden;
        if (!form.hidden) { nameInput.focus(); void refresh(); }
    });
    toolbar.append(modes, addButton);
    if (options.getWhitelistingCode) {
        const separator = el('span', 'test-tables-toolbar-separator'); separator.setAttribute('aria-hidden', 'true');
        const whitelist = button('TestTablesWhitelisting', () => { void replaceWithWhitelist(whitelist); }, 'test-tables-whitelist');
        whitelist.title = t('TestTablesWhitelistingHint'); toolbar.append(separator, whitelist);
    }
    const form = el('form', 'test-tables-add-form'); form.hidden = true;
    const nameLabel = el('label', 'test-tables-field', t('TestTablesTableName'));
    const nameInput = el('input'); nameInput.type = 'text'; nameInput.setAttribute('list', `${id}-names`);
    nameInput.autocomplete = 'off'; nameInput.required = true; nameLabel.append(nameInput);
    const namesList = el('datalist'); namesList.id = `${id}-names`;
    const phaseLabel = el('label', 'test-tables-field', t('TestTablesPhase'));
    const phaseInput = el('select');
    for (const phase of phases) {
        const item = el('option', undefined, t(phase === 'input' ? 'TestTablesBefore' : 'TestTablesExpected'));
        item.value = phase; phaseInput.append(item);
    }
    phaseLabel.append(phaseInput);
    const addSubmit = el('button', undefined, t('TestTablesAdd')); addSubmit.type = 'submit';
    const formActions = el('div', 'test-tables-form-actions');
    formActions.append(addSubmit, button('TestTablesCancel', () => { form.hidden = true; addButton.focus(); }));
    form.append(nameLabel, namesList, phaseLabel, formActions);
    form.addEventListener('submit', event => {
        event.preventDefault();
        const name = nameInput.value.trim();
        if (!name) { showOperationIssue('empty-table-name', t('TestTablesInvalidName')); nameInput.focus(); return; }
        if (change(() => addTestTable(options.getCode(), phaseInput.value as TestTablePhase, name, []))) {
            form.hidden = true; nameInput.value = ''; setMode('tables'); void refresh();
        }
    });
    const status = el('p', 'test-tables-status'); status.setAttribute('role', 'status'); status.hidden = true;
    const issueBox = el('div', 'test-tables-issues'); issueBox.setAttribute('aria-live', 'polite'); issueBox.hidden = true;
    const content = el('div', 'test-tables-content'); content.hidden = true;
    root.append(toolbar, form, status, issueBox, content); container.append(root);

    const cellKey = (block: number, table: string, row: number, column: string) => JSON.stringify([block, table, row, column]);
    const schemaFor = (name: string) => {
        const matches = schemas.filter(schema => schema.name === name);
        return matches.length === 1 ? matches[0] : undefined;
    };
    const messageFor = (issue: TestTableIssue): string => {
        const code = issue.code;
        let message = code === 'unsupported-table-directive' ? t('TestTablesReadOnly') :
            code === 'unsupported-virtual-column' ? t('TestTablesVirtualColumn') :
                code === 'unsupported-datetime-format' ? t('TestTablesDateTimeFormat') :
                    code === 'unknown-column' ? t('TestTablesUnknownColumn') :
                        code === 'ambiguous-schema' ? t('TestTablesAmbiguousTable') :
                            code === 'invalid-table-name' || code === 'empty-table-name' ? t('TestTablesInvalidName') :
                                code === 'invalid-json' || code === 'invalid-table-rows' || code === 'duplicate-table-name' ? t('TestTablesInvalidData') :
                                    code.includes('unsupported') ? t('TestTablesUnsupportedType') :
            code.includes('unknown-table') || code === 'unknown-schema' || code.includes('schema-not-found') ? t('TestTablesUnknownTable') :
                code.includes('required') || code.includes('null-not') || code.includes('non-null') ? t('TestTablesRequiredError') :
                    code.includes('type') ? t('TestTablesTypeError') :
                        code === 'table-already-exists' ? t('TestTablesDuplicateTable') :
                            code === 'stale-edit' ? t('TestTablesStaleEdit') : code.replace(/-/g, ' ');
        if (issue.detail && issue.detail !== message) message += ` (${issue.detail})`;
        const location = [issue.table, issue.row === undefined ? undefined : `#${issue.row + 1}`, issue.column].filter(Boolean).join(' · ');
        return location ? `${location}: ${message}` : message;
    };

    function showIssues(nextIssues: TestTableIssue[]): void {
        if (disposed) return;
        issues = nextIssues;
        issueBox.replaceChildren(); issueBox.hidden = mode !== 'tables' || !issues.length;
        issueBox.classList.toggle('test-tables-has-errors', issues.some(isBlockingTestTableIssue));
        for (const cell of cells.values()) {
            cell.classList.remove('test-tables-cell-error', 'test-tables-cell-warning');
            for (const input of Array.from(cell.querySelectorAll('input, textarea, select'))) input.removeAttribute('aria-invalid');
            cell.removeAttribute('title');
        }
        if (!issues.length) return;
        issueBox.append(el('strong', undefined, t('TestTablesIssues')));
        const list = el('ul');
        for (const issue of issues) {
            const message = messageFor(issue);
            list.append(el('li', isBlockingTestTableIssue(issue) ? 'test-tables-issue-error' : 'test-tables-issue-warning', message));
            if (issue.blockIndex === undefined || issue.table === undefined || issue.row === undefined || issue.column === undefined) continue;
            const cell = cells.get(cellKey(issue.blockIndex, issue.table, issue.row, issue.column));
            if (cell) {
                cell.classList.add(isBlockingTestTableIssue(issue) ? 'test-tables-cell-error' : 'test-tables-cell-warning'); cell.title = message;
                if (isBlockingTestTableIssue(issue)) for (const input of Array.from(cell.querySelectorAll('input, textarea, select'))) input.setAttribute('aria-invalid', 'true');
            }
        }
        issueBox.append(list);
    }

    function localIssues(): TestTableIssue[] {
        return [...schemaIssues, ...validateTestTables(options.getCode(), schemas)];
    }

    function showOperationIssue(code: string, detail?: string): void {
        showIssues([...issues, { code, detail }]);
    }

    function change(operation: () => string): boolean {
        if (disposed) return false;
        if (options.getCode() !== observedCode) {
            render(); showOperationIssue('stale-edit'); return false;
        }
        try {
            const code = formatChangedTableBlocks(options.getCode(), operation());
            if (code !== options.getCode()) { options.setCode(code); revision++; generation++; }
            observedCode = options.getCode(); parsed = parseTestTables(observedCode);
            return true;
        } catch (error) {
            showOperationIssue(error instanceof Error ? error.message : 'table-operation-failed', t('TestTablesOperationFailed'));
            return false;
        }
    }

    function renderCell(blockIndex: number, table: string, rowIndex: number, rows: Record<string, unknown>[], column: string, schema?: TestTableSchema): HTMLElement {
        const cell = el('td', 'test-tables-cell');
        const key = cellKey(blockIndex, table, rowIndex, column);
        cells.set(key, cell);
        const definition = schema?.columns.find(candidate => candidate.name === column);
        const row = rows[rowIndex];
        if (definition?.type.toLowerCase() === 'composite') {
            // Preserve existing virtual values as opaque data, but never offer row inputs for them.
            cell.append(el('span', 'test-tables-opaque-value', typeof row[column] === 'string' ? row[column] as string : JSON.stringify(row[column])));
            return cell;
        }
        const originalValue = row[column];
        let valueEdited = false;
        const numeric = definition?.type.toLowerCase() === 'number' || definition?.type.toLowerCase() === 'datetime';
        const input = numeric ? el('input', 'test-tables-value') : el('textarea', 'test-tables-value');
        if (input instanceof HTMLInputElement) input.type = 'text';
        else { input.rows = 1; input.wrap = 'soft'; }
        input.dataset.focusKey = key; input.dataset.focusControl = 'value';
        input.setAttribute('aria-label', `${table} · ${rowIndex + 1} · ${column} · ${t('TestTablesValue')}`);
        if (numeric) input.inputMode = 'decimal';
        const stringify = (value: unknown) => typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify(value);
        input.value = stringify(row[column]);
        const sizing = el('div', 'test-tables-value-sizing');
        const mirror = numeric ? undefined : el('div', 'test-tables-value-mirror');
        mirror?.setAttribute('aria-hidden', 'true');
        if (mirror) sizing.append(mirror);
        sizing.append(input);
        const updateSize = () => {
            // A hidden, wrapping copy drives the height without changing the editable value.
            // Bound layout work even when a test embeds a very long value.
            const preview = input.value.slice(0, 4096);
            if (mirror) mirror.textContent = preview + '\u200b';
            const length = preview.split(/\r?\n/).reduce((max, line) => Math.max(max, line.length), 0);
            sizing.style.setProperty('--test-tables-value-width', `${Math.min(46, Math.max(numeric ? 11 : 15, length + 2))}ch`);
        };
        updateSize();
        if (definition?.type.toLowerCase() === 'datetime') input.title = t('TestTablesUnixSeconds');
        const states = el('div', 'test-tables-cell-states');
        const nullLabel = el('label'); const nullInput = el('input'); nullInput.type = 'checkbox';
        nullInput.dataset.focusKey = key; nullInput.dataset.focusControl = 'null';
        nullInput.checked = Object.prototype.hasOwnProperty.call(row, column) && row[column] === null;
        nullLabel.append(nullInput, doc.createTextNode(t('TestTablesNull'))); states.append(nullLabel);
        let missingInput: HTMLInputElement | undefined;
        if (parsed.blocks[blockIndex].phase === 'expectation') {
            const missingLabel = el('label'); missingInput = el('input'); missingInput.type = 'checkbox';
            missingInput.dataset.focusKey = key; missingInput.dataset.focusControl = 'missing';
            missingInput.checked = !Object.prototype.hasOwnProperty.call(row, column);
            missingLabel.append(missingInput, doc.createTextNode(t('TestTablesMissing'))); states.append(missingLabel);
        }
        const syncDisabled = () => { input.disabled = nullInput.checked || !!missingInput?.checked; };
        const readValue = () => !valueEdited && originalValue !== null && originalValue !== undefined ? originalValue :
            numeric ? readTestTableNumber(input.value) : input.value;
        const save = () => {
            if (missingInput?.checked) delete row[column];
            else Object.defineProperty(row, column, { value: nullInput.checked ? null : readValue(), enumerable: true, configurable: true, writable: true });
            if (change(() => updateTestTable(options.getCode(), blockIndex, table, rows))) {
                // Do not rebuild a focused cell on each keystroke: selection, IME and empty strings survive.
                showIssues(localIssues()); updateRemainingCode();
            }
        };
        input.addEventListener('input', () => { updateSize(); valueEdited = true; save(); });
        nullInput.addEventListener('change', () => {
            if (nullInput.checked && missingInput) missingInput.checked = false;
            syncDisabled(); save();
        });
        missingInput?.addEventListener('change', () => {
            if (missingInput.checked) nullInput.checked = false;
            syncDisabled(); save();
        });
        syncDisabled(); cell.append(sizing, states); return cell;
    }

    function renderCard(block: TestTableBlock, blockIndex: number, name: string, rows: Record<string, unknown>[]): HTMLElement {
        const card = el('section', 'test-tables-card'); card.dataset.table = name; card.dataset.phase = block.phase;
        if (block.negated) card.dataset.negated = 'true';
        const schema = schemaFor(name);
        const header = el('div', 'test-tables-card-header');
        const title = el('div', 'test-tables-card-title'); title.append(el('strong', undefined, name),
            el('span', 'test-tables-phase', t(block.phase === 'input' ? 'TestTablesBefore' : block.negated ? 'TestTablesExcluded' : 'TestTablesExpected')));
        const remove = button('TestTablesRemoveTable', () => {
            if (change(() => removeTestTable(options.getCode(), blockIndex, name))) { render(); void refresh(); }
        });
        remove.setAttribute('aria-label', `${t('TestTablesRemoveTable')}: ${name}`); header.append(title, remove); card.append(header);
        const schemaColumns = schema?.columns.filter(column => column.type.toLowerCase() !== 'composite').map(column => column.name) || [];
        const columns = [...new Set([...schemaColumns, ...rows.flatMap(row => Object.keys(row))])];
        if (rows.length) {
            const scroller = el('div', 'test-tables-grid-scroll'); scroller.tabIndex = 0;
            scroller.setAttribute('aria-label', name);
            const grid = el('table', 'test-tables-grid');
            if (columns.length === 1) grid.classList.add('test-tables-grid-single');
            const thead = el('thead'); const headings = el('tr');
            for (const column of columns) {
                const th = el('th'); th.scope = 'col'; th.append(el('span', 'test-tables-column-name', column));
                const definition = schema?.columns.find(candidate => candidate.name === column);
                th.append(el('span', 'test-tables-column-type', definition?.type || t('TestTablesUnknownColumn')));
                if (block.phase === 'input' && definition && !definition.nullable && definition.type.toLowerCase() !== 'composite') th.append(el('span', 'test-tables-required', t('TestTablesRequired')));
                if (!definition || definition.type.toLowerCase() === 'composite') {
                    const removeColumn = button('TestTablesRemoveColumn', () => {
                        const updated = rows.map(row => { const copy = { ...row }; delete copy[column]; return copy; });
                        if (change(() => updateTestTable(options.getCode(), blockIndex, name, updated))) render();
                    }, 'test-tables-small-action');
                    removeColumn.setAttribute('aria-label', `${t('TestTablesRemoveColumn')}: ${column}`); th.append(removeColumn);
                }
                headings.append(th);
            }
            headings.append(el('th')); thead.append(headings); grid.append(thead);
            const tbody = el('tbody');
            rows.forEach((_, rowIndex) => {
                const tr = el('tr');
                for (const column of columns) tr.append(renderCell(blockIndex, name, rowIndex, rows, column, schema));
                const actions = el('td');
                const removeRow = button('TestTablesRemoveRow', () => {
                    if (change(() => updateTestTable(options.getCode(), blockIndex, name, rows.filter((_, index) => index !== rowIndex)))) render();
                });
                removeRow.setAttribute('aria-label', `${t('TestTablesRemoveRow')}: ${name} · ${rowIndex + 1}`); actions.append(removeRow); tr.append(actions); tbody.append(tr);
            });
            grid.append(tbody); scroller.append(grid); card.append(scroller);
        } else card.append(el('p', 'test-tables-hint', t('TestTablesEmptyTable')));
        const actions = el('div', 'test-tables-card-actions');
        actions.append(button('TestTablesAddRow', () => {
            const row: Record<string, unknown> = {};
            for (const column of schemaColumns) Object.defineProperty(row, column, { value: null, enumerable: true, configurable: true, writable: true });
            if (change(() => updateTestTable(options.getCode(), blockIndex, name, [...rows, row]))) render();
        }));
        card.append(actions);
        if (block.phase === 'expectation') card.append(el('p', 'test-tables-hint', t(block.negated ? 'TestTablesExcludedHint' : 'TestTablesExpectedHint')));
        return card;
    }

    let remaining: HTMLPreElement | undefined;
    function updateRemainingCode(): void {
        if (!remaining) return;
        highlightTestCode(remaining, options.getCode());
    }

    function render(): void {
        if (disposed) return;
        const active = doc.activeElement instanceof HTMLInputElement || doc.activeElement instanceof HTMLTextAreaElement ? doc.activeElement : undefined;
        const focusKey = active?.dataset.focusKey;
        const focusControl = active?.dataset.focusControl;
        const selection = active && (active instanceof HTMLTextAreaElement || active.type === 'text') ? [active.selectionStart, active.selectionEnd] : undefined;
        const scrolls = Array.from(content.querySelectorAll<HTMLElement>('.test-tables-card')).map(card => ({
            table: card.dataset.table, phase: card.dataset.phase, left: card.querySelector('.test-tables-grid-scroll')?.scrollLeft || 0
        }));
        observedCode = options.getCode(); parsed = parseTestTables(observedCode); cells.clear(); content.replaceChildren();
        let count = 0;
        parsed.blocks.forEach((block, blockIndex) => {
            for (const [name, rows] of Object.entries(block.tables)) { content.append(renderCard(block, blockIndex, name, rows)); count++; }
        });
        if (!count) content.append(el('p', 'test-tables-hint', t('TestTablesNoTables')));
        if (parsed.issues.length) content.append(el('p', 'test-tables-warning', t('TestTablesReadOnly')));
        content.append(el('p', 'test-tables-hint', t('TestTablesLiteralHint')));
        const codeSection = el('section', 'test-tables-remaining');
        codeSection.append(el('h4', undefined, t('TestTablesRemainingCode')));
        remaining = el('pre'); remaining.tabIndex = 0; updateRemainingCode(); codeSection.append(remaining); content.append(codeSection);
        showIssues(localIssues());
        for (const card of Array.from(content.querySelectorAll<HTMLElement>('.test-tables-card'))) {
            const position = scrolls.find(saved => saved.table === card.dataset.table && saved.phase === card.dataset.phase);
            const grid = card.querySelector('.test-tables-grid-scroll'); if (position && grid) grid.scrollLeft = position.left;
        }
        if (focusKey && focusControl) {
            const target = cells.get(focusKey)?.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-focus-control="${focusControl}"]`);
            if (target && !target.disabled) {
                target.focus({ preventScroll: true });
                if (selection && (target instanceof HTMLTextAreaElement || target.type === 'text')) target.setSelectionRange(selection[0], selection[1]);
            }
        }
    }

    async function refresh(): Promise<void> {
        if (disposed) return;
        const request = ++generation; const code = options.getCode(); const startRevision = revision;
        latestRefresh = request;
        // Text remains authoritative. Hidden test panes do not need schemas,
        // table-name RPCs or a second DOM representation of every keystroke.
        if (mode !== 'tables' && form.hidden) {
            observedCode = code;
            status.hidden = true;
            return;
        }
        const showTables = mode === 'tables';
        if (showTables) render();
        else { observedCode = code; parsed = parseTestTables(code); }
        const loadNames = !form.hidden || namesLoaded;
        const usedNames = showTables ? [...new Set(parsed.blocks.flatMap(block => Object.keys(block.tables)))] : [];
        if (!loadNames && !usedNames.length) {
            schemas = []; schemaIssues = []; status.hidden = true;
            showIssues(localIssues());
            return;
        }
        const restartAfterEdit = () => {
            // Edits invalidate an old response, not the user's chance to ever receive a schema.
            if (!disposed && latestRefresh === request && (startRevision !== revision || code !== options.getCode())) void refresh();
        };
        status.hidden = false; status.textContent = t('TestTablesLoading');
        try {
            if (loadNames && !namesRequest) {
                const pending: Promise<string[]> = options.listNames().finally(() => {
                    if (namesRequest === pending) namesRequest = undefined;
                });
                namesRequest = pending;
            }
            const [names, result] = await Promise.all([
                loadNames ? namesRequest : Promise.resolve(undefined),
                usedNames.length ? options.getSchemas(usedNames) : Promise.resolve({ schemas: [], issues: [] })
            ]);
            if (disposed || request !== generation || startRevision !== revision || code !== options.getCode()) { restartAfterEdit(); return; }
            if (names) {
                tableNames = names; namesLoaded = true;
                namesList.replaceChildren(...tableNames.map(name => { const option = el('option'); option.value = name; return option; }));
            }
            if (showTables) { schemas = result.schemas; schemaIssues = result.issues; }
            status.hidden = true;
            if (showTables) render();
        } catch {
            if (disposed || request !== generation || code !== options.getCode()) { restartAfterEdit(); return; }
            status.hidden = false; status.textContent = t('TestTablesLoadFailed');
        }
    }

    async function validate(): Promise<TestTableIssue[]> {
        if (disposed) return [];
        const code = options.getCode(); const request = ++generation;
        latestRefresh = 0;
        try {
            const names = [...new Set(parseTestTables(code).blocks.flatMap(block => Object.keys(block.tables)))];
            const result = names.length ? await options.getSchemas(names) : { schemas: [], issues: [] };
            if (disposed || request !== generation || code !== options.getCode()) return [{ code: 'stale-edit' }];
            schemas = result.schemas; schemaIssues = result.issues;
            status.hidden = true;
            const resultIssues = localIssues(); showIssues(resultIssues); return resultIssues;
        } catch {
            const resultIssues = [{ code: 'schema-load-failed', detail: t('TestTablesLoadFailed') }];
            if (!disposed && request === generation) showIssues(resultIssues);
            return resultIssues;
        }
    }

    async function replaceWithWhitelist(control: HTMLButtonElement): Promise<void> {
        const code = options.getCode(); const before = revision; control.disabled = true;
        try {
            const replacement = await options.getWhitelistingCode!();
            if (disposed || replacement === undefined) return;
            if (code !== options.getCode() || before !== revision) { showOperationIssue('stale-edit'); return; }
            if (change(() => replacement)) await refresh();
        } catch { if (!disposed) showOperationIssue('whitelisting-failed', t('TestTablesOperationFailed')); }
        finally { if (!disposed) control.disabled = false; }
    }

    function setMode(nextMode: 'text' | 'tables'): void {
        if (disposed) return;
        mode = nextMode; content.hidden = mode !== 'tables';
        if (mode === 'text') { generation++; latestRefresh = 0; status.hidden = true; }
        textButton.setAttribute('aria-pressed', String(mode === 'text')); tablesButton.setAttribute('aria-pressed', String(mode === 'tables'));
        root.dataset.mode = mode; options.onModeChange?.(mode);
        issueBox.hidden = mode !== 'tables' || !issues.length;
    }

    setMode('text');
    return { refresh, validate, showIssues, setMode, dispose() { disposed = true; generation++; root.remove(); cells.clear(); } };
}
