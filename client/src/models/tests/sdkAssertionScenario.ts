import * as fs from 'fs';
import * as path from 'path';
import { TestScenario } from '../../helpers/testScenario';
import { parseLosslessJson, isLosslessJsonObject, stringifyLosslessJson } from '../../helpers/losslessJson';
import { preserveJsonExpectationLayout } from '../../helpers/jsonExpectationLayout';
import { createPrivateTempDirectory } from '../../helpers/privateTempDirectory';

/** Execution copy only: never rewrite inputs, table assertions, counts or numeric tokens. */
export function sdkAssertionScenario(source: string): string {
  const bom = source.startsWith('\uFEFF') ? 1 : 0;
  let scenario: TestScenario;
  try { scenario = new TestScenario(source.slice(bom)); }
  catch { return source; } // Malformed source remains the SDK's error to diagnose.
  const edits: { start: number; end: number; text: string }[] = [];
  for (const directive of scenario.directives) {
    if (directive.kind !== 'expectation' || directive.cardinality === 'table_list' ||
        directive.jsonStart === undefined) continue;
    const start = directive.jsonStart + bom, end = directive.jsonEnd + bom;
    const json = source.slice(start, end);
    let value: unknown;
    try { value = parseLosslessJson(json); }
    catch { return source; } // Preserve scenarios using SDK-only syntax without partial rewrites.
    if (!isLosslessJsonObject(value) || !Object.prototype.hasOwnProperty.call(value, '_rule')) continue;
    delete value._rule;
    try { edits.push({ start, end, text: preserveJsonExpectationLayout(json, stringifyLosslessJson(value)) }); }
    catch { return source; } // Ambiguous/unsupported layouts must not partially weaken a scenario.
  }
  for (const edit of edits.reverse()) source = source.slice(0, edit.start) + edit.text + source.slice(edit.end);
  return source;
}

/** One exclusively owned SDK input lives exactly as long as the awaited process action. */
export async function withSdkAssertionScenario<T>(sourcePath: string, tempParent: string,
  action: (scenarioPath: string) => Promise<T>): Promise<T> {
  const bytes = await fs.promises.readFile(sourcePath), source = bytes.toString('utf8');
  // Do not transcode an unknown input encoding while trying to ignore service metadata.
  const sanitized = Buffer.from(source, 'utf8').equals(bytes) ? sdkAssertionScenario(source) : source;
  if (sanitized === source) return action(sourcePath);
  const parent = path.resolve(tempParent);
  await fs.promises.mkdir(parent, { recursive: true });
  const directory = await createPrivateTempDirectory(path.join(parent, 'assert-'));
  if (path.dirname(path.resolve(directory)) !== parent) throw new Error('SDK assertion temporary directory escaped its owner');
  let failed = false;
  try {
    const file = path.join(directory, path.basename(sourcePath));
    await fs.promises.writeFile(file, sanitized, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    return await action(file);
  } catch (error) { failed = true; throw error; }
  finally {
    try { await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
    catch (error) { if (!failed) throw error; } // Cleanup cannot replace the original execution failure.
  }
}
