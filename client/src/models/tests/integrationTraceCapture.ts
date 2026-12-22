import { matchesReportPrefix } from './integrationOutputIdentity';
import * as fs from 'fs';
import { IntegrationTest } from './integrationTest';
import { summarizeIntegrationExecution, IntegrationExecutionTrace } from './integrationExecutionTrace';
import { prettyTestResultCode } from './testResultPresentation';

let readers = 0;
const waitingReaders: (() => void)[] = [];
async function acquireReader(): Promise<void> {
  if (readers < 4) { readers++; return; }
  await new Promise<void>(resolve => waitingReaders.push(resolve));
}
function releaseReader(): void {
  const next = waitingReaders.shift();
  if (next) next(); else readers--;
}

/** One bounded read, before the owned SDK report is released. No new SDK work. */
export async function captureIntegrationExecutionTrace(test: IntegrationTest, options: {
  ownerName: string; status: 'passed' | 'failed' | 'error' | 'cancelled';
  output?: string; error?: string; actualEvents?: Record<string, unknown>[]; ruleCode?: string; readReport?: boolean;
}): Promise<IntegrationExecutionTrace> {
  let report: string | undefined;
  let reportTruncated = false;
  const files = options.readReport === false ? undefined : test.getResultFiles();
  const file = files?.detailedReportFilePath;
  if (file) {
    let handle: fs.promises.FileHandle | undefined;
    await acquireReader();
    try {
      handle = await fs.promises.open(file, 'r');
      const buffer = Buffer.alloc(1024 * 1024 + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (!matchesReportPrefix(files, file, buffer.subarray(0, bytesRead))) throw new Error('SDK report changed.');
      reportTruncated = bytesRead > 1024 * 1024;
      report = buffer.toString('utf8', 0, Math.min(bytesRead, 1024 * 1024));
    } catch { /* Missing reports reduce evidence, never replace the original test outcome. */ }
    finally { await handle?.close().catch(() => undefined); releaseReader(); }
  }
  const trace = summarizeIntegrationExecution({ ...options, report, reportTruncated, expected: test.getTestCode?.() });
  for (const stage of trace.stages) for (const event of stage.events) {
    // Pretty-print JSON tokens without converting overprecision numbers. Bound
    // structural expansion too; adversarial deep JSON stays inspectable as text.
    const structure = event.json.replace(/"(?:[^"\\]|\\[\s\S])*"/g, '').match(/[\[{]/g) || [];
    if (event.truncated || structure.length > 32) continue;
    const formatted = prettyTestResultCode(event.json);
    if (formatted.length <= 16384) event.json = formatted;
  }
  return trace;
}
