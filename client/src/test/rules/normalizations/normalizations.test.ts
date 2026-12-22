import * as vscode from 'vscode';
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

import { getDocUri, testCompletion, TestFixture } from '../../helper';
import { Normalization } from '../../../models/content/normalization';
import { ContentTreeProvider } from '../../../views/contentTree/contentTreeProvider';
import { Configuration } from '../../../models/configuration';

suite('Нормализация', () => {
  const docUri = getDocUri(path.join('completion', 'completion.xp'));

  test('Наличие автодополнения', async () => {
    const completions = await testCompletion(docUri, new vscode.Position(0, 0));
    assert.ok(completions.items.length > 0);
  });

  test('Успешный парсинг нормализации', async () => {
    const rulePath = TestFixture.getNormalizationPath('1001_Application_Error');
    const normalization = await Normalization.parseFromDirectory(rulePath);

    assert.strictEqual(normalization.getName(), '1001_Application_Error');
    assert.ok(normalization.getCommand());
  });

  test('Успешная сработка нажатия на нормализации', async () => {
    const rulePath = TestFixture.getNormalizationPath('1001_Application_Error');
    const normalization = await Normalization.parseFromDirectory(rulePath);

    const commandResult = await vscode.commands.executeCommand(
      ContentTreeProvider.onRuleClickCommand,
      normalization
    );
    assert.ok(commandResult);
  });

  test('Перименование нормализации без кода', async () => {
    const rulePath = TestFixture.getNormalizationPath('empty_normalization_code');
    const normalization = await Normalization.parseFromDirectory(rulePath);
    const newName = 'NEW_NORMALIZATION_NAME';
    const oldObjectId = normalization.getMetaInfo().getObjectId();
    assert.ok(oldObjectId);
    assert.strictEqual(await normalization.getRuleCode(), '');

    await normalization.rename(newName);

    assert.strictEqual(normalization.getName(), newName);
    assert.strictEqual(normalization.getMetaInfo().getObjectId(), oldObjectId);
    assert.strictEqual(await normalization.getRuleCode(), '');
  });

  test('ObjectID сохраняется при переименовании нормализации с кодом', async () => {
    const oldName = '1001_Application_Error';
    const newName = 'New_normalization1';
    const ruleCode = (name: string) =>
      `TEXT = 'Application error'\nid = "PT_Microsoft_Windows_eventlog_${name}"\n`;
    const tmpPath = TestFixture.getTmpPath();
    try {
      const rulePath = path.join(tmpPath, oldName);
      await fs.promises.cp(TestFixture.getNormalizationPath(oldName), rulePath, { recursive: true });
      const normalization = await Normalization.parseFromDirectory(rulePath);
      const oldObjectId = normalization.getMetaInfo().getObjectId();
      assert.ok(oldObjectId);
      await normalization.setRuleCode(ruleCode(oldName));

      await normalization.rename(newName);

      assert.strictEqual(normalization.getName(), newName);
      assert.strictEqual(normalization.getMetaInfo().getObjectId(), oldObjectId);
      assert.strictEqual(await normalization.getRuleCode(), ruleCode(newName));
    } finally {
      await fs.promises.rm(tmpPath, { recursive: true, force: true });
    }
  });

  test('Правильное создание ObjectID', async () => {
    Configuration.get().setContentPrefix('LOC');

    const rulePath = TestFixture.getNormalizationPath('empty_normalization_code');
    const normalization = await Normalization.parseFromDirectory(rulePath);
    const expectedObjectId = 'LOC-NF-196826125';
    assert.strictEqual(normalization.generateObjectId(), expectedObjectId);
    assert.strictEqual(normalization.getMetaInfo().getObjectId(), expectedObjectId);
  });
});
