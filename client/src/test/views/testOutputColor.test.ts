import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { runInNewContext } from 'vm';

type Token = { text: string; kind?: string };

function colorizer(): {
  tokenize(source: string, mode?: 'test'): Token[];
  highlight(target: unknown, source: string): void;
  formatFullTest(source: string): string;
} {
  const file = path.join(__dirname, '..', '..', '..', 'templates', 'shared', 'test-output-color.js');
  const sandbox = { window: { XpTestOutput: undefined } };
  runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
  return sandbox.window.XpTestOutput;
}

suite('SDK output highlighting', () => {
  test('preserves log lines, JSON keys, escaped values and numeric literals byte for byte', () => {
    const text = 'SDK progress\r\n{ "path": "C:\\Windows\\x.exe", "id": 90071992547409930, "ok": false, "empty": null }\r\nFinished';
    const tokens = colorizer().tokenize(text);
    assert.equal(tokens.map(token => token.text).join(''), text);
    assert.deepEqual(Array.from(tokens.filter(token => token.kind), token => `${token.kind} ${token.text}`), [
      'key "path"', 'string "C:\\Windows\\x.exe"', 'key "id"', 'number 90071992547409930', 'key "ok"',
      'literal false', 'key "empty"', 'literal null'
    ]);
  });

  test('keeps large and truncated output unchanged after limiting syntax spans', () => {
    const supplied = '{"data": "' + '\\"'.repeat(20000) + '\n' + '{"repeat": 17}\n'.repeat(12000);
    const tokens = colorizer().tokenize(supplied);
    assert.ok(tokens.length <= 20002);
    assert.equal(tokens.map(token => token.text).join(''), supplied);
  });

  test('colors XP directives and comments alongside JSON literals in a full test', () => {
    const text = '# expect "unparsed"\nexpect not 1 { "label": "not # a comment", "count": -2, "enabled": true }';
    const tokens = colorizer().tokenize(text, 'test');
    assert.equal(tokens.map(token => token.text).join(''), text);
    assert.deepEqual(Array.from(tokens.filter(token => token.kind), token => `${token.kind} ${token.text}`), [
      'comment # expect "unparsed"', 'keyword expect', 'keyword not', 'number 1', 'key "label"', 'string "not # a comment"',
      'key "count"', 'number -2', 'key "enabled"', 'literal true'
    ]);
  });

  test('adds text and span nodes for hostile event values', () => {
    type Node = { className?: string; textContent?: string };
    const output: Node[] = [];
    const fragment = { append: (value: Node) => output.push(value) };
    const target = {
      ownerDocument: {
        createDocumentFragment: () => fragment,
        createTextNode: (textContent: string) => ({ textContent }),
        createElement: (tag: string) => {
          assert.equal(tag, 'span');
          return {};
        }
      },
      replaceChildren: (value: unknown) => assert.equal(value, fragment)
    };
    const source = '{"value":"<img src=x onerror=alert(1)>"}';
    colorizer().highlight(target, source);
    assert.equal(output.map(node => node.textContent).join(''), source);
    assert.equal(output.find(node => node.className === 'xp-output-string')?.textContent, '"<img src=x onerror=alert(1)>"');
  });

  test('indents compact test objects without transforming escapes, large numbers or duplicate keys', () => {
    const source = '\ufefftable_list default\r\n# Comment {"keep":true}\r\n' +
      'expect 1 {"value":900719925474099300001,"value":-0,"items":[1.00e+309,{"text":"\\u00ff \\"{,}"}]}\r\n' +
      '\t{"second":null} # comment\r\n';
    const display = colorizer().formatFullTest(source);
    assert.equal(display, '\ufefftable_list default\r\n# Comment {"keep":true}\r\n' +
      'expect 1 {\r\n  "value": 900719925474099300001,\r\n  "value": -0,\r\n  "items": [\r\n    1.00e+309,\r\n' +
      '    {\r\n      "text": "\\u00ff \\"{,}"\r\n    }\r\n  ]\r\n}\r\n' +
      '\t{\r\n\t  "second": null\r\n\t} # comment\r\n');
    assert.equal(colorizer().formatFullTest(display), display);
  });

  test('keeps multiline, malformed and SDK-specific objects in their source form', () => {
    const prefix = 'table_list {\n  "T": [\n    {"a":1,"b":2}\n  ]\n}\nexpect 0 {"trailing": true, }\n' +
      'expect any {"malformed": [1,]}\n';
    const tail = 'expect not { "unfinished":';
    assert.equal(colorizer().formatFullTest(prefix + 'expect 1 {"valid":true}\n' + tail),
      prefix + 'expect 1 {\n  "valid": true\n}\n' + tail);
  });

  test('keeps original source if indentation would expand an unusually large preview', () => {
    const format = colorizer().formatFullTest;
    const hugeIndent = ' '.repeat(50_000);
    const indented = 'expect 1 {"first":0}\n' + hugeIndent + '{"a":[1,2,3,4]}';
    const manyBlocks = ('  {"large":{"list":[[false,17],[true,22]]}}\n').repeat(12000);
    assert.equal(format(indented), indented);
    assert.equal(format(manyBlocks), manyBlocks);
  });
});
