import { strict as assert } from 'assert';
import * as fs from 'fs';
import { BuildArtifactsCache } from '../../models/siemj/buildArtifactsCache';

interface ToolFingerprintInternals {
  windowsToolDigest(file: string, stat: fs.Stats): Promise<string>;
  readToolDigest(file: string, signature: string): Promise<string>;
  recentWriteWindowMs: number;
}

suite('Windows SDK tool fingerprint memo', () => {
  test('does not retain an observation made within the write timestamp window', async () => {
    const cache = BuildArtifactsCache as unknown as ToolFingerprintInternals;
    const file = 'sdk-test-tool-same-timestamp';
    const now = Date.now();
    const stamp = { size: 10, mtimeMs: now, ctimeMs: now, dev: 1, ino: 1 } as fs.Stats;
    const rememberStat = fs.promises.stat;
    const rememberRead = cache.readToolDigest;
    let digest = 'before';
    let reads = 0;
    fs.promises.stat = (async (input, options) => input === file
      ? stamp : rememberStat(input, options)) as typeof fs.promises.stat;
    cache.readToolDigest = async (input, signature) => {
      if (input !== file) return rememberRead.call(cache, input, signature);
      reads++;
      return digest;
    };
    try {
      assert.equal(await cache.windowsToolDigest(file, stamp), 'before');
      digest = 'after';
      // Same-size tools can retain exactly the same Windows metadata within one tick.
      // Let that observation age before the second verification.
      await new Promise(resolve => setTimeout(resolve, cache.recentWriteWindowMs + 50));
      assert.equal(await cache.windowsToolDigest(file, stamp), 'after');
      assert.equal(await cache.windowsToolDigest(file, stamp), 'after');
      assert.equal(reads, 2);
    } finally {
      fs.promises.stat = rememberStat;
      cache.readToolDigest = rememberRead;
    }
  });
});
