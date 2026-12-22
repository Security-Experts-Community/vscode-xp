import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { inspectRepositoryStructure } from '../../models/diagnostics/staticDiagnostics';
import { getDiagnosticFindingTypeLabel, localizeDiagnosticFindingMessage } from '../../views/diagnostics/diagnosticsTexts';

suite('Content checks localization presentation', () => {
  test('static unknown placeholders and the two RU/EN field sets are reported independently', async () => {
    const home = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-content-check-'));
    const rule = path.join(home, 'formula.xp');
    try {
      await fs.promises.mkdir(path.join(home, 'i18n'));
      await fs.promises.writeFile(path.join(home, 'metainfo.yaml'),
        'EventDescriptions:\n  - LocalizationId: id\n    Criteria: true\n');
      await fs.promises.writeFile(path.join(home, 'i18n', 'i18n_ru.yaml'),
        'EventDescriptions:\n  - LocalizationId: id\n    EventDescription: "RU {src.host} {event_src.host}"\n');
      await fs.promises.writeFile(path.join(home, 'i18n', 'i18n_en.yaml'),
        'EventDescriptions:\n  - LocalizationId: id\n    EventDescription: "EN {src.host} {event_rc.host}"\n');
      const report = await inspectRepositoryStructure([rule], [], undefined, {
        'src.host': {}, 'event_src.host': {}
      });
      const unknown = report.find(finding => finding.code === 'localization-unknown-field');
      assert.deepStrictEqual(unknown?.unknownFields, ['event_rc.host']);
      assert.strictEqual(unknown?.language, 'en');
      assert.deepStrictEqual(report.find(finding => finding.code === 'placeholder-language-difference')?.placeholderDifference,
        {ruOnly:['event_src.host'],enOnly:['event_rc.host']});
      const noTaxonomy = await inspectRepositoryStructure([rule], []);
      assert.strictEqual(noTaxonomy.some(finding => finding.code === 'localization-unknown-field'), false);
    } finally { await fs.promises.rm(home, {recursive:true,force:true}); }
  });

  test('the taxonomy label and the runtime absence label describe different conditions in both locales', () => {
    assert.strictEqual(getDiagnosticFindingTypeLabel('localization-unknown-field','en'), 'Unknown field');
    assert.strictEqual(getDiagnosticFindingTypeLabel('localization-unknown-field','ru'), 'Неизвестное поле');
    assert.strictEqual(getDiagnosticFindingTypeLabel('localization-empty-placeholder','en'), 'No value');
    assert.strictEqual(getDiagnosticFindingTypeLabel('localization-empty-placeholder','ru'), 'Нет значения');
    const finding = {code:'localization-empty-placeholder',message:'Не заполнены поля выбранной локализации: event_rc.host'};
    assert.strictEqual(localizeDiagnosticFindingMessage(finding,'en'),'The event has no values for localization fields.');
    assert.strictEqual(localizeDiagnosticFindingMessage(finding,'ru'),'В событии нет значений для полей локализации.');
  });
});
