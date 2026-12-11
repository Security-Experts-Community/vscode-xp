import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { pipeline } from 'stream/promises';
import type { CancellationToken } from 'vscode';

import type { Configuration } from '../../models/configuration';
import { EvtxConverter } from '../../models/content/evtxConverter';
import { Enveloper } from '../../models/enveloper';
import { OperationCanceledException } from '../../models/operationCanceledException';
import { XpException } from '../../models/xpException';

export type EventInput =
  | { kind: 'text'; text: string; mime?: string }
  | { kind: 'files'; paths: string[]; mime?: string };

export async function prepareEventInput(
  config: Configuration,
  input: EventInput,
  rawEventsFilePath: string,
  cancellationToken: CancellationToken
): Promise<void> {
  const throwIfCanceled = () => {
    if (cancellationToken.isCancellationRequested) {
      throw new OperationCanceledException(config.getMessage('OperationWasAbortedByUser'));
    }
  };

  throwIfCanceled();
  const mime = input.mime?.trim();
  if (mime && !Enveloper.isMimeType(mime)) {
    throw new XpException(config.getMessage('View.EventInput.Message.InvalidMime', mime));
  }

  const temporaryDirectory = await fs.promises.mkdtemp(
    path.join(path.dirname(rawEventsFilePath), '.event-input-')
  );
  const temporaryEventsFilePath = path.join(temporaryDirectory, 'events.jsonl');
  try {
    await pipeline(events(), fs.createWriteStream(temporaryEventsFilePath));
    throwIfCanceled();
    await fs.promises.rename(temporaryEventsFilePath, rawEventsFilePath);
  } catch (error) {
    throwIfCanceled();
    throw error;
  } finally {
    await fs.promises.rm(temporaryDirectory, { recursive: true, force: true });
  }

  async function* events(): AsyncGenerator<string> {
    let eventsCount = 0;
    for await (const event of inputEvents()) {
      if (!event.line.trim()) {
        continue;
      }

      eventsCount++;
      yield envelopeLine(config, event.line, event.mime) + '\n';
    }

    if (eventsCount === 0) {
      throw new XpException(config.getMessage('View.EventInput.Message.NoEvents'));
    }
  }

  async function* inputEvents(): AsyncGenerator<{
    line: string;
    mime: string | undefined;
  }> {
    if (input.kind === 'text') {
      throwIfCanceled();
      for (const line of splitPastedEvents(input.text, mime)) {
        throwIfCanceled();
        yield { line, mime };
      }
      return;
    }

    let converter: EvtxConverter | undefined;
    for (const [index, filePath] of input.paths.entries()) {
      throwIfCanceled();
      if (!EvtxConverter.isEvtxFile(filePath)) {
        for await (const line of readLines(filePath, cancellationToken)) {
          yield { line, mime };
        }
        continue;
      }

      if (!converter) {
        converter = new EvtxConverter(config);
        await converter.ensureAvailable();
      }
      throwIfCanceled();

      const conversionDirectory = path.join(temporaryDirectory, String(index));
      await fs.promises.mkdir(conversionDirectory);
      const [convertedFilePath] = await converter.convert(
        [filePath],
        conversionDirectory,
        cancellationToken
      );
      throwIfCanceled();
      if (!convertedFilePath) {
        throw new XpException(
          config.getMessage('View.EventInput.Message.EvtxConversionFailed', filePath)
        );
      }
      for await (const line of readLines(convertedFilePath, cancellationToken)) {
        yield { line, mime: EvtxConverter.EVENTS_MIME };
      }
    }
  }
}

function envelopeLine(config: Configuration, line: string, mime?: string): string {
  if (Enveloper.isEnvelopedEvent(line)) {
    return line;
  }
  if (!mime) {
    throw new XpException(config.getMessage('View.EventInput.Message.MissingMime'));
  }
  return Enveloper.wrapRawEvent(line, mime);
}

export function wrapPastedEvents(config: Configuration, text: string, mime: string): string {
  const lines = splitPastedEvents(text, mime).filter((line) => line.trim());
  if (!lines.length) {
    throw new XpException(config.getMessage('View.EventInput.Message.NoEvents'));
  }
  return lines.map((line) => envelopeLine(config, line, mime)).join('\n');
}

function splitPastedEvents(text: string, mime: string | undefined): string[] {
  let prepared = text.replace(/^\uFEFF/, '');
  if (mime?.toLowerCase() === EvtxConverter.EVENTS_MIME) {
    prepared = prepared.replace(/^[\t ]*(?:- )?<Event [\s\S]*?<\/Event>/gm, (xml) =>
      Enveloper.convertEventLogXmlRawEventsToJson(xml.trimStart())
    );
  }

  prepared = prepared.replace(/^[\t ]*\{[\t ]*\r?\n[\s\S]*?^\}[\t ]*(?=\r?$)/gm, (block) => {
    try {
      return JSON.stringify(JSON.parse(block));
    } catch {
      return block;
    }
  });

  return prepared.split(/\r?\n/);
}

async function* readLines(
  filePath: string,
  cancellationToken: CancellationToken
): AsyncGenerator<string> {
  const controller = new AbortController();
  const stream = fs.createReadStream(filePath, { encoding: 'utf8', signal: controller.signal });
  const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const cancellation = cancellationToken.onCancellationRequested(() => controller.abort());
  try {
    let firstLine = true;
    for await (const line of reader) {
      if (cancellationToken.isCancellationRequested) {
        return;
      }
      yield firstLine ? line.replace(/^\uFEFF/, '') : line;
      firstLine = false;
    }
  } finally {
    cancellation.dispose();
    reader.close();
    stream.destroy();
  }
}
