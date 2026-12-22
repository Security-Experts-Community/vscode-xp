import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Configuration } from '../../models/configuration';
import { ensureSdkTestTempDirectory } from '../../models/siemj/siemjConfigBuilder';

suite('SDK reports cleanup boundary', () => {
  test('admits only the owned report child without allowing source, output, schema or cache cleanup', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xp-report-boundary-'));
    try {
      const content = path.join(root, 'kb');
      const output = path.join(root, 'output');
      const cache = path.join(output, 'cache');
      const schema = path.join(output, 'schema');
      const lease = path.join(output, 'runs', 'owned-lease');
      const allowed = path.join(lease, 't');
      for (const directory of [content, cache, schema, allowed]) {
        await fs.promises.mkdir(directory, { recursive: true });
        await fs.promises.writeFile(path.join(directory, 'sentinel'), path.basename(directory));
      }

      const config = {
        getContentRoots: () => [content],
        getKbFullPath: () => content,
        getBaseOutputDirectoryPath: () => output,
        getOutputDirectoryPath: () => path.join(output, 'graphs'),
        getBuildArtifactsCacheDirectoryPath: () => cache,
        getActiveLspSchemaPath: () => path.join(schema, 'schema.json')
      } as unknown as Configuration;
      assert.doesNotThrow(() => ensureSdkTestTempDirectory(config, allowed, { leaseDirectory: lease }));
      for (const forbidden of [root, content, output, cache, schema, path.join(root, 'outside')]) {
        assert.throws(() => ensureSdkTestTempDirectory(config, forbidden), Error, forbidden);
      }
      const neighbour = path.join(output, 'runs', 'another-lease', 't');
      assert.throws(() => ensureSdkTestTempDirectory(config, neighbour, { leaseDirectory: lease }), Error);
      for (const directory of [content, cache, schema, allowed]) {
        assert.strictEqual(await fs.promises.readFile(path.join(directory, 'sentinel'), 'utf8'), path.basename(directory));
      }
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });
});
