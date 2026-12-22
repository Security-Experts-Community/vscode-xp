import * as assert from 'assert';
import * as fs from 'fs';

import { Correlation } from '../../../models/content/correlation';
import { TestFixture } from '../../helper';
import { StringHelper } from '../../../helpers/stringHelper';
import { CorrelationUnitTest } from '../../../models/tests/correlationUnitTest';

suite('Correlations.parseFromDirectory', () => {
  test('Попытка парсинга несуществующей корреляции', async () => {
    const rulePath = TestFixture.getCorrelationPath('qwertyuiopasdfghjk');
    assert.rejects(Correlation.parseFromDirectory(rulePath));
  });

  test('Парсинг корреляции без тестов', async () => {
    const rulePath = TestFixture.getCorrelationPath('without_tests');
    const correlation = await Correlation.parseFromDirectory(rulePath);

    assert.ok(correlation);
  });

  test('Парсинг корреляции без локализаций', async () => {
    const rulePath = TestFixture.getCorrelationPath('without_localizations');
    const correlation = await Correlation.parseFromDirectory(rulePath);

    assert.ok(correlation);
  });

  test('Парсинг корреляции без английской локализации', async () => {
    const rulePath = TestFixture.getCorrelationPath('without_en_localization');
    const correlation = await Correlation.parseFromDirectory(rulePath);

    assert.ok(correlation);
  });

  test('Попытка открыть с неконсистентным LocalizationId в метаинформации и самой локализации не приводит к исключениям', () => {
    const rulePath = TestFixture.getCorrelationPath('inconsistent_localization_identifiers');
    Correlation.parseFromDirectory(rulePath);
  });

  test('Парсинг кода правила', async () => {
    const rulePath = TestFixture.getCorrelationPath('Active_Directory_Snapshot');
    const correlation = await Correlation.parseFromDirectory(rulePath);

    assert.deepStrictEqual((await correlation.getRuleCode()).split(/\r?\n/), [
      'event Event {',
      '',
      '}',
      '',
      'rule Active_Directory_Snapshot : Event {',
      '',
      '}'
    ]);
  });

  test('Сохранение исходных переводов строк LF и CRLF в коде правила', async () => {
    const tmpPath = TestFixture.getTmpPath();
    try {
      for (const [ruleName, eol] of [
        ['Preserve_Code_LF', '\n'],
        ['Preserve_Code_CRLF', '\r\n']
      ]) {
        const code = ['event Event {', '}', '', `rule ${ruleName} : Event {`, '}', ''].join(eol);
        const correlation = Correlation.create(ruleName, tmpPath);
        await correlation.setRuleCode(code, false);
        await correlation.save();

        assert.strictEqual(await fs.promises.readFile(correlation.getRuleFilePath(), 'utf8'), code);
        const savedRule = await Correlation.parseFromDirectory(correlation.getDirectoryPath());
        assert.strictEqual(await savedRule.getRuleCode(), code);
      }
    } finally {
      await fs.promises.rm(tmpPath, { recursive: true, force: true });
    }
  });

  test('Парсинг наиболее полной корреляции', async () => {
    const rulePath = TestFixture.getCorrelationPath('Active_Directory_Snapshot');
    const correlation = await Correlation.parseFromDirectory(rulePath);

    assert.ok(correlation.getCommand());

    assert.strictEqual(correlation.getName(), 'Active_Directory_Snapshot');
    assert.strictEqual(
      correlation.getRuDescription(),
      'Создание снепшота структуры Active Directory'
    );
    assert.strictEqual(correlation.getEnDescription(), 'Snapshot of Active Directory');

    const metaInfo = correlation.getMetaInfo();
    assert.strictEqual(metaInfo.getName(), 'Active_Directory_Snapshot');
    assert.strictEqual(metaInfo.getObjectId(), 'LOC-CR-2539352345');
    assert.deepStrictEqual(metaInfo.getKnowledgeHolders(), ['Ivan Ivanov']);
    assert.deepStrictEqual(metaInfo.getUseCases(), [
      'LDAP-запросы для выгрузки полной структуры AD генерируемый инструментом AdExplorer при создании снепшота'
    ]);
    assert.deepStrictEqual(metaInfo.getFalsePositives(), []);
    assert.deepStrictEqual(metaInfo.getReferences(), [
      'https://techcommunity.microsoft.com/t5/sysinternals/create-snapshots-with-active-directory-explorer-ad-explorer-from/m-p/2232412'
    ]);
    assert.deepStrictEqual(metaInfo.getImprovements(), [
      'Добавить adexplorer с ключом -snapshot в подозрительные команды'
    ]);

    // Атаки по MITRE.
    const attacks = metaInfo.getAttacks();
    assert.strictEqual(attacks.length, 2);
    assert.strictEqual(attacks[0].Tactic, 'initial_access');
    assert.deepStrictEqual(attacks[0].Techniques, ['T1078.002', 'T1078.003']);
    assert.strictEqual(attacks[1].Tactic, 'credential_access');
    assert.deepStrictEqual(attacks[1].Techniques, ['T1110']);

    // Источники данных.
    const dataSources = metaInfo.getDataSources();
    assert.strictEqual(dataSources.length, 1);
    assert.strictEqual(dataSources[0].Provider, 'Microsoft-Windows-Security-Auditing');
    assert.deepStrictEqual(dataSources[0].EventID, [1644]);

    // Критерии локализаций
    const eventDescriptions = metaInfo.getEventDescriptions();
    assert.strictEqual(eventDescriptions.length, 1);
    const eventDescription1 = eventDescriptions[0];
    assert.strictEqual(
      eventDescription1.getCriteria(),
      `correlation_name = "Active_Directory_Snapshot"`
    );
    assert.strictEqual(eventDescription1.getLocalizationId(), `corrname_Active_Directory_Snapshot`);

    // Источники данных.
    const integrationTests = correlation.getIntegrationTests();
    assert.strictEqual(integrationTests.length, 2);

    const integrationsTest1 = integrationTests[0];
    assert.strictEqual(integrationsTest1.getNumber(), 1);
    const testCode1 = integrationsTest1.getTestCode();
    assert.strictEqual(
      testCode1,
      `expect 1 {"subject.account.name": "pushkin", "src.port": 63691,  "origin_app_id": "00000000-0000-0000-0000-000000000005", "labels": "whitelisted", "subject": "account", "_rule": "Active_Directory_Snapshot", "subject.account.domain": "testlab", "object": "resource", "primary_siem_app_id": "00000000-0000-0000-0000-000000000005", "src.ip": "172.16.222.132", "subject.account.id": "S-1-5-21-1129291328-2819992169-918366777-1118",  "src.host": "172.16.222.132", "incident.category": "Undefined", "correlation_name": "Active_Directory_Snapshot", "action": "access",  "time": "2022-03-28T14:47:27Z", "correlation_type": "event", "incident.aggregation.timeout": 7200,  "alert.context": "|(objectClass=attributeSchema)|(objectClass=classSchema)|(objectClass=displaySpecifier)|(objectClass=controlAccessRight)", "importance": "medium", "count": 1,  "incident.aggregation.key": "Active_Directory_Snapshot|S-1-5-21-1129291328-2819992169-918366777-1118|172.16.222.132", "incident.severity": "medium", "generator.type": "correlationengine", "status": "success", "alert.key": "pushkin|172.16.222.132", "normalized": true, "category.generic": "Attack"}`
    );

    const integrationsTest2 = integrationTests[1];
    assert.strictEqual(integrationsTest2.getNumber(), 2);
    const testCode2 = integrationsTest2.getTestCode();

    const expectedTestCode2 = `# Вайтлист
table_list default
table_list {"Common_whitelist_auto":[{"rule":"Active_Directory_Snapshot","specific_value": "pushkin|172.16.222.132"}]}
expect not {"correlation_name": "Active_Directory_Snapshot"}`;

    assert.strictEqual(
      StringHelper.textToOneLine(testCode2),
      StringHelper.textToOneLine(expectedTestCode2)
    );
  });

  test('Парсинг правила с несовпадающими LocalizationId', async () => {
    const rulePath = TestFixture.getCorrelationPath('incompatible_localizationid');
    assert.rejects(
      async () => await Correlation.parseFromDirectory(rulePath),
      Error,
      'Наборы идентификаторов локализаций в файле метаинформации и файлах локализаций не совпадают'
    );
  });

  test('Парсинг корреляции с модульным тестом без коррелируемых событий', async () => {
    const { readFile } = await import('fs/promises');
    const rulePath = TestFixture.getCorrelationPath('unit_test_without_input_events');
    const correlation = await Correlation.parseFromDirectory(rulePath);
    const unitTests = correlation.getUnitTests();
    assert.strictEqual(unitTests.length, 1);
    const unitTest = unitTests[0];
    assert.ok(unitTest instanceof CorrelationUnitTest);

    const bytes = await readFile(unitTest.getTestExpectationPath());
    const source = bytes.toString('utf8');
    const expectedCondition = `expect 1 {"correlation_name": "unit_test_without_input_events","subject.account.name":"username"}`;
    const conditionStart = source.indexOf(expectedCondition);
    assert.ok(conditionStart > 0);
    assert.deepStrictEqual(unitTest.getTestInputData().split(/\r?\n/).filter(line => !line.startsWith('#') && line.trim()), [
      'table_list default',
      'table_list {"tl_name":[{"rule": "unit_test_without_input_events","specific_value": "pushkin|172.16.222.132"}]}'
    ]);
    assert.strictEqual(unitTest.getTestInputData(), source.slice(0, conditionStart).trim());
    assert.strictEqual(unitTest.getTestExpectation(), source.slice(conditionStart).trim());
    assert.deepStrictEqual(Buffer.from(unitTest.prepareSave().content), bytes);
    unitTest.setTestExpectation(unitTest.getTestExpectation().replace('"username"', '"updated"'));
    assert.strictEqual(unitTest.prepareSave().content, source.replace('"username"', '"updated"'));
  });

  test('Парсинг корреляции с пустым модульным тестом', async () => {
    const rulePath = TestFixture.getCorrelationPath('with_empty_unit_test_file');
    const correlation = await Correlation.parseFromDirectory(rulePath);
    const unitTests = correlation.getUnitTests();

    assert.strictEqual(unitTests.length, 1);

    const unitTest = unitTests[0];
    assert.ok(unitTest instanceof CorrelationUnitTest);
    assert.strictEqual(unitTest.getTestInputData(), '');
    assert.strictEqual(unitTest.getTestExpectation(), '');
    assert.strictEqual(unitTest.prepareSave().content, '');
    const newTest = correlation.createNewUnitTest();
    assert.strictEqual(newTest.getNumber(), 2);
    assert.strictEqual(newTest.getTestInputData(), newTest.getDefaultInputData());
    assert.strictEqual(newTest.getTestExpectation(), newTest.getDefaultExpectation());
    unitTest.setTestExpectation('expect 1 {}');
    assert.strictEqual(unitTest.prepareSave().content, 'expect 1 {}');
  });

  test('Парсинг корреляции с закомментированным модульным тестом', async () => {
    const { readFile } = await import('fs/promises');
    const rulePath = TestFixture.getCorrelationPath('with_commented_unit_test');
    const correlation = await Correlation.parseFromDirectory(rulePath);
    const unitTests = correlation.getUnitTests();

    assert.strictEqual(unitTests.length, 1);

    const unitTest = unitTests[0];
    assert.ok(unitTest instanceof CorrelationUnitTest);
    const bytes = await readFile(unitTest.getTestExpectationPath());
    const source = bytes.toString('utf8');
    assert.ok(source.includes('#expect 1'));
    assert.strictEqual(unitTest.getTestInputData(), source.trim());
    assert.strictEqual(unitTest.getTestExpectation(), '');
    assert.strictEqual(unitTest.getUnrecognizedSource(), undefined);
    assert.deepStrictEqual(Buffer.from(unitTest.prepareSave().content), bytes);
    unitTest.setTestExpectation('expect not {"status":"success"}');
    assert.strictEqual(unitTest.prepareSave().content, source + 'expect not {"status":"success"}');
    unitTest.setTestInputData(unitTest.getDefaultInputData());
    assert.throws(() => unitTest.prepareSave(), /исходные комментарии/);
    assert.deepStrictEqual(await readFile(unitTest.getTestExpectationPath()), bytes);
  });
});
