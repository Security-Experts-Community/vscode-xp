import * as path from 'path';
import type * as vscode from 'vscode';
import type { RuleBaseItem } from '../content/ruleBaseItem';

export enum CompilationType {
  DontCompile = 'DontCompile',
  CurrentRule = 'CurrentRule',
  CurrentPackage = 'CurrentPackage',
  AllPackages = 'AllPackages',
  Auto = 'Auto'
}

export function canonicalSourcePath(source: string): string {
  const resolved = path.resolve(source);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function uniquePaths(sources: string[]): string[] {
  const paths = new Map<string, string>();
  for (const source of sources.filter(Boolean)) {
    const key = canonicalSourcePath(source);
    const resolved = path.resolve(source);
    if (!paths.has(key) || resolved.localeCompare(paths.get(key)) < 0) {
      paths.set(key, resolved);
    }
  }
  return [...paths.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, value]) => value);
}

function isWithin(source: string, parent: string): boolean {
  const relative = path.relative(canonicalSourcePath(parent), canonicalSourcePath(source));
  return (
    !relative ||
    (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  );
}

/** A union of source scopes, not a last-writer-wins compilation switch. */
export class IntegrationTestRunnerOptions {
  tmpFilesPath?: string;
  currPackagePath?: string;
  dependentCorrelations: string[] = [];
  correlationCompilation: CompilationType = CompilationType.Auto;
  cancellationToken?: vscode.CancellationToken;
  /** Live execution progress only; final statuses still require source validation. */
  onProgress?: (message: string) => void;
  /** Recheck a dependency-derived scope if the workspace changed since options were selected. */
  sourceSelection?: { revision: number; resolve: () => Promise<string[] | undefined> };
  // A batch can request more than one complete package.
  correlationPackagePaths: string[] = [];
  dependencyFallbackReasons: string[] = [];

  private getPackageSources(): string[] {
    return this.correlationCompilation === CompilationType.CurrentPackage
      ? uniquePaths([...this.correlationPackagePaths, this.currPackagePath])
      : [];
  }

  public union(right: IntegrationTestRunnerOptions): IntegrationTestRunnerOptions {
    const packages = uniquePaths([...this.getPackageSources(), ...right.getPackageSources()]);
    const allPackages = [this, right].some(
      (option) =>
        option.correlationCompilation === CompilationType.AllPackages ||
        (option.correlationCompilation === CompilationType.CurrentRule &&
          option.dependentCorrelations.length === 0) ||
        (option.correlationCompilation === CompilationType.CurrentPackage &&
          option.getPackageSources().length === 0)
    );
    this.dependentCorrelations = uniquePaths(
      [this, right].flatMap((option) =>
        option.correlationCompilation === CompilationType.DontCompile
          ? []
          : option.dependentCorrelations
      )
    );
    this.correlationPackagePaths = packages;
    this.currPackagePath = packages.length === 1 ? packages[0] : undefined;
    this.correlationCompilation = allPackages
      ? CompilationType.AllPackages
      : packages.length > 0
        ? CompilationType.CurrentPackage
        : this.dependentCorrelations.length > 0
          ? CompilationType.Auto
          : CompilationType.DontCompile;
    this.dependencyFallbackReasons = [
      ...new Set([...this.dependencyFallbackReasons, ...right.dependencyFallbackReasons])
    ].sort();
    return this;
  }

  public getCorrelationSources(
    contentRoot: string,
    currentRule?: string | RuleBaseItem,
    currentPackage?: string
  ): string[] | undefined {
    if (currentRule && typeof currentRule !== 'string') {
      const rule = currentRule;
      currentRule = rule.getDirectoryPath();
    }
    let sources: string[];
    switch (this.correlationCompilation) {
      case CompilationType.DontCompile:
        return undefined;
      case CompilationType.AllPackages:
        return [contentRoot];
      case CompilationType.CurrentRule:
        sources = [currentRule as string, ...this.dependentCorrelations];
        break;
      case CompilationType.CurrentPackage:
        sources = [...this.getPackageSources(), currentPackage, ...this.dependentCorrelations];
        break;
      case CompilationType.Auto:
        sources = this.dependentCorrelations;
        break;
      default:
        throw new Error('Опции запуска интеграционных тестов неконсистентны');
    }
    sources = uniquePaths(sources);
    if (sources.length === 0) {
      throw new Error(
        'Опции запуска интеграционных тестов неконсистентны: отсутствуют исходные корреляции'
      );
    }
    return sources.filter(
      (source) => !sources.some((parent) => parent !== source && isWithin(source, parent))
    );
  }
}
