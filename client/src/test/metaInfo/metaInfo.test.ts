import * as assert from 'assert';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';

import { MetaInfo } from '../../models/metaInfo/metaInfo';
import { MetaInfoEventDescription } from '../../models/metaInfo/metaInfoEventDescription';
import { TestFixture } from '../helper';
import { DataSource } from '../../models/metaInfo/dataSource';
import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { Attack } from '../../models/metaInfo/attack';
import { YamlHelper } from '../../helpers/yamlHelper';
import { ParseException } from '../../models/parseException';
import { DateHelper } from '../../helpers/dateHelper';
import { Configuration } from '../../models/configuration';
import { publishContentFileSet } from '../../helpers/contentFileSetTransaction';

suite('MetaInfo', () => {
  test('Очищение поля Improvements', async () => {
    const metaInfo = new MetaInfo();
    metaInfo.setImprovements(['first improvements', 'second improvements']);
    metaInfo.setImprovements([]);

    const metainfoString = await metaInfo.toString();
    assert.ok(metainfoString.includes('Improvements: []'));
  });

  test('EventID без кавычек для Windows', async () => {
    const metaInfo = new MetaInfo();
    metaInfo.setDataSources([
      new DataSource('Microsoft-Windows-Security-Auditing', ['1644', '5136'])
    ]);
    const tmpDir = TestFixture.getTmpPath();

    await metaInfo.save(tmpDir);

    const metaInfoFilePath = path.join(tmpDir, MetaInfo.METAINFO_FILENAME);
    const metaInfoString = await FileSystemHelper.readContentFile(metaInfoFilePath);

    assert.ok(metaInfoString.includes('- 1644'));
    assert.ok(metaInfoString.includes('- 5136'));
  });

  test('EventID без кавычек для Linux', async () => {
    const metaInfo = new MetaInfo();
    metaInfo.setDataSources([
      new DataSource('Unix', ['pt_siem_execve', 'pt_siem_execve_daemon', 'user_cmd'])
    ]);

    const tmpDir = TestFixture.getTmpPath();
    await metaInfo.save(tmpDir);

    const metaInfoFilePath = path.join(tmpDir, MetaInfo.METAINFO_FILENAME);
    const metaInfoString = await FileSystemHelper.readContentFile(metaInfoFilePath);

    assert.ok(metaInfoString.includes('- pt_siem_execve'));
    assert.ok(metaInfoString.includes('- pt_siem_execve_daemon'));
    assert.ok(metaInfoString.includes('- user_cmd'));
  });

  test('Минимальная метаинформация, содержащая только ObjectId', async () => {
    const metaInfoPath = TestFixture.getFixturePath('metaInfo', 'onlyObjectId');
    const metaInfo = await MetaInfo.fromFile(metaInfoPath);

    assert.strictEqual(metaInfo.getObjectId(), 'LOC-ER-1');
  });

  test('Поле Created = []', async () => {
    const metaInfoPath = TestFixture.getFixturePath('metaInfo', 'createdIsEmptyArray');
    const metaInfo = await MetaInfo.fromFile(metaInfoPath);

    assert.strictEqual(metaInfo.getCreatedDate(), undefined);
  });

  test('Несколько техник в одной тактике', async () => {
    const metaInfo = new MetaInfo();
    const attack1 = new Attack();
    const attack2 = new Attack();
    attack1.Tactic = attack2.Tactic = 'discovery';
    attack1.Techniques = ['T1010', 'T1217'];
    attack2.Techniques = ['T1580', 'T1526'];

    metaInfo.setAttacks([attack1, attack2]);

    const savePath = TestFixture.getTmpPath();
    await metaInfo.save(savePath);

    const metaInfoPath = path.join(savePath, MetaInfo.METAINFO_FILENAME);
    const metaInfoString = await FileSystemHelper.readContentFile(metaInfoPath);
    const metaInfoPlain = await TestFixture.readYamlFile(metaInfoPath);

    assert.ok(metaInfoString.match('discovery').length == 1); // в metainfo.yaml строго один ключ тактики discovery
    assert.ok(
      ['T1010', 'T1217', 'T1580', 'T1526'].every((item) =>
        metaInfoPlain.ContentRelations.Implements.ATTACK.discovery.includes(item)
      )
    );
  });

  test('Сохранение только заданных полей', async () => {
    // Создаем метаданные.
    const metaInfo = new MetaInfo();
    const ed = new MetaInfoEventDescription();
    ed.setCriteria('criteria');
    ed.setLocalizationId('localizationId');
    metaInfo.addEventDescriptions([ed]);

    const savePath = TestFixture.getTmpPath();
    await metaInfo.save(savePath);

    // Проверяем, что нас устраивает формат сохранения.
    const metaInfoPath = path.join(savePath, MetaInfo.METAINFO_FILENAME);
    const metaInfoPlain = await TestFixture.readYamlFile(metaInfoPath);

    assert.ok(!metaInfoPlain.Name);
    assert.ok(!metaInfoPlain.ObjectId);
    assert.ok(metaInfoPlain.ExpertContext.Created);
    assert.ok(metaInfoPlain.ExpertContext.Updated);

    assert.strictEqual(metaInfoPlain.EventDescriptions[0].Criteria, 'criteria');
    assert.strictEqual(metaInfoPlain.EventDescriptions[0].LocalizationId, 'localizationId');

    assert.ok(!metaInfoPlain.ExpertContext.DataSources);
    assert.ok(!metaInfoPlain.ExpertContext.Falsepositives);
    assert.ok(!metaInfoPlain.ExpertContext.Improvements);
    assert.ok(!metaInfoPlain.ExpertContext.KnowledgeHolders);
    assert.ok(!metaInfoPlain.ExpertContext.Usecases);
    assert.ok(!metaInfoPlain.ExpertContext.References);
    assert.ok(!metaInfoPlain.ContentRelations); // ATTACK
  });

  test('Сохранение произвольных полей metainfo', async () => {
    const metaInfoPath = TestFixture.getFixturePath('metaInfo', 'keepUnknownFields');

    const metainfo = await MetaInfo.fromFile(metaInfoPath);

    metainfo.setAttacks([{ Tactic: 'test', Techniques: ['T1234.56'] }]);
    metainfo.setName('KeepUnknownFieldsTest');

    const savePath = TestFixture.getTmpPath();
    await metainfo.save(savePath);

    const newMetainfoPlain = await TestFixture.readYamlFile(
      path.join(savePath, MetaInfo.METAINFO_FILENAME)
    );

    assert.strictEqual(newMetainfoPlain.ContentAutoName, 'KeepUnknownFieldsTest');
    assert.strictEqual(newMetainfoPlain.UnknownField, 'Unknown data');
    assert.strictEqual(newMetainfoPlain.ExpertContext.UnknownFieldInExpertContext, 'lalala');

    assert.deepStrictEqual(newMetainfoPlain.ContentRelations.Implements.ATTACK, {
      test: ['T1234.56']
    });
    assert.deepStrictEqual(newMetainfoPlain.ContentLabels, ['ContentLabel1']);
    assert.deepStrictEqual(newMetainfoPlain.ContentRelations.InternalField, ['some', 'strings']);
  });

  test('Сохранение ContentLabels после сохранения', async () => {
    const metaInfoPath = TestFixture.getFixturePath('metaInfo', 'keepUnknownFields');
    const metainfo = await MetaInfo.fromFile(metaInfoPath);

    const savePath = TestFixture.getTmpPath();
    await metainfo.save(savePath);

    const newMetainfoPlain = await TestFixture.readYamlFile(
      path.join(savePath, MetaInfo.METAINFO_FILENAME)
    );
    assert.deepStrictEqual(newMetainfoPlain.ContentLabels, ['ContentLabel1']);
  });

  // Создаем временную директорию.
  setup(() => {
    const tmpPath = TestFixture.getTmpPath();
    if (!fs.existsSync(tmpPath)) {
      fs.mkdirSync(tmpPath);
    }
  });

  // Удаляем созданные корреляции.
  teardown(() => {
    const tmpPath = TestFixture.getTmpPath();
    if (fs.existsSync(tmpPath)) {
      fs.rmdirSync(tmpPath, { recursive: true });
    }
  });
});

