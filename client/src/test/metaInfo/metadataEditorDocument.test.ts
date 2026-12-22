import * as assert from 'assert';
import { YamlHelper } from '../../helpers/yamlHelper';
import { XPObjectType } from '../../models/content/xpObjectType';
import { MetaInfoEditorDocument } from '../../views/metaInfo/metaInfoEditorDocument';
import { MetadataEditorInputError, validateMetadataDates } from '../../views/metaInfo/metadataEditorValidation';

const apply = (raw: unknown, fields: unknown, kind = XPObjectType.Correlation) =>
  MetaInfoEditorDocument.apply(raw, fields, kind, true);

suite('Metadata editor form', () => {
  test('preserves date styles and independent YAML when editing calendar dates', () => {
    const yaml = '# dates\r\nExpertContext:\r\n  Created: \'24.08.2021\' # original\r\n' +
      '  Updated: "18.11.2025"\r\n  KnowledgeHolders: [Existing]\r\nOpaque: [1, null]\r\n';
    const raw = YamlHelper.parse(yaml);
    const updated = apply(raw, { Created: '29.02.2024', Updated: '21.11.2025' });
    assert.strictEqual(YamlHelper.patchPreservingComments(updated, yaml, 'metadata'),
      yaml.replace('24.08.2021', '29.02.2024').replace('18.11.2025', '21.11.2025'));
    assert.deepStrictEqual(apply(raw, { Created: '24.08.2021', Updated: '18.11.2025' }), raw);
    assert.throws(() => apply(raw, { Updated: '29.02.2025' }), error =>
      error instanceof MetadataEditorInputError && error.issue.field === 'Updated' && error.issue.code === 'InvalidDate');
    assert.throws(() => apply(raw, { Created: '' }));
    assert.throws(() => apply(raw, { Created: '20.11.2025' }), error =>
      error instanceof MetadataEditorInputError && error.issue.field === 'Created' && error.issue.code === 'DateOrder');
    const reversed = { ExpertContext: { Created: '02.04.2025', Updated: '01.04.2025' } };
    assert.deepStrictEqual(apply(reversed, { ContentLabels: ['Label'] }), { ...reversed, ContentLabels: ['Label'] });
  });

  test('local date validation identifies both bad fields and preserves a legacy untouched date', () => {
    const saved = { Created: '4.03.2020', Updated: '18.11.2025' };
    assert.deepStrictEqual(validateMetadataDates(saved, { Created: '30.02.2021', Updated: '31.02.2026' }), [
      { field: 'Created', code: 'InvalidDate' }, { field: 'Updated', code: 'InvalidDate' }
    ]);
    assert.deepStrictEqual(validateMetadataDates(saved, { Updated: '01.03.2020' }), [{ field: 'Updated', code: 'DateOrder' }]);
    assert.deepStrictEqual(validateMetadataDates(saved, { Created: saved.Created, Updated: '19.11.2025' }), []);
  });

  test('preserves legacy top-level authors and dates', () => {
    const raw = { ObjectId: 'PT-CR-1234', KnowledgeHolders: ['Existing'], Created: '4.03.2020' };
    assert.strictEqual(MetaInfoEditorDocument.state(raw, XPObjectType.Correlation).metaInfo.Created, '4.03.2020');
    assert.deepStrictEqual(apply(raw, { Created: '4.03.2020', Updated: '12.02.2026' }),
      { ...raw, Updated: '12.02.2026' });
    assert.deepStrictEqual(MetaInfoEditorDocument.apply(raw, { Updated: '12.02.2026' }, XPObjectType.Correlation), raw);
  });

  test('adds NF EventSources under Manual and leaves Auto and existing Manual entries intact', () => {
    const yaml = 'ObjectId: PT-NF-77\nContentRelations:\n  Uses:\n    SIEMKB:\n' +
      '      Auto: # calculated\n        EventSources:\n          PT-ES-2: Automatic_Source\n' +
      '      Manual:\n        EventSources:\n          PT-ES-3: Earlier_Source # keep\n';
    const raw = YamlHelper.parse(yaml);
    const fields = { ManualDependencyAdditions: [{ category: 'EventSources', objectId: 'PT-ES-4', name: 'Manual_Source' }] };
    const updated = apply(raw, fields, XPObjectType.Normalization);
    const result = YamlHelper.patchPreservingComments(updated, yaml, 'metadata');
    assert.ok(result.includes('# calculated'));
    assert.ok(result.includes('PT-ES-3: Earlier_Source # keep'));
    assert.deepStrictEqual(YamlHelper.parse(result).ContentRelations.Uses.SIEMKB, {
      Auto: { EventSources: { 'PT-ES-2': 'Automatic_Source' } },
      Manual: { EventSources: { 'PT-ES-3': 'Earlier_Source', 'PT-ES-4': 'Manual_Source' } }
    });
    assert.deepStrictEqual(apply(updated, fields, XPObjectType.Normalization), updated);
    const pinned = apply(raw, {
      ManualDependencyAdditions: [{ category: 'EventSources', objectId: 'PT-ES-2', name: 'Automatic_Source' }]
    }, XPObjectType.Normalization);
    assert.strictEqual(pinned.ContentRelations.Uses.SIEMKB.Manual.EventSources['PT-ES-2'], 'Automatic_Source');
    assert.throws(() => apply(raw, {
      ManualDependencyAdditions: [{ category: 'EventSources', objectId: 'PT-ES-2', name: 'Different_Source' }]
    }, XPObjectType.Normalization), error => error instanceof MetadataEditorInputError &&
      error.issue.field === 'name' && error.issue.code === 'DependencyNameMismatch' && error.issue.dependencyId === 'PT-ES-2');
    assert.throws(() => apply(raw, {
      ManualDependencyAdditions: [{ category: 'EventSources', objectId: 'PT-ES-3', name: 'Overwrite' }]
    }, XPObjectType.Normalization));
    assert.throws(() => apply(raw, fields, XPObjectType.Macro));
    assert.throws(() => apply({ ContentRelations: { Uses: { SIEMKB: { Manual: [] } } } }, fields, XPObjectType.Normalization));
  });
});
