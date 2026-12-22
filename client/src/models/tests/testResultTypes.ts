/** Transport-only types; safe for both the extension host and strict webview builds. */
export interface TestResultFieldDifference { field: string; before: string; after: string; }
export interface TestResultSummary {
  kind: 'passed' | 'warning' | 'differences' | 'no-event' | 'assertion' | 'error' | 'cancelled';
  fields: TestResultFieldDifference[];
  fieldCount: number;
  truncated?: boolean;
  /** A stable presentation key, not an SDK log or a freshness/provenance error. */
  reason?: string;
  /** SDK assertion-match counts, not emitted event counts. */
  expectedCount?: number;
  actualCount?: number;
  /** Normalization contract warning, independent of the expectation (Replace cannot fix it). */
  statusIssue?: 'missing' | 'invalid';
  statusValue?: string;
}
export interface UnitTestFeedback {
  summary: Readonly<Omit<TestResultSummary,'fields'>> & {readonly fields:readonly Readonly<TestResultFieldDifference>[]};
  error?: string;
  output: string;
  diagnostics: readonly {readonly message:string;readonly severity:'error'|'warning';readonly file?:string;readonly line?:number;readonly column?:number}[];
}
