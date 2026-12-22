import * as assert from 'assert';
import { inspectLocalizationDraft } from '../../models/localization/localizationQuickCheck';

suite('Localization quick check presentation', () => {
  test('keeps only differing placeholders and reports unknown names separately', () => {
    const result = inspectLocalizationDraft({
      RuDescription: 'Описание', EnDescription: 'Description', LocalizationIds: ['event'],
      Criteria: ['event_src.ost = "host"'],
      RuLocalizations: ['{subject.account.name} {event_src.host} {event_src.host}'],
      EnLocalizations: ['{subject.account.name} {event_src.ost}']
    }, { taxonomy: { 'subject.account.name': { type: 'String' }, 'event_src.host': { type: 'String' } } });
    const mismatch = result.issues.find(issue => issue.code === 'placeholder-set-mismatch');
    assert.deepStrictEqual(mismatch?.placeholderDifference, { ruOnly: ['event_src.host'], enOnly: ['event_src.ost'] });
    assert.strictEqual(mismatch?.relatedTarget, 'ru');
    assert.strictEqual(result.issues.find(issue => issue.code === 'placeholder-unknown-field')?.field, 'event_src.ost');
    assert.strictEqual(result.issues.find(issue => issue.code === 'criteria-unknown-field')?.field, 'event_src.ost');
  });
});
