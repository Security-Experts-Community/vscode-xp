import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isMap, isScalar, isSeq, parseDocument } from 'yaml';
import { LocalizationService } from '../../agentApi/localizationService';
import { YamlHelper } from '../../helpers/yamlHelper';
import type { RuleBaseItem } from '../../models/content/ruleBaseItem';

suite('Agent localization write plans preserve YAML', () => {
  async function plan(source: string, ids: string[]) {
    const owner = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-agent-localization-'));
    const i18n = path.join(owner, 'i18n');
    const paths = ['ru', 'en'].map(language => path.join(i18n, 'i18n_' + language + '.yaml'));
    await fs.promises.mkdir(i18n);
    try {
      await Promise.all(paths.map(file => fs.promises.writeFile(file, source)));
      const candidate = {
        getRuDescription: () => 'Новое описание',
        getEnDescription: () => 'New description',
        getLocalizations: () => ids.map(id => ({
          getLocalizationId: () => id,
          getRuLocalizationText: () => 'RU ' + id,
          getEnLocalizationText: () => 'EN ' + id
        }))
      } as RuleBaseItem;
      const service = new LocalizationService(undefined, undefined, undefined);
      const writes = await service['buildLocalizationWrites'](candidate, owner);
      assert.deepStrictEqual(writes.map(write => write.file), paths);
      for (const [index, write] of writes.entries()) {
        assert.deepStrictEqual(write.expectedBytes, Buffer.from(source));
        assert.strictEqual(await fs.promises.readFile(paths[index], 'utf8'), source);
      }
      return writes.map(write => String(write.content));
    } finally {
      for (const file of paths) await fs.promises.unlink(file);
      await fs.promises.rmdir(i18n);
      await fs.promises.rmdir(owner);
    }
  }

  test('keeps comments, unknown keys and whitelisting alongside both changed translations', async () => {
    const source = [
      '# editor note',
      'Description: Original',
      'EventDescriptions:',
      '- LocalizationId: one',
      '  EventDescription: One',
      '  LocalOrder: 5 # event note',
      'LocalExtra: keep',
      'WhitelistingDescriptions:',
      '  policy: Manual',
      ''
    ].join('\n');
    const [ru, en] = await plan(source, ['one']);
    const common = {LocalExtra: 'keep', WhitelistingDescriptions: {policy: 'Manual'}};
    assert.deepStrictEqual(YamlHelper.parse(ru), {
      Description: 'Новое описание',
      EventDescriptions: [{LocalizationId: 'one', EventDescription: 'RU one', LocalOrder: 5}],
      ...common
    });
    assert.deepStrictEqual(YamlHelper.parse(en), {
      Description: 'New description',
      EventDescriptions: [{LocalizationId: 'one', EventDescription: 'EN one', LocalOrder: 5}],
      ...common
    });
    for (const text of [ru, en]) {
      assert.match(text, /# editor note/);
      assert.match(text, /# event note/);
    }
  });

  test('moves authored data with each ID and retains BOM and CRLF', async () => {
    const source = '\uFEFF' + [
      '# manual header',
      'Description: Original',
      'EventDescriptions:',
      '- LocalizationId: one',
      '  EventDescription: One',
      '  AuditCustom: one # manual one',
      '- LocalizationId: "two"',
      '  EventDescription: Two',
      '  AuditCustom: two # manual two',
      'Other: ignored',
      ''
    ].join('\r\n');
    const outputs = await plan(source, ['two', 'one']);
    for (const [index, text] of outputs.entries()) {
      const language = ['RU', 'EN'][index];
      assert.ok(text.startsWith('\uFEFF'));
      assert.match(text, /\r\n/);
      assert.doesNotMatch(text, /(?<!\r)\n/);
      assert.match(text, /# manual header/);
      const parsed = YamlHelper.parse(text);
      assert.strictEqual(parsed.Other, 'ignored');
      assert.deepStrictEqual(parsed.EventDescriptions, [
        { LocalizationId: 'two', EventDescription: language + ' two', AuditCustom: 'two' },
        { LocalizationId: 'one', EventDescription: language + ' one', AuditCustom: 'one' }
      ]);
      const nodes = parseDocument(text).get('EventDescriptions', true);
      assert.ok(isSeq(nodes));
      for (const [entryIndex, id] of ['two', 'one'].entries()) {
        const node = nodes.items[entryIndex];
        assert.ok(isMap(node));
        const custom = node.get('AuditCustom', true);
        assert.ok(isScalar(custom));
        assert.strictEqual(custom.comment?.trim(), 'manual ' + id);
      }
    }
  });
});
