import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { RuleBaseItem } from '../content/ruleBaseItem';
import type { IntegrationTestRunSnapshot } from './integrationTest';
import { XpException } from '../xpException';
import { fingerprintRawEvents } from '../../helpers/normalizationCache';
import { hasLosslessJsonNumbers } from '../../helpers/jsonNumberSafety';
import { TestScenario } from '../../helpers/testScenario';
import { runWithConcurrency } from '../../helpers/runWithConcurrency';

const canonical = (file: string) => process.platform === 'win32'
  ? path.resolve(file).toLowerCase() : path.resolve(file);
const hash = (value: string | Buffer) => crypto.createHash('sha256').update(value).digest('hex');
const signature = (stat: fs.Stats) =>
  [stat.size, stat.mtimeMs, stat.ctimeMs, stat.dev, stat.ino].join(':');

export function fingerprintIntegrationRawInput(text: string): string {
  // The historical model fingerprint uses JSON.parse. Do not let that make two
  // distinct, overprecision integer literals compare equal before an SDK run.
  return hasLosslessJsonNumbers(text) ? fingerprintRawEvents(text)
    : hash(text.replace(/\r\n/g, '\n').trim());
}

async function stableFile(file: string): Promise<{ text: string; identity: string }> {
  const before = await fs.promises.lstat(file);
  if (!before.isFile() || before.isSymbolicLink())
    throw new XpException(`Integration input is not a regular file: ${file}`);
  const bytes = await fs.promises.readFile(file);
  const after = await fs.promises.lstat(file);
  if (signature(before) !== signature(after) || bytes.length !== after.size)
    throw new XpException(`Integration input changed while being read: ${file}`);
  return { text: bytes.toString('utf8'), identity: signature(after) + ':' + hash(bytes) };
}

/**
 * Owner-only pre/post SDK fence. Paths and test numbers come from the frozen run
 * snapshots, never the current mutable UI model. Missing/extra tests are errors.
 * The returned identity retains exact bytes and change metadata, including ABA.
 */
export async function captureIntegrationInputDiskSnapshot(
  rule: RuleBaseItem,
  snapshots: readonly IntegrationTestRunSnapshot[],
  options: { allowUnselectedCases?: boolean; ignoreExpectation?: boolean } = {}
): Promise<string> {
  if (!snapshots.length) throw new XpException('Integration input snapshot has no tests');
  const directory = snapshots[0].ruleDirectoryPath;
  if (!directory || canonical(rule.getDirectoryPath()) !== canonical(directory) || snapshots.some(snapshot =>
    canonical(snapshot.ruleDirectoryPath) !== canonical(directory) || !Number.isSafeInteger(snapshot.number) || snapshot.number < 1))
    throw new XpException('Integration test owner changed after the run snapshot');
  const numbers = snapshots.map(snapshot => snapshot.number).sort((a, b) => a - b);
  if (new Set(numbers).size !== numbers.length)
    throw new XpException('Integration input snapshot contains duplicate test numbers');
  const testsDirectory = path.join(directory, 'tests');
  const inventory = async (): Promise<string> => {
    const entries = await fs.promises.readdir(testsDirectory);
    const names = entries.filter(name => /^test_conds_\d+\.tc$/.test(name)).sort();
    const expected = numbers.map(number => `test_conds_${number}.tc`).sort();
    if (options.allowUnselectedCases
      ? expected.some(name => !names.includes(name))
      : JSON.stringify(names) !== JSON.stringify(expected))
      throw new XpException('Integration test files changed after the run snapshot');
    return JSON.stringify(options.allowUnselectedCases ? expected : names);
  };
  try {
    const files = await inventory();
    const models = snapshots.map(snapshot => {
      if (!snapshot.test.matchesRunSnapshot(snapshot, snapshot.contentRevision))
        throw new XpException(`Integration test model changed: ${snapshot.number}`);
      return { snapshot, raw: snapshot.test.getRawEvents(), code: snapshot.test.getTestCode() };
    });
    const rows = new Array<string>(models.length);
    await runWithConcurrency(models.map((model, index) => ({ model, index })), 8, async ({ model, index }) => {
      const { snapshot } = model;
      const rawPath = path.join(snapshot.ruleDirectoryPath, 'tests', `raw_events_${snapshot.number}.json`);
      const codePath = path.join(snapshot.ruleDirectoryPath, 'tests', `test_conds_${snapshot.number}.tc`);
      const raw = await stableFile(rawPath);
      const code = await stableFile(codePath);
      // JSON layout/key ordering and CRLF are not a different test. In contrast,
      // table contents, cardinality, unknown directives and comments stay visible.
      if (fingerprintIntegrationRawInput(raw.text) !== fingerprintIntegrationRawInput(model.raw) ||
          (options.ignoreExpectation
            ? TestScenario.canonicalInputs(code.text) !== TestScenario.canonicalInputs(model.code)
            : !TestScenario.matchesSavedRunSource(code.text, model.code)))
        throw new XpException(`Saved integration inputs do not match test ${snapshot.number}; save or reload the tests`);
      rows[index] = JSON.stringify([snapshot.number, canonical(rawPath), raw.identity, canonical(codePath), code.identity]);
    });
    if (files !== await inventory() || models.some(({ snapshot }) =>
      !snapshot.test.matchesRunSnapshot(snapshot, snapshot.contentRevision)))
      throw new XpException('Integration inputs changed while their disk snapshot was captured');
    return hash(JSON.stringify([canonical(directory), files, rows.sort()]));
  } catch (error) {
    if (error instanceof XpException) throw error;
    throw new XpException(`Integration inputs cannot be verified: ${directory}`, error as Error);
  }
}
