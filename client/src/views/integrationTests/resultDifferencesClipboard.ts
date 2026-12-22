import { randomUUID } from 'crypto';
import type { TestResultFieldDifference } from '../../models/tests/testResultPresentation';

/** Only text already rendered by the extension may be copied by a webview request. */
export class ResultDifferencesClipboard {
  private readonly entries = new Map<string, string>();

  public add(fields: readonly TestResultFieldDifference[], labels: { expected: string; actual: string }): string {
    if (!fields.length) return '';
    const token = randomUUID();
    this.entries.set(token, fields.map(({ field, before, after }) =>
      `${field}\n${labels.expected}: ${before}\n${labels.actual}: ${after}`).join('\n\n'));
    return token;
  }

  public get(token: unknown): string | undefined {
    return typeof token === 'string' && token.length === 36 ? this.entries.get(token) : undefined;
  }

  public clear(): void { this.entries.clear(); }
}
