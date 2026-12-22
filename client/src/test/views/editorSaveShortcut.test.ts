import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const script = fs.readFileSync(path.resolve(__dirname, '../../../templates/js/editor-sync.js'), 'utf8');

function shortcut(platform: string) {
  const sent: { command: string; editorVersion?: number; dirty?: boolean }[] = [];
  let dispatch: (event: unknown) => void;
  let receive: (event: { data: unknown }) => void;
  let draft = '', inert = false, mounted = true;
  const button = {
    disabled: false,
    closest: () => inert,
    click: () => sync.postMessage({ command: 'save' })
  };
  const sandbox = vm.createContext({
    crypto: { randomUUID: () => 'shortcut-test' }, navigator: { platform },
    window: { addEventListener: (type: string, handler: typeof receive) => { if (type === 'message') receive = handler; } },
    document: {
      addEventListener: (type: string, handler: typeof dispatch, capture: boolean) => {
        if (type === 'keydown') { assert.strictEqual(capture, true); dispatch = handler; }
      },
      getElementById: () => null,
      querySelector: (selector: string) => mounted && selector === '[data-editor-save]' ? button : null,
      querySelectorAll: () => []
    }
  });
  vm.runInContext(script, sandbox);
  const sync = sandbox.XpEditorSync.create({ postMessage: (message: typeof sent[number]) => sent.push(message) }, () => draft);
  receive({ data: { command: 'EditorSync.bound', document: 'shortcut-test', revision: 1 } });
  return {
    button, sent,
    edit: (value: string) => { draft = value; },
    reload: () => { inert = true; },
    unmount: () => { mounted = false; },
    press(modifiers: Record<string, boolean>) {
      let prevented = false, stopped = false;
      dispatch({ code: 'KeyS', ...modifiers, preventDefault: () => { prevented = true; }, stopPropagation: () => { stopped = true; } });
      return { prevented, stopped };
    }
  };
}

suite('Editor save shortcut', () => {
  test('dispatches the same save snapshot as the button and preserves dirty until acknowledgement', () => {
    const editor = shortcut('Win32');
    editor.edit('draft');
    assert.deepStrictEqual(editor.press({ ctrlKey: true }), { prevented: true, stopped: true });
    const [state, save] = editor.sent.slice(-2);
    assert.strictEqual(save?.command, 'save');
    assert.strictEqual(save?.editorVersion, 2);
    assert.strictEqual(state?.dirty, true);
    editor.press({ ctrlKey: true, repeat: true });
    editor.press({ ctrlKey: true, shiftKey: true });
    editor.press({ ctrlKey: true, isComposing: true });
    editor.button.disabled = true;
    editor.press({ ctrlKey: true });
    editor.button.disabled = false;
    editor.reload();
    editor.press({ ctrlKey: true });
    assert.strictEqual(editor.sent.filter(message => message.command === 'save').length, 1);
  });

  test('uses Cmd on macOS and leaves pages without an editor save button alone', () => {
    const editor = shortcut('MacIntel');
    assert.deepStrictEqual(editor.press({ ctrlKey: true }), { prevented: false, stopped: false });
    assert.deepStrictEqual(editor.press({ metaKey: true }), { prevented: true, stopped: true });
    editor.unmount();
    assert.deepStrictEqual(editor.press({ metaKey: true }), { prevented: false, stopped: false });
    assert.strictEqual(editor.sent.filter(message => message.command === 'save').length, 1);
  });
});
