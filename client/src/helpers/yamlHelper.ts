import * as jsYaml from 'js-yaml';
import * as os from 'os';
import { isDeepStrictEqual } from 'util';
import { Document, isAlias, isMap, isSeq, isScalar, parseDocument, stringify as stringifyYaml, visit } from 'yaml';

import { JsHelper } from './jsHelper';

type Formatter = (text: string) => Promise<string>;
type LocalizationYamlEntry = Record<string, unknown> & { LocalizationId?: unknown };
type MetadataDescription = { Criteria?: unknown; LocalizationId?: unknown };
type ScalarEdit = { start: number; end: number; text: string };
const parseForPatch = (text: string): Document => parseDocument(text, { merge: true, intAsBigInt: true });

export class YamlHelper {
  /** Match authored entries before moving or editing their YAML nodes. */
  public static matchMetadataDescriptions(
    previous: readonly MetadataDescription[], edits: readonly MetadataDescription[]
  ): (number | undefined)[] {
    const matches: (number | undefined)[] = new Array(edits.length).fill(undefined);
    const remaining = new Set(previous.map((_, index) => index));
    const match = (sameCriteria: boolean) => {
      edits.forEach((entry, index) => {
        if (matches[index] !== undefined) return;
        const same = (other: MetadataDescription) => other?.LocalizationId === entry.LocalizationId &&
          (!sameCriteria || other?.Criteria === entry.Criteria);
        const candidates = [...remaining].filter(candidate => same(previous[candidate]));
        if (!candidates.length) return;
        if (candidates.length > 1 || edits.some((other, position) => position !== index &&
            matches[position] === undefined && same(other))) {
          throw new Error('Cannot identify a unique metadata description with this LocalizationId.');
        }
        matches[index] = candidates[0];
        remaining.delete(candidates[0]);
      });
    };
    match(true);
    match(false);
    return matches;
  }

