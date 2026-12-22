import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Configuration } from '../configuration';
import { ProducerCapture, conflictHash } from './conflictPlan';
import { diagnosticOutputDirectory, ensureDiagnosticOutput, isWithinDirectory } from './diagnosticsConfiguration';
import { diagnosticFileHash } from './diagnosticFileHash';

export interface DiagnosticsBaseline {
  version: 1;
  root: string;
  sdkHash: string;
  created: string;
  captures: ProducerCapture[];
}

export async function sdkFingerprint(config: Configuration, token?: vscode.CancellationToken): Promise<string> {
  if (token?.isCancellationRequested) throw new vscode.CancellationError();
  const files = [
    config.getTaxonomyFullPath(),
    config.getAppendixFullPath(),
    config.getEvtTestsFullPath()
  ];
  const parts = [
    config.getKbtBaseDirectory(),
    config.getCurrentSIEMJVersion(),
    config.getToolExecutionMode(),
    String(config.useAppendixInUnitTests?.() ?? true)
  ];
  for (const directory of [
    path.join(config.getSiemSdkDirectoryPath(), 'cli'),
    config.getBuildToolsDirectoryFullPath()
  ]) {
    if (token?.isCancellationRequested) throw new vscode.CancellationError();
    for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
      if (entry.isFile() && !/\.(pdb|log|txt|md)$/i.test(entry.name))
        files.push(path.join(directory, entry.name));
    }
  }
  for (const file of [...new Set(files)].sort()) parts.push(file, await diagnosticFileHash(file, token));
  return conflictHash(JSON.stringify(parts));
}

export function baselineFile(config: Configuration, root: string): string {
  // Use the workspace output without a per-run SDK scratch segment.
  const output = diagnosticOutputDirectory(config, root, 'diagnostic-baselines');
  if (isWithinDirectory(root, output))
    throw new Error('Baseline storage must be outside the repository.');
  return path.join(output, conflictHash(path.resolve(root).toLowerCase()) + '.json');
}

export async function readBaseline(
  config: Configuration,
  root: string
): Promise<DiagnosticsBaseline | undefined> {
  try {
    const value = JSON.parse(
      await fs.promises.readFile(baselineFile(config, root), 'utf8')
    ) as DiagnosticsBaseline;
    if (
      value.version !== 1 ||
      path.resolve(value.root).toLowerCase() !== path.resolve(root).toLowerCase() ||
      !Array.isArray(value.captures) ||
      typeof value.sdkHash !== 'string'
    )
      throw new Error('Invalid diagnostics baseline.');
    if (
      value.captures.some(
        (capture) =>
          !isWithinDirectory(root, capture.producerPath) ||
          !isWithinDirectory(root, capture.samplePath) ||
          !Array.isArray(capture.events) ||
          !capture.inputHash
      )
    )
      throw new Error('Invalid producer provenance in baseline.');
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function writeBaseline(
  config: Configuration,
  value: DiagnosticsBaseline
): Promise<string> {
  const file = baselineFile(config, value.root);
  ensureDiagnosticOutput(value.root, path.dirname(file));
  const actualOutput = await fs.promises.realpath(path.dirname(file));
  const actualRoot = await fs.promises.realpath(value.root);
  if (
    isWithinDirectory(actualRoot, actualOutput) ||
    path.resolve(actualOutput).toLowerCase() !== path.dirname(file).toLowerCase()
  )
    throw new Error('Baseline output traverses a link or aliases the repository.');
  const temporary = file + '.' + process.pid + '.tmp';
  try {
    await fs.promises.writeFile(temporary, JSON.stringify(value, null, 2), { flag: 'wx' });
    await fs.promises.rename(temporary, file);
  } finally {
    await fs.promises.rm(temporary, { force: true });
  }
  return file;
}
