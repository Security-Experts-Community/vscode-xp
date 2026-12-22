import * as fs from 'fs';
import * as path from 'path';

export interface PathMapping {
  hostPath: string;
  containerPath: string;
}

export interface PathMapperOptions {
  workspaceHostPath?: string;
  workspaceContainerPath?: string;
  extraMappings?: PathMapping[];
}

export interface PathMappingValidationResult {
  isValid: boolean;
  message?: string;
}

export class PathMapper {
  private readonly mappings: PathMapping[];
  private readonly containerMappings: PathMapping[];

  constructor(options: PathMapperOptions) {
    this.mappings = [];

    if (options.workspaceHostPath && options.workspaceContainerPath) {
      this.mappings.push({
        hostPath: PathMapper.normalizeHostPath(options.workspaceHostPath),
        containerPath: PathMapper.normalizeContainerPath(options.workspaceContainerPath)
      });
    }

    for (const mapping of options.extraMappings ?? []) {
      if (!mapping.hostPath || !mapping.containerPath) {
        continue;
      }

      this.mappings.push({
        hostPath: PathMapper.normalizeHostPath(mapping.hostPath),
        containerPath: PathMapper.normalizeContainerPath(mapping.containerPath)
      });
    }

    this.mappings.sort((a, b) => b.hostPath.length - a.hostPath.length);
    this.containerMappings = [...this.mappings].sort(
      (a, b) => b.containerPath.length - a.containerPath.length
    );
  }

  public hostToContainer(inputPath: string): string {
    return this.tryHostToContainer(inputPath) ?? inputPath;
  }

  public tryHostToContainer(inputPath: string): string | undefined {
    return this.mapPath(inputPath, 'hostToContainer');
  }

  public containerToHost(inputPath: string): string {
    return this.mapPath(inputPath, 'containerToHost') ?? inputPath;
  }

  public resolveWorkspaceMount(): PathMapping | undefined {
    return this.mappings[0];
  }

  public validateMapping(): PathMappingValidationResult {
    if (this.mappings.length === 0) {
      return {
        isValid: false,
        message:
          'Path mapping is not configured. Set xpConfig.docker.workspaceHostPath and xpConfig.docker.workspaceContainerPath.'
      };
    }

    return { isValid: true };
  }

  public mapCommandArgument(argument: string): string {
    if (!argument) {
      return argument;
    }

    const prefixedPath = /^([^=]+)=(.+)$/.exec(argument);
    if (prefixedPath) {
      if (!this.shouldMapInput(prefixedPath[2])) {
        return argument;
      }

      return `${prefixedPath[1]}=${this.hostToContainer(prefixedPath[2])}`;
    }

    if (!this.shouldMapInput(argument)) {
      return argument;
    }

    return this.hostToContainer(argument);
  }

  public mapText(text: string): string {
    // SIEMJ configuration uses scalar paths and a comma-separated rules_src.
    // Scan the values only, so comments, unrelated text and JSON stay intact.
    return text.replace(
      /^([ \t\uFEFF]*([\w.-]+)[ \t]*[=:])([^\r\n]*)/gm,
      (_line, assignment: string, key: string, value: string) =>
        assignment +
        (key.toLowerCase() === 'rules_src' ? this.mapConfigPathList(value) : this.mapConfigPath(value))
    );
  }

  private mapConfigPathList(value: string): string {
    if (/^[ \t]*[\[{]/.test(value)) {
      return value;
    }
    const delimiters = /(?:^|(?<=,))[ \t]*(?:"[^"]*"|'[^']*')|[ \t]+[;#].*|,/g;
    const paths: string[] = [];
    let start = 0;
    for (const match of value.matchAll(delimiters)) {
      if (match[0] === ',') {
        paths.push(this.mapConfigPath(value.slice(start, match.index)));
        start = match.index + 1;
      }
    }
    paths.push(this.mapConfigPath(value.slice(start)));
    return paths.join(',');
  }

  private mapConfigPath(value: string): string {
    const parts = /^([ \t]*)(?:"([^"]*)"|'([^']*)'|([^"' \t].*?))([ \t]*(?:[ \t]+[;#].*)?)$/.exec(
      value
    );
    if (!parts) {
      return value;
    }
    const [, leading, doubleQuoted, singleQuoted, unquoted, trailing] = parts;
    const hostPath = doubleQuoted ?? singleQuoted ?? unquoted;
    if (!path.isAbsolute(hostPath) || (process.platform === 'win32' && /^[\\/](?![\\/])/.test(hostPath))) {
      return value;
    }
    const mapped = this.tryHostToContainer(hostPath);
    if (mapped === undefined) {
      return value;
    }
    const quote = doubleQuoted !== undefined ? '"' : singleQuoted !== undefined ? "'" : '';
    return leading + quote + mapped + quote + trailing;
  }

