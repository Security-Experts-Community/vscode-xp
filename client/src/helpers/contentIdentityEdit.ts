import * as yaml from 'js-yaml';
import { ArgumentException } from '../models/argumentException';
import { maskXpSource } from './xpSource';
import { TestScenario } from './testScenario';
import { contentMutationMessage as message } from './contentMutationMessages';
import { renameNormalizationExpected, renameNormalizationIdentifier, renameNormalizationLiterals } from './normalizationRename';

export interface ContentIdentity { oldName: string; newName: string; oldDirectoryName?: string; localizationIds?: Record<string, string>; eventIds?: Record<string, string>; kind: 'CR' | 'ER' | 'AR' | 'RF' | 'TL' | 'NF'; }
type Edit = { start: number; end: number; value: string };
const apply = (text: string, edits: Edit[]) => edits.sort((a, b) => b.start - a.start).reduce((source, edit) => source.slice(0, edit.start) + edit.value + source.slice(edit.end), text);

function declarationPattern(kind: ContentIdentity['kind']): RegExp {
  if (kind === 'AR') return /^[\t \uFEFF]*aggregate\s+([A-Za-z_][A-Za-z0-9_]*)\s*:/gm;
  const keyword = kind === 'RF' ? 'filter' : kind === 'ER' ? 'enrichment' : 'rule';
  return new RegExp('\\b' + keyword + '\\s+([A-Za-z_][A-Za-z0-9_]*)\\b', 'g');
}

/** Replace exact self-name strings but never comments, prefixes or arbitrary observed values. */
export function replaceSelfNameStrings(text: string, identity: ContentIdentity): string {
  return text.replace(/#[^\r\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, token => {
    if (token[0] === '#') return token;
    return token.slice(1, -1) === identity.oldName ? token[0] + identity.newName + token[0] : token;
  });
}

export function readDeclaredContentName(text: string, kind: ContentIdentity['kind']): string | undefined {
  if (kind === 'TL') return (yaml.load(text) as { name?: string })?.name;
  if (kind === 'NF') {
    const masked = maskXpSource(text);
    const assignments = [...masked.matchAll(/^\s*id\s*=(?!=)/gm)];
    if (assignments.length !== 1) return undefined;
    return /^\s*"([^"\r\n]+)"/.exec(text.slice(assignments[0].index + assignments[0][0].length))?.[1];
  }
  const masked = maskXpSource(text);
  const pattern = declarationPattern(kind);
  if (kind !== 'AR') return pattern.exec(masked)?.[1];
  const declarations = [...masked.matchAll(pattern)];
  return declarations.length === 1 ? declarations[0][1] : undefined;
}

export function renameContentSource(text: string, identity: ContentIdentity): string {
  if (identity.kind === 'TL') return editIdentityYaml(text, identity, 'table');
  const masked = maskXpSource(text);
  if (identity.kind === 'NF') {
    if (identity.eventIds) return renameNormalizationLiterals(text, identity.eventIds);
    const assignment = /^\s*id\s*=(?!=)/m.exec(masked);
    const tail = assignment && text.slice(assignment.index + assignment[0].length);
    const value = tail && /^(\s*)"([^"\r\n]+)"/.exec(tail);
    if (!value || value[2] !== identity.oldName) throw new Error(message('Невозможно однозначно определить id нормализации', 'The normalization id is ambiguous'));
    const start = assignment.index + assignment[0].length + value[1].length;
    return apply(text, [{ start, end: start + value[2].length + 2, value: JSON.stringify(identity.newName) }]);
  }
  const matches = [...masked.matchAll(declarationPattern(identity.kind))];
  const declarations = identity.kind === 'AR' ? matches : matches.filter(match => match[1] === identity.oldName);
  if (declarations.length !== 1 || declarations[0][1] !== identity.oldName)
    throw new ArgumentException(message(
      'Невозможно однозначно определить объявление правила', 'The rule declaration is ambiguous'), 'source');
  if (identity.kind === 'AR' && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(identity.newName))
    throw new Error(message('Некорректное имя агрегации', 'Invalid aggregation name'));
  const match = declarations[0];
  const start = match.index + match[0].lastIndexOf(identity.oldName);
  const nameEnd = start + identity.oldName.length;
  // Keep the CR header convention without touching line breaks or masked comments.
  const padding = identity.kind === 'CR' ? /^[ \t]+(?=:)/.exec(text.slice(nameEnd))?.[0] : undefined;
  const renamed = apply(text, [{ start, end: nameEnd + (padding?.length ?? 0), value: identity.newName }]);
  // An aggregate declaration defines aggregation_name. Its input IDs and
  // other XP literals may deliberately use the same text.
  return identity.kind === 'AR' ? renamed : replaceSelfNameStrings(renamed, identity);
}

