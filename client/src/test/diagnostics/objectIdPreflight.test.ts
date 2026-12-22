import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { inspectRepositoryObjectIds } from '../../models/diagnostics/staticDiagnostics';
import { inventoryRepository } from '../../models/diagnostics/repositoryIndex';

suite('Repository ObjectId preflight', () => {
  const metadata = (directory: string, code: string) => ({
    path: path.resolve(directory, 'metainfo.yaml'),
    code
  });

  test('reports every duplicate metadata field and all defining paths', async () => {
    const files = [
      metadata('first', 'Name: sample\nObjectId: PT-NF-123\n'),
      metadata('second', 'ObjectId: "PT-NF-123"\n')
    ];
    const result = await inspectRepositoryObjectIds(files);
    assert.strictEqual(result.completed, true);
    assert.strictEqual(result.checkedFiles, 2);
    assert.strictEqual(result.findings.length, 2);
    assert.deepStrictEqual(
      result.findings.map((item) => item.line),
      [1, 0]
    );
    for (const finding of result.findings) {
      assert.strictEqual(finding.code, 'duplicate-object-id');
      assert.strictEqual(finding.severity, 'error');
      assert.strictEqual(finding.column, 0);
      assert.strictEqual(finding.length, 'ObjectId'.length);
      assert.deepStrictEqual(finding.relatedPaths, files.map((file) => file.path).sort());
      assert.ok(finding.message.includes(files[0].path));
      assert.ok(finding.message.includes(files[1].path));
    }
  });

  test('assigned unique IDs do not warn and runtime or nested IDs are not ObjectId', async () => {
    const result = await inspectRepositoryObjectIds([
      metadata(
        'one',
        'ObjectId: PT-NF-1\nid: same\nName: ObjectId\nNested:\n  ObjectId: duplicate\n'
      ),
      metadata('two', 'ObjectId: PT-NF-2\nid: same\nNested:\n  ObjectId: duplicate\n'),
      { path: path.resolve('three/formula.xp'), code: 'id = "PT-NF-1"' }
    ]);
    assert.strictEqual(result.completed, true);
    assert.strictEqual(result.metadataFiles, 2);
    assert.deepStrictEqual(result.findings, []);
  });

  test('blank and absent IDs are ignored without becoming blockers', async () => {
    const result = await inspectRepositoryObjectIds([
      metadata('empty', 'ObjectId: ""\n'),
      metadata('null', 'ObjectId:\n'),
      metadata('space', "ObjectId: '  '\n"),
      metadata('absent', 'EventDescriptions: []\n')
    ]);
    assert.strictEqual(result.completed, true);
    assert.strictEqual(result.checkedFiles, 4);
    assert.deepStrictEqual(result.findings, []);
  });

  test('repeated file input and Windows path casing do not create a duplicate', async () => {
    const file = metadata('same', 'ObjectId: PT-CR-1\n');
    const other = process.platform === 'win32' ? { ...file, path: file.path.toUpperCase() } : file;
    const result = await inspectRepositoryObjectIds([file, file, other]);
    assert.strictEqual(result.metadataFiles, 1);
    assert.deepStrictEqual(result.findings, []);
  });

  test('quoted and flow-style ObjectId keys point at the actual YAML field', async () => {
    const files = [
      metadata('flow', '{"Name":"ObjectId", "ObjectId": "PT-TL-5"}'),
      metadata('quoted', "'ObjectId': PT-TL-5\n")
    ];
    const result = await inspectRepositoryObjectIds(files);
    assert.strictEqual(result.findings.length, 2);
    for (let index = 0; index < files.length; index++) {
      const finding = result.findings[index];
      const line = files[index].code.split('\n')[finding.line];
      assert.strictEqual(
        line.slice(finding.column, finding.column + finding.length),
        index === 0 ? '"ObjectId"' : "'ObjectId'"
      );
    }
  });

  test('malformed or unread metadata is incomplete rather than an all-clear', async () => {
    const result = await inspectRepositoryObjectIds([
      metadata('bad-yaml', 'ObjectId: [\n'),
      { ...metadata('unread', ''), size: 20 },
      metadata('bad-type', 'ObjectId: 123\n'),
      metadata('good', 'ObjectId: PT-NF-3\n')
    ]);
    assert.strictEqual(result.completed, false);
    assert.strictEqual(result.checkedFiles, 1);
    assert.strictEqual(result.findings.length, 3);
    assert.ok(result.findings.every((item) => item.code === 'object-id-not-checked'));
  });

  test('cancelled identity check cannot be reported complete', async () => {
    const result = await inspectRepositoryObjectIds(
      [metadata('one', 'ObjectId: PT-NF-1')],
      () => true
    );
    assert.strictEqual(result.completed, false);
    assert.strictEqual(result.checkedFiles, 0);
  });

  test('inventory excludes fixture/test identities but keeps real tests and all content kinds', async () => {
    const temporary = os.tmpdir();
    await fs.promises.mkdir(temporary, { recursive: true });
    const root = await fs.promises.mkdtemp(path.join(temporary, 'object-id-inventory-'));
    try {
      const write = async (relative: string, source: string) => {
        const file = path.join(root, relative);
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        await fs.promises.writeFile(file, source);
      };
      const producer = 'packages/sample/normalization_formulas/one';
      await write(`${producer}/formula.xp`, 'id = "sample"');
      await write(`${producer}/metainfo.yaml`, 'ObjectId: PT-NF-1');
      await write(`${producer}/tests/raw_1.txt`, 'raw');
      await write(`${producer}/tests/norm_1.js`, '{"id":"sample"}');
      await write(`${producer}/tests/metainfo.yaml`, 'ObjectId: PT-NF-1');
      await write(`${producer}/tests/fake.xp`, 'id = "fake"');
      await write(`${producer}/i18n/metainfo.yaml`, 'ObjectId: PT-NF-1');
      await write(`${producer}/i18n/fake.xp`, 'id = "fake"');
      await write('fixtures/copied/metainfo.yaml', 'ObjectId: PT-NF-1');
      await write('fixtures/copied/formula.xp', 'id = "fake"');
      await write('packages/sample/tabular_lists/list/metainfo.yaml', 'ObjectId: PT-TL-1');
      await write('packages/sample/_meta/metainfo.yaml', 'ObjectId: PT-PKG-1');
      await write('common/rules_filters/shared/metainfo.yaml', 'ObjectId: PT-RF-1');
      const inventory = await inventoryRepository(root);
      const check = await inspectRepositoryObjectIds(inventory.files);
      assert.strictEqual(inventory.completed, true);
      assert.strictEqual(inventory.rules.length, 1);
      assert.strictEqual(inventory.tests.length, 1);
      assert.strictEqual(check.metadataFiles, 4);
      assert.strictEqual(check.completed, true);
      assert.deepStrictEqual(check.findings, []);
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });
});