  /**
   * Заменяет в тексте контейнерные пути на хостовые. Путь заменяется, только если он стоит
   * целиком: не задевает ни `/workspaces/kb2`, ни `/home/u/workspaces/kb`.
   */
  public mapTextToHost(text: string): string {
    if (this.mappings.length === 0) {
      return text;
    }

    const hostPaths = new Map(this.mappings.map((m) => [m.containerPath, m.hostPath]));
    const containerPaths = [...hostPaths.keys()]
      .sort((a, b) => b.length - a.length)
      .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

    return text.replace(
      new RegExp(`(?<![\\w./-])(?:${containerPaths.join('|')})(?![\\w.-])`, 'g'),
      (containerPath) => hostPaths.get(containerPath)
    );
  }

  private mapPath(
    inputPath: string,
    direction: 'hostToContainer' | 'containerToHost'
  ): string | undefined {
    if (!this.shouldMapInput(inputPath)) {
      return undefined;
    }

    const normalizedInput =
      direction === 'hostToContainer'
        ? PathMapper.normalizeHostPath(inputPath)
        : PathMapper.normalizeContainerPath(inputPath);
    const useWindowsDriveKey = direction === 'hostToContainer' && process.platform === 'win32';
    const inputKey = useWindowsDriveKey ? PathMapper.windowsDriveKey(normalizedInput) : normalizedInput;

    const mappings = direction === 'hostToContainer' ? this.mappings : this.containerMappings;
    for (const mapping of mappings) {
      const from = direction === 'hostToContainer' ? mapping.hostPath : mapping.containerPath;
      const to = direction === 'hostToContainer' ? mapping.containerPath : mapping.hostPath;
      const fromKey = useWindowsDriveKey ? PathMapper.windowsDriveKey(from) : from;

      if (inputKey === fromKey) {
        return to;
      }

      if (inputKey.startsWith(fromKey + path.sep) || inputKey.startsWith(fromKey + '/')) {
        const relativePath = normalizedInput.substring(from.length).replace(/^[\\/]/, '');
        return PathMapper.joinContainerAware(to, relativePath);
      }
    }

    return undefined;
  }

  private static windowsDriveKey(inputPath: string): string {
    return inputPath.replace(/^[A-Z](?=:)/, (drive) => drive.toLowerCase());
  }

  private static joinContainerAware(basePath: string, relativePath: string): string {
    if (!relativePath) {
      return basePath;
    }

    if (basePath.includes('\\')) {
      return path.win32.join(basePath, relativePath);
    }

    return path.posix.join(basePath, relativePath.split(path.sep).join('/'));
  }

  private static normalizeHostPath(inputPath: string): string {
    const resolved = path.resolve(inputPath);

    // path.resolve не разворачивает симлинки. На macOS системная tmp (/var/folders/…)
    // - симлинк на /private/var/folders/…, поэтому одна и та же директория может прийти
    // в двух формах и промахнуться мимо маппинга. Приводим к каноничному виду по
    // существующему префиксу пути (сам файл может ещё не существовать).
    try {
      const existingPrefix = PathMapper.findExistingPrefix(resolved);
      if (!existingPrefix) {
        return resolved;
      }

      const canonicalPrefix = fs.realpathSync.native(existingPrefix);
      const suffix = resolved.substring(existingPrefix.length);
      return canonicalPrefix + suffix;
    } catch {
      return resolved;
    }
  }

  private static findExistingPrefix(resolvedPath: string): string | undefined {
    let current = resolvedPath;

    while (current && current !== path.dirname(current)) {
      if (fs.existsSync(current)) {
        return current;
      }
      current = path.dirname(current);
    }

    return undefined;
  }

  private static normalizeContainerPath(inputPath: string): string {
    return inputPath.replace(/\\/g, '/').replace(/\/+$/, '');
  }

  private shouldMapInput(inputPath: string): boolean {
    if (path.isAbsolute(inputPath) || inputPath.startsWith('/')) {
      return true;
    }

    return this.mappings.some(
      (mapping) =>
        inputPath.startsWith(mapping.hostPath) || inputPath.startsWith(mapping.containerPath)
    );
  }
}
