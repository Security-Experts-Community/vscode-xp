import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { EditorDocumentSession } from '../../views/editorDocumentSession';
import { Configuration } from '../../models/configuration';

suite('Editor disk and unsaved-state synchronization', () => {
  const sessionError = (key: string) => (error: Error) =>
    error.message === Configuration.get().getMessage(`View.EditorSync.${key}`);
  let root: string;
  let file: string;
  let session: EditorDocumentSession;
  let messages: any[];
  let reloads: string[];
  let cleanReply: boolean;
  setup(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-editor-sync-'));
    file = path.join(root, 'formula.xp');
    await fs.promises.writeFile(file, 'original');
    messages = []; reloads = []; cleanReply = true;
    session = await EditorDocumentSession.create(root,
      async () => { reloads.push(await fs.promises.readFile(file, 'utf8')); },
      async (message: any) => {
        messages.push(message);
        if (message.command === 'EditorSync.prepareReload') queueMicrotask(() => {
          void session.handleMessage({ command: 'EditorSync.reloadReply', document: 'test', clean: cleanReply });
        });
        return true;
      });
    await session.handleMessage({ command: 'EditorSync.ready', document: 'test', version: 1, dirty: false });
  });
  teardown(async () => { session.dispose(); await fs.promises.rm(root, { recursive: true, force: true }); });
  test('a stale form cannot overwrite a file changed after it opened', async () => {
    await fs.promises.writeFile(file, 'external');
    let wrote = false;
    await assert.rejects(session.write({}, async () => { wrote = true; }), sessionError('Changed'));
    assert.strictEqual(wrote, false);
    assert.strictEqual(await fs.promises.readFile(file, 'utf8'), 'external');
    assert.ok(messages.some(m => m.command === 'EditorSync.conflict'));
  });
  test('independent metadata sessions cannot both acknowledge a lost update', async () => {
    const otherMessages: any[] = [];
    const other = await EditorDocumentSession.create(root, async () => {}, async message => { otherMessages.push(message); return true; });
    let release: () => void, entered: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const first = session.write({}, async () => { entered(); await wait; await fs.promises.writeFile(file, 'A saved'); });
    await ready;
    try {
      await assert.rejects(other.write({}, async () => { await fs.promises.writeFile(file, 'B saved'); }), /another operation/);
      assert.ok(!otherMessages.some(message => message.command === 'EditorSync.saved'));
    } finally { release(); await first; other.dispose(); }
    assert.strictEqual(await fs.promises.readFile(file, 'utf8'), 'A saved');
    assert.ok(messages.some(message => message.command === 'EditorSync.saved'));
  });
  test('a read-only run guard never adopts a concurrent external edit as its saved form baseline', async () => {
    await assert.rejects(session.readCurrent({},async()=>{
      await fs.promises.writeFile(file,'external during preflight');
    }),sessionError('Changed'));
    let wrote=false;
    await assert.rejects(session.write({},async()=>{wrote=true;}),sessionError('Changed'));
    assert.strictEqual(wrote,false);
  });
  test('a verified save never acknowledges an external rollback during its final await',async()=>{
    await assert.rejects(session.write({},async()=>{
      await fs.promises.writeFile(file,'form save');
      await fs.promises.writeFile(file,'original');
    },true,false,async()=>await fs.promises.readFile(file,'utf8')==='form save'),sessionError('Changed'));
    assert.ok(!messages.some(message=>message.command==='EditorSync.saved'));
    await session.checkForChanges();
    assert.deepStrictEqual(reloads,['original']);
    assert.strictEqual(await fs.promises.readFile(file,'utf8'),'original');
  });
  test('a clean form confirms its current frontend state and reloads an external file change', async () => {
    await fs.promises.writeFile(file, 'external');
    await session.checkForChanges();
    assert.deepStrictEqual(reloads, ['external']);
    const notice=messages.find(m => m.command === 'EditorSync.reloaded');
    assert.ok(notice);
    assert.strictEqual(notice.automatic,true);
    assert.strictEqual(notice.reloadLabel,Configuration.get().getMessage('View.EditorSync.ReloadLabel'));
    await session.write({}, async () => { await fs.promises.writeFile(file, 'after refresh'); });
  });
  test('the optional reload action works on a clean refreshed form without changing disk bytes',async()=>{
    await fs.promises.writeFile(file,'external');await session.checkForChanges();
    await session.handleMessage({command:'EditorSync.reload',document:'test'});
    assert.deepStrictEqual(reloads,['external','external']);
    assert.strictEqual(await fs.promises.readFile(file,'utf8'),'external');
    assert.strictEqual(session.hasUnsavedEdits(),false);
    const completed=messages.filter(message=>message.command==='EditorSync.reloaded').at(-1);
    assert.strictEqual(completed.automatic,false);assert.strictEqual(completed.text,undefined);
  });
  test('cancelling optional reload preserves a new dirty draft; explicit discard uses the normal reload guard',async()=>{
    await fs.promises.writeFile(file,'external');await session.checkForChanges();
    await session.handleMessage({command:'EditorSync.state',document:'test',version:2,dirty:true});
    const original=vscode.window.showWarningMessage;let prompts=0,confirm=false;
    (vscode.window as any).showWarningMessage=async(text:string,options:any,discard:string)=>{
      prompts++;assert.strictEqual(text,Configuration.get().getMessage('View.EditorSync.ConfirmReload'));
      assert.strictEqual(options.modal,true);assert.strictEqual(discard,Configuration.get().getMessage('View.EditorSync.DiscardLabel'));
      return confirm?discard:undefined;
    };
    try{
      await session.handleMessage({command:'EditorSync.reload',document:'test'});
      assert.strictEqual(prompts,1);assert.deepStrictEqual(reloads,['external']);assert.ok(session.hasUnsavedEdits());
      confirm=true;await session.handleMessage({command:'EditorSync.reload',document:'test'});
      assert.strictEqual(prompts,2);assert.deepStrictEqual(reloads,['external','external']);
      assert.strictEqual(session.hasUnsavedEdits(),false);assert.strictEqual(await fs.promises.readFile(file,'utf8'),'external');
    }finally{(vscode.window as any).showWarningMessage=original;}
  });
  test('unsaved form edits survive an external change without an automatic reload', async () => {
    await session.handleMessage({ command: 'EditorSync.state', document: 'test', version: 2, dirty: true });
    await fs.promises.writeFile(file, 'external');
    await session.checkForChanges();
    assert.deepStrictEqual(reloads, []);
    assert.ok(session.hasUnsavedEdits());
    const conflict = messages.find(m => m.command === 'EditorSync.conflict');
    assert.strictEqual(conflict.text, Configuration.get().getMessage('View.EditorSync.Conflict'));
    assert.strictEqual(conflict.reloadLabel, Configuration.get().getMessage('View.EditorSync.ReloadLabel'));
  });
  test('ordinary disk rollback clears its obsolete conflict without discarding or acknowledging the dirty draft',async()=>{
    await session.handleMessage({command:'EditorSync.state',document:'test',version:2,dirty:true});
    await fs.promises.writeFile(file,'external');await session.checkForChanges();
    assert.ok(messages.some(message=>message.command==='EditorSync.conflict'));
    await fs.promises.writeFile(file,'original');await session.checkForChanges();
    assert.ok(messages.some(message=>message.command==='EditorSync.restored'));
    assert.strictEqual(session.hasUnsavedEdits(),true);assert.deepStrictEqual(reloads,[]);
    assert.ok(!messages.some(message=>['EditorSync.saved','EditorSync.reloaded'].includes(message.command)));
  });
  test('a failed reload cannot clear its conflict or admit writes merely because disk returned to baseline',async()=>{
    const original=(session as any).reload;
    (session as any).reload=async()=>{throw new Error('partially loaded invalid model');};
    await session.handleMessage({command:'EditorSync.reload',document:'test'});
    assert.ok(messages.some(message=>message.command==='EditorSync.conflict'));
    cleanReply=false;await session.checkForChanges();
    assert.ok(!messages.some(message=>message.command==='EditorSync.restored'));
    let wrote=false;await assert.rejects(session.write({},async()=>{wrote=true;}),sessionError('Changed'));assert.strictEqual(wrote,false);
    (session as any).reload=original;cleanReply=true;await session.checkForChanges();
    assert.strictEqual((session as any).reloadIncomplete,false);
    await session.write({},async()=>{wrote=true;});assert.strictEqual(wrote,true);
  });
  test('an edit just before the reload handshake prevents replacing the form', async () => {
    cleanReply = false;
    await fs.promises.writeFile(file, 'external');
    await session.checkForChanges();
    assert.deepStrictEqual(reloads, []);
    assert.ok(messages.some(m => m.command === 'EditorSync.unlock'));
  });
  test('a failed save is not acknowledged as clean', async () => {
    await session.handleMessage({ command: 'EditorSync.state', document: 'test', version: 2, dirty: true });
    await assert.rejects(session.write({}, async () => { throw new Error('save failed'); }), /save failed/);
    assert.ok(session.hasUnsavedEdits());
    assert.ok(!messages.some(m => m.command === 'EditorSync.saved'));
  });
  test('overlapping saves are refused before starting the second writer', async () => {
    let release: () => void;
    const first = session.write({}, () => new Promise<void>(resolve => { release = resolve; }));
    await assert.rejects(session.write({}, async () => {}), sessionError('Busy'));
    while (!release) await new Promise(resolve => setTimeout(resolve, 1));
    release(); await first;
  });
  test('typing during a pending save is not marked as saved by the older acknowledgement', async () => {
    await session.handleMessage({ command: 'EditorSync.state', document: 'test', version: 2, dirty: true });
    await session.write({ editorDocument: 'test', editorVersion: 2, editorRevision: 0 }, async () => {
      await session.handleMessage({ command: 'EditorSync.state', document: 'test', version: 3, dirty: true });
      await fs.promises.writeFile(file, 'saved version 2');
    });
    assert.ok(session.hasUnsavedEdits());
    const ack = messages.find(m => m.command === 'EditorSync.saved');
    assert.strictEqual(ack.version, 2);
  });
  test('saving only one part of a form does not mark the other edits as saved', async () => {
    await session.handleMessage({ command: 'EditorSync.state', document: 'test', version: 2, dirty: true });
    await session.write({}, async () => {}, false);
    assert.ok(session.hasUnsavedEdits());
    assert.ok(!messages.some(m => m.command === 'EditorSync.saved'));
  });
  test('new or removed files invalidate the original disk revision', async () => {
    await fs.promises.writeFile(path.join(root, 'metainfo.yaml'), 'Name: Changed');
    await assert.rejects(session.write({}, async () => {}), sessionError('Changed'));
    await fs.promises.unlink(path.join(root, 'metainfo.yaml'));
    await fs.promises.unlink(file);
    await assert.rejects(session.write({}, async () => {}), sessionError('Removed'));
  });
  test('normalization expectation .js files are part of the protected revision', async () => {
    await fs.promises.writeFile(path.join(root, 'norm_1.js'), '{"subject":"account"}');
    await assert.rejects(session.write({}, async () => {}), sessionError('Changed'));
  });
  test('a delayed save from the old form cannot overwrite the refreshed disk revision', async () => {
    await fs.promises.writeFile(file, 'external');
    await session.checkForChanges();
    await assert.rejects(session.write({ editorDocument: 'test', editorVersion: 1, editorRevision: 0 },
      async () => { await fs.promises.writeFile(file, 'stale form'); }), sessionError('Refreshed'));
    assert.strictEqual(await fs.promises.readFile(file, 'utf8'), 'external');
  });
  test('an asynchronous initial state cannot overtake the watcher refresh or a save', async () => {
    let release: () => void;
    const initial = session.read(async () => {
      const content = await fs.promises.readFile(file, 'utf8');
      await new Promise<void>(resolve => { release = resolve; });
      reloads.push(content);
      return true;
    });
    while (!release) await new Promise(resolve => setTimeout(resolve, 1));
    await fs.promises.writeFile(file, 'external');
    await session.checkForChanges();
    assert.deepStrictEqual(reloads, []);
    await assert.rejects(session.write({}, async () => {}), sessionError('Busy'));
    release(); await initial;
    await session.checkForChanges();
    assert.deepStrictEqual(reloads, ['original', 'external']);
  });
  test('a form cannot overwrite unsaved changes in a regular VS Code text editor', async () => {
    const document = await vscode.workspace.openTextDocument(file);
    const change = new vscode.WorkspaceEdit();
    change.insert(document.uri, new vscode.Position(0, 0), 'unsaved ');
    await vscode.workspace.applyEdit(change);
    try {
      assert.ok(document.isDirty);
      await assert.rejects(session.write({}, async () => {
        await fs.promises.writeFile(file, 'form overwrite');
      }), sessionError('UnsavedFile'));
      assert.strictEqual(document.getText(), 'unsaved original');
      assert.strictEqual(await fs.promises.readFile(file, 'utf8'), 'original');
    } finally {
      const restore = new vscode.WorkspaceEdit();
      restore.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), 'original');
      await vscode.workspace.applyEdit(restore);
      await document.save();
    }
  });
  test('the initial state request waits for an overlapping unchanged-disk check instead of disappearing', async () => {
    const snapshot = (session as any).snapshot.bind(session);
    let release: () => void;
    (session as any).snapshot = async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return snapshot();
    };
    const checking = session.checkForChanges();
    while (!release) await new Promise(resolve => setTimeout(resolve, 1));
    let published = false;
    const ready = session.read(async () => { published = true; return true; });
    assert.strictEqual(published, false);
    release(); await checking;
    assert.strictEqual(await ready, true);
    assert.strictEqual(published, true);
  });
});
