import { randomBytes } from 'crypto';
import { constants, promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { OutputChannel } from 'vscode';

import { ProcessHelper } from '../helpers/processHelper';
import { Configuration } from '../models/configuration';
import {
  DEFAULT_CONTAINER_KBT_BASE_DIRECTORY,
  getContainerToolRelativePath,
  getNormalizeToolPermissionsShellCommand
} from './kbtToolPaths';

const KBT_ENTRY_POINTS = [
  getContainerToolRelativePath('siemj'),
  getContainerToolRelativePath('normalize')
];

export async function buildLocalKbtImage(
  sourceDirectory: string,
  baseImage: string,
  outputChannel: OutputChannel
): Promise<string> {
  if (!path.isAbsolute(sourceDirectory)) {
    throw localImageError('InvalidDirectory', sourceDirectory);
  }
  const root = await fs.realpath(sourceDirectory).catch(() => undefined);
  const stat = root && (await fs.stat(root).catch(() => undefined));
  if (!stat || !stat.isDirectory()) {
    throw localImageError('InvalidDirectory', sourceDirectory);
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/@-]*$/.test(baseImage)) {
    throw localImageError('InvalidBaseImage', baseImage);
  }

  const validEntryPoints: string[] = [];
  for (const tool of KBT_ENTRY_POINTS) {
    const file = await fs.realpath(path.join(root, tool)).catch(() => undefined);
    if (file && isWithinDirectory(root, file) && (await isLinuxExecutable(file))) {
      validEntryPoints.push(tool);
    }
  }
  if (validEntryPoints.length === 0) {
    throw localImageError('InvalidTool', KBT_ENTRY_POINTS.join(', '));
  }

  const temporaryDirectory = await fs
    .mkdtemp(path.join(os.tmpdir(), 'xp-local-kbt-'))
    .catch((error) => {
      throw localImageError('BuildFailed', String(error));
    });
  try {
    const context = path.join(temporaryDirectory, 'context');
    const kbt = path.join(context, 'kbt');
    await fs.mkdir(context);
    try {
      // A nested payload keeps its Dockerfile and .dockerignore out of Docker's build configuration.
      await fs.cp(root, kbt, {
        recursive: true,
        dereference: false,
        verbatimSymlinks: true,
        mode: constants.COPYFILE_FICLONE,
        filter: async (entry) => {
          const info = await fs.lstat(entry);
          if (info.isSymbolicLink()) {
            const link = await fs.readlink(entry);
            if (
              !path.isAbsolute(link) &&
              isWithinDirectory(root, path.resolve(path.dirname(entry), link))
            ) {
              const target = await fs.realpath(entry).catch(() => undefined);
              if (target && isWithinDirectory(root, target)) {
                return true;
              }
            }
          } else if (info.isDirectory() || info.isFile()) {
            return true;
          }
          throw localImageError('UnsafeEntry', path.relative(root, entry));
        }
      });
      // Archive extractors can create the selected root with host-only permissions.
      await fs.chmod(kbt, 0o755);
    } catch (error) {
      if (error.code) {
        throw localImageError('BuildFailed', String(error));
      }
      throw error;
    }

    const dockerfile = path.join(temporaryDirectory, 'Dockerfile');
    const containerDirectory = DEFAULT_CONTAINER_KBT_BASE_DIRECTORY;
    const toolPaths = validEntryPoints.map((tool) => `'${containerDirectory}/${tool}'`);
    const setupCommands = [
      getNormalizeToolPermissionsShellCommand(containerDirectory),
      `chmod a+x ${toolPaths.join(' ')}`,
      ...toolPaths.map((tool) => `test -x ${tool}`)
    ];
    await fs.writeFile(
      dockerfile,
      [
        `FROM ${baseImage}`,
        'LABEL org.securityexpertscommunity.xp.kbt-source=local',
        `COPY kbt/ ${containerDirectory}/`,
        `RUN ${setupCommands.join(' && ')}`,
        ''
      ].join('\n')
    );

    const buildDate = new Date().toISOString().slice(0, 10);
    const tag = `xp-local-kbt:${buildDate}-${randomBytes(8).toString('hex')}`;
    await runDocker(
      [
        'build',
        '--platform',
        'linux/amd64',
        '--network',
        'none',
        '--load',
        '--file',
        dockerfile,
        '--tag',
        tag,
        context
      ],
      outputChannel
    );

    const imageId = await runDocker(
      ['image', 'inspect', '--format', '{{.Id}}', tag],
      outputChannel
    );
    if (!/^sha256:[0-9a-f]{64}$/.test(imageId)) {
      throw localImageError('BuildFailed', imageId);
    }
    return imageId;
  } finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true }).catch((error) => {
      outputChannel.appendLine(String(error));
    });
  }
}

async function runDocker(args: string[], outputChannel: OutputChannel): Promise<string> {
  const result = await ProcessHelper.execute('docker', args, {
    checkCommandBeforeExecution: true,
    outputChannel
  }).catch((error) => {
    throw localImageError('BuildFailed', String(error));
  });
  const output = result.output.trim();
  if (result.exitCode !== 0) {
    throw localImageError('BuildFailed', output);
  }
  return output;
}

function isWithinDirectory(directory: string, entry: string): boolean {
  const relative = path.relative(directory, entry);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function isLinuxExecutable(file: string): Promise<boolean> {
  try {
    if (!(await fs.stat(file)).isFile()) {
      return false;
    }
    const handle = await fs.open(file, 'r');
    try {
      const header = Buffer.alloc(256);
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      if (header[0] === 0x23 && header[1] === 0x21) {
        const firstLine = header.toString('utf8', 0, bytesRead).split('\n', 1)[0];
        return /^#![ \t]*\/[^ \t\r\n\0]+(?:[ \t]+[^\r\n\0]*)?$/.test(firstLine);
      }
      // ELF64, little-endian, executable or PIE, x86-64.
      return (
        bytesRead >= 20 &&
        header.readUInt32BE(0) === 0x7f454c46 &&
        header[4] === 2 &&
        header[5] === 1 &&
        [2, 3].includes(header.readUInt16LE(16)) &&
        header.readUInt16LE(18) === 62
      );
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

function localImageError(key: string, detail: string): Error {
  return new Error(Configuration.get().getMessage(`LocalKbtImage.${key}`, detail));
}
