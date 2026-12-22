import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

import { TestFixture } from '../helper';
import { Localization } from '../../models/content/localization';
import { Correlation } from '../../models/content/correlation';
import { Macros } from '../../models/content/macros';
import { Configuration } from '../../models/configuration';
import { ContentHelper } from '../../helpers/contentHelper';
import { EditorDocumentSession } from '../../views/editorDocumentSession';
import { LocalizationEditorViewProvider } from '../../views/localization/localizationEditorViewProvider';

suite('LocalizationEditorViewProvider', () => {
  test('Допустимо отсутствие английской локализации', async () => {
    const rule = Correlation.create('Correlation');
    const localization = Localization.create(
      `correlation_name = "Correlation" and src.ip != null and newCriteria`,
      'RuLocalization',
      ''
    );
    rule.addLocalization(localization);

    getLocalizationEditorViewProvider().showLocalizationEditor(rule);
  });

  test('Допустимо отсутствие русской локализации', async () => {
    const rule = Correlation.create('Correlation');
    const localization = Localization.create(
      `correlation_name = "Correlation" and src.ip != null and newCriteria`,
      '',
      'EnLocalization'
    );
    rule.addLocalization(localization);

    getLocalizationEditorViewProvider().showLocalizationEditor(rule);
  });

  test('Редактор локализаций не упал при открытии', async () => {
    const rulePath = TestFixture.getCorrelationPath('Active_Directory_Snapshot');
    const rule = await Correlation.parseFromDirectory(rulePath);

    getLocalizationEditorViewProvider().showLocalizationEditor(rule);
  });

  test('Сохранение одной добавленой локализации к корреляции', async () => {
    // Создание корреляции из шаблона и ее сохранение.
    const rule = await ContentHelper.createCorrelationFromTemplate(
      'ESC_Super_Duper',
      'Windows_Universal',
      Configuration.get()
    );

    const tmpPath = TestFixture.getTmpPath();
    await rule.save(tmpPath);

    // Открытие формы редактирования.
    const localizationEditor = getLocalizationEditorViewProvider();
    localizationEditor.showLocalizationEditor(rule);

    // Сохранения корреляции.
    const message = {
      command: 'saveLocalizations',
      localizations: {
        RuDescription: 'Описание на русском языке',
        EnDescription: 'The author forgot to set the description of the correlation',
        Criteria: [
          `correlation_name = "ESC_Super_Duper"`,
          `correlation_name = "ESC_Super_Duper" and status='failed'"`
        ],

        RuLocalizations: ['Автор забыл задать локализацию', 'Автор забыл задать локализацию2'],
        EnLocalizations: [
          'The author forgot to set the localization',
          'The author forgot to set the localization2'
        ],
        LocalizationIds: ['corrname_ESC_Super_Duper', '']
      }
    };

    await localizationEditor.receiveMessageFromWebView(message);

    const localizations = rule.getLocalizations();
    assert.strictEqual(localizations.length, 2);
  });

  test('Повторное сохранение имён фильтра в одной сессии и защита внешней правки', async () => {
    const root = TestFixture.getTmpPath();
    const directory = path.join(root, 'TestFilter');
    const metadataPath = path.join(directory, 'metainfo.yaml');
    const source = [
      '\uFEFF# Заголовок',
      'ContentAutoName: TestFilter',
      'Filter:',
      '    Name:',
      '        ru: Старое имя # Комментарий',
      '        en: Old name',
      '        fr: Autre',
      '    Description: Existing description',
      '    UseAsEventName: false',
      "    Extra: '00123'",
      'EventDescriptions:',
      '    - LocalizationId: legacy',
      '      Criteria: value != null',
      '# Конец файла',
      ''
    ].join('\r\n');
    const notifications: { command: string; version?: number }[] = [];
    const savedVersions = () => notifications.filter(message => message.command === 'EditorSync.saved')
      .map(message => message.version);
    let session: EditorDocumentSession;

    try {
      await fs.promises.mkdir(directory);
      await fs.promises.writeFile(path.join(directory, 'filter.flt'), 'filter TestFilter { value != null }\n');
      await fs.promises.writeFile(metadataPath, source);
      const rule = await Macros.parseFromDirectory(directory);
      const editor = getLocalizationEditorViewProvider();
      session = await EditorDocumentSession.create(directory, async () => {
        assert.fail('Изменения в этой сессии должны сохраняться без перезагрузки формы');
      }, async message => {
        notifications.push(message as { command: string; version?: number });
        return true;
      }, { ignoreSourceChanges: true });
      Object.assign(editor, { rule, session });
      const document = 'filter-localizations';
      await session.handleMessage({ command: 'EditorSync.ready', document, version: 1, dirty: false });
      const save = async (version: number, ru: string, en: string) => {
        await session.handleMessage({ command: 'EditorSync.state', document, version, dirty: true });
        return editor.saveLocalization({
          RuDescription: ru, EnDescription: en,
          Criteria: [], RuLocalizations: [], EnLocalizations: [], LocalizationIds: []
        }, false, { editorDocument: document, editorVersion: version, editorRevision: 0 });
      };

      assert.strictEqual(await save(2, 'Новое имя', 'Old name'), true);
      const savedRu = source.replace('Старое имя', 'Новое имя');
      assert.strictEqual(await fs.promises.readFile(metadataPath, 'utf8'), savedRu);
      await session.checkForChanges();
      assert.strictEqual(await save(3, 'Новое имя', 'New name'), true);
      const savedBoth = savedRu.replace('Old name', 'New name');
      assert.strictEqual(await fs.promises.readFile(metadataPath, 'utf8'), savedBoth);
      assert.deepStrictEqual(savedVersions(), [2, 3]);
      assert.ok(!notifications.some(message => message.command === 'EditorSync.conflict'));
      assert.strictEqual(session.hasUnsavedEdits(), false);

      const external = savedBoth.replace('New name', 'External name');
      const getRuleCode = rule.getRuleCode.bind(rule);
      rule.getRuleCode = async () => {
        const code = await getRuleCode();
        // Запись извне после проверки ревизии формы и до подготовки записи метаданных.
        await fs.promises.writeFile(metadataPath, external);
        return code;
      };
      const config = Configuration.get();
      await assert.rejects(save(4, 'Черновик', 'Draft'), {
        message: config.getMessage('View.Metainfo.Message.ChangedOnDisk')
      });
      rule.getRuleCode = getRuleCode;
      await assert.rejects(save(4, 'Черновик', 'Draft'), {
        message: config.getMessage('View.EditorSync.Changed')
      });
      assert.strictEqual(await fs.promises.readFile(metadataPath, 'utf8'), external);
      assert.strictEqual(rule.getEnDescription(), 'New name');
      assert.ok(session.hasUnsavedEdits());
      assert.ok(notifications.some(message => message.command === 'EditorSync.conflict'));
      assert.deepStrictEqual(savedVersions(), [2, 3]);
    } finally {
      session?.dispose();
      await fs.promises.rm(root, { recursive: true, force: true });
    }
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

function getLocalizationEditorViewProvider(): LocalizationEditorViewProvider {
  const config = Configuration.get();
  const localizationTemplatePath = TestFixture.getExtensionFilePath(
    'client',
    'templates',
    'IntegrationTestEditor.html'
  );
  const localizationEditor = new LocalizationEditorViewProvider(config, localizationTemplatePath);

  return localizationEditor;
}
