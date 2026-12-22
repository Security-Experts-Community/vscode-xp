import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { Configuration } from '../../models/configuration';
import { conflictHash } from '../../models/diagnostics/conflictPlan';
import {
  baselineFile,
  readBaseline,
  writeBaseline
} from '../../models/diagnostics/diagnosticsBaseline';
import type { DiagnosticsBaseline } from '../../models/diagnostics/diagnosticsBaseline';

suite('Diagnostics baseline storage', () => {
  let fixture: string;
  let root: string;
  let output: string;

  setup(() => {
    fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xp-baseline-')));
    root = path.join(fixture, 'kb');
    output = path.join(fixture, 'out', 'first');
    fs.mkdirSync(root);
  });

  teardown(() => fs.rmSync(fixture, { recursive: true, force: true }));

  function configFor(directory: string): Configuration {
    return {
      getBaseOutputDirectoryPath: () => directory,
      getContext: () => ({ globalStorageUri: { fsPath: path.join(fixture, 'storage') } })
    } as unknown as Configuration;
  }

  function snapshot(repository: string, value: string): DiagnosticsBaseline {
    return {
      version: 1,
      root: repository,
      sdkHash: conflictHash('sdk'),
      created: '2026-01-01T00:00:00.000Z',
      captures: [{
        producerPath: path.join(repository, 'formula.xp'),
        samplePath: path.join(repository, 'raw_1.txt'),
        inputHash: conflictHash('raw'),
        events: [{ value }]
      }]
    };
  }

  test('writes under the configured output and reads the same snapshot with a fresh configuration', async () => {
    const config = configFor(output);
    const value = snapshot(root, 'first');
    const file = await writeBaseline(config, value);
    assert.strictEqual(path.dirname(file), path.join(output, 'diagnostic-baselines'));
    assert.deepStrictEqual(JSON.parse(await fs.promises.readFile(file, 'utf8')), value);

    const reopened = configFor(output);
    assert.strictEqual(baselineFile(reopened, root), file);
    assert.deepStrictEqual(await readBaseline(reopened, root), value);
  });

  test('isolates sibling output paths and ignores the former path in their parent directory', async () => {
    const first = configFor(output);
    const second = configFor(path.join(path.dirname(output), 'second'));
    const legacy = path.join(path.dirname(output), 'diagnostic-baselines');
    fs.mkdirSync(legacy, { recursive: true });
    const legacyFile = path.join(legacy, path.basename(baselineFile(first, root)));
    fs.writeFileSync(legacyFile, 'invalid legacy baseline');

    assert.strictEqual(await readBaseline(first, root), undefined);
    const firstValue = snapshot(root, 'first');
    const secondValue = snapshot(root, 'second');
    const firstFile = await writeBaseline(first, firstValue);
    assert.strictEqual(await readBaseline(second, root), undefined);
    assert.notStrictEqual(await writeBaseline(second, secondValue), firstFile);
    assert.deepStrictEqual(await readBaseline(first, root), firstValue);
    assert.deepStrictEqual(await readBaseline(second, root), secondValue);
    assert.ok(fs.existsSync(legacyFile));
  });

  test('isolates repositories that share one output', async () => {
    const config = configFor(output);
    const other = path.join(fixture, 'other-kb');
    fs.mkdirSync(other);
    const first = snapshot(root, 'first');
    const second = snapshot(other, 'second');
    const firstFile = await writeBaseline(config, first);
    assert.strictEqual(await readBaseline(config, other), undefined);
    assert.notStrictEqual(await writeBaseline(config, second), firstFile);
    assert.deepStrictEqual(await readBaseline(config, root), first);
    assert.deepStrictEqual(await readBaseline(config, other), second);
  });

  test('keeps fallback snapshots outside the repository and scoped to the requested output', async () => {
    const requested = path.join(root, 'out');
    const alternate = path.join(root, 'other-out');
    const value = snapshot(root, 'fallback');
    const file = await writeBaseline(configFor(requested), value);
    assert.ok(file.startsWith(path.join(fixture, 'storage', 'diagnostic-runtime') + path.sep));
    assert.strictEqual(path.basename(path.dirname(file)), 'diagnostic-baselines');
    assert.ok(!fs.existsSync(requested));
    assert.deepStrictEqual(await readBaseline(configFor(requested), root), value);
    assert.strictEqual(await readBaseline(configFor(alternate), root), undefined);
  });
});
