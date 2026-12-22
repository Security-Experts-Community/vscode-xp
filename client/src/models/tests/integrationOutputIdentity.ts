import * as crypto from 'crypto';
import * as fs from 'fs';
import * as vscode from 'vscode';
import type { Configuration } from '../configuration';
import type { IResultTestFiles } from '../../helpers/regExpHelper';
import { XpException } from '../xpException';

type OutputReader = Pick<Configuration, 'readTextFile' | 'shouldUseDockerToolRunner' | 'isDockerContainerPath'>;
type Signature = { whole: string; prefix: string; truncated: boolean };
const traceBytes = 1024 * 1024;
export type SourceProbe = () => Promise<boolean>;
const inputs = new WeakMap<IResultTestFiles, SourceProbe>();
/** A revision can lag a disk edit. Recompute the exact source scope that produced the output. */
export async function integrationSourcesMatch(pair: IResultTestFiles | undefined): Promise<boolean> {
  const probe = pair && inputs.get(pair);
  if (!probe) return true;
  try { return await probe(); } catch { return false; }
}

const identities = new WeakMap<IResultTestFiles, Map<string, Signature>>();
const digest = (value: string | Buffer) => crypto.createHash('sha256').update(value).digest('hex');
const fromText = (text: string): Signature => {
  const bytes = Buffer.from(text);
  const whole = digest(bytes);
  const truncated = bytes.length > traceBytes;
  return { whole, prefix: truncated ? digest(bytes.subarray(0, traceBytes)) : whole, truncated };
};

async function inspect(file: string, config: OutputReader): Promise<Signature> {
  if (config.shouldUseDockerToolRunner?.() && config.isDockerContainerPath?.(file))
    return fromText(await config.readTextFile(file));
  const stream = fs.createReadStream(file);
  const hash = crypto.createHash('sha256'), prefix = crypto.createHash('sha256');
  let length = 0;
  for await (const chunk of stream) {
    hash.update(chunk);
    if (length < traceBytes) prefix.update(chunk.subarray(0, traceBytes - length));
    length += chunk.length;
  }
  return { whole: hash.digest('hex'), prefix: prefix.digest('hex'), truncated: length > traceBytes };
}

/** Bind the exact pair returned for each case before waiting for source verification or another run. */
export async function bindIntegrationOutputs(config: OutputReader, outputs: readonly IResultTestFiles[], fresh?: SourceProbe): Promise<void> {
  let index = 0;
  const worker = async () => {
    while (index < outputs.length) {
      const pair = outputs[index++];
      if (!pair || identities.has(pair)) continue;
      const files = new Map<string, Signature>();
      identities.set(pair, files);
      if (fresh) inputs.set(pair, fresh);
      for (const file of [pair.actualEventsFilePath, pair.detailedReportFilePath]) {
        if (!file || files.has(file)) continue;
        try { files.set(file, await inspect(file, config)); }
        catch { /* Missing evidence does not erase the SDK status. A later file cannot replace it. */ }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, outputs.length) }, worker));
}

/** Restored data has a trusted source in the results store. Do not trust a reread of the scratch copy. */
export function bindRestoredOutputs(pair: IResultTestFiles, events: string, report: string, fresh?: SourceProbe): void {
  if (fresh) inputs.set(pair, fresh);
  identities.set(pair, new Map([
    [pair.actualEventsFilePath, fromText(events)], [pair.detailedReportFilePath, fromText(report)]
  ]));
}

function stale(): XpException {
  return new XpException(vscode.env?.language?.startsWith('ru')
    ? 'Файл результата изменился или недоступен. Повторите интеграционный тест.'
    : 'The result file changed or is unavailable. Run the integration test again.');
}

export async function readIntegrationOutput(pair: IResultTestFiles | undefined, file: string,
  config?: Pick<Configuration, 'readTextFile'>): Promise<string> {
  const files = pair && identities.get(pair);
  const signature = files?.get(file);
  if (files && !signature) throw stale();
  let text: string;
  try { text = config ? await config.readTextFile(file) : await fs.promises.readFile(file, 'utf8'); }
  catch (error) { if (files) throw stale(); throw error; }
  // Check precisely the text passed to the parser. Never check one read and parse a later one.
  if (signature && digest(text) !== signature.whole) throw stale();
  return text;
}

export function matchesReportPrefix(pair: IResultTestFiles, file: string, buffer: Buffer): boolean {
  const files = pair && identities.get(pair);
  if (!files) return true;
  const expected = files.get(file);
  return !!expected && expected.truncated === (buffer.length > traceBytes) &&
    expected.prefix === digest(buffer.subarray(0, traceBytes));
}
