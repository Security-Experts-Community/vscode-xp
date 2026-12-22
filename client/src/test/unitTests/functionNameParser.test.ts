import * as assert from 'assert';
import { FunctionNameParser } from '../../providers/function/functionNameParser';

suite('Парсинг имен функций', () => {
  test('Вложенный вызов функций', () => {
    const parser = new FunctionNameParser();

    const text = '        and lower()';
    const actualFunctionName = parser.parse(text, 18);

    assert.strictEqual('lower', actualFunctionName);
  });

  test('Простой вызов', () => {
    const parser = new FunctionNameParser();

    const text = '        and lower(replace())';
    const actualFunctionName = parser.parse(text, 26);

    assert.strictEqual('replace', actualFunctionName);
  });

  test('Аргументы списка, строки и комментария не сдвигают текущий аргумент вызова', () => {
    const parser = new FunctionNameParser();
    const source = 'regex(\r\n lower("fake("), # fake(,\r\n ["A,B", "C"], 1';
    assert.deepEqual(parser.parseCall(source, source.length), { name: 'regex', activeParameter: 2 });
  });

  test('Имя макроса и вызов в комментарии не открывают подсказку функции', () => {
    const parser = new FunctionNameParser();
    for (const source of ['filter::lower(', 'lower(# fake(', '$object.lower(']) {
      assert.equal(parser.parseCall(source, source.length), null);
    }
  });
});