suite('Macro filter metadata preservation', () => {
  let directory: string;
  let file: string;
  const dates = '    Created: 17.12.2026\n    Updated: 17.12.2026\n';
  const read = async () => YamlHelper.parse(await fs.promises.readFile(file, 'utf8'));
  const isStaleSave = (error: unknown) => {
    let message = 'metainfo.yaml changed on disk. Reopen the editor before saving.';
    try {
      message = Configuration.get().getMessage('View.Metainfo.Message.ChangedOnDisk');
    } catch { /* The English fallback is used before the extension is configured. */ }
    return error instanceof ParseException && error.message === message;
  };

  setup(async () => {
    directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-macro-meta-'));
    file = path.join(directory, MetaInfo.METAINFO_FILENAME);
  });
  teardown(async () => {
    assert.strictEqual(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('xp-macro-meta-'));
    await fs.promises.rm(directory, { recursive: true, force: true });
  });

  test('saving and reopening edits only the chosen name without losing other macro metadata', async () => {
    const header = '########\n# Original macro header\n########';
    const source = 'ContentAutoName: Macro\nExpertContext:\n' + dates +
      'Filter:\n    Name:\n        ru: Старое имя\n        en: \'\'\n        fr: Autre\n' +
      '    Description:\n        ru: Описание\n        en: Existing description\n    UseAsEventName: false\n' +
      '    Extra:\n        IDS:\n            - \'00123\'\n        Empty: null\nUnknownFlag: false\n' + header;
    await fs.promises.writeFile(file, source);
    const before = await read();
    const metadata = await MetaInfo.fromFile(directory);
    assert.strictEqual(metadata.getRuDescription(), 'Старое имя');
    assert.strictEqual(metadata.getEnDescription(), '');
    await metadata.save();
    assert.strictEqual(await fs.promises.readFile(file, 'utf8'), source, 'a no-op save keeps the exact bytes');

    metadata.setRuDescription('Новое имя');
    await metadata.save();
    const changed = await fs.promises.readFile(file, 'utf8');
    assert.match(changed, /\n    Name:\r?\n        ru: Новое имя/);
    assert.ok(changed.replace(/\r\n/g, '\n').includes(header));
    assert.deepStrictEqual((await read()).Filter, { ...before.Filter, Name: { ...before.Filter.Name, ru: 'Новое имя' } });

    const reopened = await MetaInfo.fromFile(directory);
    assert.strictEqual(reopened.getRuDescription(), 'Новое имя');
    assert.strictEqual(reopened.getEnDescription(), '');
    reopened.setRuDescription('');
    await reopened.save();
    const clearedText = (await fs.promises.readFile(file, 'utf8')).replace(/\r\n/g, '\n');
    assert.strictEqual(clearedText.split(header).length, 2);
    const cleared = await read();
    assert.deepStrictEqual(cleared.Filter, { ...before.Filter, Name: { en: '', fr: 'Autre' } });
    assert.strictEqual(cleared.UnknownFlag, false);
  });

  test('an existing ExpertContext filter takes precedence and keeps the root filter intact', async () => {
    await fs.promises.writeFile(file, 'ContentAutoName: Macro\nExpertContext:\n' + dates +
      '    Filter:\n        Name:\n            ru: Вложенное\n        UseAsEventName: true\n' +
      'Filter:\n    Name:\n        ru: Корневое\n        en: Root\n    Description: Root description\n');
    const before = await read(), metadata = await MetaInfo.fromFile(directory);
    assert.strictEqual(metadata.getRuDescription(), 'Вложенное');
    assert.strictEqual(metadata.getEnDescription(), undefined);
    metadata.setRuDescription('');
    metadata.setEnDescription('');
    await metadata.save();
    const after = await read();
    assert.deepStrictEqual(after.Filter, before.Filter);
    assert.deepStrictEqual(after.ExpertContext.Filter, { Name: {}, UseAsEventName: true });
    assert.strictEqual((await MetaInfo.fromFile(directory)).getRuDescription(), undefined);
  });

  test('a filter edit preserves the exact standalone footer on repeated saves', async () => {
    const footer = '# ContentRelations:\n#     Uses:\n\n# Keep this exact text\n';
    const source = 'ContentAutoName: Macro\nFilter:\n    Name:\n        en: Before\n' +
      '    Description: |-\n        Description text\n        # Part of the literal\n\n' + footer;
    await fs.promises.writeFile(file, source);
    const metadata = await MetaInfo.fromFile(directory);
    metadata.setEnDescription('After');
    await metadata.save();
    const saved = await fs.promises.readFile(file, 'utf8');
    assert.ok(saved.endsWith('\n' + footer));
    assert.strictEqual(saved.split(footer).length, 2);
    assert.deepStrictEqual((await read()).Filter, {
      Name: { en: 'After' }, Description: 'Description text\n# Part of the literal'
    });
    await (await MetaInfo.fromFile(directory)).save();
    assert.strictEqual(await fs.promises.readFile(file, 'utf8'), saved);
  });

  test('a comment-looking final line in a filter literal is never appended as a footer', async () => {
    const source = 'ContentAutoName: Macro\nFilter:\n    Name:\n        en: Before\n' +
      '    Description: |-\n        Description text\n        # The final literal line\n';
    await fs.promises.writeFile(file, source);
    const metadata = await MetaInfo.fromFile(directory);
    metadata.setEnDescription('After');
    await metadata.save();
    const saved = await fs.promises.readFile(file, 'utf8');
    assert.doesNotMatch(saved, /^# The final literal line$/m);
    assert.strictEqual((await read()).Filter.Description, 'Description text\n# The final literal line');
  });

  test('writing an absent or already empty name back to the form does not create or remove a field', async () => {
    for (const filter of ['', 'Filter: {}\n', 'Filter:\n    Name: {}\n', 'Filter:\n    Name:\n        en: \'\'\n']) {
      const source = 'ContentAutoName: Macro\nExpertContext:\n' + dates + filter;
      await fs.promises.writeFile(file, source);
      const metadata = await MetaInfo.fromFile(directory);
      metadata.setEnDescription('');
      await metadata.save();
      assert.strictEqual(await fs.promises.readFile(file, 'utf8'), source);
    }
  });

  test('a name edit rejects invalid filter and name types without touching the file', async () => {
    for (const filter of ['Filter: false\n', 'Filter: null\n', 'Filter: []\n', 'Filter:\n    Name: []\n',
      'Filter:\n    Name: plain text\n', 'Filter:\n    Name:\n        ru: 123\n']) {
      const source = 'ContentAutoName: Macro\nExpertContext:\n' + dates + filter;
      await fs.promises.writeFile(file, source);
      const metadata = await MetaInfo.fromFile(directory);
      await metadata.save();
      assert.strictEqual(await fs.promises.readFile(file, 'utf8'), source);
      metadata.setRuDescription('New name');
      await assert.rejects(metadata.save(), error => error instanceof ParseException && /Filter/.test(error.message));
      assert.strictEqual(await fs.promises.readFile(file, 'utf8'), source);
    }
  });

  test('a name edit without dates preserves the BOM, line endings and all other bytes', async () => {
    const source = '\uFEFF# Heading\r\nContentAutoName: Macro\r\n' +
      'EventDescriptions: [{Criteria: test, LocalizationId: id}]\r\nFilter:\r\n' +
      '  Description: |-\r\n    ru: Decoy\r\n  Name: # Names\r\n' +
      "    # Before the name\r\n    'ru' : 'Before'  # Current name\r\n" +
      '    en: 123 # Deliberately numeric\r\n  Custom: {Empty: null}\r\n# Footer';
    await fs.promises.writeFile(file, source);
    const metadata = await MetaInfo.fromFile(directory);
    const event = new MetaInfoEventDescription();
    event.setCriteria('test');
    event.setLocalizationId('id');
    metadata.setEventDescriptions([event]);
    metadata.setRuDescription(metadata.getRuDescription());
    metadata.setEnDescription('');
    await metadata.save();
    assert.strictEqual(await fs.promises.readFile(file, 'utf8'), source);
    metadata.setRuDescription('0123');
    await metadata.save();
    const changed = source.replace("'Before'", "'0123'");
    assert.strictEqual(await fs.promises.readFile(file, 'utf8'), changed);
    assert.deepStrictEqual((await read()).Filter.Name, { ru: '0123', en: 123 });
    await metadata.save();
    assert.strictEqual(await fs.promises.readFile(file, 'utf8'), changed);
  });

  test('changing a name updates the existing date in place and preserves its comment', async () => {
    for (const dateIndent of ['', '    ']) {
      const source = 'ContentAutoName: Macro\n' + (dateIndent ? 'ExpertContext:\n' : '') +
        dateIndent + 'Created: 01.01.2000 # keep\n' + dateIndent + "Updated: '01.01.2000' # refresh\n" +
        'Filter: {Name: {ru: "Before", en: Other}} # filter\n';
      await fs.promises.writeFile(file, source);
      const metadata = await MetaInfo.fromFile(directory);
      metadata.setRuDescription('After');
      await metadata.save();
      const today = DateHelper.dateToString(new Date());
      assert.strictEqual(await fs.promises.readFile(file, 'utf8'),
        source.replace("'01.01.2000'", `'${today}'`).replace('"Before"', '"After"'));
    }
  });

  test('adding and clearing a language keeps comments and the original filter location', async () => {
    const source = 'ContentAutoName: Macro\nExpertContext:\n  Filter:\n' +
      '    Description: keep # Description\n    Name: # Names\n' +
      '      # Label\n      en: Original # Note\nFilter: {Name: {en: Root}}\n';
    await fs.promises.writeFile(file, source);
    const metadata = await MetaInfo.fromFile(directory);
    metadata.setRuDescription('Russian # text');
    metadata.setEnDescription('');
    await metadata.save();
    assert.deepStrictEqual((await read()).ExpertContext.Filter.Name, { ru: 'Russian # text' });
    metadata.setRuDescription('');
    await metadata.save();
    const cleared = await read();
    assert.deepStrictEqual(cleared.ExpertContext.Filter, { Description: 'keep', Name: {} });
    assert.deepStrictEqual(cleared.Filter, { Name: { en: 'Root' } });
    assert.match(await fs.promises.readFile(file, 'utf8'), /Name: \{\} # Names\n      # Label\n +# Note/);
  });

  test('an empty inline mapping can receive a name without adding service fields', async () => {
    const source = 'ContentAutoName: Macro\nFilter: {Name: {}} # Keep\n';
    await fs.promises.writeFile(file, source);
    const metadata = await MetaInfo.fromFile(directory);
    metadata.setEnDescription('First');
    await metadata.save();
    assert.strictEqual(await fs.promises.readFile(file, 'utf8'),
      source.replace('Name: {}', 'Name: {en: First}'));
  });

  test('the first filter name can be added to an existing file without creating dates', async () => {
    const source = '# Header\nContentAutoName: Macro # Name\n# Footer\n';
    await fs.promises.writeFile(file, source);
    const metadata = await MetaInfo.fromFile(directory);
    metadata.setEnDescription('First');
    await metadata.save();
    assert.deepStrictEqual(await read(), { ContentAutoName: 'Macro', Filter: { Name: { en: 'First' } } });
    assert.strictEqual(await fs.promises.readFile(file, 'utf8'),
      source.replace('ContentAutoName:', 'Filter: {Name: {en: First}}\nContentAutoName:'));
  });

  test('an edit through a YAML alias is rejected without modifying the anchored field', async () => {
    const source = 'ContentAutoName: Macro\nAlias: &filter {Name: {en: Old}}\nFilter: *filter\n';
    await fs.promises.writeFile(file, source);
    const metadata = await MetaInfo.fromFile(directory);
    metadata.setEnDescription('New');
    await assert.rejects(metadata.save(), error => error instanceof ParseException && /Filter/.test(error.message));
    assert.strictEqual(await fs.promises.readFile(file, 'utf8'), source);
  });

  test('an external change survives a no-op save and a stale name edit', async () => {
    const source = 'ContentAutoName: Macro\nFilter: {Name: {en: Before}} # Original\n';
    await fs.promises.writeFile(file, source);
    const metadata = await MetaInfo.fromFile(directory);
    const external = source.replace('Original', 'External edit');
    await fs.promises.writeFile(file, external);
    await metadata.save();
    assert.strictEqual(await fs.promises.readFile(file, 'utf8'), external);
    metadata.setEnDescription('After');
    await assert.rejects(metadata.save(), isStaleSave);
    assert.strictEqual(await fs.promises.readFile(file, 'utf8'), external);
    const reopened = await MetaInfo.fromFile(directory);
    reopened.setEnDescription('After');
    await reopened.save();
    assert.strictEqual(await fs.promises.readFile(file, 'utf8'), external.replace('Before', 'After'));
  });

  test('a name edit rejects lossy decoding without replacing the original bytes', async () => {
    const source = Buffer.concat([Buffer.from('Filter: {Name: {en: Before}} # '), Buffer.from([0xff])]);
    await fs.promises.writeFile(file, source);
    const metadata = await MetaInfo.fromFile(directory);
    metadata.setEnDescription('After');
    await assert.rejects(metadata.save(), isStaleSave);
    assert.deepStrictEqual(await fs.promises.readFile(file), source);
  });

  test('concurrent name saves serialize duplicate writes and reject a conflicting snapshot', async () => {
    const source = 'Filter: {Name: {en: Before, ru: Другой}} # Keep\n';
    await fs.promises.writeFile(file, source);
    const first = await MetaInfo.fromFile(directory);
    const second = await MetaInfo.fromFile(directory);
    first.setEnDescription('After');
    second.setRuDescription('Изменение');
    await Promise.all([first.save(), first.save(), assert.rejects(second.save(), isStaleSave)]);
    assert.strictEqual(await fs.promises.readFile(file, 'utf8'), source.replace('Before', 'After'));
  });

  test('only IDs in the declared data-source list are converted to numbers', async () => {
    const metadata = MetaInfo.create({
      ContentAutoName: 'Macro',
      ExpertContext: { DataSources: [{ Provider: 'Windows', Extra: { EventID: ['00164'] },
        EventID: ['1644', '00123', 'unix_event', '9007199254740993', null, false] }] },
      Filter: { Name: { en: 'Filter' }, Extra: { EventID: ['1644'], Nested: [['123']] } },
      Other: ['1644']
    });
    await metadata.save(directory);
    const saved = await read();
    assert.deepStrictEqual(saved.ExpertContext.DataSources[0].EventID, [1644, '00123', 'unix_event', '9007199254740993', null, false]);
    assert.deepStrictEqual(saved.ExpertContext.DataSources[0].Extra.EventID, ['00164']);
    assert.deepStrictEqual(saved.Filter.Extra, { EventID: ['1644'], Nested: [['123']] });
    assert.deepStrictEqual(saved.Other, ['1644']);
  });

  test('a new MetaInfo stays without a Filter until a name is populated', async () => {
    const metadata = new MetaInfo();
    metadata.setRuDescription('');
    await metadata.save(directory);
    assert.ok(!Object.prototype.hasOwnProperty.call(await read(), 'Filter'));
    metadata.setRuDescription('Новое имя');
    await metadata.save(directory);
    assert.deepStrictEqual((await read()).Filter, { Name: { ru: 'Новое имя' } });
  });

  test('a mixed edit preserves filter names, unknown values and the exact footer without adding dates', async () => {
    const footer = '\r\n# Footer\r\n#  Keep the indentation';
    const source = '\uFEFF# Header\r\nName: Original # Keep the name comment\r\n' +
      'Filter: {Name: {en: Before, fr: Bonjour}, UseAsEventName: false}\r\n' +
      'ExpertContext:\r\n  Unknown: null # Keep this value\r\n' + footer;
    await fs.promises.writeFile(file, source);
    const metadata = await MetaInfo.fromFile(directory);
    metadata.setName('Changed');
    metadata.setEnDescription('After');
    metadata.setImprovements(['Preserve']);
    await metadata.save();

    const written = await fs.promises.readFile(file, 'utf8');
    assert.ok(written.startsWith('\uFEFF# Header\r\n'));
    assert.ok(written.endsWith(footer));
    assert.doesNotMatch(written, /(?<!\r)\n/);
    assert.match(written, /Name: Changed # Keep the name comment/);
    assert.match(written, /Unknown: null # Keep this value/);
    assert.deepStrictEqual(await read(), {
      Name: 'Changed',
      Filter: { Name: { en: 'After', fr: 'Bonjour' }, UseAsEventName: false },
      ExpertContext: { Unknown: null, Improvements: ['Preserve'] }
    });
    await metadata.save();
    assert.strictEqual(await fs.promises.readFile(file, 'utf8'), written);
  });

  test('a failed transaction keeps its baseline and successful transactions can repeat on the same model', async () => {
    const source = 'Filter: {Name: {en: Before}} # Original\n';
    await fs.promises.writeFile(file, source);
    const stale = await MetaInfo.fromFile(directory);
    stale.setEnDescription('Stale');
    const prepared = await stale.serializeForSave();
    const external = source.replace('Original', 'External edit');
    await fs.promises.writeFile(file, external);
    await assert.rejects(publishContentFileSet({ root: directory, writes: [prepared] }));
    await assert.rejects(stale.serializeForSave(), isStaleSave);
    assert.strictEqual(await fs.promises.readFile(file, 'utf8'), external);

    const metadata = await MetaInfo.fromFile(directory);
    for (const name of ['First', 'Second']) {
      metadata.setEnDescription(name);
      const write = await metadata.serializeForSave();
      await publishContentFileSet({ root: directory, writes: [write] });
      write.markSaved();
      assert.strictEqual(await fs.promises.readFile(file, 'utf8'), external.replace('Before', name));
    }
  });

  test('moving descriptions preserves comments and extra keys by id and criteria', async () => {
    const source = 'EventDescriptions:\n' +
      '  - LocalizationId: shared\n    Criteria: First # First comment\n    Custom: one\n' +
      '  - LocalizationId: shared\n    Criteria: Second # Second comment\n    Custom: two\n';
    await fs.promises.writeFile(file, source);
    const metadata = await MetaInfo.fromFile(directory);
    metadata.setEventDescriptions(metadata.getEventDescriptions().slice().reverse());
    await metadata.save();

    const written = await fs.promises.readFile(file, 'utf8');
    assert.ok(written.indexOf('Second # Second comment') >= 0);
    assert.ok(written.indexOf('First # First comment') > written.indexOf('Second # Second comment'));
    assert.deepStrictEqual((await read()).EventDescriptions, [
      { LocalizationId: 'shared', Criteria: 'Second', Custom: 'two' },
      { LocalizationId: 'shared', Criteria: 'First', Custom: 'one' }
    ]);
  });

  test('indistinguishable descriptions survive a no-op and reject an ambiguous edit', async () => {
    const source = 'EventDescriptions:\n' +
      '  - {LocalizationId: shared, Criteria: same, Custom: one}\n' +
      '  - {LocalizationId: shared, Criteria: same, Custom: two}\n';
    await fs.promises.writeFile(file, source);
    const metadata = await MetaInfo.fromFile(directory);
    await metadata.save();
    assert.strictEqual(await fs.promises.readFile(file, 'utf8'), source);
    metadata.setEventDescriptions(metadata.getEventDescriptions().slice(0, 1));
    await assert.rejects(metadata.save(), /unique metadata description/);
    assert.strictEqual(await fs.promises.readFile(file, 'utf8'), source);
  });
});
