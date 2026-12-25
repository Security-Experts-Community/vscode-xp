const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const ts = require('typescript');

const source = readFileSync(join(__dirname, 'code-section.tsx'), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020 }
});

// Render the section without loading VS Code or Monaco. Each pane has its own hook state.
function createPane({ readOnly = false, tablePhase } = {}) {
  let wrap, mode, checkbox, editor, tables;
  const modules = {
    react: { useState: initial => typeof initial === 'boolean'
      ? [wrap ?? initial, value => { wrap = value; }]
      : [mode ?? initial, value => { mode = value; }] },
    'react/jsx-runtime': { jsx: (type, props) => typeof type === 'function' && type(props), jsxs: () => {} },
    '~/hooks/use-translations': { useTranslations: () => ({ WordWrap: 'Wrap' }) },
    '~/ui/checkbox/checkbox': { default: props => { checkbox = props; } },
    '~/ui/code-editor/code-editor': { default: props => { editor = props; } },
    '~/ui/test-tables/test-tables-controls': { default: props => { tables = props; } },
    './code-section.module.scss': { default: {} }
  };
  const component = {};
  new Function('require', 'exports', outputText)(name => modules[name], component);
  return () => {
    component.default({ title: 'Test', code: 'UNCHANGED', readOnly, tablePhase, testNumber: 1,
      setCode: () => assert.fail('Unexpected edit') });
    assert.equal(editor.code, 'UNCHANGED');
    assert.equal(checkbox.isChecked, editor.wordWrap);
    return { checkbox, tables };
  };
}

test('unit test panes wrap by default and can be toggled independently without editing the test', () => {
  const panes = [createPane({ tablePhase: 'input' }), createPane({ tablePhase: 'expectation' }), createPane({ readOnly: true })];
  const states = () => panes.map(render => render().checkbox.isChecked);
  assert.deepEqual(states(), [true, true, true]);
  for (const [index, render] of panes.entries()) {
    render().checkbox.onChange(false);
    if (index < 2) {
      render().tables.onModeChange('tables');
      assert.deepEqual(states(), panes.map((_, i) => i !== index));
      render().tables.onModeChange('text');
    }
    assert.deepEqual(states(), panes.map((_, i) => i !== index));
    render().checkbox.onChange(true);
    assert.deepEqual(states(), [true, true, true]);
  }
});