  /** Patch metadata nodes rather than dumping away comments and scalar styles. */
  public static patchPreservingComments(object: any, currentYaml: string, kind?: 'metadata'): string {
    const before = this.parse(currentYaml) ?? {};
    if (isDeepStrictEqual(before, object)) return currentYaml;
    const body = this.withoutMetadataFooter(currentYaml, before);
    const footer = currentYaml.slice(body.length);
    const attachFooter = (text: string) => text +
      (footer && text && !text.endsWith('\n') ? currentYaml.match(/\r?\n/)?.[0] ?? os.EOL : '') + footer;
    currentYaml = body;
    const strict = parseForPatch(currentYaml);
    const legacy = kind === 'metadata' ? this.proveQuotedContinuation(currentYaml, strict, before) : undefined;
    if (strict.errors.length && !legacy) throw strict.errors[0];
    const document = legacy?.document ?? strict;
    const parserText = legacy?.text ?? currentYaml;
    const plain = (value: any) => value !== null && typeof value === 'object' &&
      Object.getPrototypeOf(value) === Object.prototype;
    const scalarEdits: ScalarEdit[] = [];
    let editsOnlyScalars = true;
    const patch = (keys: (string | number)[], oldValue: any, newValue: any) => {
      if (isDeepStrictEqual(oldValue, newValue)) return;
      const node = keys.length ? document.getIn(keys, true) : document.contents;
      // Do not silently alter a shared anchor through an alias. A targeted YAML
      // edit is required for that uncommon, ambiguous form.
      if (isAlias(node)) throw new Error('Cannot edit a YAML alias in the metadata form; edit the referenced YAML explicitly');
      if (plain(oldValue) && plain(newValue) && isMap(node)) {
        for (const key of Object.keys(oldValue)) if (!Object.prototype.hasOwnProperty.call(newValue, key)) {
          editsOnlyScalars = false;
          document.deleteIn([...keys, key]);
        }
        for (const key of Object.keys(newValue)) patch([...keys, key], oldValue[key], newValue[key]);
      } else if (Array.isArray(oldValue) && Array.isArray(newValue) && isSeq(node)) {
        if (kind === 'metadata' && keys.length === 1 && keys[0] === 'EventDescriptions') {
          const matches = this.matchMetadataDescriptions(oldValue, newValue);
          const entries = node.items.slice();
          if (matches.length !== entries.length || matches.some((original, index) => original !== index)) editsOnlyScalars = false;
          node.items = matches.map((original, index) => original === undefined
            ? document.createNode(newValue[index]) : entries[original]);
          matches.forEach((original, index) => {
            if (original !== undefined) patch([...keys, index], oldValue[original], newValue[index]);
          });
        } else {
          for (let index = oldValue.length - 1; index >= newValue.length; index--) {
            editsOnlyScalars = false;
            document.deleteIn([...keys, index]);
          }
          for (let index = 0; index < newValue.length; index++) patch([...keys, index], oldValue[index], newValue[index]);
        }
      } else if (isScalar(node) && !node.anchor && (typeof newValue === 'string' || typeof newValue === 'number' ||
          typeof newValue === 'boolean' || newValue === null)) {
        // Keep a following standalone comment where it was authored. The AST
        // emitter may otherwise attach it to the scalar as an inline comment.
        if (editsOnlyScalars && node.range && !node.tag &&
            (node.type === 'PLAIN' || node.type === 'QUOTE_SINGLE' || node.type === 'QUOTE_DOUBLE')) {
          const [start, end] = node.range;
          const text = stringifyYaml(newValue, { lineWidth: 0, defaultStringType: node.type }).replace(/\n$/, '');
          const safeLegacy = !legacy || (typeof oldValue === 'string' && typeof newValue === 'string' &&
            (end <= legacy.start || start >= legacy.end));
          if (safeLegacy && start < end && !/[\r\n]/.test(parserText.slice(start, end)) && !/[\r\n]/.test(text))
            scalarEdits.push({ start, end, text });
          else editsOnlyScalars = false;
        } else editsOnlyScalars = false;
        node.value = newValue;
      } else {
        editsOnlyScalars = false;
        if (keys.length) document.setIn(keys, newValue);
        else document.contents = document.createNode(newValue);
      }
    };
    patch([], before, object);
    if (editsOnlyScalars && scalarEdits.length) {
      if (legacy) scalarEdits.push({ start: legacy.insert, end: legacy.insert + 2, text: '' });
      const candidate = scalarEdits.sort((a, b) => b.start - a.start).reduce((text, edit) =>
        text.slice(0, edit.start) + edit.text + text.slice(edit.end), parserText);
      try {
        const checked = this.parse(candidate);
        const candidateDocument = parseForPatch(candidate);
        if (legacy) {
          const proof = this.proveQuotedContinuation(candidate, candidateDocument, checked);
          if (proof && proof.text.slice(proof.start, proof.end) === parserText.slice(legacy.start, legacy.end) &&
              isDeepStrictEqual(checked, object) &&
              isDeepStrictEqual(proof.document.toJS({ maxAliasCount: 0 }), document.toJS({ maxAliasCount: 0 }))) {
            return attachFooter(candidate);
          }
        } else if (isDeepStrictEqual(checked, object) && !candidateDocument.errors.length) return attachFooter(candidate);
      } catch { /* An unverified splice cannot be written. */ }
    }
    if (legacy) throw strict.errors[0];
    let result = document.toString({ indent: this.detectIndent(currentYaml) || this.dumpOptions?.indent || 2, lineWidth: 0 });
    if (currentYaml.includes('\r\n')) result = result.replace(/\n/g, '\r\n');
    if (currentYaml.startsWith('\uFEFF') && !result.startsWith('\uFEFF')) result = '\uFEFF' + result;
    if (!currentYaml.endsWith('\n')) result = result.replace(/\r?\n$/, '');
    result = attachFooter(result);
    if (!isDeepStrictEqual(this.parse(result), object)) throw new Error('Metadata serialization changed an unrelated YAML value');
    return result;
  }

  private static withoutMetadataFooter(yaml: string, before: unknown): string {
    const lines = yaml.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    let start = lines.length;
    let hasComment = false;
    while (start > 0) {
      const line = lines[start - 1];
      if (line.startsWith('#')) hasComment = true;
      else if (line.trim()) break;
      start--;
    }
    if (hasComment) {
      const body = lines.slice(0, start).join('');
      // Some continuations look like comments. Only detach them if YAML agrees.
      try {
        if (isDeepStrictEqual(this.parse(body) ?? {}, before)) return body;
      } catch { /* Leave a fragment in place when it could be part of a value. */ }
    }
    return yaml;
  }

