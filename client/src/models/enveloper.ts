import { v4 as uuidv4 } from 'uuid';
import * as xml2json_light from 'xml2json-light';
import * as fs from 'fs';
import * as os from 'os';
import * as readline from 'readline';
import * as vscode from 'vscode';
import { contentMutationMessage } from '../helpers/contentMutationMessages';

import { EventMimeType, TestHelper } from '../helpers/testHelper';
import { XpException } from './xpException';
import { StringHelper } from '../helpers/stringHelper';
import { Configuration } from './configuration';

export class Enveloper {
  constructor(private config: Configuration) {}
  /**
   * Оборачивает события без конверта в конверт с соответствующим mimeType и раскладывает их в одну строку.
   * @param rawEvents сырые события
   * @param mimeType тип конверта для не обернутых событий
   * @returns события без конверта обернуты в конверт и разложены в одну строку каждое
   */
  public addEnvelope(rawEvents: string, mimeType: EventMimeType): string[] {
    if (!rawEvents.trim()) {
      throw new XpException(
        this.config.getMessage('View.IntegrationTests.Message.NoRawEventsEnveloping')
      );
    }

    if (!mimeType) {
      throw new XpException('The MIME type of the event is not set. Add it and repeat the action');
    }

    const trimmed = rawEvents.trim();
    const prepared =
      mimeType === 'application/x-pt-eventlog' && Enveloper.isRawEventXml(trimmed)
        ? Enveloper.convertEventLogXmlRawEventsToJson(trimmed)
        : TestHelper.compressJsonRawEvents(trimmed);
    const compressedRawEvents = prepared.split(Enveloper.END_OF_LINE).filter((line) => line);
    if (!Enveloper.thereAreUnEnvelopedEvents(compressedRawEvents)) {
      throw new XpException(
        this.config.getMessage('View.IntegrationTests.Message.EnvelopeHasAlreadyAdded')
      );
    }

    // Добавляем каждому конверт
    const envelopedRawEvents = Enveloper.addEventsToEnvelope(compressedRawEvents, mimeType);
    return envelopedRawEvents;
  }

  public async streamEnvelopeForXmlEvents(
    rawEventsFilePath: string,
    envelopedEventsFilePath: string
  ): Promise<number> {
    if (!rawEventsFilePath) {
      throw new XpException(
        'No raw events have been added to the test. Add them and repeat the action'
      );
    }

    // Проверяем, если исходное событие в формате xml (EventViewer)
    return Enveloper.streamConvertXmlRawEventsToJson(rawEventsFilePath, envelopedEventsFilePath);
  }

  public static isRawEventXml(rawEvent: string): any {
    const xmlCheckRegExp = /<Event [\s\S]*?<\/Event>/gm;
    return xmlCheckRegExp.test(rawEvent);
  }

  public static isMimeType(value: string): boolean {
    return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i.test(value);
  }

  public static isEnvelopedEvent(rawEvents: string): boolean {
    return rawEvents.trim().split(Enveloper.END_OF_LINE).some(Enveloper.isEnvelopedLine);
  }

  private static isEnvelopedLine(line: string): boolean {
    try {
      const event = JSON.parse(line);
      return (
        typeof event?.body === 'string' &&
        typeof event.mime === 'string' &&
        event.mime.trim().length > 0
      );
    } catch {
      return false;
    }
  }

  public static thereAreUnEnvelopedEvents(rawEvents: string[]): boolean {
    return rawEvents.length === 0 || !rawEvents.every(Enveloper.isEnvelopedLine);
  }

  /**
   * Оборачивает сжатые сырые события в конверт.
   * @param compressedRawEvents список сырых событий в строке
   * @param mimeType тип событий
   * @returns массив сырых событий, в котором каждое событие обернуто в конверт заданного типа и начинается с новой строки
   */
  public static addEventsToEnvelope(compressedRawEvents: string[], mimeType: string): string[] {
    const envelopedEvents = [];

    for (const rawEvent of compressedRawEvents) {
      if (rawEvent === '') {
        continue;
      }

      if (this.isEnvelopedEvent(rawEvent)) {
        envelopedEvents.push(rawEvent);
        continue;
      }

      // При копировании группы событий из SIEM первой колонкой идет важность.
      const copiedEvent = rawEvent.match(/^"(?:medium)?","(.*?)"$/);
      envelopedEvents.push(this.wrapRawEvent(copiedEvent?.[1] ?? rawEvent, mimeType));
    }

    return envelopedEvents;
  }

