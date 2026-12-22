import * as assert from 'assert';
import * as vscode from 'vscode';

import { activate, TestFixture, toRange } from '../helper';

suite('Валидация первого параметра макроса вайтлистинга и имени правила', async () => {
  test('Отличается имя корреляции и первый параметр макроса вайтлистинга в корреляции', async () => {
    const docUri = TestFixture.getValidationUri('whitelisting_and_corr_name_error.co');
    await activate(docUri);
    const diagnostics = vscode.languages.getDiagnostics(docUri);
    const message = /^ru(?:-|_|$)/i.test(vscode.env.language)
      ? 'Первый аргумент CheckWL отличается от имени правила.'
      : 'The first CheckWL argument differs from the rule name.';
    assert.deepStrictEqual(diagnostics.map(({ message, range, severity, source }) => (
      { message, range, severity, source }
    )), [
      {
        message,
        range: toRange(5, 43, 5, 56),
        severity: vscode.DiagnosticSeverity.Warning,
        source: 'xp'
      }
    ]);
  });
});
