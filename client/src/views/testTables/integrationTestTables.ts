import { createTestTablesClient } from './testTablesClient';
import { createTestTablesEditor, TestTablesEditor } from './testTablesEditor';
import { isBlockingTestTableIssue, TestTableIssue } from '../../helpers/testTableModel';
import { runWithConcurrency } from '../../helpers/runWithConcurrency';
import { highlightTestCode } from './testCodePresentation';

interface Bootstrap { translations: Record<string, string>; canWhitelist: boolean }
interface AttachedTestTables {
  sync(): void;
  refresh(root: HTMLElement): Promise<void> | undefined;
  validateAll(): Promise<boolean>;
  dispose(): void;
}

/** innerText depends on visibility; textContent drops contenteditable block/BR breaks. */
export function readEditorText(source: HTMLElement | null | undefined): string {
  if (!source) return '';
  if (!source.querySelector('br, div, p')) return source.textContent ?? '';
  let result = '';
  const visit = (node: Node) => {
    if (node.nodeType === 3) { result += node.nodeValue ?? ''; return; }
    if (node.nodeType !== 1) return;
    const element = node as HTMLElement;
    if (element.tagName === 'BR') {
      if (!element.hasAttribute('data-xp-caret')) result += '\n';
      return;
    }
    const block = element.tagName === 'DIV' || element.tagName === 'P';
    if (block && result && !result.endsWith('\n')) result += '\n';
    for (const child of Array.from(element.childNodes)) visit(child);
    if (block && (element.nextSibling || !element.childNodes.length) && !result.endsWith('\n')) result += '\n';
  };
  for (const child of Array.from(source.childNodes)) visit(child);
  return result;
}

// Existing consumers use the test-code name; raw-event panes share the same DOM contract.
export const readTestCode = readEditorText;

/** Keeps the existing source editor authoritative; changing display mode never rewrites it. */
export function attach(send: (message: unknown) => void, bootstrap: Bootstrap): AttachedTestTables {
  const client = createTestTablesClient(send);
  const editors = new Map<HTMLElement, { editor: TestTablesEditor; source: HTMLElement; input: () => void; cancelRefresh(): void }>();
  const roots = () => Array.from(document.querySelectorAll<HTMLElement>('[name="test"]')).filter(root => root.id !== '0');
  const init = (root: HTMLElement) => {
    if (editors.has(root)) return;
    const source = root.querySelector<HTMLElement>('[name="expect"]');
    const host = root.querySelector<HTMLElement>('.test-tables-host');
    if (!source || !host) return;
    host.replaceChildren();
    let applying = false;
    const editor = createTestTablesEditor(host, {
      getCode: () => readTestCode(source),
      setCode: code => {
        source.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, inputType: 'insertReplacementText' }));
        highlightTestCode(source, code);
        applying = true;
        try { source.dispatchEvent(new Event('input', { bubbles: true })); }
        finally { applying = false; }
      },
      listNames: () => client.listNames(), getSchemas: names => client.getSchemas(names),
      onModeChange: mode => { source.hidden = mode === 'tables'; source.style.display = mode === 'tables' ? 'none' : ''; },
      getWhitelistingCode: bootstrap.canWhitelist ? () => client.getWhitelistingCode() : undefined,
      translations: bootstrap.translations
    });
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const cancelRefresh = () => { clearTimeout(refreshTimer); refreshTimer = undefined; };
    const input = () => {
      if (applying) return;
      cancelRefresh();
      refreshTimer = setTimeout(() => { refreshTimer = undefined; void editor.refresh(); }, 180);
    };
    source.addEventListener('input', input);
    editors.set(root, { editor, source, input, cancelRefresh });
  };
  const sync = () => {
    for (const [root, value] of editors) if (!root.isConnected) {
      value.cancelRefresh(); value.source.removeEventListener('input', value.input); value.editor.dispose(); editors.delete(root);
    }
    roots().forEach(init);
  };
  const showIssues = async (drafts: { number: number; issues: TestTableIssue[] }[]) => {
    sync();
    for (const draft of drafts) {
      const root = roots().find(value => Number(value.id) === Number(draft.number));
      const value = root && editors.get(root);
      if (!value) continue;
      value.cancelRefresh(); value.editor.setMode('tables'); await value.editor.refresh(); value.editor.showIssues(draft.issues);
    }
    if (drafts[0]) window.dispatchEvent(new CustomEvent('TestTables.focusTest', { detail: drafts[0].number }));
  };
  const receive = (event: MessageEvent) => {
    if (event.data?.command === 'TestTables.validation') void showIssues(event.data.drafts ?? []);
  };
  window.addEventListener('message', receive);
  sync();
  return {
    sync,
    refresh(root: HTMLElement) { sync(); const value = editors.get(root); value?.cancelRefresh(); return value?.editor.refresh(); },
    async validateAll(): Promise<boolean> {
      sync();
      const entries = [...editors];
      const results = new Array<{ number: number; issues: TestTableIssue[] }>(entries.length);
      await runWithConcurrency(entries.map((entry, index) => ({ entry, index })), 4, async ({ entry: [root, value], index }) => {
        value.cancelRefresh();
        const issues = await value.editor.validate();
        if (issues.some(isBlockingTestTableIssue)) results[index] = { number: Number(root.id), issues };
      });
      const drafts = results.filter(Boolean);
      if (drafts.length) await showIssues(drafts);
      return drafts.length === 0;
    },
    dispose() {
      window.removeEventListener('message', receive); client.dispose();
      for (const value of editors.values()) { value.cancelRefresh(); value.source.removeEventListener('input', value.input); value.editor.dispose(); }
      editors.clear();
    }
  };
}
