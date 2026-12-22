import * as assert from 'assert';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { Configuration } from '../../models/configuration';

suite('Configuration', () => {
  test('Наличие ecatest', () => {
    const config = Configuration.get();
    const fullPath = config.getEcatestFullPath();
    assert.ok(config.shouldUseDockerToolRunner() ? fullPath.includes('/ecatest') : fs.existsSync(fullPath));
  });

  test('Наличие таксономии', async () => {
    const fullPath = Configuration.get().getTaxonomyFullPath();
    assert.ok(fs.existsSync(fullPath));
  });

  test('Наличие siemj', async () => {
    const config = Configuration.get();
    const fullPath = config.getSiemjPath();
    assert.ok(config.shouldUseDockerToolRunner() ? fullPath.includes('/siemj') : fs.existsSync(fullPath));
  });

  test('Временный путь стабилен, а пути отдельных запусков различаются', () => {
    const config = Configuration.get();
    const runsDirectory = config.getRuntimeDirectories().runs;
    const rootFolder = `configuration-test-${randomUUID()}`;
    const tmpDirectory = config.getTmpDirectoryPath();
    const runTmpDirectory = config.getTmpDirectoryPath(rootFolder);

    assert.strictEqual(tmpDirectory, path.join(runsDirectory, 'tmp'));
    assert.strictEqual(runTmpDirectory, path.join(tmpDirectory, rootFolder));
    assert.strictEqual(config.getTmpDirectoryPath(rootFolder), runTmpDirectory);
    assert.ok(!fs.existsSync(runTmpDirectory));

    const firstRun = config.getRandTmpSubDirectoryPath(rootFolder);
    const secondRun = config.getRandTmpSubDirectoryPath(rootFolder);
    assert.strictEqual(path.dirname(firstRun), path.join(runsDirectory, rootFolder));
    assert.strictEqual(path.dirname(secondRun), path.join(runsDirectory, rootFolder));
    assert.notStrictEqual(firstRun, secondRun);
  });
});
