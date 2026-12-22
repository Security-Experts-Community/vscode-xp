import * as fs from 'fs';
import * as crypto from 'crypto';
import * as vscode from 'vscode';

const fingerprints = new Map<string, { signature: string; hash: string }>();
const fileStamp = (stat: fs.Stats) => [stat.size, stat.mtimeMs, stat.ino, stat.dev].join(':');
const cacheStamp = (stat: fs.Stats) => fileStamp(stat) + ':' + stat.ctimeMs;

/** SDK files are large. Stream once, then reuse only while both modification and change metadata agree. */
export async function diagnosticFileHash(file: string, token?: vscode.CancellationToken,
  options: { fresh?: boolean } = {}): Promise<string> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (token?.isCancellationRequested) throw new vscode.CancellationError();
    const before = await fs.promises.stat(file);
    if (token?.isCancellationRequested) throw new vscode.CancellationError();
    const signature = cacheStamp(before);
    const cached = fingerprints.get(file);
    if (!options.fresh && cached?.signature === signature) return cached.hash;

    const hash = await hashFileContents(file, token);
    if (token?.isCancellationRequested) throw new vscode.CancellationError();
    const after = await fs.promises.stat(file);
    if (token?.isCancellationRequested) throw new vscode.CancellationError();
    if (cacheStamp(after) === signature) {
      if (!options.fresh) {
        if (fingerprints.size >= 4096) fingerprints.clear();
        fingerprints.set(file, { signature, hash });
      }
      return hash;
    }
    // A Windows metadata update can change ctime alone. Discard this digest
    // and require a stable second read before accepting or caching any bytes.
    if (process.platform !== 'win32' || fileStamp(before) !== fileStamp(after)) break;
  }
  throw new Error(`File changed while fingerprinting: ${file}`);
}

async function hashFileContents(file: string, token?: vscode.CancellationToken): Promise<string> {
  const digest = crypto.createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(file);
    let failure: Error | undefined;
    const cancel = () => stream.destroy(new vscode.CancellationError());
    const cancellation = token?.onCancellationRequested(cancel);
    stream.on('data', (chunk) => digest.update(chunk));
    stream.on('error', (error) => { failure = error; });
    // Wait for the file handle to close before releasing the diagnostic workflow.
    stream.on('close', () => {
      cancellation?.dispose();
      if (failure) reject(failure);
      else resolve();
    });
    if (token?.isCancellationRequested) cancel();
  });
  return digest.digest('hex');
}
