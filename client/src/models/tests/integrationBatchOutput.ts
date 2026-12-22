import { subprocessExitCodes } from '../siemj/subprocessExitCodes';
import * as path from 'path';
import { IResultTestFiles } from '../../helpers/regExpHelper';
import { canonicalSourcePath } from '../siemj/integrationBuildPlan';

export interface IntegrationBatchCase {
  status: 'passed' | 'failed' | 'error';
  files?: IResultTestFiles;
  output: string;
  error?: string;
}

// The SDK mirrors the selected .tc path under the runtime's reports directory.
// Match in the namespace used for execution (host or container).
function expectedReport(runtime: string, root: string, test: string, file: string, kind: 'result' | 'events'): boolean {
  const part = path.relative(root, test);
  if (!file || path.isAbsolute(part) || part === '..' || part.startsWith('..' + path.sep) ||
      !/\.tc$/i.test(part) || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(file)) return false;
  const slash = (value: string) => value.replace(/\\/g, '/');
  const expected = path.posix.join(slash(runtime), 'reports', slash(part).replace(/\.tc$/i, '_' + kind + '.txt'));
  const reported = path.posix.normalize(slash(file));
  return expected === reported || (process.platform === 'win32' && /^[a-z]:\//i.test(expected) &&
    expected.toLowerCase() === reported.toLowerCase());
}

/** SDK v2 identifies cross-pipeline cases by a root-relative path, not a unique number. */
export function parseIntegrationBatchOutput(
  output: string,
  root: string,
  expectedPaths: readonly string[],
  exitCode: number | null,
  runtime?: string
): Map<string, IntegrationBatchCase> {
  const results = new Map<string, IntegrationBatchCase>();
  for (const file of expectedPaths) {
    results.set(canonicalSourcePath(file), {
      status: 'error',
      output: '',
      error: 'SDK did not return this pipeline test.'
    });
  }
  const text = output
    .split(/\r?\n/)
    .map((line) => line.replace(/^TEST_PIPELINE :: /, ''))
    .join('\n');
  const starts = [...text.matchAll(/^(?:\[[^\]\r\n]+\][ \t]*)?<(\d+\/\d+)> Test start: (.+)$/gm)];
  const seen = new Set<string>();
  const ordinals = new Set<number>();
  let advertised: number | undefined;
  let conflicting = false;
  let invalidConditions = false;
  let unexpected = false;
  for (let index = 0; index < starts.length; index++) {
    const start = starts[index];
    const [ordinal, total] = start[1].split('/').map(Number);
    // Ordinals belong to this invocation, independently of case numbers.
    // A missing report alone leaves complete siblings usable.
    conflicting ||= ordinals.has(ordinal) || (advertised !== undefined && advertised !== total) ||
      (runtime !== undefined && total !== results.size);
    ordinals.add(ordinal);
    advertised = total;
    const invalidStart = !Number.isSafeInteger(ordinal) || !Number.isSafeInteger(total) ||
      ordinal < 1 || ordinal > total || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(start[2].trim());
    const file = path.resolve(root, start[2].trim().replace(/[\\/]/g, path.sep));
    const key = canonicalSourcePath(file);
    if (!results.has(key)) {
      unexpected = true;
      continue;
    }
    const block = text.slice(start.index, starts[index + 1]?.index ?? text.length);
    const ends = [...block.matchAll(/^(?:\[[^\]\r\n]+\][ \t]*)?<(\d+\/\d+)> Test end[ \t]*$/gm)];
    const end = ends.length === 1 && ends[0][1] === start[1] ? ends[0].index : 0;
    const successes = [...block.matchAll(/^Test SUCCESS[ \t]*$/gm)];
    const passed = successes.length === 1;
    const failed = /^(The expected results for the events were not obtained\.|Test FAIL(?:ED|URE)?[!.]?)[ \t]*$/m.test(block);
    const failures = [...block.matchAll(/^Test FAIL(?:ED|URE)?[!.]?[ \t]*$/gm)];
    function artifact(pattern: RegExp): string | undefined {
      const matches = [...block.matchAll(pattern)];
      return matches.length === 1 && matches[0].index < end ? matches[0][1].trim() : undefined;
    }
    const detailed = artifact(/^Detailed report:[ \t]*(.*)$/gm);
    const actual = artifact(/^Actual events:[ \t]*(.*)$/gm);
    const invalidPair = runtime && (!expectedReport(runtime, root, file, detailed, 'result') ||
      !expectedReport(runtime, root, file, actual, 'events'));
    // A parse error also ends with Test FAIL and two artifact paths. Empty
    // SDK files are not evidence that an assertion ran or that it saw no events.
    const invalid = /^(?:Invalid conds file cannot be parsed:[^\r\n]*|Table list name: expected, but not found)[\t ]*\r?$/m.exec(block);
    if (seen.has(key) || invalidStart || !end || passed === failed || !detailed || !actual || invalidPair ||
        successes.length > 1 || failures.length > 1 ||
        (successes[0]?.index ?? 0) > end || (failures[0]?.index ?? 0) > end) {
      results.set(key, {
        status: 'error',
        output: block,
        error: 'SDK returned an incomplete, duplicate or ambiguous pipeline result.'
      });
    } else if (invalid) {
      invalidConditions = true;
      results.set(key, { status: 'error', output: block, error: invalid[0].trim() });
    } else {
      results.set(key, {
        status: passed ? 'passed' : 'failed',
        output: block,
        files: { detailedReportFilePath: detailed, actualEventsFilePath: actual }
      });
    }
    seen.add(key);
  }
  const cases = [...results.values()];
  const explicitFailure = invalidConditions || cases.some((item) => item.status === 'failed');
  const failedSection = subprocessExitCodes(output).some(code => code !== 0 && !(code === 1 && explicitFailure));
  const backendFailed = failedSection || (exitCode !== 0 && !(exitCode === 1 && explicitFailure));
  if (unexpected || conflicting || backendFailed) {
    for (const [key, item] of results) {
      results.set(key, {
        ...item,
        files: undefined,
        status: 'error',
        error: unexpected
          ? 'SDK executed a pipeline test outside the requested selection.'
          : conflicting ? 'SDK returned inconsistent pipeline test counts or ordinals.'
          : `SDK pipeline execution failed (exit code ${exitCode}).`
      });
    }
  }
  return results;
}
