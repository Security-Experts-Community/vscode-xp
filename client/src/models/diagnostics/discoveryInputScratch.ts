import * as fs from 'fs';
import * as path from 'path';

/** Only this invocation owns the raw copy; SDK graphs and result artifacts live outside it. */
export async function withDiscoveryInputFile<T>(
  outputDirectory: string,
  raw: string,
  action: (input: string) => Promise<T>
): Promise<T> {
  await fs.promises.mkdir(outputDirectory, { recursive: true });
  const directory = await fs.promises.mkdtemp(path.join(outputDirectory, 'discovery-input-'));
  try {
    const input = path.join(directory, 'raw.json');
    await fs.promises.writeFile(input, raw, 'utf8');
    return await action(input);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}