function isAggregationName(value: string, identity: ContentIdentity): boolean {
  return value === identity.oldName || value === identity.oldDirectoryName;
}

export function renameAggregationCriteria(text: string, identity: ContentIdentity): string {
  const edits: Edit[] = [];
  const masked = maskXpSource(text);
  for (const match of masked.matchAll(/(?<![.$\w])aggregation_name\s*(?:==|!=|=(?!=))/g)) {
    const rhs = match.index + match[0].length;
    const literal = /^(\s*)(["'])([^"'\r\n\\]+)\2/.exec(text.slice(rhs));
    if (!literal || !isAggregationName(literal[3], identity)) continue;
    const start = rhs + literal[1].length + 1;
    const end = start + literal[3].length;
    if (!/^\s*\+/.test(masked.slice(end + 1))) edits.push({ start, end, value: identity.newName });
  }
  return apply(text, edits);
}

export function renameAggregationLocalizationId(value: string, identity: ContentIdentity): string {
  const names = [identity.oldName, identity.oldDirectoryName].filter(Boolean).sort((a, b) => b.length - a.length);
  for (const name of names) {
    for (const prefix of ['', 'aggrname_', 'aggregation_']) {
      const base = prefix + name;
      if (value === base || value.startsWith(base + '_'))
        return prefix + identity.newName + value.slice(base.length);
    }
  }
  return value;
}

interface YamlNode { start: number; end?: number; value?: unknown; kind?: string; children: YamlNode[]; }
/** Change only owned scalar spans, preserving comments, unknown metadata and all other formatting. */
export function editIdentityYaml(text: string, identity: ContentIdentity, type: 'metadata' | 'localization' | 'table', objectId?: string | null): string {
  const stack: YamlNode[] = [];
  let root: YamlNode;
  yaml.load(text, { listener(event, state) {
    if (event === 'open') stack.push({ start: state.position, children: [] });
    else {
      const node = stack.pop();
      node.end = state.position; node.kind = state.kind; node.value = state.result;
      if (stack.length) stack[stack.length - 1].children.push(node); else root = node;
    }
  } });
  const edits: Edit[] = [];
  const id = (value: string) => {
    if (identity.kind === 'NF') return renameNormalizationIdentifier(value, identity.oldDirectoryName || identity.oldName, identity.newName);
    if (identity.localizationIds?.[value]) return identity.localizationIds[value];
    if (identity.kind === 'AR') return renameAggregationLocalizationId(value, identity);
    const prefix = [identity.oldName, identity.oldDirectoryName].find(name => name && (value === name || value.startsWith(name + '_')));
    return prefix ? identity.newName + value.slice(prefix.length) : value;
  };
  const visit = (node: YamlNode, keys: string[]) => {
    if (node.kind === 'mapping') {
      for (let index = 0; index + 1 < node.children.length; index += 2) {
        const keyNode = node.children[index];
        const valueNode = node.children[index + 1];
        if (type === 'metadata' && keys.length === 0 && keyNode.value === 'ObjectId' && objectId === null) {
          const start = text.lastIndexOf('\n', keyNode.start - 1) + 1;
          const end = text.indexOf('\n', valueNode.end);
          const lineEnd = end < 0 ? text.length : end + 1;
          if (text.slice(start, keyNode.start).trim()) throw new Error(message('Невозможно безопасно удалить ObjectId из flow-метаданных', 'Cannot safely remove ObjectId from flow metadata'));
          const suffix = text.slice(valueNode.end, lineEnd);
          edits.push({ start, end: lineEnd, value: suffix.trimStart().startsWith('#') ? suffix.trimStart() : '' });
        } else visit(valueNode, keys.concat(String(keyNode.value)));
      }
    } else if (node.kind === 'sequence') node.children.forEach((child, index) => visit(child, keys.concat(String(index))));
    else if (node.kind === 'scalar' && typeof node.value === 'string') {
      const key = keys[keys.length - 1];
      let value = node.value;
      if (type === 'table' && keys.length === 1 && key === 'name') value = identity.newName;
      if (type === 'metadata') {
        if (keys.length === 1 && (key === 'Name' || key === 'ContentAutoName')) value = identity.kind === 'NF'
          ? identity.eventIds?.[value] ?? renameNormalizationIdentifier(value, identity.oldDirectoryName || identity.oldName, identity.newName)
          : identity.newName;
        if (keys.length === 1 && key === 'ObjectId' && typeof objectId === 'string') value = objectId;
      }
      if (keys.length === 3 && keys[0] === 'EventDescriptions') {
        if (key === 'LocalizationId') value = id(value);
        if (type === 'metadata' && key === 'Criteria') {
          if (identity.kind === 'NF') value = renameNormalizationLiterals(value, identity.eventIds || {});
          else if (identity.kind === 'AR') value = renameAggregationCriteria(value, identity);
          else value = replaceSelfNameStrings(value, identity);
        }
      }
      if (value !== node.value) {
        const part = text.slice(node.start, node.end);
        const leading = /^\s*/.exec(part)[0];
        const trailing = /\s*$/.exec(part)[0];
        edits.push({ start: node.start, end: node.end, value: leading + JSON.stringify(value) + trailing });
      }
    }
  };
  if (root) visit(root, []);
  let result = apply(text, edits);
  if (type === 'metadata' && typeof objectId === 'string' && !(yaml.load(text) as { ObjectId?: unknown } | undefined)?.ObjectId)
    result += (result && !result.endsWith('\n') ? '\n' : '') + 'ObjectId: ' + JSON.stringify(objectId) + (text.includes('\r\n') ? '\r\n' : '\n');
  return result;
}

export function renameTestIdentity(text: string, identity: ContentIdentity): string {
  if (identity.kind === 'NF') return renameNormalizationExpected(text, identity.eventIds || {});
  const scenario = new TestScenario(text);
  const edits: Edit[] = [];
  for (const directive of scenario.directives) {
    if (directive.jsonStart === undefined) continue;
    const json = text.slice(directive.jsonStart, directive.jsonEnd);
    if (identity.kind === 'AR') {
      const table = directive.cardinality === 'table_list' ||
        /^\s*table_list\b/.test(text.slice(directive.start, directive.jsonStart));
      if (table || directive.kind === 'expectation') {
        const value = renameAggregationTestObject(json, identity, table);
        if (value !== json) edits.push({ start: directive.jsonStart, end: directive.jsonEnd, value });
      }
      continue;
    }
    // Only SDK event identities and whitelist/profile rule keys belong to this rename.
    const pattern = /("(?:correlation_name|enrichment_name|aggregation_name|rule|rule_name)"\s*:\s*)"((?:\\.|[^"\\])*)"/g;
    let match: RegExpExecArray;
    while ((match = pattern.exec(json))) {
      if (JSON.parse('"' + match[2] + '"') !== identity.oldName) continue;
      const start = directive.jsonStart + match.index + match[1].length;
      edits.push({ start, end: start + match[2].length + 2, value: JSON.stringify(identity.newName) });
    }
  }
  return apply(text, edits);
}

function renameAggregationTestObject(json: string, identity: ContentIdentity, table: boolean): string {
  const containers: string[] = [];
  let previous: { value: string; end: number } | undefined;
  return json.replace(/"(?:\\.|[^"\\])*"|[{}\[\]]/g, (token, offset: number) => {
    if (token[0] !== '"') {
      if (token === '{' || token === '[') containers.push(token); else containers.pop();
      previous = undefined;
      return token;
    }
    const value = JSON.parse(token) as string;
    const owned = table
      ? containers.length === 3 && containers[1] === '[' && containers[2] === '{' &&
        (previous?.value === 'rule' || previous?.value === 'rule_name')
      : containers.length === 1 && previous?.value === 'aggregation_name';
    const change = owned && isAggregationName(value, identity) && json.slice(previous.end, offset).trim() === ':';
    previous = { value, end: offset + token.length };
    return change ? JSON.stringify(identity.newName) : token;
  });
}
