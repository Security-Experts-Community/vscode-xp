import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Configuration } from '../../models/configuration';
import { diagnosticFileHash } from '../../models/diagnostics/diagnosticFileHash';
import { TestResultsStore, testResultId } from '../../models/tests/testResultsStore';

suite('Test result bindings read current bytes', () => {
  for (const filename of ['raw_events_1.json', 'test_conds_1.tc']) {
    test(`rejects a changed ${filename} even if filesystem timestamps agree`, async () => {
      const workspace = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-expect-fresh-'));
      const owner = path.join(workspace, 'packages', 'Owner');
      const rulePath = path.join(owner, 'rule.co');
      const tests = path.join(owner, 'tests');
      const rawPath = path.join(tests, 'raw_events_1.json');
      const testPath = path.join(tests, 'test_conds_1.tc');
      const changed = path.join(tests, filename);
      const originalStat = fs.promises.stat;
      const sourceFingerprint = 'stable rule graph';
      const config = {
        getTaxonomyFullPath: () => path.join(workspace, 'taxonomy.json'),
        getAppendixFullPath: () => path.join(workspace, 'appendix.xp'),
        getSiemSdkDirectoryPath: () => path.join(workspace, 'tools'),
        getSiemjPath: () => path.join(workspace, 'tools', 'siemj'),
        getToolExecutionMode: () => 'local',
        getWorkspaceConfiguration: () => ({ get: () => undefined })
      } as unknown as Configuration;
      const store = new TestResultsStore(config);
      try {
        await fs.promises.mkdir(tests, { recursive: true });
        await fs.promises.writeFile(rulePath, 'rule Owner: Event');
        await fs.promises.writeFile(testPath, 'expect 1 {"id":"a"}');
        await fs.promises.writeFile(rawPath, '{"id":"a"}');
        const stamp = await originalStat(changed);
        fs.promises.stat = (async (input, options) => input === changed
          ? stamp : originalStat(input, options)) as typeof fs.promises.stat;
        const files = Object.fromEntries(await Promise.all([rulePath, rawPath, testPath].map(async (file) =>
          [file, await diagnosticFileHash(file)])));
        const kind = 'integration';
        const test = { rulePath, testPath, rawPath, expectationPath: testPath, kind, number: 1 } as const;
        store.publish({ root: workspace, source: 'agent', entries: [{ test,
          result: { rulePath, testPath, kind, status: 'failed', inputHash: 'sdk-run', actualEvents: [] },
          binding: { revision: 1, sourceFingerprint, environment: await store.environment(), files }
        }] });
        const record = store.get(testResultId(workspace, test));
        assert.ok(record);
        await store.assertFresh(record, sourceFingerprint);
        await fs.promises.writeFile(changed, filename.endsWith('.tc') ? 'expect 1 {"id":"b"}' : '{"id":"b"}');
        assert.equal(await diagnosticFileHash(changed), files[changed], 'control: a metadata cache would reuse the old bytes');
        await assert.rejects(store.assertFresh(record, sourceFingerprint), /File changed after this test run/);
      } finally {
        fs.promises.stat = originalStat;
        store.dispose();
        await fs.promises.rm(workspace, { recursive: true, force: true });
      }
    });
  }
});
