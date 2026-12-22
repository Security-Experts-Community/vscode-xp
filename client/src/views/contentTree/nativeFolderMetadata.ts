import * as path from 'path';
import { YamlHelper } from '../../helpers/yamlHelper';
import { MetaInfo } from '../../models/metaInfo/metaInfo';
import { contentPathKey } from './contentSearchTree';

interface FolderMetadataSource {
  text: string;
  document: unknown;
}

/** Reuse the parsed YAML only after reading the current file. Never retain a MetaInfo model. */
export class NativeFolderMetadata {
  private readonly sources = new Map<string, FolderMetadataSource>();

  read(directory: string): Promise<MetaInfo> {
    const key = contentPathKey(path.join(directory, MetaInfo.METAINFO_FILENAME));
    return MetaInfo.fromFile(directory, text => this.parse(key, text));
  }

  private parse(key: string, text: string): unknown {
    let source = this.sources.get(key);
    if (source?.text !== text) {
      const document = YamlHelper.parse(text);
      source = {text, document};
      this.sources.delete(key);
      // Keep at most four MiB of UTF-16 source text, plus its parsed representation.
      if (text.length <= 8192) {
        this.sources.set(key, source);
        if (this.sources.size > 256) this.sources.delete(this.sources.keys().next().value);
      }
    }
    // MetaInfo can expose nested arrays to editors. Give it its own plain data.
    return this.sources.get(key) === source ? structuredClone(source.document) : source.document;
  }
}
