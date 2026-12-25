import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { serializeJsonForInlineScript } from '../../helpers/inlineScriptJson';
import { reportsZeroOwnerEmissions } from '../../models/tests/integrationExecutionTrace';
import type { IntegrationExecutionEvent, IntegrationExecutionStage, IntegrationExecutionTrace } from '../../models/tests/integrationExecutionTrace';
import { prettyTestResultCode } from '../../models/tests/testResultPresentation';
import type { TestResultSummary } from '../../models/tests/testResultTypes';

const references = new WeakMap<IntegrationExecutionTrace, { token: string; warning: boolean; reasonText?: string }>();
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
// Only top-level SDK bookkeeping. An event's id and domain-specific IDs may be authored data.
const serviceUuidFields = new Set(['uuid', 'chain_id', 'origin_app_id', 'primary_siem_app_id', 'siem_id', 'task_id', 'scope_id']);
type ExecutionHandle = { version: 1; outcome: IntegrationExecutionTrace['outcome'] | 'warning'; token: string; reasonText?: string };
type EventDisplay = { json: string; preview?: string; truncated?: boolean };

/** Use case-local comparison facts. Alias hit counts do not establish which events a rule requires. */
export function integrationExecutionReason(summary: TestResultSummary, trace: IntegrationExecutionTrace | undefined,
  language: string): string | undefined {
  const ru = /^ru(?:-|$)/i.test(language);
  const text = (russian: string, english: string) => ru ? russian : english;
  if (trace?.outcome === 'cancelled') return text('Запуск отменен', 'Run cancelled');
  if (summary.reason === 'unsafe-numbers') return text('Недостаточно точности для сравнения чисел', 'Numeric precision is insufficient for comparison');
  if (summary.kind === 'error' || trace?.reason === 'execution-failed') return text('Не удалось выполнить тест', 'The test could not run');
  if (trace?.outcome === 'error' || summary.kind === 'cancelled') return undefined;

  if (summary.kind === 'warning') {
    if (summary.reason === 'missing-aggregate-hash') return text('Составного хеша нет, отдельные хеши совпали', 'Combined hash is missing. Its components match');
    if (summary.reason === 'unasserted-fields') return text('Дополнительные поля не проверяются', 'Additional fields are not checked');
    if (summary.reason === 'no-assertion') return text('В тесте нет активного expect', 'The test has no active expect');
  }
  if (trace?.outcome === 'passed' || summary.kind === 'passed' || summary.kind === 'warning') return undefined;
  if (summary.kind === 'differences' || (summary.reason === 'candidate-unavailable' && summary.fields.length > 0) ||
      trace?.reason === 'expectation-differences' && summary.kind === 'no-event')
    return text('Результат отличается от expect', 'The result differs from expect');

  const { expectedCount, actualCount } = summary;
  const noMatches = expectedCount === 1 && actualCount === 0;
  if (expectedCount !== undefined && actualCount !== undefined && expectedCount !== actualCount && !noMatches) {
    const last = expectedCount % 10, tens = expectedCount % 100;
    const word = tens >= 11 && tens <= 14 ? 'совпадений' : last === 1 ? 'совпадение' : last >= 2 && last <= 4 ? 'совпадения' : 'совпадений';
    return text(`Ожидалось ${expectedCount} ${word}, получено ${actualCount}`,
      `Expected ${expectedCount} ${expectedCount === 1 ? 'match' : 'matches'}, got ${actualCount}`);
  }
  if (summary.reason === 'ambiguous-events') return text('Несколько событий подходят для сравнения', 'Multiple events are candidates for comparison');
  if (summary.kind === 'no-event' && trace && reportsZeroOwnerEmissions(trace))
    return text('Правило не сформировало событие', 'The rule emitted no event');
  if (noMatches || summary.kind === 'no-event' && trace?.availability === 'available' && trace.outcome === 'failed')
    return text('Нет совпадения с ожиданием', 'No match for the expectation');
  return undefined;
}

/** A test editor receives a handle, never the events for the separate viewer. */
export function executionHandle(trace: IntegrationExecutionTrace | undefined, warning: boolean,
  reasonText?: string): ExecutionHandle | undefined {
  if (!trace) return undefined;
  let reference = references.get(trace);
  if (!reference || reference.warning !== warning || reference.reasonText !== reasonText) {
    reference = { token: crypto.randomUUID(), warning, reasonText };
    references.set(trace, reference);
  }
  return { version: trace.version, outcome: warning ? 'warning' : trace.outcome, token: reference.token, ...(reasonText ? { reasonText } : {}) };
}

export function matchesExecutionHandle(trace: IntegrationExecutionTrace | undefined, token: unknown): boolean {
  return typeof token === 'string' && !!trace && references.get(trace)?.token === token;
}

/** Format the JSON literals without round-tripping user values through JavaScript numbers. */
export function eventForDisplay(event: IntegrationExecutionEvent): EventDisplay {
  if (event.truncated) return { json: event.json, truncated: true };
  let json = event.json;
  let depth = 0;
  // Avoid indenting pathologically deep objects. Their text is still viewable and copyable.
  for (const [part] of json.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]/g)) {
    if (part === '{' || part === '[') depth++;
    if (part === '}' || part === ']') depth--;
    if (depth > 48) return { json };
  }
  const formatted = /^\[\r?\n([\s\S]*)\r?\n\]$/.exec(prettyTestResultCode('[' + json.trim() + ']'));
  if (!formatted) return { json };
  json = formatted[1].replace(/^  /gm, '');
  if (!json.startsWith('{')) return { json };

  // After formatting, each top-level member starts at indent two; nested values and
  // escaped line breaks cannot match. Remove only entire members of the preview.
  const members = [...json.matchAll(/^  ("(?:[^"\\]|\\.)*"): /gm)];
  const kept: string[] = [];
  for (const [index, member] of members.entries()) {
    const end = members[index + 1]?.index ?? json.lastIndexOf('}');
    const value = json.slice(member.index + member[0].length, end).trimEnd().replace(/,$/, '');
    const key = JSON.parse(member[1]);
    if (serviceUuidFields.has(key) || key === 'subevents') {
      const metadata = JSON.parse(value);
      if (key === 'subevents' ? Array.isArray(metadata) && metadata.length > 0 && metadata.every(isUuid) : isUuid(metadata)) continue;
    }
    kept.push(json.slice(member.index, end).trimEnd().replace(/,$/, ''));
  }
  return kept.length === members.length ? { json } : { json, preview: kept.length ? '{\n' + kept.join(',\n') + '\n}' : '{}' };
}

