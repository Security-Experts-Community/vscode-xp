import { strict as assert } from 'assert';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { OutputChannel } from 'vscode';

import { ProcessHelper } from '../../helpers/processHelper';
import { Configuration } from '../../models/configuration';
import { DEFAULT_CONTAINER_KBT_BASE_DIRECTORY } from '../../tools/kbtToolPaths';
import { buildLocalKbtImage } from '../../tools/localKbtImage';

const IMAGE_ID = 'sha256:' + 'a'.repeat(64);
const BASE_IMAGE = 'mcr.microsoft.com/dotnet/sdk:8.0';
const NORMALIZE = 'build-tools/normalize';
const SIEMJ = 'extra-tools/siemj/siemj';
const outputChannel = { append() {}, appendLine() {} } as unknown as OutputChannel;

suite('buildLocalKbtImage', () => {
  let directory: string;
  let source: string;
  const originalExecute = ProcessHelper.execute;
  const originalGetConfiguration = Configuration.get;

  setup(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'xp-local-kbt-test-'));
    source = path.join(directory, "local KBT's build");
    await writeTool(source, NORMALIZE, createElfHeader());
    Configuration.get = () =>
      ({
        getMessage: (key: string, detail: string) => `${key}: ${detail}`
      }) as Configuration;
    ProcessHelper.execute = async () => assert.fail('Unexpected Docker invocation');
  });

  teardown(async () => {
    ProcessHelper.execute = originalExecute;
    Configuration.get = originalGetConfiguration;
    await fs.rm(directory, { recursive: true, force: true });
  });

  test('builds a separate image, treating the selected folder as data', async () => {
    await writeTool(source, 'xp-sdk/cli/frontend-cli', createElfHeader());
    await fs.writeFile(path.join(source, 'Dockerfile'), 'RUN untrusted-package-command');
    await fs.writeFile(path.join(source, '.dockerignore'), '*');
    if (process.platform !== 'win32') {
      await fs.symlink('xp-sdk/cli', path.join(source, 'relative sdk link'));
    }
    let context: string;
    let tag: string;
    ProcessHelper.execute = async (command, args) => {
      assert.equal(command, 'docker');
      if (args[0] === 'build') {
        context = args[args.length - 1];
        tag = args[args.indexOf('--tag') + 1];
        const dockerfile = args[args.indexOf('--file') + 1];
        assert.notEqual(path.dirname(dockerfile), context);
        const recipe = await fs.readFile(dockerfile, 'utf8');
        assert.ok(recipe.startsWith(`FROM ${BASE_IMAGE}\n`));
        assert.ok(recipe.includes(`COPY kbt/ ${DEFAULT_CONTAINER_KBT_BASE_DIRECTORY}/`));
        assert.ok(recipe.includes('chmod a+x {} +'));
        assert.ok(
          recipe.includes(`chmod a+x '${DEFAULT_CONTAINER_KBT_BASE_DIRECTORY}/${NORMALIZE}'`)
        );
        assert.ok(recipe.includes("test -x '"));
        assert.ok(!recipe.includes('untrusted-package-command'));
        assert.ok(args.includes('linux/amd64'));
        await assert.rejects(fs.stat(path.join(context, '.dockerignore')), { code: 'ENOENT' });
        assert.equal(await fs.readFile(path.join(context, 'kbt', '.dockerignore'), 'utf8'), '*');
        if (process.platform !== 'win32') {
          assert.equal(
            await fs.readlink(path.join(context, 'kbt', 'relative sdk link')),
            'xp-sdk/cli'
          );
        }
        return { exitCode: 0, output: 'build logs', isInterrupted: false };
      }
      assert.deepEqual(args, ['image', 'inspect', '--format', '{{.Id}}', tag]);
      return { exitCode: 0, output: IMAGE_ID + '\n', isInterrupted: false };
    };

    assert.equal(await buildLocalKbtImage(source, BASE_IMAGE, outputChannel), IMAGE_ID);
    await assert.rejects(fs.stat(context), { code: 'ENOENT' });
    assert.equal(await fs.readFile(path.join(source, '.dockerignore'), 'utf8'), '*');
  });

  test('builds a KBT with only a Unix siemj wrapper and no SDK', async () => {
    await fs.rm(path.join(source, NORMALIZE));
    await writeTool(source, SIEMJ, '#!/usr/bin/env python3\nprint("siemj")\n');
    ProcessHelper.execute = async (_command, args) => {
      if (args[0] === 'build') {
        const dockerfile = args[args.indexOf('--file') + 1];
        const recipe = await fs.readFile(dockerfile, 'utf8');
        assert.ok(recipe.includes(`chmod a+x '${DEFAULT_CONTAINER_KBT_BASE_DIRECTORY}/${SIEMJ}'`));
        assert.ok(!recipe.includes('evt-xp-language-server'));
      }
      return { exitCode: 0, output: IMAGE_ID, isInterrupted: false };
    };

    assert.equal(await buildLocalKbtImage(source, BASE_IMAGE, outputChannel), IMAGE_ID);
  });

  test('rejects KBT with only Windows or Mach-O tools before calling Docker', async () => {
    await writeTool(source, NORMALIZE, 'MZ');
    await writeTool(source, SIEMJ, Buffer.from([0xca, 0xfe, 0xba, 0xbe]));
    await assert.rejects(
      buildLocalKbtImage(source, BASE_IMAGE, outputChannel),
      /LocalKbtImage\.InvalidTool: extra-tools\/siemj\/siemj, build-tools\/normalize/
    );
  });

  test('rejects Dockerfile syntax in the base image reference', async () => {
    await assert.rejects(
      buildLocalKbtImage(source, `${BASE_IMAGE}\nRUN untrusted-package-command`, outputChannel),
      /LocalKbtImage\.InvalidBaseImage/
    );
  });

  test('rejects an escaping symlink before calling Docker', async function () {
    if (process.platform === 'win32') {
      this.skip();
    }
    await fs.writeFile(path.join(directory, 'outside.txt'), 'outside');
    await fs.symlink('../outside.txt', path.join(source, 'unsafe-link'));
    await assert.rejects(
      buildLocalKbtImage(source, BASE_IMAGE, outputChannel),
      /LocalKbtImage\.UnsafeEntry: unsafe-link/
    );
  });

  test('cleans up the context after a build failure and preserves Docker diagnostics', async () => {
    let context: string;
    ProcessHelper.execute = async (_command, args) => {
      assert.equal(args[0], 'build');
      context = args[args.length - 1];
      return { exitCode: 1, output: 'Docker unavailable', isInterrupted: false };
    };

    await assert.rejects(
      buildLocalKbtImage(source, BASE_IMAGE, outputChannel),
      /LocalKbtImage\.BuildFailed: Docker unavailable/
    );
    await assert.rejects(fs.stat(context), { code: 'ENOENT' });
  });
});

function createElfHeader(): Buffer {
  const elf = Buffer.alloc(20);
  elf.writeUInt32BE(0x7f454c46);
  elf[4] = 2;
  elf[5] = 1;
  elf.writeUInt16LE(3, 16);
  elf.writeUInt16LE(62, 18);
  return elf;
}

async function writeTool(directory: string, relativePath: string, contents: string | Buffer) {
  const file = path.join(directory, relativePath);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, contents);
}