  public static wrapRawEvent(rawEvent: string, mimeType: string): string {
    let time = new Date();
    try {
      const event = JSON.parse(rawEvent);
      const systemTime = new Date(event?.Event?.System?.TimeCreated?.SystemTime || '');
      if (!Number.isNaN(systemTime.getTime())) {
        time = systemTime;
      }
    } catch {
      // Для событий других форматов используем текущее время.
    }

    return JSON.stringify({
      body: rawEvent,
      recv_ipv4: '127.0.0.1',
      recv_time: time.toISOString(),
      task_id: '00000000-0000-0000-0000-000000000000',
      tag: 'vscode_xp',
      mime: mimeType,
      normalized: false,
      input_id: '00000000-0000-0000-0000-000000000000',
      type: 'raw',
      scope_id: '00000000-0000-0000-0000-000000000000',
      siem_id: '00000000-0000-0000-0000-000000000000',
      site_id: '00000000-0000-0000-0000-000000000000',
      tenant_id: '00000000-0000-0000-0000-000000000000',
      primary_siem_app_id: '00000000-0000-0000-0000-000000000000',
      origin_app_id: '00000000-0000-0000-0000-000000000000',
      uuid: uuidv4()
    });
  }

  public static convertEventLogXmlRawEventsToJson(xmlRawEvent: string): string {
    let xmlRawEventCorrected = xmlRawEvent
      .replace(/- <Event/gm, '<Event')
      .replace(/- <System>/gm, '<System>')
      .replace(/- <EventData>/gm, '<EventData>');
    const xmlEventsRegex = /<Event [\s\S]*?<\/Event>/g;

    const allXmlEvents = xmlRawEventCorrected.match(xmlEventsRegex);
    for (const xmlEvent of allXmlEvents) {
      // Результирующий json.
      const resultXmlRawEvent = this.convertSingleEventLogXmlRawEventToJson(xmlEvent);
      xmlRawEventCorrected = xmlRawEventCorrected.replace(xmlEvent, function () {
        return resultXmlRawEvent;
      });
    }
    return xmlRawEventCorrected;
  }

  public static convertSingleEventLogXmlRawEventToJson(xmlEvent: string): string {
    // TODO: make it smarter
    // Because of such constructions the transformation breaks down, I do a manual escape
    // <Data Name="TargetImage"><unknown process></Data>
    const encodedUnknownProcess = '&lt;unknown process&gt;';
    const unknownProcess = '<unknown process>';

    const escapedXml = StringHelper.safeReplace(xmlEvent, unknownProcess, encodedUnknownProcess);
    // escapedXml = StringHelper.safeReplace(escapedXml, `<Data Name=\\"RuleName\\" />`, "");

    const jsonEventObject = xml2json_light.xml2json(escapedXml);
    let jsonEventString = JSON.stringify(jsonEventObject);

    // Inverse conversion
    jsonEventString = StringHelper.safeReplace(
      jsonEventString,
      encodedUnknownProcess,
      unknownProcess
    );

    // Результирующий json.
    const resultJsonEvent = jsonEventString.replace(
      Enveloper.XML_EVENTLOG_ATTRIBUTE_REGEXP,
      Enveloper.X_PT_EVENTLOG_ATTRIBUTE
    );
    return resultJsonEvent;
  }

  public static async streamConvertXmlRawEventsToJson(
    xmlFilePath: string,
    envelopedJsonEventsFilePath: string
  ): Promise<number> {
    const xmlEvents = (await fs.promises.readFile(xmlFilePath)).toString();
    const xmlEventsRegex = /<Event [\s\S]*?<\/Event>/g;

    const allXmlEvents = xmlEvents.match(xmlEventsRegex);
    let eventsCounter = 0;
    for (const xmlEvent of allXmlEvents) {
      // Переводим в json-строку
      const jsonEventObject = xml2json_light.xml2json(xmlEvent);
      const jsonEventString = JSON.stringify(jsonEventObject);

      // Убираем артефакты, добавляем конверт и добавляем в файл
      const resultJsonRawEvent = jsonEventString.replace(
        Enveloper.XML_EVENTLOG_ATTRIBUTE_REGEXP,
        Enveloper.X_PT_EVENTLOG_ATTRIBUTE
      );
      const envelopedRawEvent = this.addEventsToEnvelope(
        [resultJsonRawEvent],
        'application/x-pt-eventlog'
      );
      await fs.promises.appendFile(envelopedJsonEventsFilePath, envelopedRawEvent[0] + os.EOL);

      eventsCounter++;
    }

    return eventsCounter;
  }

