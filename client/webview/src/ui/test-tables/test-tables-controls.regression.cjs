// Targeted, in-memory tests of the real React adapter/provider. No browser, SDK or file writes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const root = path.resolve(__dirname, '../../../../..');
const jsx = (_type, props) => ({ type: _type, props });
function load(file, stubs = {}) {
  const text = fs.readFileSync(file, 'utf8');
  const output = ts.transpileModule(text, { compilerOptions: {
    target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX
  } }).outputText;
  const exports = {};
  new Function('require', 'exports', output)(name => {
    if (name.endsWith('.scss') || name.endsWith('.css')) return { default: {} };
    if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx };
    return stubs[name] ?? {};
  }, exports);
  return exports;
}

let count = 0;
const test = async (name, run) => { await run(); count++; console.log('PASS ' + name); };
async function adapter(phase, issues) {
  const effects = [], layouts = [], calls = [];
  let options, refs = 0;
  const hooks = {
    useRef: value => ({ current: refs++ === 0 ? {} : value }),
    useEffect: fn => effects.push(fn), useLayoutEffect: fn => layouts.push(fn)
  };
  const widget = { refresh: async () => calls.push('refresh'),
    setMode: value => calls.push(['mode', value]), showIssues: value => calls.push(['issues', value]),
    dispose: () => calls.push('dispose-widget') };
  const Component = load(path.join(__dirname, 'test-tables-controls.tsx'), {
    react: hooks, '~/api/vscode': { vscode: { postMessage: message => calls.push(message) } },
    '~/hooks/use-translations': { useTranslations: () => ({ TestTablesText: 'Text' }) },
    '../../../../src/views/testTables/testTablesClient': { createTestTablesClient: () => ({
      listNames: async () => [], getSchemas: async () => ({ schemas: [], issues: [] }),
      dispose: () => calls.push('dispose-client') }) },
    '../../../../src/views/testTables/testTablesEditor': { createTestTablesEditor: (_container, value) => {
      options = value; value.onModeChange('text'); return widget;
    } }
  }).default;
  const writes = [], modes = [];
  Component({ code: 'ORIGINAL', setCode: value => writes.push(value), phase, testNumber: 2,
    issues, onModeChange: mode => modes.push(mode) });
  const cleanup = layouts[0](); effects.forEach(fn => fn());
  return { options, calls, writes, modes, cleanup };
}

class Normalization {}
const backendCalls = [];
const Provider = load(path.join(root, 'client/src/views/unitTestEditor/unitTestEditorViewProvider.ts'), {
  vscode: { ProgressLocation: { Notification: 1 }, window: {
    withProgress: async (_options, fn) => { backendCalls.push('progress'); return fn({ report() {} }); }
  } },
  '../../models/content/normalization': { Normalization },
  '../../helpers/contentFileAdmission': load(path.join(root, 'client/src/helpers/contentFileAdmission.ts')),
  '../../models/tests/testStatus': {TestStatus:{Unknown:'Unknown'}},
  '../tableListsEditor/webViewProviderBase': { WebViewProviderBase: class {} },
  '../../helpers/dialogHelper': { DialogHelper: { showWarning() {}, showInfo() {} } },
  '../../helpers/exceptionHelper': { ExceptionHelper: { show(error) { throw error; } } }
}).UnitTestContentEditorViewProvider;
function provider(service, rule = {}) {
  const view = Object.create(Provider.prototype);
  Object.assign(view, { testTables: service, rule, feedback:new Map(), actualInputs:new Map(), runningTests:0, config: { getMessage: key => key },
    postMessage: async message => { backendCalls.push(message); return true; } });
  return view;
}

