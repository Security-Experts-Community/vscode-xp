import * as path from 'path';
import type { ExplorerEntry } from './contentExplorerUi';

export type SearchLayout = 'tree' | 'list';
export const contentPathKey = (file: string): string => process.platform === 'win32'
  ? path.resolve(file).toLowerCase() : path.resolve(file);

export function isInsideContentRoot(root: string, file: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(file));
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

export interface SearchTreeNode { directory: string; parent?: string; entry?: ExplorerEntry; folderMatch?: boolean; folderContent?: boolean; }
export interface FolderSearchProjection { matches: readonly string[]; directories: readonly string[]; }

/** Matching rules or expandable folder subtrees; no content models are loaded until expansion. */
export class ContentSearchTree {
  readonly nodes = new Map<string, SearchTreeNode>();
  private readonly children = new Map<string, string[]>();
  readonly pinned?: string;

  constructor(root: string, entries: readonly ExplorerEntry[], layout: SearchLayout, pinned?: string, folders?: FolderSearchProjection) {
    this.pinned = pinned && contentPathKey(pinned);
    const matches=new Set((folders?.matches??[]).filter(folder=>isInsideContentRoot(root,folder)).map(contentPathKey));
    const folderRoots=[...matches].filter(folder=>![...matches].some(other=>other!==folder && folder.startsWith(other+path.sep)));
    const insideFolder=(directory:string)=>{const key=contentPathKey(directory);return folderRoots.some(folder=>key===folder || key.startsWith(folder+path.sep));};
    const add=(directory:string,entry?:ExplorerEntry) => {
      if (!isInsideContentRoot(root, directory)) return;
      let current = directory;
      while (true) {
        const key = contentPathKey(current);
        const boundary=layout==='list' && (!folders || folderRoots.includes(key) || key===this.pinned && !insideFolder(current));
        const parent = boundary || key === contentPathKey(root)
          ? undefined : contentPathKey(path.dirname(current));
        if (!this.nodes.has(key)) this.nodes.set(key, { directory: current, parent,
          folderMatch:matches.has(key),folderContent:folders ? insideFolder(current) : undefined });
        if (current === directory && entry) this.nodes.get(key).entry = entry;
        if (!parent) break;
        current = path.dirname(current);
      }
    };
    if(folders) for(const directory of folders.directories) if(insideFolder(directory)) add(directory);
    for (const entry of entries) {
      const directory=path.dirname(entry.path);
      if(!folders || insideFolder(directory) || contentPathKey(directory)===this.pinned) add(directory,entry);
    }
    for (const [key, node] of this.nodes) {
      const parent = node.parent ?? '';
      this.children.set(parent, [...(this.children.get(parent) ?? []), key]);
    }
    for (const keys of this.children.values()) keys.sort((a, b) => {
      const left = this.nodes.get(a), right = this.nodes.get(b);
      return Number(!!left.entry) - Number(!!right.entry) ||
        path.basename(left.directory).localeCompare(path.basename(right.directory), undefined, { numeric: true }) || a.localeCompare(b);
    });
  }

  childKeys(directory?: string): readonly string[] {
    return this.children.get(directory ? contentPathKey(directory) : '') ?? [];
  }
}
