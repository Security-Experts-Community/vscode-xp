import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

suite('Knowledge base item menus', () => {
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../../package.json'), 'utf8'));
  const commands = {unit:'ModularTestEditorView.showEditor', integration:'IntegrationTestEditorView.showEditor',
    metadata:'MetaInfoView.showMetaInfoEditor', locale:'LocalizationView.showLocalizationEditor',
    side:'xp.contentTree.openToSideCommand'};
  type Item = { command:string; when:string; group:string };
  const labels = manifest.contributes.menus['view/item/context'] as Item[];
  const itemType = (type:string) => labels
    .filter(item => item.when.includes('view == KnowledgebaseTree')&&
      [...item.when.matchAll(/viewItem == (\w+)/g)].some(match=>match[1]===type)&&
      Object.values(commands).includes(item.command))
    .sort((a,b) => a.group.localeCompare(b.group))
    .map(item => item.command);

  test('common content editors come before opening to the side', () => {
    const {unit,integration,metadata,locale,side}=commands;
    assert.deepStrictEqual(itemType('Normalization'),[unit,locale,metadata,side]);
    assert.deepStrictEqual(itemType('Correlation'),[integration,metadata,locale,unit,side]);
    assert.deepStrictEqual(itemType('Enrichment'),[metadata,locale,integration,unit,side]);
    assert.deepStrictEqual(itemType('Aggregation'),[metadata,integration,locale,side]);
    assert.deepStrictEqual(itemType('Macros'),[metadata,side]);
    assert.deepStrictEqual(itemType('Table'),[metadata,locale]);
  });
});