(async () => {
  await test('CodeSection retains the same Monaco element in Text and Tables modes', async () => {
    const CodeEditor = () => undefined;
    const Controls = () => undefined;
    let mode = 'text', stateCall = 0;
    const Component = load(path.join(root,
      'client/webview/src/pages/unit-test-editor/components/code-section/code-section.tsx'), {
      react: { useState: () => [stateCall++ % 2 ? mode : false, () => undefined] },
      '~/hooks/use-translations': { useTranslations: () => ({ WordWrap: 'Wrap' }) },
      '~/ui/checkbox/checkbox': { default: () => undefined },
      '~/ui/code-editor/code-editor': { default: CodeEditor },
      '~/ui/test-tables/test-tables-controls': { default: Controls }
    }).default;
    const find = (element, type) => {
      if (!element) return undefined;
      if (element.type === type) return element;
      const children = element.props?.children;
      return (Array.isArray(children) ? children : [children]).map(child => find(child, type)).find(Boolean);
    };
    const render = phase => Component({ title: 'Input', code: 'UNCHANGED', setCode() {}, tablePhase: phase, testNumber: 1 });
    const text = render('input'); mode = 'tables'; const tables = render('input');
    assert.equal(find(text, CodeEditor).props.code, 'UNCHANGED');
    assert.equal(find(tables, CodeEditor).props.code, 'UNCHANGED');
    assert.ok(find(text, Controls)); assert.ok(find(tables, Controls));
    assert.equal(find(render(undefined), Controls), undefined, 'NF has no table controls');
  });
  await test('both .sc panes use the shared widget with only their own add phase and no whitelisting', async () => {
    for (const phase of ['input', 'expectation']) {
      const a = await adapter(phase);
      assert.deepEqual(a.options.allowedPhases, [phase]);
      assert.equal(a.options.getWhitelistingCode, undefined);
      assert.deepEqual(a.writes, []);
      a.options.onModeChange('tables'); a.options.onModeChange('text');
      assert.deepEqual(a.writes, [], 'toggling must never change test text');
      a.cleanup();
      assert.deepEqual(a.calls.slice(-2), ['dispose-widget', 'dispose-client']);
    }
  });
  await test('getCode reflects consecutive widget writes before a React render', async () => {
    const a = await adapter('input');
    a.options.setCode('FIRST'); assert.equal(a.options.getCode(), 'FIRST');
    a.options.setCode('SECOND'); assert.equal(a.options.getCode(), 'SECOND');
    assert.deepEqual(a.writes, ['FIRST', 'SECOND']); a.cleanup();
  });
  await test('authoritative pane issues are shown in Tables, not silently hidden in Text', async () => {
    const issue = { code: 'required-column', blockIndex: 0, table: 'T', row: 0, column: 'id' };
    const a = await adapter('input', [issue]);
    assert.ok(a.calls.some(value => Array.isArray(value) && value[0] === 'mode' && value[1] === 'tables'));
    assert.ok(a.calls.some(value => Array.isArray(value) && value[0] === 'issues' && value[1][0] === issue)); a.cleanup();
  });
  await test('table schema RPC is handled even while a unit operation is busy', async () => {
    let handled = false;
    const view = provider({ handleMessage: async () => { handled = true; return true; } });
    view.operation = { id: 'running' };
    await view.receiveMessageFromWebView({ command: 'TestTables.getSchemas', requestId: 'rpc' });
    assert.equal(handled, true); assert.equal(view.operation.id, 'running');
  });
  await test('every mutating entrypoint finishes table validation before entering session.write', async () => {
    for (const command of ['UnitTestEditor.saveAllTests',
      'UnitTestEditor.updateExpectation', 'UnitTestEditor.updateAllExpectations']) {
      let finished = 0, inWrite = false, guarded = 0;
      const view = provider({ handleMessage: async () => false, validateDrafts: async () => {
        assert.equal(inWrite, false, 'slow catalog scan must not run after the disk snapshot');
        await Promise.resolve(); finished++; return [];
      } });
      view.session = { handleMessage: async () => false, write: async (_message, action) => {
        assert.equal(finished, 2, command + ': both panes must be checked before the disk guard');
        guarded++; inWrite = true;
        try { return await action(); } finally { inWrite = false; }
      } };
      view.saveTests = async (_drafts, alreadyValidated) => {
        assert.equal(alreadyValidated, true); return false; // Do not run a real test backend.
      };
      view.updateTestExpectation = async () => assert.equal(inWrite, true);
      view.updateAllExpectations = async () => assert.equal(inWrite, true);
      await view.receiveMessageFromWebView({ command, operationId: command,
        payload: { testNumber: 1, tests: [{ inputData: 'INPUT', expectationData: 'EXPECT' }] } });
      assert.equal(guarded, 1);
    }
  });
  await test('Run validates table drafts before its read-only saved-form guard and never enters session.write', async () => {
    for (const command of ['UnitTestEditor.runAllTests', 'UnitTestEditor.runTest']) {
      let validations=0,reads=0,checked=0,runs=0;
      const view=provider({handleMessage:async()=>false,validateDrafts:async()=>{validations++;return [];}});
      view.session={handleMessage:async()=>false,readCurrent:async(_message,action)=>{
        assert.equal(validations,2);reads++;return action();
      },write:async()=>assert.fail('Run must not save a draft')};
      view.assertFormMatches=()=>{checked++;};view.saveTests=async()=>assert.fail('Run must not call saveTests');
      view.runAllTests=async()=>{assert.equal(checked,1);runs++;};
      view.runTest=async()=>{assert.equal(checked,1);runs++;};
      await view.receiveMessageFromWebView({command,operationId:command,payload:{testNumber:1,tests:[{inputData:'INPUT',expectationData:'EXPECT'}]}});
      assert.equal(reads,1);assert.equal(runs,1);
    }
  });
  await test('external change during schema preflight reaches the disk guard before any save', async () => {
    let edited = false, guarded = false, scans = 0, release;
    const gate = new Promise(resolve => { release = resolve; });
    const view = provider({ handleMessage: async () => false, validateDrafts: async () => {
      scans++; await gate; return [];
    } });
    view.session = { handleMessage: async () => false, write: async () => {
      guarded = true; assert.equal(edited, true, 'snapshot is taken after the external edit');
      return false; // Simulate the existing session guard refusing its changed baseline.
    } };
    view.saveTests = () => assert.fail('guarded external edit must not reach model/file mutations');
    const pending = view.receiveMessageFromWebView({ command: 'UnitTestEditor.saveAllTests',
      payload: { tests: [{ inputData: 'INPUT', expectationData: 'EXPECT' }] } });
    // Let the read-only preflight enter both schema requests, without completing either.
    for (let turn = 0; turn < 8 && scans !== 2; turn++) await Promise.resolve();
    assert.equal(scans, 2); assert.equal(guarded, false);
    edited = true; release(); await pending; assert.equal(guarded, true);
  });
  await test('invalid table draft refuses Save before progress, model setters or writes', async () => {
    backendCalls.length = 0;
    const issue = { code: 'null-not-allowed', table: 'T', row: 0, column: 'id' };
    const view = provider({ validateDrafts: async drafts => drafts[0].code === 'INPUT'
      ? [{ number: 1, issues: [issue] }] : [], validationMessage: () => 'invalid' }, {
      getUnitTests() { assert.fail('validation must precede model access'); },
      setUnitTests() { assert.fail('invalid save cannot mutate'); },
      saveUnitTests() { assert.fail('invalid save cannot write'); }
    });
    assert.equal(await view.saveTests([{ inputData: 'INPUT', expectationData: 'EXPECT' }]), false);
    assert.equal(backendCalls.includes('progress'), false);
    const message = backendCalls.find(value => value.command === 'UnitTestEditor.tableIssues');
    assert.deepEqual(message.payload.drafts[0], { number: 1, inputData: 'INPUT', expectationData: 'EXPECT',
      inputIssues: [issue], expectationIssues: [] });
  });
  await test('valid input and partial expectation are checked separately before model mutation', async () => {
    backendCalls.length = 0;
    const validated = [];
    const model = {getNumber:()=>1,setNumber(){backendCalls.push('set-number');},setRule(){},
      getTestInputData:()=>'',getTestExpectation:()=>'',setTestInputData(){},setTestExpectation(){},
      getStatus:()=> 'Unknown',setStatus(){},setActualEvent(){}};
    const view = provider({ validateDrafts: async drafts => { validated.push(drafts[0].code); return []; } }, {
      getName:()=> 'TablesFixture', getUnitTests: () => [model], setUnitTests: () => backendCalls.push('set-tests'),
      saveUnitTests: async () => backendCalls.push('write')
    });
    assert.equal(await view.saveTests([{ inputData: 'table_list {"T":[{"id":1}]}',
      expectationData: 'expect table_list {"T":[{}]}' }]), true);
    assert.deepEqual(validated, ['table_list {"T":[{"id":1}]}', 'expect table_list {"T":[{}]}']);
    assert.ok(backendCalls.indexOf('set-tests') > backendCalls.indexOf('progress'));
  });
  await test('NF drafts bypass .sc table parsing and catalog access', async () => {
    const view = provider({ validateDrafts: () => assert.fail('NF is raw/JSON, not test code') }, new Normalization());
    assert.equal(await view.validateTableDrafts([{ inputData: 'table_list is a raw log', expectationData: '{}' }]), true);
  });
  await test('validation issues are bound to a draft and cleared on edits/removal', async () => {
    const esbuild = require('esbuild');
    const Module = require('node:module');
    const code = esbuild.buildSync({ stdin: {
      contents: `export {state, useActions} from './pages/unit-test-editor/store';`,
      resolveDir: path.join(root, 'client/webview/src'), loader: 'ts'
    }, alias: { '~': path.join(root, 'client/webview/src') }, bundle: true,
      platform: 'node', format: 'cjs', write: false }).outputFiles[0].text;
    const module = new Module(path.join(root, 'client/webview/table-issues-check.cjs'));
    module.filename = path.join(root, 'client/webview/table-issues-check.cjs');
    module.paths = Module._nodeModulePaths(root); module._compile(code, module.filename);
    const { state, useActions } = module.exports, actions = useActions();
    actions.setData([{ inputData: 'A', expectationData: 'E', actualData: '', status: 'Unknown' }]);
    const issue = { number: 1, inputData: 'A', expectationData: 'E',
      inputIssues: [{ code: 'required-column' }], expectationIssues: [] };
    actions.setTableIssues([issue]); assert.equal(state.tableIssues[1].inputIssues.length, 1);
    actions.updateTest(0, { inputData: 'B' }); assert.equal(state.tableIssues[1], undefined);
    actions.setTableIssues([issue]); assert.equal(state.tableIssues[1], undefined, 'ignore late A issues');
    actions.setTableIssues([{ ...issue, inputData: 'B' }]); actions.deleteTest(0);
    assert.deepEqual(Object.keys(state.tableIssues), []);
  });
  await test('React entry resolves shared widget, CSS and model imports without emitting files', async () => {
    const esbuild = require('esbuild');
    const result = esbuild.buildSync({
      entryPoints: [path.join(root, 'client/webview/src/pages/unit-test-editor/components/code-section/code-section.tsx')],
      alias: { '~': path.join(root, 'client/webview/src') }, bundle: true, platform: 'browser',
      format: 'esm', write: false, loader: { '.scss': 'empty', '.css': 'empty' },
      external: ['@monaco-editor/react', 'monaco-editor']
    });
    assert.ok(result.outputFiles[0].text.includes('createTestTablesEditor'));
  });
  console.log(`${count} table adapter/provider checks passed`);
})().catch(error => { console.error(error); process.exitCode = 1; });