function isUuid(value: unknown): boolean {
  return typeof value === 'string' && uuid.test(value);
}

function eventSummary(event: IntegrationExecutionEvent, stage: IntegrationExecutionStage) {
  let unrecognized = false;
  if (stage.unrecognizedCount && !event.truncated) {
    try { unrecognized = JSON.parse(event.json)?.normalized === false; }
    catch { /* An incomplete observation cannot establish an unrecognized event. */ }
  }
  return { name: isUuid(event.name) ? undefined : event.name, unrecognized };
}

type ActiveTrace = {
  trace: IntegrationExecutionTrace;
  token: string;
  current: () => boolean;
  selected?: { stage: IntegrationExecutionStage['id']; index: number; request: number };
};

export class ExecutionPathView implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private active?: ActiveTrace;

  public dispose(): void {
    this.active = undefined;
    this.panel?.dispose();
    this.panel = undefined;
  }

  public invalidate(token?: string): void {
    if (this.active && (token === undefined || this.active.token === token) && !this.active.current()) this.dispose();
  }

  public open(base: vscode.Uri, title: string, trace: IntegrationExecutionTrace, token: unknown, current: () => boolean): boolean {
    const reference = references.get(trace);
    if (!reference || reference.token !== token || !current()) return false;
    const language = vscode.env.language.startsWith('ru') ? 'ru' : 'en';
    const caption = (language === 'ru' ? 'Ход выполнения' : 'Execution path') + ' - ' + title;
    const root = vscode.Uri.joinPath(base, 'client', 'templates');
    if (!this.panel) {
      const panel = vscode.window.createWebviewPanel('xp.executionPath', caption, vscode.ViewColumn.Active, {
        enableFindWidget: true, enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [root]
      });
      this.panel = panel;
      panel.onDidDispose(() => {
        if (this.panel === panel) { this.panel = undefined; this.active = undefined; }
      });
      panel.onDidChangeViewState(() => this.invalidate());
      panel.webview.onDidReceiveMessage(message => {
        void this.receive(panel, message).catch(() => { /* The panel may have closed while sending a response. */ });
      });
    }
    const panel = this.panel;
    if (this.active?.token === token) { panel.reveal(); return true; }
    this.active = { trace, token: reference.token, current: () => current() && matchesExecutionHandle(trace, reference.token) };
    panel.title = caption;
    const webview = panel.webview;
    const uri = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(root, name)).toString();
    const nonce = crypto.randomBytes(18).toString('base64');
    const data = {
      title, token: reference.token, warning: reference.warning, reasonText: reference.reasonText,
      trace: {
        version: trace.version, outcome: trace.outcome, reason: trace.reason, availability: trace.availability,
        truncated: trace.truncated, errors: trace.errors,
        stages: trace.stages.map(stage => ({ ...stage, events: stage.events.map(event => eventSummary(event, stage)) })),
        rules: trace.rules.map(rule => ({ ...rule, filters: rule.filters?.map(({ name, count }) => ({ name, count })) }))
      }
    };
    webview.html = `<!DOCTYPE html>
<html lang="${language}">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="${uri('styles/integration-trace.css')}">
  <link rel="stylesheet" href="${uri('styles/test-result-visuals.css')}">
</head>
<body class="execution-page">
  <main id="execution-path"></main>
  <script nonce="${nonce}" id="execution-data" type="application/json">${serializeJsonForInlineScript(data)}</script>
  <script nonce="${nonce}" src="${uri('js/highlight-11.7.0.min.js')}"></script>
  <script nonce="${nonce}" src="${uri('shared/integration-trace.js')}"></script>
</body></html>`;
    panel.reveal();
    return true;
  }

  private async receive(panel: vscode.WebviewPanel, message: unknown): Promise<void> {
    const active = this.active;
    if (this.panel !== panel || !active || !message || typeof message !== 'object') return;
    const { type, stage, index, request, token } = message as Record<string, unknown>;
    if (active.token !== token || (type !== 'event' && type !== 'copy') ||
        typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 ||
        typeof request !== 'number' || !Number.isSafeInteger(request) || request < 1) return;
    if (!active.current()) { this.dispose(); return; }
    const source = active.trace.stages.find(item => item.id === stage);
    const event = source?.events[index];
    if (!event) return;
    if (type === 'event') {
      active.selected = { stage: source.id, index, request };
      await panel.webview.postMessage({ type: 'event', stage, index, request, token, event: eventForDisplay(event) });
    } else if (!event.truncated && active.selected?.stage === stage &&
        active.selected.index === index && active.selected.request === request) {
      let copied = false;
      try { await vscode.env.clipboard.writeText(event.json); copied = true; }
      catch { /* The selected event remains available for manual copying. */ }
      if (this.panel === panel && this.active === active && active.current())
        await panel.webview.postMessage({ type: 'copied', stage, index, request, token, copied });
    }
  }
}