  /** js-yaml accepts some double-quoted continuations at the sequence item's indent.
   * A strict, temporary parser view locates the one scalar. Its added spaces
   * never reach the output, and only unrelated scalars can use that view.
   */
  private static proveQuotedContinuation(text: string, strict: Document, before: unknown):
    { document: Document; text: string; insert: number; start: number; end: number } | undefined {
    const [error] = strict.errors;
    if (strict.errors.length !== 1 || error.code !== 'MISSING_CHAR' || strict.warnings.length) return;
    const lineEnd = error.pos[0];
    const eol = /^\r?\n/.exec(text.slice(lineEnd, lineEnd + 2))?.[0];
    if (!eol) return;
    const first = text.lastIndexOf('\n', lineEnd - 1) + 1;
    const header = /^( *)- +"/.exec(text.slice(first, lineEnd));
    const insert = lineEnd + eol.length;
    if (!header || !text.startsWith(header[1] + '- ', insert)) return;
    const parserText = text.slice(0, insert) + '  ' + text.slice(insert);
    const document = parseForPatch(parserText);
    if (document.errors.length || document.warnings.length) return;
    try { if (!isDeepStrictEqual(this.parse(parserText), before)) return; }
    catch { return; }
    const start = first + header[0].length - 1;
    const nextBreak = parserText.indexOf('\n', insert);
    const continuationEnd = nextBreak === -1 ? parserText.length : nextBreak;
    let end: number | undefined;
    visit(document, { Scalar(_key, node, parents) {
      if (node.type !== 'QUOTE_DOUBLE' || node.tag || node.anchor || !isSeq(parents[parents.length - 1]) ||
          node.range?.[0] !== start || node.range[1] <= insert + 2 || node.range[1] > continuationEnd ||
          !/^[\t ]*(?:#[^\r\n]*)?\r?$/.test(parserText.slice(node.range[1], continuationEnd))) return;
      end = node.range[1];
      return visit.BREAK;
    } });
    return end === undefined ? undefined : { document, text: parserText, insert, start, end };
  }
  public static configure(
    dumpOptions: jsYaml.DumpOptions,
    loadOptions?: jsYaml.LoadOptions,
    formatter?: Formatter
  ): void {
    this.dumpOptions = dumpOptions;
    this.loadOptions = loadOptions;
    this.formatter = formatter;
  }

  /**
   * Сериализует в строку локализацию. Отличие в принудительном обрамлении в строку и дублировании одинарных кавычек.
   * @param object объект для сериализации в строку
   * @param currentYaml текущее содержимое файла, отступы которого надо сохранить
   * @returns
   */
  public static localizationsStringify(object: any, currentYaml?: string, preserveExisting = false): Promise<string> {
    const updates = Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
    const owns = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
    if (preserveExisting && currentYaml?.trim()) {
      // Only mutate editor-owned values. Carry the original node with each id on reorder.
      const current = this.parse(currentYaml);
      const document: Document = parseDocument(currentYaml, { merge: true, intAsBigInt: true });
      if (document.errors.length) throw document.errors[0];
      if (!current || !isMap(document.contents)) throw new Error('Unsupported localization document');
      // The form displays missing and null descriptions as blank. Preserve their YAML shape until text is entered.
      if (updates.Description === '' && current.Description == null) delete updates.Description;
      const expected = { ...current, ...updates };
      const put = (keys: (string | number)[], value: unknown) => {
        const node = document.getIn(keys, true);
        if (isAlias(node) || (isScalar(node) && node.anchor)) {
          throw new Error('Cannot rewrite a shared localization value');
        }
        if (isScalar(node) && node.value === value) return;
        if (isScalar(node)) node.value = value;
        else document.setIn(keys, value);
      };
      if (owns(updates, 'Description') && (!owns(current, 'Description') || !isDeepStrictEqual(current.Description, updates.Description))) {
        put(['Description'], updates.Description);
      }
      const savedEntries = current.EventDescriptions ?? [];
      const draftEntries = updates.EventDescriptions ?? [];
      if (!Array.isArray(savedEntries) || !Array.isArray(draftEntries)) throw new Error('Unsupported localization entries');
      const previous: LocalizationYamlEntry[] = savedEntries;
      const entries: LocalizationYamlEntry[] = draftEntries;
      const original = document.get('EventDescriptions', true);
      if (original && !isSeq(original)) throw new Error('Unsupported localization sequence');
      const byId = new Map<unknown, number>(previous.map((entry, index) => [entry?.LocalizationId, index] as const));
      if (byId.size !== previous.length || previous.some(entry => !entry?.LocalizationId) || entries.some(entry => !entry?.LocalizationId) ||
          new Set(entries.map(entry => entry.LocalizationId)).size !== entries.length) {
        throw new Error('Cannot reconcile missing or duplicate localization ids');
      }
      const next = entries.map((entry) => Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined)));
      if (!next.length) {
        if (Array.isArray(updates.EventDescriptions)) {
          if (isSeq(original)) original.items = [];
          else document.set('EventDescriptions', []);
        } else if (previous.length) {
          document.delete('EventDescriptions');
          delete expected.EventDescriptions;
        }
      } else {
        expected.EventDescriptions = next.map(entry => {
          const index = byId.get(entry.LocalizationId);
          return { ...(index === undefined ? {} : previous[index]), ...entry };
        });
        if (isSeq(original)) {
          const nodes = original.items.slice();
          original.items = next.map(entry => {
            const index = byId.get(entry.LocalizationId);
            if (index === undefined) return document.createNode(entry);
            if (!isMap(nodes[index])) throw new Error('Unsupported localization entry');
            return nodes[index];
          });
          next.forEach((entry, index) => {
            const previousIndex = byId.get(entry.LocalizationId);
            if (previousIndex !== undefined && owns(entry, 'EventDescription') &&
                !isDeepStrictEqual(previous[previousIndex].EventDescription, entry.EventDescription)) {
              put(['EventDescriptions', index, 'EventDescription'], entry.EventDescription);
            }
          });
        } else document.set('EventDescriptions', next);
      }
      if (owns(updates, 'WhitelistingDescriptions') && !isDeepStrictEqual(current.WhitelistingDescriptions, updates.WhitelistingDescriptions)) {
        put(['WhitelistingDescriptions'], updates.WhitelistingDescriptions);
      }
      if (isDeepStrictEqual(current, expected)) return Promise.resolve(currentYaml);
      let result = document.toString({ indent: this.detectIndent(currentYaml) || this.dumpOptions?.indent || 2, lineWidth: 0,
        defaultStringType: 'QUOTE_SINGLE', defaultKeyType: 'PLAIN' });
      if (currentYaml.includes('\r\n')) result = result.replace(/\n/g, '\r\n');
      if (currentYaml.startsWith('\uFEFF') && !result.startsWith('\uFEFF')) result = '\uFEFF' + result;
      if (!currentYaml.endsWith('\n')) result = result.replace(/\r?\n$/, '');
      const checked = this.parse(result);
      if (!isDeepStrictEqual(checked, expected)) throw new Error('Localization serialization changed an unrelated value');
      return Promise.resolve(result);
    }
    const localizationDumpOptions = this.getDumpOptionsByExample(currentYaml);
    localizationDumpOptions.forceQuotes = true;

    return this.formatter(this.dumpToText(updates, localizationDumpOptions));
  }