  /** Only converted EVTX is structured. Hand-entered text keeps the original MIME rules. */
  public static async visitConvertedEvents(
    file: string,
    token?: vscode.CancellationToken,
    accept?: (line: string) => Promise<void>
  ): Promise<number> {
    if (token?.isCancellationRequested) throw new vscode.CancellationError();
    const input = fs.createReadStream(file);
    const cancellation = token?.onCancellationRequested(() => input.destroy());
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let count = 0;
    let number = 0;
    let tail = '';
    function invalid(): XpException {
      return new XpException(contentMutationMessage(
        'Конвертер EVTX вернул некорректную запись в строке ' + (number || 1) + '.',
        'Invalid EVTX converter output on line ' + (number || 1) + '.'));
    }
    const visit = async (line: string) => {
      if (token?.isCancellationRequested) throw new vscode.CancellationError();
      number++;
      if (!line.trim()) return;
      let value: unknown;
      try { value = JSON.parse(line); } catch { throw invalid(); }
      if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length)
        throw invalid();
      if (accept) await accept(line);
      count++;
    };
    try {
      for await (const chunk of input) {
        let text: string;
        try { text = decoder.decode(chunk, { stream: true }); } catch { throw invalid(); }
        const lines = (tail + text).split('\n');
        tail = lines.pop() ?? '';
        for (const line of lines) await visit(line.endsWith('\r') ? line.slice(0,-1) : line);
      }
      if (token?.isCancellationRequested) throw new vscode.CancellationError();
      try { tail += decoder.decode(); } catch { throw invalid(); }
      if (tail) await visit(tail.endsWith('\r') ? tail.slice(0,-1) : tail);
      if (token?.isCancellationRequested) throw new vscode.CancellationError();
      if (!count) throw new XpException(contentMutationMessage(
        'В файле после конвертации EVTX нет записей.', 'EVTX conversion produced no records.'));
      return count;
    } catch (error) {
      if (token?.isCancellationRequested) throw new vscode.CancellationError();
      throw error;
    } finally {
      cancellation?.dispose();
      input.destroy();
    }
  }

  public static async streamEnvelopeJsonlEvents(
    jsonlFilePath: string,
    envelopedJsonEventsFilePath: string,
    encoding: BufferEncoding,
    cancellationToken?: vscode.CancellationToken,
    strict = cancellationToken !== undefined
  ): Promise<number> {
    if (strict) {
      return this.visitConvertedEvents(jsonlFilePath, cancellationToken, async (line) => {
        const [event] = this.addEventsToEnvelope([line], 'application/x-pt-eventlog');
        await fs.promises.appendFile(envelopedJsonEventsFilePath, event + os.EOL, encoding);
      });
    }
    const fileStream = fs.createReadStream(jsonlFilePath);
    const rl = readline.createInterface({
      input: fileStream,
      crlfDelay: Infinity
    });

    let eventsCounter = 0;
    for await (const jsonEvent of rl) {
      const envelopedRawEvent = this.addEventsToEnvelope([jsonEvent], 'application/x-pt-eventlog');
      await fs.promises.appendFile(
        envelopedJsonEventsFilePath,
        envelopedRawEvent[0] + os.EOL,
        encoding
      );

      eventsCounter++;
    }

    return eventsCounter;
  }

  // TODO: решить вопрос с визуализацией и кроссплатформенностью.
  public static XML_EVENTLOG_ATTRIBUTE_REGEXP = /_@ttribute/gm;
  public static X_PT_EVENTLOG_ATTRIBUTE = 'text';

  public static END_OF_LINE = '\n';
}
