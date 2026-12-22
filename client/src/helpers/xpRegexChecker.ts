import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Configuration } from '../models/configuration';
import { extractJsonObjects } from './siemj2EventsParser';

export interface XpRegexCheckResult {
  pattern: string;
  valid: boolean;
  /** Missing means a valid pattern did not match the supplied sample. An empty match is ''. */
  match?: string;
  error?: string;
}

export const XP_REGEX_CHECK_LIMITS = Object.freeze({
  patterns: 1000,
  patternLength: 16384,
  sampleLength: 8192,
  timeoutMs: 30000
});

const PROBE_RULE = `event Probe:
    filter { datafield1 != null }
rule XP_Regex_Probe: Probe
    on Probe {
        $datafield1 = datafield1
        $datafield2 = regex(datafield2, datafield1, 0)
        $datafield3 = datafield3
        $datafield4 = if regex(datafield2, datafield1, 0) != null then "matched" else "unmatched" endif
        $datafield5 = regex("XP regex validation", datafield1, 0)
    }
emit { $correlation_type = "event" }
`;

/**
 * Execute the real XP regex engine, rather than JavaScript RegExp or compile-only validation.
 * Infrastructure failures reject; only confirmed engine regex failures mark a pattern invalid.
 */
export async function checkXpRegex(
  config: Configuration,
  patterns: string[],
  sample: string,
  cancellationToken?: vscode.CancellationToken
): Promise<XpRegexCheckResult[]> {
  const message = (key: string, ...args: (string | number)[]) => config.getMessage(`View.TableList.${key}`, ...args);
  if (!Array.isArray(patterns) || patterns.some(pattern => typeof pattern !== 'string')) {
    throw new Error(message('RegexInputType'));
  }
  if (patterns.length > XP_REGEX_CHECK_LIMITS.patterns) {
    throw new Error(message('RegexPatternLimit', XP_REGEX_CHECK_LIMITS.patterns));
  }
  if (patterns.some(pattern => pattern.length > XP_REGEX_CHECK_LIMITS.patternLength)) {
    throw new Error(message('RegexPatternLength', XP_REGEX_CHECK_LIMITS.patternLength));
  }
  if (typeof sample !== 'string' || sample.length > XP_REGEX_CHECK_LIMITS.sampleLength) {
    throw new Error(message('RegexSampleLength', XP_REGEX_CHECK_LIMITS.sampleLength));
  }
  if (cancellationToken?.isCancellationRequested) throw new vscode.CancellationError();
  if (!patterns.length) return [];

  const parent = path.resolve(config.getRuntimeDirectories().runs, 'regex-check');
  const directory = path.resolve(config.getRandTmpSubDirectoryPath('regex-check'));
  // Cleanup is only allowed for the exact new child directory owned by this invocation.
  if (path.dirname(directory) !== parent || directory === parent) {
    throw new Error(message('RegexUnsafePath'));
  }
  let owned = false;
  let timedOut = false;
  const cancellation = new vscode.CancellationTokenSource();
  const parentCancellation = cancellationToken?.onCancellationRequested(() => cancellation.cancel());
  if (cancellationToken?.isCancellationRequested) cancellation.cancel();
  const timer = setTimeout(() => { timedOut = true; cancellation.cancel(); }, XP_REGEX_CHECK_LIMITS.timeoutMs);
  const checkCancellation = () => {
    if (timedOut) throw new Error(message('RegexTimeout'));
    if (cancellation.token.isCancellationRequested) throw new vscode.CancellationError();
  };
  try {
    await fs.promises.mkdir(parent, { recursive: true });
    await fs.promises.mkdir(directory);
    owned = true;
    const formula = path.join(directory, 'regex-probe.co');
    await fs.promises.writeFile(formula, PROBE_RULE, 'utf8');
    const runner = config.getToolRunner();
    const evtTests = config.getEvtTestsFullPath();
    const docker = config.shouldUseDockerToolRunner?.() ?? false;
    const taxonomy = docker ? config.getTaxonomyFullPath().replace(/\\/g, '/') : config.getTaxonomyFullPath();
    const sdkRoot = docker ? path.posix.dirname(path.posix.dirname(evtTests.replace(/\\/g, '/'))) :
      config.getSiemSdkDirectoryPath();
    let batchNumber = 0;
    const results = new Map<string, XpRegexCheckResult>();

    const runBatch = async (batch: string[]): Promise<void> => {
      checkCancellation();
      const test = path.join(directory, `regex-${batchNumber++}.tc`);
      const events = batch.map((pattern, index) => JSON.stringify({
        datafield1: pattern, datafield2: sample, datafield3: String(index),
        time: '2025-01-15T00:00:00Z', recv_time: '2025-01-15T00:00:00Z'
      }));
      await fs.promises.writeFile(test, 'expect any {}\n' + events.join('\n') + '\n', 'utf8');
      const execution = await runner.runTool(evtTests,
        ['run', 'correlate', formula, '-c', test, '-t', taxonomy], {
          cwd: directory,
          encoding: 'utf-8',
          cancellationToken: cancellation.token,
          env: { PTSIEM_SDK_ROOT: sdkRoot, TEMP: directory, TMP: directory, TMPDIR: directory }
        });
      checkCancellation();
      if (execution.isInterrupted) throw new vscode.CancellationError();
      const output = execution.output || '';
      let status = output;
      for (const event of extractJsonObjects(output, undefined, true)) status = status.replace(event, '');
      const errorLines = status.split(/\r?\n/).filter(line => /\b(?:ERROR|FATAL)\b/.test(line));
      const regexErrors = errorLines.filter(line => /\bengine\.regex\b/.test(line));
      const otherErrors = errorLines.filter(line => !/\bengine\.regex\b/.test(line));
      if (otherErrors.length) throw new Error(message('RegexSdkError', otherErrors[0].slice(0, 2000)));
      // evt-tests can print SUCCESS and exit 0 even when regex() failed at runtime.
      if (regexErrors.length) {
        if (batch.length === 1) {
          results.set(batch[0], { pattern: batch[0], valid: false, error: regexErrors[0].slice(0, 2000) });
        } else {
          const middle = Math.floor(batch.length / 2);
          await runBatch(batch.slice(0, middle));
          await runBatch(batch.slice(middle));
        }
        return;
      }
      if (execution.exitCode !== 0 || !/^\s*SUCCESS!\s*$/m.test(status)) {
        throw new Error(message('RegexSdkExit', execution.exitCode));
      }
      const marker = /^\s*Got (?:these )?results:\s*\r?$/im.exec(output);
      if (!marker) throw new Error(message('RegexNoActual'));
      const actual = extractJsonObjects(output.slice(marker.index + marker[0].length)).map(text => JSON.parse(text));
      const seen = new Set<number>();
      for (const event of actual) {
        const index = Number(event.datafield3);
        if (event.correlation_name !== 'XP_Regex_Probe' || !Number.isInteger(index) ||
          index < 0 || index >= batch.length || seen.has(index) || event.datafield1 !== batch[index]) {
          throw new Error(message('RegexInconsistent'));
        }
        seen.add(index);
        const result: XpRegexCheckResult = { pattern: batch[index], valid: true };
        if (typeof event.datafield2 === 'string') result.match = event.datafield2;
        else if (event.datafield4 === 'matched') result.match = '';
        results.set(result.pattern, result);
      }
      if (seen.size !== batch.length) throw new Error(message('RegexIncomplete'));
    };
    await runBatch([...new Set(patterns)]);
    return patterns.map(pattern => ({ ...results.get(pattern) }));
  } finally {
    clearTimeout(timer);
    parentCancellation?.dispose();
    cancellation.dispose();
    if (owned) await fs.promises.rm(directory, { recursive: true, force: true });
  }
}
