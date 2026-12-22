import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { sdkAssertionScenario, withSdkAssertionScenario } from '../../models/tests/sdkAssertionScenario';

suite('SDK-only assertion scenario input', () => {
  test('only expectation top-level _rule is removed; BOM, CRLF, raw, tables, counts and numeric tokens survive', () => {
    const source = '\uFEFF# header\r\n' +
      '{"_rule":"raw","id":9223372036854775807}\r\n' +
      'table_list {"_rule":[{"id":9223372036854775807}]}\r\n' +
      'expect table_list {"_rule":[{"id":9223372036854775807}]}\r\n' +
      'expect 2 {"_rule":"service","event_src.rule":"business","_rule_extra":"keep",' +
      '"nested":{"_rule":"keep"},"counter":9223372036854775807} # same tail\r\n' +
      'expect not {"value":false,"_rule":"negative service"}\r\n' +
      'expect any { "_rule":"only service" }\r\n';
    assert.strictEqual(sdkAssertionScenario(source), source
      .replace('"_rule":"service",', '')
      .replace(',"_rule":"negative service"', '')
      .replace('{ "_rule":"only service" }', '{ }'));
  });

  test('first-line BOM and every event cardinality are handled without touching their prefix', () => {
    for (const count of ['0', '1', '20', 'not', 'any']) {
      const source = '\uFEFFexpect ' + count + ' {"_rule":"service","action":"keep"}\n';
      assert.strictEqual(sdkAssertionScenario(source), source.replace('"_rule":"service",', ''));
    }
  });

  test('escaped exact keys are removed but nested metadata, literal text and other field names remain', () => {
    const source = 'expect 1 {"\\u005frule":"service","_rule_extra":1,"event_src.rule":"real",' +
      '"nested":{"_rule":"real"},"text":"_rule"}\n';
    assert.strictEqual(sdkAssertionScenario(source), source.replace('"\\u005frule":"service",', ''));
    const unchanged = '# _rule is a comment\n{"_rule":"raw"}\nexpect 1 {"nested":{"_rule":"real"}}\n';
    assert.strictEqual(sdkAssertionScenario(unchanged), unchanged);
  });

  test('malformed or ambiguous scenarios remain unchanged for SDK diagnostics, never partially sanitized', () => {
    for (const source of [
      'expect 1 {"_rule":"service","value":}\n',
      'expect 1 {"_rule":"service"}\nexpect 1 {"broken":\n',
      'expect 1 {"_rule":"service","value":1,"value":2}\n'
    ]) assert.strictEqual(sdkAssertionScenario(source), source);
  });

  let directory: string;
  setup(async () => { directory = await fs.promises.mkdtemp(path.join(process.env.XP_TEST_TMP_ROOT ?? os.tmpdir(), 'xp-sdk-assertions-')); });
  teardown(async () => { await fs.promises.rm(directory, { recursive: true, force: true }); });

  test('an unchanged scenario uses its original path and creates no temporary input', async () => {
    const file = path.join(directory, 'test_1.sc'), source = 'expect 1 {"value":1}\n';
    await fs.promises.writeFile(file, source);
    const parent = path.join(directory, 'not-created');
    await withSdkAssertionScenario(file, parent, async candidate => assert.strictEqual(candidate, file));
    assert.strictEqual(fs.existsSync(parent), false);
    assert.strictEqual(await fs.promises.readFile(file, 'utf8'), source);
  }).timeout(60_000);

  test('temporary input is exclusive, source bytes are unchanged and cleanup covers return, interruption and rejection', async () => {
    const file = path.join(directory, 'test_10.sc'), source = Buffer.from('\uFEFF{"_rule":"raw"}\r\nexpect 1 {"_rule":"service","value":1}\r\n');
    await fs.promises.writeFile(file, source);
    const parent = path.join(directory, 'runtime');
    for (const outcome of ['success', 'interrupted', 'rejected']) {
      let sdkPath: string;
      const error = new Error('original SDK cancellation/backend failure');
      const run = withSdkAssertionScenario(file, parent, async candidate => {
        sdkPath = candidate;
        assert.notStrictEqual(candidate, file);
        assert.strictEqual(path.basename(candidate), 'test_10.sc');
        assert.strictEqual(await fs.promises.readFile(candidate, 'utf8'), source.toString('utf8').replace('"_rule":"service",', ''));
        assert.ok((await fs.promises.readFile(file)).equals(source));
        if (outcome === 'rejected') throw error;
        return { exitCode: outcome === 'interrupted' ? null : 0, isInterrupted: outcome === 'interrupted' };
      });
      if (outcome === 'rejected') await assert.rejects(run, cause => cause === error);
      else assert.strictEqual((await run).isInterrupted, outcome === 'interrupted');
      assert.strictEqual(fs.existsSync(path.dirname(sdkPath)), false);
      assert.ok((await fs.promises.readFile(file)).equals(source));
      assert.deepStrictEqual(await fs.promises.readdir(parent), []);
    }
  }).timeout(60_000);

  test('concurrent calls never reuse or remove another active SDK input', async () => {
    const file = path.join(directory, 'test_1.sc'), source = 'expect 1 {"_rule":"service","value":1}\n';
    await fs.promises.writeFile(file, source);
    const parent = path.join(directory, 'runtime'), active: string[] = [];
    let release: () => void, finish: () => void, checked = 0;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const inspected = new Promise<void>(resolve => { finish = resolve; });
    const run = () => withSdkAssertionScenario(file, parent, async candidate => {
      active.push(candidate);
      if (active.length === 2) release();
      await gate;
      assert.ok(active.every(candidate => fs.existsSync(candidate)));
      if (++checked === 2) finish();
      await inspected;
    });
    await Promise.all([run(), run()]);
    assert.strictEqual(new Set(active).size, 2);
    assert.deepStrictEqual(await fs.promises.readdir(parent), []);
  }).timeout(60_000);
});
