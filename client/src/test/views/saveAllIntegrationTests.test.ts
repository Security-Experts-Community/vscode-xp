import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { DialogHelper } from '../../helpers/dialogHelper';
import { TestHelper } from '../../helpers/testHelper';
import { Configuration } from '../../models/configuration';
import { Correlation } from '../../models/content/correlation';
import { TestStatus } from '../../models/tests/testStatus';
import { SaveAllCommand } from '../../views/integrationTests/command/saveAllCommand';

suite('Сохранение перед запуском интеграционных тестов', () => {
  const originalCode =
    '# Тест\r\ntable_list {"List": [{"key": 1}]}\r\n' +
    'expect 1 {"z": "a  b",  "a": [1, 2]}\r\nexpect not {"id": "other"}\r\n';
  const originalRaw = '{"body": "a  b"}\r\n{"body": "other"}\r\n';
  const timestamp = new Date('2020-01-01T00:00:00Z');
  const showInfo = DialogHelper.showInfo;
  let directory: string;
  let rule: Correlation;
  let codePath: string;
  let rawPath: string;

  setup(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-save-tests-'));
    rule = new Correlation('Example', directory);
    const test = rule.createIntegrationTest();
    codePath = test.getTestCodeFilePath();
    rawPath = test.getRawEventsFilePath();
    fs.mkdirSync(path.dirname(codePath), { recursive: true });
    fs.writeFileSync(codePath, originalCode);
    fs.writeFileSync(rawPath, originalRaw);
    fs.utimesSync(codePath, timestamp, timestamp);
    fs.utimesSync(rawPath, timestamp, timestamp);
    rule.reloadIntegrationTests();
    rule.getIntegrationTests()[0].setStatus(TestStatus.Success);
    DialogHelper.showInfo = async () => undefined;
  });

  teardown(() => {
    DialogHelper.showInfo = showInfo;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function editorValues() {
    return {
      testCode: TestHelper.formatTestCodeAndEvents(originalCode).replace(/\r\n/g, '\n'),
      rawEvents: originalRaw.replace(/\r\n/g, '\n')
    };
  }

  async function save(...tests: ReturnType<typeof editorValues>[]) {
    const config = { getMessage: (key: string) => key } as Configuration;
    return new SaveAllCommand({
      config,
      rule,
      testNumber: 1,
      tests,
      skipUnchanged: true
    }).execute();
  }

  function assertUnchanged(file: string, original: string) {
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.equal(fs.statSync(file).mtimeMs, timestamp.getTime());
  }

  test('Повторный запуск сохраняет порядок полей, пробелы, CRLF и время изменения', async () => {
    rule.saveIntegrationTests = async () => assert.fail('Вызвано сохранение без изменений');
    assert.equal(await save(editorValues()), false);
    assert.equal(await save(editorValues()), false);
    assertUnchanged(codePath, originalCode);
    assertUnchanged(rawPath, originalRaw);
    assert.equal(rule.getIntegrationTests()[0].getStatus(), TestStatus.Success);
  });

  test('Изменение только отступов JSON не требует записи', async () => {
    const test = editorValues();
    test.testCode = test.testCode.replace(/^    /gm, '  ');
    assert.equal(await save(test), false);
    assertUnchanged(codePath, originalCode);
  });

  test('Изменение пробела внутри значения записывает только условие', async () => {
    const test = editorValues();
    test.testCode = test.testCode.replace('a  b', 'a b');
    assert.equal(await save(test), true);
    assert.match(fs.readFileSync(codePath, 'utf8'), /"z":"a b"/);
    assertUnchanged(rawPath, originalRaw);
    assert.equal(rule.getIntegrationTests()[0].getStatus(), TestStatus.Unknown);
  });

  test('Изменение сырого события не переформатирует условие', async () => {
    const test = editorValues();
    test.rawEvents = test.rawEvents.replace('a  b', 'a b');
    await save(test);
    assert.equal(fs.readFileSync(rawPath, 'utf8'), test.rawEvents.replace(/\n/g, os.EOL));
    assertUnchanged(codePath, originalCode);
  });

  test('Ошибка в условии отменяет сохранение сырых событий', async () => {
    await assert.rejects(
      save({ rawEvents: 'changed', testCode: 'expect 1 {\n  "id":\n}' }),
      /InvalidJsonInTestCode/
    );
    assertUnchanged(codePath, originalCode);
    assertUnchanged(rawPath, originalRaw);
  });

  test('После ошибки записи повторный запуск сохраняет правку', async () => {
    const test = { ...editorValues(), rawEvents: 'changed' };
    const saveIntegrationTests = rule.saveIntegrationTests;
    rule.saveIntegrationTests = async () => {
      throw new Error('write failed');
    };
    await assert.rejects(save(test), /write failed/);
    rule.saveIntegrationTests = saveIntegrationTests;
    assert.equal(await save(test), true);
    assert.equal(fs.readFileSync(rawPath, 'utf8'), test.rawEvents);
    assertUnchanged(codePath, originalCode);
  });

  test('Добавление и удаление теста не меняют соседние файлы', async () => {
    const second = { rawEvents: 'plain  text', testCode: 'expect 1 {}' };
    await save(editorValues(), second);
    const added = rule.getIntegrationTests()[1];
    assert.equal(fs.readFileSync(added.getRawEventsFilePath(), 'utf8'), second.rawEvents);
    assert.equal(fs.readFileSync(added.getTestCodeFilePath(), 'utf8'), second.testCode);
    await save(editorValues());
    assert.ok(!fs.existsSync(added.getRawEventsFilePath()));
    assert.ok(!fs.existsSync(added.getTestCodeFilePath()));
    assertUnchanged(codePath, originalCode);
    assertUnchanged(rawPath, originalRaw);
  });
});