  public static tableStringify(object: unknown): Promise<string> {
    return this.formatter(this.dumpToText(object, this.dumpOptions));
  }

  public static stringify(object: unknown, styles?: jsYaml.DumpOptions['styles'], currentYaml?: string): Promise<string> {
    const dumpOptions = this.getDumpOptionsByExample(currentYaml);
    if (styles !== undefined) {
      dumpOptions.styles = styles;
    }

    return this.formatter(this.dumpToText(object, dumpOptions));
  }

  /**
   * Сравнивает yaml-документы по содержимому без учета форматирования и порядка ключей.
   * @param firstYaml первый документ
   * @param secondYaml второй документ
   * @param ignore удаляет из разобранного документа поля, которые не нужно сравнивать
   * @returns совпадает ли содержимое документов
   */
  public static isSameContent(
    firstYaml: string,
    secondYaml: string,
    ignore?: (object: unknown) => void
  ): boolean {
    let first: unknown;
    let second: unknown;
    try {
      first = this.parse(firstYaml);
      second = this.parse(secondYaml);
    } catch {
      return false;
    }

    ignore?.(first);
    ignore?.(second);
    return JsHelper.isEqualIgnoringEmptyValues(first, second);
  }

  public static stringifyTable(object: unknown): string {
    return jsYaml.dump(object, {
      styles: { '!!null': 'empty' },
      lineWidth: -1,
      quotingType: '"'
    });
  }

