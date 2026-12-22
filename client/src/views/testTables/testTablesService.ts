import * as vscode from 'vscode';
import { Configuration } from '../../models/configuration';
import { TestTableSchemaCatalog } from '../../models/tests/testTableSchemas';
import { createWhitelistingTestCode } from '../../helpers/integrationTestTemplates';
import { isBlockingTestTableIssue, parseTestTables, TestTableIssue, validateTestTables } from '../../helpers/testTableModel';

export interface TestTablesDraftIssues { number: number; issues: TestTableIssue[] }

/** Read-only schema access and validation. Only the owning test editor writes test files. */
export class TestTablesService {
  private readonly catalog: TestTableSchemaCatalog;

  constructor(private readonly config: Configuration) {
    this.catalog = new TestTableSchemaCatalog(config);
  }

  dispose(): void { this.catalog.dispose(); }

  async handleMessage(message: { command?: string; requestId?: unknown; names?: unknown } | null | undefined, post: (value: unknown) => Thenable<boolean> | Promise<boolean>,
    whitelistRuleName?: string): Promise<boolean> {
    if (!['TestTables.listNames', 'TestTables.getSchemas', 'TestTables.whitelisting'].includes(message?.command)) return false;
    if (typeof message.requestId !== 'string' || message.requestId.length > 200) return true;
    try {
      let data: unknown;
      if (message.command === 'TestTables.listNames') data = { names: await this.catalog.listNames() };
      else if (message.command === 'TestTables.getSchemas') {
        const names = Array.isArray(message.names) ? message.names.filter((name: unknown): name is string =>
          typeof name === 'string' && name.length <= 256).slice(0, 1000) : [];
        data = await this.catalog.getSchemas(names);
      } else {
        if (!whitelistRuleName) throw new Error(this.config.getMessage('View.TestTables.WhitelistUnsupported'));
        const replace = this.config.getMessage('View.TestTables.Replace');
        const answer = await vscode.window.showWarningMessage(
          this.config.getMessage('View.TestTables.WhitelistConfirm'), { modal: true }, replace
        );
        data = { code: answer === replace ? createWhitelistingTestCode(whitelistRuleName) : undefined };
      }
      await post({ command: 'TestTables.response', requestId: message.requestId, data });
    } catch (error) {
      await post({ command: 'TestTables.response', requestId: message.requestId,
        error: this.config.getMessage('View.TestTables.LoadFailed') + ' ' + String(error?.message ?? error) });
    }
    return true;
  }

  async validateDrafts(drafts: readonly { number: number; code: string }[]): Promise<TestTablesDraftIssues[]> {
    const parsed = drafts.map(draft => ({ ...draft, parsed: parseTestTables(draft.code) }));
    const names = [...new Set(parsed.flatMap(draft => draft.parsed.blocks.flatMap(block => Object.keys(block.tables))))];
    const result = names.length ? await this.catalog.getSchemas(names) : { schemas: [], issues: [] };
    return parsed.map(draft => ({ number: draft.number,
      issues: validateTestTables(draft.code, result.schemas).concat(result.issues.filter(issue =>
        issue.table && draft.parsed.blocks.some(block => Object.prototype.hasOwnProperty.call(block.tables, issue.table))
      )) })).filter(draft => draft.issues.some(isBlockingTestTableIssue));
  }

  validationMessage(drafts: readonly TestTablesDraftIssues[]): string {
    const first = drafts[0];
    const issue = first.issues.find(isBlockingTestTableIssue);
    const location = [issue.table, issue.row === undefined ? undefined : '#' + (issue.row + 1), issue.column].filter(Boolean).join(' · ');
    const reason = ['required-column', 'null-not-allowed'].includes(issue.code)
      ? this.config.getMessage('View.TestTables.RequiredError')
      : issue.code === 'wrong-type' ? this.config.getMessage('View.TestTables.TypeError')
        : this.config.getMessage('View.TestTables.InvalidSyntax');
    return this.config.getMessage('View.TestTables.SaveInvalid', first.number, location, reason);
  }
}
