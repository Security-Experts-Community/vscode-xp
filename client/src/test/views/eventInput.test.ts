import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import type { Configuration } from '../../models/configuration';
import { EvtxConverter } from '../../models/content/evtxConverter';
import { Enveloper } from '../../models/enveloper';
import { OperationCanceledException } from '../../models/operationCanceledException';
import { EventInput, prepareEventInput, wrapPastedEvents } from '../../views/correlationGraph/eventInput';

suite('Подготовка входных событий', () => {
  const config = {
    getMessage: (key: string) => key
  } as Configuration;

  let directory: string;
  let output: string;
  let cancellation: vscode.CancellationTokenSource;

  setup(async () => {
    directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-event-input-'));
    output = path.join(directory, 'events.jsonl');
    cancellation = new vscode.CancellationTokenSource();
  });

  teardown(async () => {
    cancellation.dispose();
    await fs.promises.rm(directory, { recursive: true, force: true });
  });

  async function prepare(input: EventInput) {
    await prepareEventInput(config, input, output, cancellation.token);
    const jsonl = await fs.promises.readFile(output, 'utf8');
    assert.ok(jsonl.endsWith('\n'));
    return jsonl
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
  }

  test('Запуск использует конверты из поля ввода и сохраняет правки пользователя', async () => {
    const ready = JSON.stringify({ body: 'ready', mime: 'text/plain', tag: 'original' });
    const text = wrapPastedEvents(config, ready + '\n{"body":"raw"}', 'application/json');
    const [existing, wrapped] = text.split('\n');
    assert.strictEqual(existing, ready);
    const event = JSON.parse(wrapped);
    assert.strictEqual(event.body, '{"body":"raw"}');
    assert.strictEqual(event.mime, 'application/json');
    assert.strictEqual(wrapPastedEvents(config, text, 'text/csv'), text);
    event.tag = 'edited';
    assert.deepStrictEqual(await prepare({ kind: 'text', text: JSON.stringify(event) }), [event]);
  });

  test('Сохраняет готовый конверт с пустым телом и оборачивает обычный JSON с полем body', async () => {
    const envelope = { body: '', mime: 'text/plain', tag: 'import' };
    const raw = { body: 'payload', value: 42 };
    const events = await prepare({
      kind: 'text',
      text: [JSON.stringify(envelope, null, 2), JSON.stringify(raw, null, 2)].join('\r\n'),
      mime: 'application/vnd.example+json'
    });

    assert.strictEqual(events.length, 2);
    assert.deepStrictEqual(events[0], envelope);
    assert.deepStrictEqual(JSON.parse(events[1].body), raw);
    assert.strictEqual(events[1].mime, 'application/vnd.example+json');
  });

  test('Сохраняет пробелы по краям вставки и строки с фигурными скобками', async () => {
    const lines = ['  first  ', '{', '  a plain log message', '}', '\tlast  '];
    const events = await prepare({ kind: 'text', text: lines.join('\r\n'), mime: 'text/plain' });
    assert.deepStrictEqual(
      events.map((event) => event.body),
      lines
    );
  });

  test('Сохраняет CSV во входе и разбирает прежний формат вставки из SIEM', async () => {
    const rows = ['"","second field"', '"medium","second field"'];
    const file = path.join(directory, 'input.csv');
    const text = rows.join('\r\n');
    await fs.promises.writeFile(file, text);
    const pasted = await prepare({ kind: 'text', text, mime: 'text/csv' });
    const imported = await prepare({ kind: 'files', paths: [file], mime: 'text/csv' });
    assert.deepStrictEqual(
      pasted.map((event) => event.body),
      rows
    );
    assert.deepStrictEqual(
      imported.map((event) => event.body),
      rows
    );

    const legacy = Enveloper.addEventsToEnvelope(rows, 'text/csv');
    assert.deepStrictEqual(
      legacy.map((event) => JSON.parse(event).body),
      ['second field', 'second field']
    );
  });

  test('Поддерживает вставку XML из Windows Event Viewer', async () => {
    const [event] = await prepare({
      kind: 'text',
      mime: 'application/x-pt-eventlog',
      text: `- <Event xmlns="http://schemas.microsoft.com/win/2004/08/events/event">
- <System>
  <EventID>42</EventID>
  <TimeCreated SystemTime="2026-01-02T03:04:05Z" />
  </System>
  </Event>`
    });

    assert.strictEqual(JSON.parse(event.body).Event.System.EventID, '42');
    assert.strictEqual(event.recv_time, '2026-01-02T03:04:05.000Z');
  });

  test('Читает файлы по строкам и сохраняет порядок, включая EVTX', async () => {
    const first = path.join(directory, 'input.custom');
    const evtx = path.join(directory, 'windows.EVTX');
    const last = path.join(directory, 'last.log');
    await fs.promises.writeFile(first, '\uFEFFfirst\r\n\r\nsecond');
    await fs.promises.writeFile(last, '  last  \n');

    const { ensureAvailable, convert } = EvtxConverter.prototype;
    let conversionDirectory: string;
    EvtxConverter.prototype.ensureAvailable = async () => {};
    EvtxConverter.prototype.convert = async (paths, outputDirectory, token) => {
      assert.deepStrictEqual(paths, [evtx]);
      assert.strictEqual(token, cancellation.token);
      assert.ok(outputDirectory.startsWith(directory + path.sep));
      conversionDirectory = outputDirectory;
      const converted = path.join(outputDirectory, 'converted.json');
      await fs.promises.writeFile(converted, '{"Event":{"System":{"EventID":"42"}}}\n');
      return [converted];
    };
    try {
      const events = await prepare({
        kind: 'files',
        paths: [first, evtx, last],
        mime: 'text/plain'
      });
      assert.deepStrictEqual(
        events.map((event) => event.body),
        ['first', 'second', '{"Event":{"System":{"EventID":"42"}}}', '  last  ']
      );
      assert.deepStrictEqual(
        events.map((event) => event.mime),
        ['text/plain', 'text/plain', 'application/x-pt-eventlog', 'text/plain']
      );
      assert.ok(!fs.existsSync(conversionDirectory));
    } finally {
      EvtxConverter.prototype.ensureAvailable = ensureAvailable;
      EvtxConverter.prototype.convert = convert;
    }
  });

  test('Принимает готовые конверты без указания MIME-типа', async () => {
    const file = path.join(directory, 'input.log');
    const envelope = { body: '', mime: 'text/plain; charset=utf-8' };
    await fs.promises.writeFile(file, '\uFEFF' + JSON.stringify(envelope) + '\r\n');
    assert.deepStrictEqual(await prepare({ kind: 'files', paths: [file] }), [envelope]);
  });

  test('Сообщает о пустом вводе, отсутствующем и неверном MIME-типе', async () => {
    const cases: [EventInput, string][] = [
      [{ kind: 'text', text: ' \r\n\t' }, 'NoEvents'],
      [{ kind: 'files', paths: [] }, 'NoEvents'],
      [{ kind: 'text', text: '{"body":"payload"}' }, 'MissingMime'],
      [{ kind: 'text', text: 'raw', mime: 'text plain' }, 'InvalidMime']
    ];
    for (const [input, key] of cases) {
      await assert.rejects(prepare(input), {
        message: 'View.EventInput.Message.' + key
      });
    }
    assert.deepStrictEqual(await fs.promises.readdir(directory), []);
  });

  test('Ошибка чтения после первого файла оставляет прежний выходной файл', async () => {
    const first = path.join(directory, 'first.log');
    await fs.promises.writeFile(first, 'first');
    await fs.promises.writeFile(output, 'previous output');
    await assert.rejects(
      prepare({
        kind: 'files',
        paths: [first, path.join(directory, 'missing')],
        mime: 'text/plain'
      }),
      { code: 'ENOENT' }
    );
    assert.strictEqual(await fs.promises.readFile(output, 'utf8'), 'previous output');
    assert.deepStrictEqual((await fs.promises.readdir(directory)).sort(), [
      'events.jsonl',
      'first.log'
    ]);
  });

  test('Отменённая подготовка не создаёт выходной файл', async () => {
    cancellation.cancel();
    await assert.rejects(
      prepare({ kind: 'text', text: 'event', mime: 'text/plain' }),
      OperationCanceledException
    );
    assert.deepStrictEqual(await fs.promises.readdir(directory), []);
  });

  test('Отмена во время чтения файла завершает подготовку и удаляет временные файлы', async () => {
    const file = path.join(directory, 'input.log');
    await fs.promises.writeFile(file, 'event');
    const token: vscode.CancellationToken = {
      get isCancellationRequested() {
        return cancellation.token.isCancellationRequested;
      },
      onCancellationRequested: (listener) => {
        const subscription = cancellation.token.onCancellationRequested(listener);
        queueMicrotask(() => cancellation.cancel());
        return subscription;
      }
    };
    await assert.rejects(
      prepareEventInput(
        config,
        { kind: 'files', paths: [file], mime: 'text/plain' },
        output,
        token
      ),
      OperationCanceledException
    );
    assert.deepStrictEqual(await fs.promises.readdir(directory), ['input.log']);
  });
});