  public static jsonToYaml(jsonStr: string): string {
    return jsYaml.dump(JSON.parse(jsonStr));
  }

  public static yamlToJson(yamlStr: string): string {
    return JSON.stringify(jsYaml.load(yamlStr, this.loadOptions));
  }

  public static parse(str: string): any {
    return jsYaml.load(str, this.loadOptions);
  }

  /**
   * Подбирает параметры сериализации под отступы текущего файла, чтобы при сохранении не переформатировать его.
   */
  private static getDumpOptionsByExample(currentYaml?: string): jsYaml.DumpOptions {
    const indent = currentYaml ? this.detectIndent(currentYaml) : undefined;
    if (!indent || indent === this.dumpOptions.indent) {
      return { ...this.dumpOptions };
    }

    return { ...this.dumpOptions, indent, noArrayIndent: false };
  }

  /**
   * Определяет отступ вложенного блока по первому ключу, значение которого задано со следующей строки.
   */
  private static detectIndent(yaml: string): number | undefined {
    const lines = yaml
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '' && !line.trimStart().startsWith('#'));

    for (let index = 1; index < lines.length; index++) {
      const parentLine = lines[index - 1];
      if (!parentLine.trimEnd().endsWith(':')) {
        continue;
      }

      const parentIndent = parentLine.search(/\S/);
      const childIndent = lines[index].search(/\S/);
      if (childIndent > parentIndent) {
        return childIndent - parentIndent;
      }
    }

    return undefined;
  }

  private static dumpToText(object: unknown, dumpOptions: jsYaml.DumpOptions): string {
    const text = jsYaml
      .dump(object, dumpOptions)
      .replace(/[ \t]+$/gm, '')
      .replace(/\n/g, os.EOL);

    return this.normalizeSequenceMappings(text, dumpOptions.indent ?? 2);
  }

  private static normalizeSequenceMappings(text: string, indentSize: number): string {
    const normalizedEol = text.replace(/\r\n/g, '\n');
    const lines = normalizedEol.split('\n');
    const result: string[] = [];
    let activeSequence:
      | {
          sourceChildIndent: string;
          desiredDashIndent: string;
          desiredChildIndent: string;
        }
      | undefined;

    for (let index = 0; index < lines.length; index++) {
      const currentLine = lines[index];
      const previousLine = result[result.length - 1];
      const dashOnlyMatch = /^(\s*)-\s*$/.exec(currentLine);

      if (!dashOnlyMatch) {
        if (currentLine.trim() !== '') {
          activeSequence = undefined;
        }
        result.push(currentLine);
        continue;
      }

      const childIndex = index + 1;
      const childLine = lines[childIndex];
      const childIndentMatch = childLine?.match(/^(\s+)\S/);
      if (!childIndentMatch) {
        result.push(currentLine);
        continue;
      }

      const childIndent = childIndentMatch[1];

      if (!activeSequence) {
        if (!previousLine?.trimEnd().endsWith(':')) {
          result.push(currentLine);
          continue;
        }

        const previousIndent = previousLine.match(/^(\s*)/)?.[1].length ?? 0;
        const desiredDashIndent = ' '.repeat(previousIndent + indentSize);
        activeSequence = {
          sourceChildIndent: childIndent,
          desiredDashIndent,
          desiredChildIndent: `${desiredDashIndent}  `
        };
      }

      result.push(`${activeSequence.desiredDashIndent}- ${childLine.slice(childIndent.length)}`);
      index = childIndex;

      while (index + 1 < lines.length) {
        const nextLine = lines[index + 1];
        if (!nextLine.startsWith(activeSequence.sourceChildIndent) || nextLine.trim() === '') {
          break;
        }

        result.push(
          `${activeSequence.desiredChildIndent}${nextLine.slice(activeSequence.sourceChildIndent.length)}`
        );
        index++;
      }
    }

    return result.join(os.EOL);
  }

  private static dumpOptions: jsYaml.DumpOptions;
  private static loadOptions: jsYaml.LoadOptions;
  private static formatter: Formatter;
}
