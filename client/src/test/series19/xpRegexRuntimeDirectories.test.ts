import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { checkXpRegex } from '../../helpers/xpRegexChecker';
import type { Configuration } from '../../models/configuration';
import { RuntimeDirectories } from '../../tools/runtimeDirectories';
import type { ToolRunOptions } from '../../tools/toolRunner';

function configuration(root: string, runTool: (tool: string, args: string[], options: ToolRunOptions) => unknown) {
  const runtime = new RuntimeDirectories(root, path.join(root, 'kb'));
  return {
    getRuntimeDirectories: () => runtime,
    getOutputDirectoryPath: (folder: string) => path.join(runtime.runs, 'build', folder),
    getRandTmpSubDirectoryPath: (folder: string) => runtime.newRun(folder),
    getToolRunner: () => ({ runTool }),
    getEvtTestsFullPath: () => 'evt-tests',
    getTaxonomyFullPath: () => 'taxonomy.json',
    getSiemSdkDirectoryPath: () => 'sdk',
    shouldUseDockerToolRunner: () => false,
    getMessage: (key: string) => key
  };
}

suite('XP regex under the 3.22.0 runtime directory layout', () => {
  test('runs a mixed batch in a private runtime leaf and preserves order and distinct verdicts', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-regex-runtime-'));
    try {
      let calls = 0;
      const config = configuration(root, async (tool, args, options) => {
        calls++;
        assert.equal(tool, 'evt-tests');
        const runtime = config.getRuntimeDirectories();
        assert.equal(path.dirname(options.cwd), path.join(runtime.runs, 'regex-check'));
        assert.equal(options.env.TEMP, options.cwd);
        assert.ok(fs.existsSync(path.join(options.cwd, 'regex-probe.co')));
        const scenario = await fs.promises.readFile(args[args.indexOf('-c') + 1], 'utf8');
        const input = scenario.trimEnd().split('\n').slice(1).map(text => JSON.parse(text));
        if (input.some(event => event.datafield1 === '(')) {
          return { exitCode: 0, output: 'ERROR engine.regex: cannot compile pattern\nSUCCESS!\n' };
        }
        const events = input.map(event => JSON.stringify({
          correlation_name: 'XP_Regex_Probe',
          datafield1: event.datafield1, datafield3: event.datafield3,
          ...(event.datafield1 === '(?i)abc' ? { datafield2: event.datafield2 } : {})
        }));
        return { exitCode: 0, output: 'SUCCESS!\nGot these results:\n' + events.join('\n') };
      });
      const pattern = '(?i)abc';
      const result = await checkXpRegex(config as unknown as Configuration, [pattern, 'xyz', '(', pattern], 'aBc');
      assert.deepEqual(result, [
        { pattern, valid: true, match: 'aBc' },
        { pattern: 'xyz', valid: true },
        { pattern: '(', valid: false, error: 'ERROR engine.regex: cannot compile pattern' },
        { pattern, valid: true, match: 'aBc' }
      ]);
      assert.equal(calls, 5);
      const runtime = config.getRuntimeDirectories();
      assert.deepEqual(await fs.promises.readdir(path.join(runtime.runs, 'regex-check')), []);
      assert.equal(fs.existsSync(config.getOutputDirectoryPath('regex-check')), false);
    } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
  });

  test('rejects the parent, an unrelated path and an existing runtime leaf without deleting user files', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-regex-runtime-'));
    try {
      let calls = 0;
      const config = configuration(root, () => { calls++; throw new Error('SDK must not run'); });
      const typed = config as unknown as Configuration;
      const runtimeParent = path.join(config.getRuntimeDirectories().runs, 'regex-check');
      const keep = path.join(runtimeParent, 'existing');
      await fs.promises.mkdir(keep, { recursive: true });
      const marker = path.join(keep, 'keep.txt');
      await fs.promises.writeFile(marker, 'keep');
      for (const unsafe of [runtimeParent, config.getOutputDirectoryPath('regex-check')]) {
        config.getRandTmpSubDirectoryPath = () => unsafe;
        await assert.rejects(checkXpRegex(typed, ['abc'], 'abc'), /RegexUnsafePath/);
      }
      config.getRandTmpSubDirectoryPath = () => keep;
      await assert.rejects(checkXpRegex(typed, ['abc'], 'abc'), /EEXIST/);
      assert.equal(await fs.promises.readFile(marker, 'utf8'), 'keep');
      assert.equal(calls, 0);
    } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
  });
});
